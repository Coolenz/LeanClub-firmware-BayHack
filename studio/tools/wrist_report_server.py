"""Local-only report server for a vision-evolution run directory.

Binds 127.0.0.1 only. Serves files under <run>/report/ and the exact video
files listed in <run>/vision/pairings.csv (video_id -> local absolute path).
No directory listing, no path traversal, no upload.

Usage:
  python -B tools/wrist_report_server.py --run recordings/vision-evolution/<run> [--port 8770]
"""
import argparse
import csv
import io
import json
import mimetypes
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse, parse_qs

HOST = '127.0.0.1'


def load_whitelist(run):
    mapping = {}
    p = run / 'vision' / 'pairings.csv'
    if p.exists():
        with open(p, encoding='utf-8-sig', newline='') as fh:
            for row in csv.DictReader(fh):
                if row.get('video_id') and row.get('video_path'):
                    mapping[row['video_id']] = Path(row['video_path'])
    return mapping


def make_handler(run, whitelist, port):
    report_root = (run / 'report').resolve()

    class Handler(BaseHTTPRequestHandler):
        server_version = 'MotionLabReport/1.0'

        def log_message(self, fmt, *args):
            # Anonymous request log only (paths, no query personal data).
            pass

        def _host_ok(self):
            host = (self.headers.get('Host') or '').lower()
            if host not in (f'127.0.0.1:{port}', f'localhost:{port}'):
                self.send_error(403)
                return False
            site = (self.headers.get('Sec-Fetch-Site') or 'none').lower()
            if site == 'cross-site':
                self.send_error(403)
                return False
            return True

        def _send_file(self, path, ctype, range_header=None):
            size = path.stat().st_size
            start, end = 0, size - 1
            status = 200
            if range_header:
                m = re.match(r'bytes=(\d*)-(\d*)$', range_header.strip())
                if m and (m.group(1) or m.group(2)):
                    if m.group(1):
                        start = int(m.group(1))
                        end = int(m.group(2)) if m.group(2) else size - 1
                    else:
                        start = max(0, size - int(m.group(2)))
                        end = size - 1
                    start = max(0, min(start, size - 1))
                    end = max(start, min(end, size - 1))
                    status = 206
                else:
                    self.send_error(416)
                    return
            length = end - start + 1
            self.send_response(status)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(length))
            self.send_header('Accept-Ranges', 'bytes')
            if status == 206:
                self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('X-Frame-Options', 'DENY')
            self.end_headers()
            with open(path, 'rb') as fh:
                fh.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fh.read(min(1 << 16, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)

        def do_GET(self):
            if not self._host_ok():
                return
            url = urlparse(self.path)
            path = unquote(url.path)
            if path == '/':
                self.send_response(302)
                self.send_header('Location', '/report/index.html')
                self.end_headers()
                return
            if path == '/health':
                body = json.dumps({'ok': True}).encode()
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            if path.startswith('/video/'):
                vid = path[len('/video/'):]
                if not re.fullmatch(r'V\d{2}', vid) or vid not in whitelist:
                    self.send_error(404)
                    return
                file = whitelist[vid]
                if not file.is_file():
                    self.send_error(404)
                    return
                ctype = mimetypes.guess_type(str(file))[0] or 'application/octet-stream'
                self._send_file(file, ctype, self.headers.get('Range'))
                return
            if path.startswith('/report/'):
                rel = path[len('/report/'):]
                if not rel or rel.endswith('/'):
                    rel = 'index.html'
                target = (report_root / rel).resolve()
                if report_root not in target.parents and target != report_root:
                    self.send_error(403)
                    return
                if not target.is_file():
                    self.send_error(404)
                    return
                ctype = mimetypes.guess_type(str(target))[0] or 'application/octet-stream'
                if target.suffix == '.html':
                    ctype = 'text/html; charset=utf-8'
                elif target.suffix == '.js':
                    ctype = 'text/javascript; charset=utf-8'
                self._send_file(target, ctype, self.headers.get('Range'))
                return
            self.send_error(404)

    return Handler


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--run', required=True, type=Path)
    ap.add_argument('--port', type=int, default=8770)
    args = ap.parse_args()
    run = args.run.resolve()
    whitelist = load_whitelist(run)
    server = ThreadingHTTPServer((HOST, args.port), make_handler(run, whitelist, args.port))
    print(f'http://{HOST}:{args.port}/report/index.html  (whitelisted videos: {len(whitelist)})')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()

'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {pipeline} = require('node:stream');

// Called only after wrist.js checks loopback host, origin and fetch site.
module.exports = function replay(req, res, name, folder) {
  if (name === 'motion-progress') {
    res.setHeader('Content-Type', 'application/json;charset=utf-8');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const file = path.join(folder, 'queue', 'status.json');
    if (!fs.existsSync(file)) {
      res.end('null');
      return true;
    }
    try {
      const {updated, actions} = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Only expose the public summary, never the prompts or session logs.
      const summary = {};
      for (const [key, {status, stage, iteration, nextRetry, lastWrite}] of Object.entries(actions)) {
        summary[key] = {status, stage, iteration, nextRetry, lastWrite};
      }
      res.end(JSON.stringify({updated, actions:summary}));
    } catch {
      res.writeHead(503).end('null');
    }
    return true;
  }
  if (name === 'motion_lab.html') {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    res.end(fs.readFileSync(path.join(__dirname, '../web/motion_lab.html')));
    return true;
  }
  const data = name === 'recordings/motion_lab/lab.js';
  const csv = name === 'recordings/motion_lab/scores.csv';
  const match = /^motion-video\/([a-zA-Z0-9]+)$/.exec(name);
  if (!data && !csv && !match) return false;
  try {
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    if (data || csv) {
      res.setHeader('Content-Type', data ? 'text/javascript;charset=utf-8' : 'text/csv;charset=utf-8');
      res.end(fs.readFileSync(path.join(folder, data ? 'lab.js' : 'scores.csv')));
      return true;
    }
    const allowed = JSON.parse(fs.readFileSync(path.join(folder, 'videos.json'), 'utf8'));
    const file = allowed[match[1]];
    if (typeof file !== 'string' || !/\.mp4$/i.test(file)) throw Error();
    const size = fs.statSync(file).size;
    const range = req.headers.range;
    const m = /^bytes=(\d+)-(\d*)$/.exec(range);
    const start = m ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(size-1, Number(m[2])) : size-1;
    if ((range && !m) || start > end) {
      res.writeHead(416, {'Content-Range':'bytes */'+size}).end();
      return true;
    }
    if (m) res.setHeader('Content-Range', 'bytes '+start+'-'+end+'/'+size);
    res.writeHead(m ? 206 : 200, {'Content-Type':'video/mp4', 'Accept-Ranges':'bytes',
      'Content-Length':end-start+1});
    pipeline(fs.createReadStream(file, {start,end}), res, () => {});
  } catch {
    res.writeHead(404).end();
  }
  return true;
};

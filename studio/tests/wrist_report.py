"""Headless-Chrome regression test for the local vision-evolution report.

Builds a synthetic run directory (synthetic video, pose and report data only)
and serves it through tools/wrist_report_server.py. Exercises overview rows,
group view, video play/pause, frame stepping, rep jumps, trajectory dragging,
selectors and the stress tab, asserting there are no page or console errors.

Run: python -B tests/wrist_report.py
"""
import csv
import json
import math
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

STUDIO = Path(__file__).resolve().parents[1]
METHODS = ['R0', 'R1', 'R2', 'O0', 'O1', 'O2']


def ffmpeg_exe():
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        exe = shutil.which('ffmpeg')
        if not exe:
            raise RuntimeError('ffmpeg is required to build the synthetic report video')
        return exe


def make_video(path, duration=5.0):
    subprocess.run([
        ffmpeg_exe(), '-y', '-loglevel', 'error', '-f', 'lavfi',
        '-i', f'testsrc=size=320x240:rate=30:duration={duration}',
        '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast',
        '-movflags', '+faststart', '-an', str(path),
    ], check=True)


def metrics(groups, actual, exact, within1, abs_total, mae, over=0, under=1):
    return {'groups': groups, 'actual': actual, 'exact': exact, 'within1': within1,
            'absTotal': abs_total, 'over': over, 'under': under, 'mae': mae,
            'exactRate': exact / groups, 'within1Rate': within1 / groups}


def event_metric():
    return {'tp': 1, 'fp': 0, 'fn': 1, 'precision': 1.0, 'recall': 0.5, 'f1': 0.67,
            'f1_250': 0.7, 'f1_500': 0.8, 'median_abs_ms': 40}


def make_points(n=150):
    pts = []
    for i in range(n):
        x = 0.05 * math.sin(i / 12)
        y = 0.03 * math.cos(i / 12)
        z = 0.10 * math.sin(i / 16)
        pts.append([i * 20.0, i + 1] + [round(v, 4) for v in (
            x, y, z, x * 0.9, y * 0.9, z * 0.9, x * 0.8, y * 0.8, z * 0.8)])
    return pts


def make_signals(n=150):
    return {'stepMs': 20,
            'amag': [round(abs(math.sin(i / 9)), 3) for i in range(n)],
            'lin': [round(abs(math.cos(i / 11)), 3) for i in range(n)],
            'gyro': [round(10 * abs(math.sin(i / 13)), 1) for i in range(n)]}


def make_report():
    events = [
        {'peakMs': 700, 'detectedMs': 800, 'strength': 0.5, 'sign': 1, 'weak': False},
        {'peakMs': 1900, 'detectedMs': 2000, 'strength': 0.6, 'sign': 1, 'weak': False},
    ]
    reps = [
        {'peakMs': 700, 'strength': 0.5, 'weak': False, 'start': 20, 'turn': 45,
         'end': 70, 'returned': True, 'ratio': 0.8, 'backRatio': 0.9},
        {'peakMs': 1900, 'strength': 0.6, 'weak': False, 'start': 80, 'turn': 105,
         'end': 130, 'returned': True, 'ratio': 0.8, 'backRatio': 0.9},
    ]
    traj = {
        'points': make_points(),
        'reps': [
            {'peakMs': 700, 'detectedMs': 800, 'start': 20, 'turn': 45, 'end': 70, 'out': True, 'returned': True},
            {'peakMs': 1900, 'detectedMs': 2000, 'start': 80, 'turn': 105, 'end': 130, 'out': True, 'returned': True},
        ],
        'methods': ['B'], 'spanMed': [0.1],
    }
    unsynced_event = [{'peakMs': 500, 'detectedMs': 600, 'strength': 0.3, 'sign': 1, 'weak': True}]
    unsynced_rep = [{'peakMs': 500, 'strength': 0.3, 'weak': True, 'start': None, 'turn': None,
                     'end': None, 'returned': False, 'ratio': 0.0, 'backRatio': 0.0}]
    groups = [
        {
            'exercise': '合成动作', 'setNo': 1, 'actual': 2, 'frames': 150, 'missing': 0,
            'durationMs': 3000, 'videoId': 'V01',
            'sync': {'videoId': 'V01', 'level': 'high', 'a': 1, 'b': 0, 'usable': [0, 4.5],
                     'autoCount': 2, 'autoPartial': 0, 'corr': 0.9},
            'counts': {k: 2 for k in METHODS},
            'events': {k: events for k in ('R0', 'R1', 'R2')},
            'reps': {k: reps for k in ('O0', 'O1', 'O2')},
            'dropped': 0, 'blocks': [], 'traj': traj, 'signals': make_signals(),
        },
        {
            'exercise': '合成动作', 'setNo': 2, 'actual': 1, 'frames': 100, 'missing': 0,
            'durationMs': 2000, 'videoId': None, 'sync': None,
            'counts': {k: 1 for k in METHODS},
            'events': {k: unsynced_event for k in ('R0', 'R1', 'R2')},
            'reps': {k: unsynced_rep for k in ('O0', 'O1', 'O2')},
            'dropped': 0, 'blocks': [], 'traj': None, 'signals': make_signals(100),
        },
    ]
    summary = {k: {'provisional': metrics(2, 3, 2, 2, 1, 0.5),
                   'pack0': metrics(1, 1, 1, 1, 0, 0.0), 'pack1_total': 3} for k in METHODS}
    summary['timing'] = {'R0': {'median': 640, 'p90': 660},
                         'R1': {'median': 600, 'p90': 620},
                         'R2': {'median': 600, 'p90': 620}}
    event_summary = {'high': {'groups': 1, **{k: event_metric() for k in (
        'R0_detected', 'R0_peak', 'R2_detected', 'R2_peak', 'O0_turn', 'O2_turn', 'O0_peak', 'O2_peak')}}}
    traj_summary = {str(k): {'groups': 1, 'strokes': 2, 'nrmse_median_over_groups': 0.2,
                             'nrmse_p90_over_groups': 0.4, 'amp_err_median_over_groups': 0.1}
                    for k in range(3)}
    transport = lambda rates, worst: {  # noqa: E731
        **{f'{m}_{s}': v for m, r in rates.items() for s, v in zip(
            ('n', 'unchanged', 'rate', 'worst_delta', 'errors'), (2, 2, r, worst, 0))}
    }
    stress = [
        {'kind': 'drop_every_25', 'type': 'perturbation',
         **transport({'R0': 0.9, 'R2': 0.8, 'O0': 1.0, 'O2': 1.0}, 1)},
        {'kind': 'duplicate', 'type': 'perturbation',
         **transport({'R0': 1.0, 'R2': 1.0, 'O0': 0.5, 'O2': 1.0}, 1)},
    ]
    synthetic = [
        {'kind': 'rest', 'expected': 0, 'R0': 0, 'R1': 0, 'R2': 0, 'O0': 0, 'O1': 0, 'O2': 0, 'note': ''},
        {'kind': 'short_set', 'expected': 2, 'R0': 1, 'R1': 2, 'R2': 2, 'O0': 0, 'O1': 0, 'O2': 2, 'note': ''},
    ]
    ablation = [
        {'method': 'R0', 'kind': 'realtime', 'groups': 2, 'exact': 2, 'within1': 2,
         'abs_total': 1, 'mae': 0.5, 'pack0_exact': 1, 'zero_cases_nonzero': '',
         'default_after': 'kept_default'},
        {'method': 'O0', 'kind': 'offline', 'groups': 2, 'exact': 1, 'within1': 2,
         'abs_total': 2, 'mae': 1.0, 'pack0_exact': 1, 'zero_cases_nonzero': 0,
         'default_after': 'kept_default'},
        {'method': 'T0_B', 'kind': 'trajectory', 'groups': 1, 'nrmse_median': 0.2,
         'default_after': 'kept_default'},
    ]
    macro = {k: {'folds': 1, 'groups_total': 2, 'mae_macro': 0.5, 'exact_macro': 0.5} for k in METHODS}
    videos = [{
        'videoId': 'V01', 'name': 'synthetic.mp4', 'duration': 5.0, 'side': 'L',
        'exercise': '合成动作', 'setNo': 1, 'level': 'high', 'fit': {'a': 1, 'b': 0},
        'corr': 0.9, 'anchors': 3, 'residual_median_ms': 20, 'residual_p90_ms': 40,
        'usable': [0, 4.5], 'autoCount': 2, 'autoPartial': 0,
        'events': [
            {'kind': 'rep', 'start': 0.2, 'turn': 0.45, 'end': 0.8, 'amplitude': 0.2, 'complete': True},
            {'kind': 'rep', 'start': 1.2, 'turn': 1.45, 'end': 1.8, 'amplitude': 0.2, 'complete': True},
        ],
    }]
    return {
        'generated': '2026-01-01T00:00:00.000Z',
        'packs': [{'index': 0, 'name': 'synthetic', 'sha256': '0' * 64, 'sets': 2, 'frames': 250}],
        'summary': summary, 'macro': macro, 'eventSummary': event_summary,
        'trajVal': {'summary': traj_summary}, 'ablation': ablation,
        'stress': stress, 'synthetic': synthetic, 'groups': groups, 'videos': videos,
    }


def make_pose():
    frames, times = [], []
    for i in range(150):
        fr = []
        for k in range(8):
            fr += [round(0.3 + 0.03 * k + 0.02 * math.sin(i / 10), 4),
                   round(0.2 + 0.03 * k, 4), 0.95]
        frames.append(fr)
        times.append(round(i / 30.0, 3))
    return {'V01': {'width': 320, 'height': 240, 'frames': frames, 't': times}}


def build_run(run):
    report = run / 'report'
    vision = run / 'vision'
    report.mkdir(parents=True)
    vision.mkdir(parents=True)
    video = vision / 'synthetic.mp4'
    make_video(video)
    with open(vision / 'pairings.csv', 'w', encoding='utf-8-sig', newline='') as fh:
        w = csv.DictWriter(fh, fieldnames=['video_id', 'video_path'])
        w.writeheader()
        w.writerow({'video_id': 'V01', 'video_path': str(video.resolve())})
    (report / 'data.js').write_text(
        'window.REPORT=' + json.dumps(make_report(), ensure_ascii=False).replace('<', '\\u003c') + ';',
        encoding='utf-8')
    (report / 'pose.js').write_text(
        'window.POSE=' + json.dumps(make_pose()).replace('<', '\\u003c') + ';', encoding='utf-8')
    shutil.copyfile(STUDIO / 'tools' / 'wrist_report.html', report / 'index.html')


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def check(page, url):
    page_errors, console_errors, bad_responses, failed_requests = [], [], [], []
    page.on('pageerror', lambda e: page_errors.append(type(e).__name__ + ': ' + str(e).split('\n')[0]))
    page.on('console', lambda m: console_errors.append(m.text) if m.type == 'error' else None)
    page.on('response', lambda r: bad_responses.append(r.status) if r.status >= 400 else None)
    page.on('requestfailed', lambda r: failed_requests.append((r.url, r.failure or '')))
    page.set_default_timeout(8000)
    page.goto(url, wait_until='load')

    # Overview opens with clickable rows (regression: a top-level error used to leave 0 rows).
    assert page.locator('#overview').is_visible() and not page.locator('#group').is_visible()
    assert not page.locator('#stress').is_visible()
    assert page.locator('#overview tr.click').count() >= 2
    page.locator('#overview tr.click').first.click()
    assert page.locator('#group').is_visible() and page.locator('#group select').count() > 0

    # Pick the synced synthetic group.
    synced = page.evaluate("""() => {
      const R = window.REPORT;
      return [...document.querySelector('#group select').options].findIndex(o => {
        const [ex, no] = o.value.split('|');
        const g = R.groups.find(x => x.exercise === ex && +x.setNo === +no);
        return !!(g && g.sync && window.POSE && window.POSE[g.sync.videoId]);
      });
    }""")
    assert synced >= 0
    page.locator('#group select').first.select_option(index=synced)
    page.wait_for_function(
        "() => { const v = document.querySelector('#vid'); return v && v.readyState >= 1 && v.videoWidth > 0 && Number.isFinite(v.duration); }")
    assert page.evaluate("""() => {
      const v = document.querySelector('#vid'), o = document.querySelector('#overlay');
      return o.width === v.videoWidth && o.height === v.videoHeight;
    }""")
    for expr in ("document.querySelector('#pose2d')", 'waveCanvas', 'cumCanvas', 'trajCanvas'):
        assert page.evaluate("""(expr) => {
          const c = eval(expr);
          const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
          for (let i = 0; i < d.length; i += 4) if (d[i] || d[i + 1] || d[i + 2] || d[i + 3]) return true;
          return false;
        }""", expr), expr

    # Play and pause.
    play = page.locator('#group button', has_text='播放/暂停')
    t0 = page.evaluate("() => document.querySelector('#vid').currentTime")
    play.click()
    page.wait_for_function(
        "(t0) => { const v = document.querySelector('#vid'); return !v.paused && v.currentTime > t0 + 0.1 && !v.ended; }",
        arg=t0, timeout=6000)
    play.click()
    page.wait_for_function("() => document.querySelector('#vid').paused")
    t1 = page.evaluate("() => document.querySelector('#vid').currentTime")
    page.wait_for_timeout(250)
    t2 = page.evaluate("() => document.querySelector('#vid').currentTime")
    assert abs(t2 - t1) < 0.02

    # Frame stepping.
    target = page.evaluate("""() => {
      const v = document.querySelector('#vid'), pose = POSE[state.group.sync.videoId];
      let idx = 0;
      for (let i = 0; i < pose.t.length; i++) if (pose.t[i] <= v.currentTime) idx = i;
      const n = Math.min(pose.t.length - 1, idx + 1);
      const dur = Number.isFinite(v.duration) ? v.duration : 1e9;
      return Math.max(0, Math.min(dur, pose.t[n]));
    }""")
    page.locator('#group button', has_text='下一帧').click()
    page.wait_for_function(
        "(t) => { const v = document.querySelector('#vid'); return v.paused && Math.abs(v.currentTime - t) < 0.12; }",
        arg=target, timeout=5000)
    target = page.evaluate("""() => {
      const v = document.querySelector('#vid'), pose = POSE[state.group.sync.videoId];
      let idx = 0;
      for (let i = 0; i < pose.t.length; i++) if (pose.t[i] <= v.currentTime) idx = i;
      const n = Math.max(0, idx - 1);
      return pose.t[n];
    }""")
    page.locator('#group button', has_text='上一帧').click()
    page.wait_for_function(
        "(t) => { const v = document.querySelector('#vid'); return v.paused && Math.abs(v.currentTime - t) < 0.12; }",
        arg=target, timeout=5000)

    # Jump to next / previous rep; focus selector must follow.
    exp = page.evaluate("""() => {
      const g = state.group, reps = g.reps[state.offline] || [];
      const i = (state.rep + 1) % reps.length, r = reps[i], v = document.querySelector('#vid');
      const dur = Number.isFinite(v.duration) ? v.duration : 1e9;
      return { i, tv: Math.max(0, Math.min(dur, (r.peakMs / 1000 - g.sync.b) / g.sync.a)) };
    }""")
    page.locator('#group button', has_text='下一动作').click()
    page.wait_for_function("""([i, tv]) => {
      const v = document.querySelector('#vid');
      return state.rep === i && document.querySelector('#focusSel').value === String(i) &&
             v.paused && Math.abs(v.currentTime - tv) < 0.12;
    }""", arg=[exp['i'], exp['tv']], timeout=5000)
    page.locator('#group button', has_text='上一动作').click()
    page.wait_for_function("""() => {
      const v = document.querySelector('#vid');
      return state.rep === 0 && document.querySelector('#focusSel').value === '0' && v.paused;
    }""")
    assert page.locator('#group tr.click').count() >= 2
    page.locator('#group tr.click').nth(1).click()
    page.wait_for_function("""() => {
      const v = document.querySelector('#vid');
      return state.rep === 1 && document.querySelector('#focusSel').value === '1' && v.paused;
    }""")
    assert page.evaluate("""() => {
      const row = document.querySelector('#group tr.click');
      const tds = [...row.querySelectorAll('td')];
      return tds.length >= 6 && [3, 4, 5].every(k => {
        const n = Number(tds[k].textContent);
        return tds[k].textContent !== '—' && Number.isFinite(n) && n > 0;
      });
    }""")

    # Trajectory drag and view toggles.
    canvas = page.locator('#group canvas').last
    canvas.scroll_into_view_if_needed()
    box = canvas.bounding_box()
    assert box and box['width'] > 100 and box['height'] > 50
    page.evaluate("() => { window.__tbase = trajCanvas.toDataURL(); window.__rot = [state.rotX, state.rotZ]; }")
    cx, cy = box['x'] + box['width'] / 2, box['y'] + box['height'] / 2
    page.mouse.move(cx, cy)
    page.mouse.down()
    page.mouse.move(cx + 70, cy + 40, steps=6)
    page.mouse.up()
    page.wait_for_timeout(100)
    assert page.evaluate("() => trajCanvas.toDataURL() !== window.__tbase && state.rotZ !== window.__rot[1]")
    page.evaluate("() => { window.__tbase = trajCanvas.toDataURL(); }")
    page.locator('#group button', has_text='侧视 / 俯视切换').click()
    page.wait_for_timeout(100)
    assert page.evaluate("() => state.topView === true && trajCanvas.toDataURL() !== window.__tbase")
    page.evaluate("() => { window.__tbase = trajCanvas.toDataURL(); }")
    page.locator('#group button', has_text='重置视角').click()
    page.wait_for_timeout(100)
    assert page.evaluate("() => trajCanvas.toDataURL() !== window.__tbase")

    # Selectors re-render the group without errors.
    for sel_id, value, key, expect in (
        ('#trajSel', '1', 'traj', 1), ('#trajSel', '0', 'traj', 0),
        ('#chSel', 'gyro', 'channel', 'gyro'), ('#chSel', 'amag', 'channel', 'amag'),
        ('#offSel', 'O1', 'offline', 'O1'), ('#offSel', 'O0', 'offline', 'O0'),
        ('#liveSel', 'R1', 'live', 'R1'), ('#liveSel', 'R0', 'live', 'R0'),
        ('#spdSel', '2', 'speed', 2), ('#spdSel', '1', 'speed', 1),
    ):
        page.select_option(sel_id, value)
        assert page.evaluate("([k, e]) => state[k] === e", [key, expect]), sel_id

    # Unsynced group shows a reason instead of a video and ignores transport buttons.
    unsynced = page.evaluate("""() => {
      const R = window.REPORT;
      return [...document.querySelector('#group select').options].findIndex(o => {
        const [ex, no] = o.value.split('|');
        const g = R.groups.find(x => x.exercise === ex && +x.setNo === +no);
        return g && !g.sync;
      });
    }""")
    assert unsynced >= 0
    page.locator('#group select').first.select_option(index=unsynced)
    page.wait_for_timeout(100)
    assert page.locator('#vid').count() == 0
    assert '没有可靠配对' in page.locator('#group .videoWrap').inner_text()
    for text in ('播放/暂停', '上一帧', '下一帧', '上一动作', '下一动作'):
        page.locator('#group button', has_text=text).click()

    # Stress tab tables.
    page.click('#tabStress')
    assert page.locator('#stress').is_visible() and not page.locator('#overview').is_visible()
    assert page.locator('#stress table').count() == 4
    assert page.evaluate("""() => {
      const ts = [...document.querySelectorAll('#stress table')];
      const rows = ts.map(t => t.querySelectorAll('tr').length - 1);
      return rows[0] === REPORT.stress.length && rows[1] === REPORT.synthetic.length &&
             rows[2] === REPORT.ablation.length && rows[3] === Object.keys(REPORT.macro).length;
    }""")
    page.click('#tabOverview')
    assert page.locator('#overview').is_visible()
    page.click('#tabGroup')
    assert page.locator('#group').is_visible()

    assert not page_errors, page_errors
    assert not console_errors, console_errors
    assert not bad_responses, bad_responses
    unexpected = [(u, f) for u, f in failed_requests if 'ERR_ABORTED' not in f]
    assert not unexpected, unexpected


def main():
    with TemporaryDirectory() as root, sync_playwright() as pw:
        run = Path(root) / 'run'
        build_run(run)
        port = free_port()
        server = subprocess.Popen(
            [sys.executable, '-B', str(STUDIO / 'tools' / 'wrist_report_server.py'),
             '--run', str(run), '--port', str(port)],
            cwd=STUDIO, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(200):
                try:
                    with urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=1) as r:
                        if r.status == 200:
                            break
                except Exception:
                    time.sleep(0.05)
            else:
                raise RuntimeError('report server did not start')
            browser = pw.chromium.launch(channel='chrome')
            try:
                page = browser.new_page(viewport={'width': 1440, 'height': 1000})
                check(page, f'http://127.0.0.1:{port}/report/index.html')
            finally:
                browser.close()
        finally:
            server.terminate()
            try:
                server.wait(timeout=3)
            except Exception:
                server.kill()
    print('wrist_report: ok')


if __name__ == '__main__':
    main()

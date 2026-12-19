"""Exercise the standalone wrist report with synthetic M2 frames, no capture server."""
import base64
import binascii
import json
import math
from pathlib import Path
import re
import struct
import subprocess
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright


def bout(scales, offset=0, inverted=False):
    """50 Hz lifts with a 0.8 s outbound and a 1.2 s return, as in live_eval.test.js."""
    lines = []
    for i in range(51 + 100 * len(scales)):
        seq = i + offset
        u = i / 50 - .5
        a = 0
        if 0 <= u < 2 * len(scales):
            phase = (u / 2) % 1
            start, duration, sign = (0, .8, 1) if phase < .4 else (.4, 1.2, -1)
            w = math.pi / duration
            a = scales[int(u / 2)] * sign * .15 * w**2 * math.cos((phase - start) * 2 * w)
        accel = [round(2048 * v) for v in (.25 * a / 9.80665, -.125 * a / 9.80665, 1 + a / 9.80665)]
        q = [0, 16384, 0, 0] if inverted else [16384, 0, 0, 0]
        packet = struct.pack('<QIH16h', 10_000_000 + seq * 20_000, seq, 50,
                             *accel, *([0] * 6), *q, 0, 0, 0)
        crc = struct.pack('<H', binascii.crc_hqx(packet, 65535))
        lines.append('M2 ' + base64.b64encode(packet + crc).decode())
    return lines


def render(path):
    # An inconsistent quaternion hides one turn, then two outages separate
    # valid bouts. A comparison must stay in its own continuous time block.
    split = bout([1], inverted=True)[:150]
    split += bout([1, 1, 1], len(split) + 49)
    split += bout([1, 1], len(split) + 98)
    groups = [(bout([1] * 4 + [.4] * 4), 0), (bout([]), 0), (split, 98)]
    records = [dict(exercise='Y字侧平举', setNo=i, actual=None, source='unknown',
                    lines=lines, missing=missing)
               for i, (lines, missing) in enumerate(groups, 1)]
    node = """
        const fs = require('node:fs'), evalReport = require('./tools/wrist_eval');
        const data = evalReport.evaluate(JSON.parse(fs.readFileSync(0, 'utf8')));
        fs.writeFileSync(process.argv[1], evalReport.html(data));
        const [first, empty, split] = data.sets;
        const {start, end} = first.strokes[1];
        console.log(JSON.stringify({
          counts: data.sets.map(r => [r.strokes.length, r.reps.length]),
          firstTurn: split.strokes[0].turn,
          start: first.trace[start][0], end: first.trace[end][0]
        }));
    """
    result = subprocess.run(['node', '-e', node, str(path)], check=True, stdout=subprocess.PIPE,
                            input=json.dumps(records).encode(), cwd=Path(__file__).resolve().parents[1])
    meta = json.loads(result.stdout)
    assert meta['counts'] == [[8, 4], [0, 0], [6, 3]] and meta['firstTurn'] is None, meta
    return meta


def check(page, path, meta):
    errors = []
    page.on('pageerror', lambda exc: errors.append(str(exc)))
    page.set_default_timeout(5000)
    page.goto(path.as_uri())
    sets = page.locator('#sets button')
    reps = page.locator('#rep button')
    basis = page.locator('#basis')
    reference = page.locator('#reference')
    readout = page.locator('#readout')

    def pick(n):
        reps.nth(n - 1).click()
        expect(readout).to_contain_text(re.compile(rf'第\s*{n}\s*次'))

    expect(sets).to_have_count(3)
    title = page.inner_text('#title')
    expect(reps).to_have_count(8)
    expect(page.locator('#rep .split')).to_have_count(1)
    expect(page.locator('#rep button[aria-pressed=true]')).to_have_attribute('aria-label',re.compile(r'第\s*5\s*次'))
    expect(reference).to_have_value('3')
    page.select_option('#filter','2')
    expect(page.locator('#table tr')).to_have_count(1)
    expect(page.locator('#table .after')).to_have_count(4)
    page.select_option('#filter','0')
    expect(page.locator('#table tr')).to_have_count(3)
    page.click('#top')
    expect(page.locator('#top')).to_have_attribute('aria-pressed','true')
    expect(reference).to_have_value('3')
    page.click('#side')
    pick(8)
    basis.select_option('reps')
    expect(reps).to_have_count(4)
    pick(4)
    basis.select_option('strokes')
    expect(reps).to_have_count(8)
    pick(2)
    reference.select_option('0')
    expect(reference).to_have_value('0')
    expect(page.locator('#path')).to_be_visible()
    page.click('#playOne')
    page.wait_for_function("""([lo, hi]) => {
        const t = document.querySelector('#scrub').valueAsNumber;
        return t > lo && t < hi;
    }""", arg=[meta['start'], meta['end']])
    page.click('#playOne')
    paused = page.input_value('#scrub')
    page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    assert page.input_value('#scrub') == paused
    page.click('#playOne')
    expect(page.locator('#scrub')).to_have_value(str(meta['end']), timeout=7000)
    # A full-set replay also passes through this time, but continues past it.
    page.evaluate('() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    assert int(page.input_value('#scrub')) == meta['end']
    expect(readout).to_contain_text(re.compile(r'第\s*2\s*次'))
    reference.select_option('-1')
    expect(reference).to_have_value('-1')

    sets.nth(1).click()
    expect(page.locator('#title')).not_to_have_text(title)
    expect(reps).to_have_count(0)
    expect(readout).not_to_contain_text(re.compile(r'第\s*2\s*次'))
    sets.nth(2).click()
    expect(reps).to_have_count(6)
    pick(1)  # The unresolved turn must not shift the subsequent ordinals.
    pick(2)
    allowed = reference.locator('option:enabled').evaluate_all('opts => opts.map(o => o.value)')
    assert '2' in allowed and not {'0', '4', '5'}.intersection(allowed), allowed
    reference.select_option('2')
    pick(6)
    assert reference.input_value() not in {'0', '1', '2', '3'}
    for width in (375, 320):
        page.set_viewport_size({'width': width, 'height': 790})
        expect(page.locator('#path')).to_be_visible()
        assert page.evaluate('document.documentElement.scrollWidth') <= width
    sets.first.click()
    expect(page.locator('#title')).to_have_text(title)
    expect(reps).to_have_count(8)
    pick(8)
    assert page.evaluate('document.documentElement.scrollWidth') <= 320
    assert not errors, errors


if __name__ == '__main__':
    with TemporaryDirectory() as root, sync_playwright() as pw:
        report = Path(root) / 'index.html'
        fixture = render(report)
        browser = pw.chromium.launch(channel='chrome')
        try:
            check(browser.new_page(viewport={'width': 1280, 'height': 850}), report, fixture)
        finally:
            browser.close()

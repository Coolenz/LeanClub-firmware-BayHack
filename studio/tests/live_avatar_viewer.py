"""Desktop regression for a live curl followed by review of the same set.

Run python -B tests/live_avatar_viewer.py from studio. Only the recorded USB
transport is replayed. All writes go to a private, temporary wrist server.
"""
import json
import re
from pathlib import Path
from subprocess import PIPE, Popen
from tempfile import TemporaryDirectory
from unittest import SkipTest

from playwright.sync_api import sync_playwright
from showcase_viewer import SERVER, STREAM, STUDIO, count


def capture():
    for path in sorted((STUDIO / 'recordings/wrist').glob('*/meta.json')):
        meta = json.loads(path.read_text(encoding='utf8'))
        if (meta['exercise'], meta['wrist'], meta['set'], meta.get('end')) != ('二头弯举', '左腕', 14, 'saved'):
            continue
        lines = path.with_name('frames.txt').read_text(encoding='ascii').splitlines()
        assert len(lines) == meta['frames'] and len(lines) > 221
        assert all(re.fullmatch(r'M2 [A-Za-z0-9+/]{64}', line) for line in lines)
        return meta, lines
    raise SkipTest('Needs local recording of left-wrist curl set 14')


def check(page, host, meta, lines, root):
    errors = []
    page.set_default_timeout(15000)
    page.on('pageerror', lambda error: errors.append(str(error)))
    # No network outside this temporary server. Never fall through to real USB.
    page.route('**/*', lambda route: route.continue_() if
               route.request.url.startswith(host + '/') and
               not route.request.url.startswith(host + '/usb-stream') else route.abort())
    page.add_init_script(STREAM)
    page.goto(host + '/train/')
    assert page.request.get(host + '/history').json() == []
    page.evaluate('([version, first]) => { window.testVersion=version; window.testFrames=[first]; }',
                  [meta['version'], lines[0]])
    page.select_option('#exercise', meta['exercise'])
    page.select_option('#wrist', meta['wrist'])
    page.click('#usb')
    page.click('#record:enabled')
    page.wait_for_selector('body.recording')

    def feed(start, end):
        page.evaluate('batch => { window.testFrames=batch; return window.replayM2(); }', lines[start:end])
        page.wait_for_function("n => document.querySelector('#stats').textContent.startsWith('收到 '+n+' 帧')",
                               arg=end)
        assert page.is_hidden('#playback')
        assert not re.search(r'\d', page.inner_text('#postCount'))

    def pose():
        page.wait_for_selector('#avatar:visible')
        assert '实时' in page.inner_text('#plotTitle')
        assert count(page, '#liveCount') > 0
        # Hide any changing inset, timestamps and overlays outside the avatar
        # canvas. A changing sensor cube alone must not pass this assertion.
        image = page.locator('#avatar').screenshot(style="""
            .stage {background:#000!important}
            .stage > :not(#avatar) {visibility:hidden!important}
        """)
        assert len(image) > 5000, 'Empty live avatar'
        return image

    # In this recording frame 180 is near extension and 220 near flexion.
    # Preserve the original timestamps and every sample between the two.
    feed(0, 181)
    down = pose()
    initial = count(page, '#liveCount')
    feed(181, 221)
    assert down != pose(), 'Avatar remained static while the left wrist moved'
    feed(221, len(lines))
    live = count(page, '#liveCount')
    assert live > initial
    with page.expect_response('**/trajectory/*') as response:
        page.click('#record')
    result = response.value.json()
    assert response.value.ok and result['meta']['end'] == 'saved'
    assert result['meta']['id'] != meta['id']
    assert result['meta']['missing'] == meta['missing']
    assert next(root.glob('*/frames.txt')).read_text(encoding='ascii').splitlines() == lines
    page.wait_for_selector('#play:visible')
    page.wait_for_selector('#avatar:visible')
    assert '实时' not in page.inner_text('#plotTitle')
    assert count(page, '#liveCount') == live == len(result['events'])
    post = count(page, '#postCount')
    assert post == len(result['analysis']['reps']) == page.locator('#rep option').count() > 0
    page.click('#rewind')
    page.wait_for_function("() => document.querySelector('#seek').value === '0'")
    page.click('#play')
    page.wait_for_function("() => Number(document.querySelector('#seek').value) > 0")
    assert page.is_hidden('#error'), page.inner_text('#error')
    page.click('#disconnect')
    assert not errors, errors
    print(f'Live avatar changed on curl set 14, {len(lines)} raw frames, {live} live, {post} reviewed')


def main():
    meta, lines = capture()
    with TemporaryDirectory() as temp, sync_playwright() as pw:
        server = Popen(['node', '-e', SERVER, temp], stdout=PIPE, cwd=STUDIO)
        try:
            host = 'http://127.0.0.1:' + str(int(server.stdout.readline()))
            browser = pw.chromium.launch(channel='chrome', args=['--enable-unsafe-swiftshader'])
            try:
                page = browser.new_page(viewport={'width': 1440, 'height': 900})
                check(page, host, meta, lines, Path(temp))
            finally:
                browser.close()
        finally:
            server.terminate()
            server.wait()


if __name__ == '__main__':
    try:
        main()
    except SkipTest as skip:
        print('SKIP:', skip)

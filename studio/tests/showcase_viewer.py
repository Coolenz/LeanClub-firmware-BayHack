"""Run with python tests/showcase_viewer.py, Node 24, Chrome and Playwright.

The captured left-wrist press set is read only. The temporary test server
has its own recordings directory. No physical device or other server is used.
"""
import json
import re
from pathlib import Path
from subprocess import PIPE, Popen
from tempfile import TemporaryDirectory
from unittest import SkipTest
from playwright.sync_api import sync_playwright

STUDIO = Path(__file__).resolve().parents[1]
SERVER = """require('./tools/wrist')(process.argv[1]).listen(0,'127.0.0.1',
  function(){console.log(this.address().port)})"""

# Replace only the USB transport. The UI, decoder, recorder, batch API,
# SQLite, raw export and offline solver all run their production code.
STREAM = """
const request = window.fetch.bind(window);
window.fetch = (input, init) => {
  const url = new URL(input, location.href);
  if (url.pathname !== '/usb-stream') return request(input, init);
  if (init.method !== 'POST' || init.headers['Content-Type'] !== 'application/json')
    throw Error('invalid USB request');
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      const emit = msgs => controller.enqueue(
        encoder.encode(msgs.map(msg => JSON.stringify(msg)+'\\n').join('')));
      emit([{type:'info',version:window.testVersion,status:'ready'}]);
      const send = lines => emit(lines.map(line => ({type:'frame', line})));
      // Prime preview with a real packet. The full recorded stream starts
      // only after the Start button and keeps every original timestamp.
      send([window.testFrames[0]]);
      window.replayM2 = async () => {
        for (let i=0; i<window.testFrames.length; i+=25) {
          send(window.testFrames.slice(i,i+25));
          await new Promise(resolve=>setTimeout(resolve, 15));
        }
      };
      init.signal.addEventListener('abort',()=>controller.close(),{once:true});
    }
  });
  return Promise.resolve(new Response(stream,{headers:{'Content-Type':'application/x-ndjson'}}));
};
"""


def capture():
    for f in sorted((STUDIO / 'recordings/wrist').glob('*/meta.json')):
        meta = json.loads(f.read_text(encoding='utf8'))
        if (meta['exercise'], meta['set'], meta['wrist'], meta.get('end')) == ('卧推', 6, '左腕', 'saved'):
            lines = f.with_name('frames.txt').read_text(encoding='ascii').splitlines()
            assert len(lines) == meta['frames']
            assert all(re.fullmatch(r'M2 [A-Za-z0-9+/]{64}', line) for line in lines)
            return meta, lines
    raise SkipTest('This local replay requires a saved left-wrist press set 6')


def layout(page):
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
    action = '#back' if page.is_visible('#back') else '#record'
    for selector in ('#trajectory', '#wave', action):
        box = page.locator(selector).bounding_box()
        assert box and box['width'] > 60 and box['height'] > 20, (selector, box)
        assert box['x'] >= -1 and box['x'] + box['width'] <= page.viewport_size['width'] + 1


def count(page, selector):
    return int(re.search(r'\d+', page.inner_text(selector)).group())


def check(page, host, meta, lines, root):
    errors = []
    page.set_default_timeout(12000)
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda msg: errors.append(msg.text) if msg.type == 'error' else None)
    # Fail closed if the mocked stream gets bypassed. Never access a real USB port.
    page.route('**/usb-stream*', lambda route: route.abort())
    page.add_init_script(STREAM)
    page.goto(host + '/train/')
    page.evaluate('([version, lines]) => { window.testVersion=version; window.testFrames=lines; }',
                  [meta['version'], lines])
    assert page.is_disabled('#record')
    assert page.is_hidden('#download')
    for selector in ('#liveCount', '#postCount'):
        assert not re.search(r'\d', page.inner_text(selector))
    assert page.request.get(host+'/history').json() == []
    layout(page)
    page.select_option('#exercise', '引体向上')
    assert '左大臂' in page.locator('#wrist option').all_text_contents()
    assert '左腕' not in page.locator('#wrist option').all_text_contents()
    page.select_option('#exercise', meta['exercise'])
    page.select_option('#wrist', meta['wrist'])
    page.click('#usb')
    page.wait_for_selector('#record:enabled')
    page.click('#record')
    page.wait_for_selector('#exercise:disabled')
    assert page.is_disabled('#wrist')
    page.evaluate('window.replayM2()')
    page.wait_for_function("n => document.querySelector('#stats').textContent.startsWith('收到 '+n+' 帧')",
                           arg=len(lines))
    live = count(page, '#liveCount')
    assert not re.search(r'\d', page.inner_text('#postCount'))
    with page.expect_response(lambda response: '/trajectory/' in response.url) as pending:
        page.click('#record')
    analysis = pending.value.json()
    assert pending.value.ok and analysis['analysis']['reps']
    page.wait_for_selector('#play:visible')
    post = count(page, '#postCount')
    assert live == count(page, '#liveCount') == len(analysis['events'])
    assert post == analysis['analysis']['count'] == page.locator('#rep option').count()
    assert post == meta['actualReps']
    assert page.locator('#events span').count() == live
    assert page.is_visible('#compare') and '°' in page.inner_text('#angle')
    with page.expect_download() as saved_result:
        page.click('#export')
    report = json.loads(saved_result.value.path().read_text(encoding='utf-8'))
    assert report['counting']['liveCount'] == live
    assert report['counting']['reviewCount'] == post
    assert report['analysis']['reps'] == analysis['analysis']['reps']
    assert len(report['posture']['samples']) == len(lines)
    assert report['signal'] == analysis['signal']
    if live != post:
        assert f'相差 {abs(live-post)} 次' in page.inner_text('#verdict')
    assert int(page.input_value('#seek')) > 0
    assert page.inner_text('#clock') != '00:00'
    assert page.is_hidden('#error'), page.inner_text('#error')
    assert 'NaN' not in page.inner_text('body')
    records = page.request.get(host+'/history').json()
    assert len(records) == 1
    saved = records[0]
    assert saved['end'] == 'saved' and saved['id'] == analysis['meta']['id']
    assert saved['frames'] == len(lines) == len(analysis['signal'])
    assert saved['exercise'] == meta['exercise'] and saved['wrist'] == meta['wrist']
    assert saved['missing'] == meta['missing']
    assert saved['id'] != meta['id']
    assert next(root.glob('*/frames.txt')).read_text(encoding='ascii').splitlines() == lines
    with page.expect_download() as download:
        page.click('#download')
    assert download.value.path().read_text(encoding='ascii').splitlines() == lines
    layout(page)
    page.select_option('#rep', index=1)
    page.wait_for_function("() => Number(document.querySelector('#seek').value) === "
                           "Number(document.querySelector('#seek').max)")
    page.wait_for_selector('#avatar:visible')
    assert '相距' in page.inner_text('#fitNote')
    assert len(page.locator('#avatar').screenshot()) > 13000
    page.select_option('#speed', '.5')
    page.click('#rewind')
    page.wait_for_function("() => document.getElementById('seek').value === '0'")
    first_reading = page.inner_text('#axisRead')
    page.locator('#seek').evaluate("""s=>{s.value=Math.round(s.max*.35);s.dispatchEvent(new Event('input'))}""")
    page.wait_for_function("v=>document.getElementById('axisRead').textContent!==v",arg=first_reading)
    page.select_option('#speed','1')
    page.locator('#events button').first.click()
    page.wait_for_selector('#avatar:visible')
    page.click('#expand')
    page.wait_for_function("() => document.querySelector('#avatar').clientWidth > 900")
    page.keyboard.press('Escape')
    page.click('#view')
    page.wait_for_selector('#avatar', state='hidden')
    before = page.input_value('#seek')
    image = page.locator('#trajectory').screenshot()
    page.click('#play')
    page.wait_for_function("s => document.querySelector('#seek').value !== s", arg=before)
    assert image != page.locator('#trajectory').screenshot()
    assert len(page.locator('#wave').screenshot()) > 3000
    page.click('#view')
    page.wait_for_selector('#avatar:visible')
    page.click('#playAll')
    page.wait_for_function("() => document.querySelector('#rep').selectedIndex === 0")
    page.wait_for_function("() => document.querySelector('#rep').selectedIndex === 1")
    page.click('#playAll')
    page.wait_for_function("() => document.querySelector('#playAll').textContent === '继续连播'")
    page.click('#disconnect')
    # Use the built-in 3D skeleton if the browser cannot provide WebGL.
    page.add_init_script("""const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function(type, ...args){
        if (type.startsWith('webgl')) return null;
        return original.call(this,type,...args);
      }""")
    page.reload()
    page.wait_for_selector(f'#history option[value="{saved["id"]}"]', state='attached')
    page.select_option('#history', saved['id'])
    with page.expect_response(lambda response: '/trajectory/' in response.url):
        page.click('#openSet')
    page.wait_for_selector('#play:visible')
    assert count(page, '#postCount') == post and count(page, '#liveCount') == live
    page.wait_for_selector('#avatar:visible')
    assert '骨架' in page.inner_text('#plotTitle')
    assert len(page.locator('#avatar').screenshot()) > 13000
    page.set_viewport_size({'width': 1024, 'height': 768})
    layout(page)
    assert not errors, errors
    print(f'USB replay OK, {len(lines)} raw frames, {live} live, {post} offline, desktop layouts')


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

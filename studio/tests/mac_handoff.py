"""Run python -B tests/mac_handoff.py [unpacked studio directory].

Chrome exercises the Mac chooser with an isolated Web Serial transport.
The native .command / Mach-O startup must be checked on a Mac separately.
"""
from pathlib import Path
from subprocess import PIPE, Popen
from tempfile import TemporaryDirectory
from unittest import SkipTest
import sys
from playwright.sync_api import sync_playwright
from live_avatar_viewer import capture
from showcase_viewer import SERVER, STUDIO

TITLE = 'Trace刻迹——薄肌俱乐部BayHack分部'
SERIAL = """
Object.defineProperty(navigator,'platform',{value:'MacIntel'});
let feed;
const tx=new TextEncoder(),rx=new TextDecoder();
const port={
  open:async ()=>{},
  readable:new ReadableStream({start(c){feed=s=>c.enqueue(tx.encode(s+'\\n'))}}),
  writable:new WritableStream({write(bytes){
    const text=rx.decode(bytes).trim();
    if(text==='INFO')feed('INFO MotionLab test ready 0 0 slot 1 20 V2');
    if(text==='STREAM 2'){
      feed('OK 2');
      if(window.firstLine)setTimeout(()=>feed(window.firstLine),50);
    }
  }}),
  close:async()=>{}
};
Object.defineProperty(navigator,'serial',{value:{requestPort:async (opts)=>{
  window.chooser=opts.filters[0];
  return port;
}}});
window.inputFrames=async lines=>{
  for(let i=0;i<lines.length;i+=10){
    feed(lines.slice(i,i+10).join('\\n'));
    await new Promise(resolve=>setTimeout(resolve,16));
  }
};
"""


def check(studio):
    try:
        _, lines = capture()
    except SkipTest:
        lines = []
    with TemporaryDirectory() as tmp, sync_playwright() as pw:
        server = Popen(['node','-e',SERVER,tmp], cwd=studio, stdout=PIPE)
        try:
            base = 'http://127.0.0.1:' + str(int(server.stdout.readline()))
            browser = pw.chromium.launch(channel='chrome', args=['--enable-unsafe-swiftshader'])
            page = browser.new_page(viewport={'width': 1280, 'height': 800})
            errors = []
            page.on('pageerror',lambda error:errors.append(str(error)))
            page.route('**/*', lambda route:route.continue_() if
                       route.request.url.startswith(base+'/') and '/usb-stream' not in route.request.url
                       else route.abort())
            page.add_init_script(SERIAL)
            page.set_default_timeout(12000)
            page.goto(base+'/train/')
            page.wait_for_selector('#serial',state='hidden')
            assert page.title() == TITLE and page.locator('h1').text_content().strip() == TITLE
            assert page.request.get(base+'/history').json() == []
            for width in [1024,1280,1512]:
                page.set_viewport_size({'width':width,'height':850})
                assert page.evaluate('document.documentElement.scrollWidth <= innerWidth')
                assert page.locator('h1').bounding_box()['height'] < 58
            page.select_option('#wrist','左腕')
            if lines:
                page.evaluate('line=>window.firstLine=line',lines[0])
            page.click('#usb')
            page.wait_for_function("() => window.chooser?.usbVendorId === 0x303a && window.chooser.usbProductId === 0x1001")
            if lines:
                page.click('#record:enabled')
                page.evaluate('lines=>window.inputFrames(lines)',lines)
                page.wait_for_selector('#avatar:visible')
                assert '实时' in page.inner_text('#plotTitle')
                with page.expect_response('**/trajectory/*') as result:
                    page.click('#record')
                data = result.value.json()
                assert result.value.ok and len(data['signal']) == len(lines)
                assert data['analysis']['count'] == 6
                page.wait_for_selector('#play:visible')
                assert '人偶' in page.inner_text('#plotTitle')
                assert page.inner_text('#axisMode') == '人体前方 +Y'
                assert page.request.get(base+'/review/'+data['meta']['id']).ok
                assert page.request.get(base+'/offline/'+data['meta']['id']).ok
                print('USB frame replay, 3D rig, review, offline and +Y alignment passed',len(lines))
            else:
                print('No local curl data. Skipped recorded movement replay.')
            page.click('#disconnect')
            page.goto(base+'/')
            assert page.title() == TITLE
            assert not errors,errors
            browser.close()
            print('Mac Chrome chooser and desktop titles passed')
        finally:
            server.terminate()
            server.wait()


if __name__=='__main__':
    check(Path(sys.argv[1]).resolve() if len(sys.argv)>1 else STUDIO)

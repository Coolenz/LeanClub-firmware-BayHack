"""Playwright smoke test in an isolated Chromium profile. No real serial port is opened."""
from pathlib import Path
import json
import tempfile

from playwright.sync_api import sync_playwright

MOCK_USB = """
() => {
  const enc=new TextEncoder();
  let out;
  const push=v=>out.enqueue(enc.encode(v+'\\n'));
  const port={
    open:async()=>{}, close:async()=>{},
    readable:new ReadableStream({start(c){out=c}}),
    writable:new WritableStream({write(value){
      const line=new TextDecoder().decode(value).trim();
      if(line==='INFO')push('INFO MotionLab 1.0.1 missing 5 4 ota_0 1 0');
      if(line==='KEY')push('KEY '+'cd'.repeat(32));
      if(line==='STOP')push('OK');
      if(line==='DIAG')push('DIAG sda=1 scl=0 stage=probe reg=00 err=263 probe=263');
      if(line.startsWith('BEGIN ')){window.bytes=0;push('ACK 0')}
      if(line.startsWith('DATA ')){
        const [,start,block]=line.split(' ');
        if(+start!==window.bytes) throw Error('unexpected offset');
        window.bytes+=atob(block).length;push('ACK '+window.bytes);
      }
      if(line==='END')push('DONE');
    }})
  };
  let n=0;
  window.emit=(count,motion=false)=>{
    for(let i=0;i<count;i++){
      const buf=new Uint8Array(38), v=new DataView(buf.buffer);
      v.setUint32(0,n*20,true);
      v.setUint16(4,n++,true);
      v.setInt16(6,motion?420:0,true);
      v.setInt16(10,2048,true);
      v.setInt16(24,16384,true);
      push('M '+btoa(String.fromCharCode(...buf)));
    }
  };
  window.failSensor=()=>push('S missing');
  Object.defineProperty(navigator,'serial',{configurable:true,value:{requestPort:async()=>port}});
}
"""

def check(page):
    errors = []
    page.on('pageerror',lambda err: errors.append(str(err)))
    source = Path(__file__).resolve().parents[1]/'MotionLab.html'
    page.goto(source.as_uri())
    def click(name):
        page.locator('#'+name).click(timeout=3000)
    def wait(js):
        page.wait_for_function(js,timeout=3000)
    wait("document.querySelector('#count').textContent.includes('801')")
    assert page.evaluate("!!navigator.serial && !!navigator.bluetooth && isSecureContext")
    click('play')
    wait('cursor>14500')
    click('play')
    click('back')
    click('loop')
    assert page.evaluate('looping && cursor===0')
    page.select_option('#speed','2')
    page.select_option('#mode','q')
    page.click('[data-view=top]')
    click('full')
    page.keyboard.press('Escape')
    click('record')
    page.wait_for_timeout(390)
    click('record')
    wait('!recording && clip.simulated && clip.frames.length < 300')
    n=page.evaluate("clip.frames.length")
    assert n>5
    with tempfile.TemporaryDirectory() as td:
        for ext in ['csv','json']:
            click('save')
            with page.expect_download() as event:
                click(ext+'Out')
            dst=Path(td)/('take.'+ext)
            event.value.save_as(dst)
        assert len(json.loads(dst.read_text())['frames'])==n
        assert len((Path(td)/'take.csv').read_text().splitlines())==n+1
        page.set_input_files('#json',str(dst))
        wait("clip.name==='take'")
    page.reload()
    click('clips')
    wait("document.querySelectorAll('#entries .row').length>2")
    click('close')
    page.evaluate(MOCK_USB)
    click('usb')
    wait("isLive && !$('notice').hidden && $('notice').textContent.includes('GPIO5')")
    notice = page.inner_text('#notice')
    assert 'SDA 接 GPIO5' in notice and 'SCL 接 GPIO4' in notice, notice
    click('busCheck')
    wait("document.getElementById('notice').textContent.includes('SCL (GPIO4)')")
    assert page.is_disabled('#record') and page.inner_text('#r0')=='—'
    click('update')
    click('getKey')
    wait("$('key').value==='cd'.repeat(32)")
    click('close')
    page.evaluate("emit(50)")
    wait("tracker.ready && !$('record').disabled")
    click('record')
    page.evaluate("emit(12,true)")
    wait('take.length===12')
    page.evaluate('failSensor()')
    wait("!recording && clip.frames.length===12 && !clip.simulated")
    assert page.evaluate("clip.frames[11].p[0]>0 && clip.frames[0].t===0")
    click('live')
    page.evaluate("emit(45)")
    wait("isLive && tracker.ready && liveFrames.length===45")
    click('disconnect')
    wait("link===null")
    page.evaluate(MOCK_USB)  # Serial.open() provides fresh streams on reconnection.
    click('usb')
    wait("isLive && link.info")
    click('update')
    image=source.parent/'release/motionlab.bin'
    page.set_input_files('#bin',str(image))
    click('startOTA')
    wait("link===null && !$('modal').open")
    assert page.evaluate("window.bytes")==image.stat().st_size
    for w in [360,390,768,1024,1366,1440]:
        page.set_viewport_size(dict(width=w,height=820))
        page.wait_for_timeout(85)
        assert page.evaluate("document.body.scrollWidth<=innerWidth"),w
    assert not errors, errors
    print('OK: playback, controls, recording, JSON, CSV, persistence, mock USB, missing IMU, recovery, USB OTA, 6 widths')

with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome')
    check(browser.new_page())
    browser.close()

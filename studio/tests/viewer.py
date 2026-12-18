"""Playwright smoke test in an isolated Chromium profile. No real serial port is opened."""
from pathlib import Path
import base64
import binascii
import json
import struct
import tempfile

from playwright.sync_api import sync_playwright

MOCK_USB = """
(modern=false) => {
  const enc=new TextEncoder();
  let out;
  const push=v=>out.enqueue(enc.encode(v+'\\n'));
  window.pushLines=lines=>push(lines.join('\\n'));
  const port={
    open:async()=>{}, close:async()=>{},
    readable:new ReadableStream({start(c){out=c}}),
    writable:new WritableStream({write(value){
      const line=new TextDecoder().decode(value).trim();
      if(line==='INFO')push(modern?'INFO MotionLab 1.2.0 missing 17 16 ota_0 1 0 V2 PROJECT=leanclub_lab LEAN_OTA':'INFO MotionLab 1.0.1 missing 5 4 ota_0 1 0');
      if(line==='STREAM 2')push('OK 2');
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

def sample(seq, corrupt=False):
    packet=struct.pack('<QIH16h',4321000000123+seq*10001,seq,100,
                       0,0,2048,0,0,0,0,0,0,16384,0,0,0,0,0,0)
    crc=binascii.crc_hqx(packet,0xffff) ^ int(corrupt)
    return 'M2 '+base64.b64encode(packet+struct.pack('<H',crc)).decode()

def check(page):
    errors = []
    page.on('pageerror',lambda err: errors.append(str(err)))
    source = Path(__file__).resolve().parents[1]/'LeanClub-Lite.html'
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
    page.evaluate("emit(1)")
    wait("tracker.ready && !$('record').disabled")
    click('record')
    page.evaluate("emit(12,true)")
    wait('take.length===12')
    page.evaluate('failSensor()')
    wait("recording && sensor==='missing' && take.length===12")
    page.evaluate("pushLines", ["S error", "M broken"])
    page.evaluate("emit(1,true)")
    wait("recording && sensor==='ready' && take.length===13")
    click('record')
    wait("!recording && clip.frames.length===13 && !clip.simulated")
    assert page.evaluate("clip.frames[11].p[0]>0 && clip.frames[0].t===0")
    click('live')
    page.evaluate("emit(45)")
    wait("isLive && tracker.ready && liveFrames.length===59")
    click('disconnect')
    wait("link===null")
    page.evaluate(MOCK_USB, True)  # Serial.open() provides fresh streams on reconnection.
    click('usb')
    wait("isLive && link.info")
    wait("$('notice').textContent.includes('SDA 接 GPIO17') && $('notice').textContent.includes('SCL 接 GPIO16')")
    click('busCheck')
    wait("$('notice').textContent.includes('SCL (GPIO16)')")
    page.evaluate("pushLines", ['T hz=100 mode=sent health=pass ok=100 fail=1 skip=2 overflow=3 usb=4 ble=5 repeat=6',
                               *[sample(i) for i in range(90)]])
    wait("tracker.ready && !$('record').disabled && $('qualityTitle').textContent.includes('六轴命令已发送')")
    assert page.inner_text('#rate') == '100 Hz'
    click('record')
    page.evaluate("pushLines", [sample(90),sample(91),sample(91),sample(90),sample(92,True),sample(93)])
    wait("take.length===3 && $('qualityTitle').textContent.includes('CRC 拒收 1')")
    click('record')
    wait("!recording && clip.frames.length===3")
    click('qualityTitle')
    assert '时间缺口 1 次' in page.inner_text('#qualityLink')
    assert '设备开机累计' in page.inner_text('#qualityDevice')
    with tempfile.TemporaryDirectory() as td:
        click('save')
        with page.expect_download() as event:
            click('jsonOut')
        dst=Path(td)/'microseconds.json'
        event.value.save_as(dst)
        data=json.loads(dst.read_text())
        assert data['quality']['link']==dict(frames=3,crc=1,malformed=0,gaps=1,missing=1,duplicates=1,outOfOrder=1)
        assert data['quality']['device']['repeat']==6
        assert data['frames'][2]['t']==30.003 and data['frames'][2]['us']==4321000000123+93*10001
        page.set_input_files('#json',str(dst))
        wait("clip.name==='microseconds' && clip.frames[2].seq===93 && clip.quality.link.crc===1")
    click('update')
    image=source.parent.parent/'firmware/release/leanclub_lab.bin'
    page.set_input_files('#bin',str(image))
    click('startOTA')
    wait("link===null && !$('modal').open")
    assert page.evaluate("window.bytes")==image.stat().st_size
    for w in [360,390,768,1024,1366,1440]:
        page.set_viewport_size(dict(width=w,height=820))
        page.wait_for_timeout(85)
        assert page.evaluate("document.body.scrollWidth<=innerWidth"),w
    assert not errors, errors
    print('OK: playback, controls, recording, JSON, CSV, persistence, V1/V2 mock USB, integrity, missing IMU, recovery, USB OTA, 6 widths')

with sync_playwright() as pw:
    browser=pw.chromium.launch(channel='chrome')
    check(browser.new_page())
    browser.close()

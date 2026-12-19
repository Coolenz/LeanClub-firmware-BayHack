"""Offline regression for the actual packaged viewer. No device I/O."""
import json
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
url = (root / 'LeanClub Lab.html').as_uri()
errors = []

with sync_playwright() as pw:
    browser = pw.chromium.launch(channel='chrome', args=['--enable-unsafe-swiftshader'])
    page = browser.new_page()
    page.set_default_timeout(4500)
    page.on('pageerror', lambda error: errors.append(str(error)))
    page.goto(url)

    def count(n):
        page.wait_for_function("n => $('repCount').textContent === String(n)", arg=n)

    def seek(ms):
        page.eval_on_selector('#seek', "(s,t)=>{s.value=t;s.dispatchEvent(new Event('input'))}",ms)

    count(5)
    page.click('[data-rep="3"]')
    page.wait_for_selector('#focusLift')
    assert '3' in page.inner_text('#focusLift')
    page.click('#full')
    page.wait_for_selector('#liftHud')
    assert '5 次' in page.inner_text('#liftHud')
    page.keyboard.press('Escape')
    page.click('#focusLift')
    seek(8200)
    count(2)
    seek(1600)
    count(0)
    seek(16000)
    count(5)
    for tab in ['projection','signals']:
        page.click('#'+tab)
        assert page.is_hidden('#liftBoard')
        page.click('#'+tab)
        assert page.is_visible('#liftBoard')
    for width in [1280,915,768,540,390,320]:
        page.set_viewport_size(dict(width=width,height=820))
        page.wait_for_timeout(80)
        assert page.evaluate('document.body.scrollWidth<=innerWidth'),width
    page.set_viewport_size(dict(width=1280,height=820))
    page.click('#save')
    with page.expect_download() as d:
        page.click('#solution')
    result = json.loads(d.value.path().read_text(encoding='utf8'))
    assert result['repetitions']['count']==5
    assert len(result['samples'])==801
    assert result['repetitions']['cycles'][-1]['endMs']<=16000

    # Stream continuous 3 s sinusoidal movements through the normal sample()
    # callback, past the 30 s ring limit, without relying on render cadence.
    page.evaluate("""() => {
      link={type:'usb',protocol:2,info:{},stats:null};
      session=new Motion.Integrity();sensor='ready';liveFrames=[];goLive();
      let seq=0;
      window.synth=(n)=>{
        const k=Math.PI*2/3;
        for(let j=0;j<n;j++){
          const t=j/50,a=t<1?0:.23*k*k*Math.cos(k*(t-1));
          sample({t:seq*20,us:seq*20000,hz:50,seq:seq++,q:[1,0,0,0],g:[0,0,0],
            a:[0,0,1+a/9.80665],m:[0,0,0],r:[0,0,0]});
        }
      };
      synth(50*46+1);
    }""")
    count(15)
    assert page.evaluate('liveFrames[0].t>0')
    page.select_option('#liftGate','8')
    count(15)
    page.select_option('#liftGate','15')
    page.click('#liftReset')
    count(0)
    page.evaluate("lastFrame=performance.now();status('ready');controls()")
    page.click('#record')
    page.evaluate('synth(50*13+1)')
    count(4)
    assert page.is_disabled('#liftGate')
    page.click('#record')
    page.wait_for_function('!recording && clip.solverParams?.revision===5')
    count(4)
    page.click('#live')
    count(4)
    page.reload()
    stationary=root/'recordings/20261218-185646-249053/capture.json'
    if stationary.exists():
        page.set_input_files('#json',stationary)
        page.wait_for_function('clip.frames.length===2997')
        count(0)
    table=root/'recordings/table-203615/table.json'
    if table.exists():
        page.set_input_files('#json',table)
        page.wait_for_function("clip.solverParams?.gravitySource==='module'")
        page.wait_for_selector('#liftQuality')
        assert 'X' in page.inner_text('#liftQuality')
    sample=subprocess.check_output(['node','-e',"""
      const m=require('./tools/simulate_imu');
      process.stdout.write(JSON.stringify(m.simulate(m.configs().find(x=>x.id==='curl-3s-10-0')).raw))
    """],cwd=root)
    page.set_input_files('#json',{'name':'curl.json','mimeType':'application/json','buffer':sample})
    page.wait_for_function("clip.frames.length>1000 && clip.solverParams?.revision===5")
    page.select_option('#algorithm','curl')
    page.click('#solve')
    page.wait_for_function("clip.solverParams?.curl?.reliable && scene.name==='main'")
    page.click('[data-rep="2"]')
    page.click('#heightReview')
    assert 'V6' in page.inner_text('#vhVersion')
    assert 0<float(page.input_value('#vhStart'))<float(page.input_value('#vhEnd'))<10
    page.click('#heightClose')
    page.click('#save')
    with page.expect_download() as d:
        page.click('#solution')
    doc=json.loads(d.value.path().read_text(encoding='utf8'))
    assert doc['params']['curl']['reliable'] and doc['height']['axisSource']=='curl'
    assert doc['height']['angle']==doc['angleRad']
    page.select_option('#algorithm','adaptive')
    page.click('#solve')
    page.wait_for_function("clip.solverParams?.revision===5")
    # WebGL-disabled machines must still display the curve, including single reps.
    page.add_init_script("""const ctx=HTMLCanvasElement.prototype.getContext;
     HTMLCanvasElement.prototype.getContext=function(k,...args){
       return k==='webgl2'?null:ctx.call(this,k,...args)
     }""")
    page.reload()
    count(5)
    page.click('[data-rep="2"]')
    page.wait_for_selector('#focusLift')
    assert page.evaluate("!scene.renderer && $('path').width>0")
    assert not errors, errors
    browser.close()
print('OK: lifts, seeking, selection, export, fullscreen, 6 widths, live ring, reset, recording, replay, Canvas fallback')

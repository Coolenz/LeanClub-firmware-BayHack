from playwright.sync_api import sync_playwright
from tempfile import TemporaryDirectory
from subprocess import Popen,PIPE
import sqlite3
import base64,binascii,struct,math,pathlib
with TemporaryDirectory() as root,sync_playwright() as pw:
    srv=Popen(['node','-e',"require('./tools/wrist')(process.argv[1]).listen(0,'127.0.0.1',function(){console.log(this.address().port)})",root],stdout=PIPE,cwd=pathlib.Path(__file__).resolve().parents[1])
    try:
        port=int(srv.stdout.readline())
        browser=pw.chromium.launch(channel='chrome')
        p=browser.new_page(viewport={'width':1280,'height':850})
        errors=[]
        p.on('pageerror',lambda e:errors.append(str(e)))
        p.goto('http://127.0.0.1:%d'%port)
        def retry(route):
            res=route.fetch()
            if not retry.once:
                retry.once=True
                route.abort()
            else:route.fulfill(response=res)
        retry.once=False
        p.route('**/batch',retry)
        mock_link="""DeviceLink.prototype.open=async function(type){this.protocol=2;this.type=type;this.info={version:'test'}}"""
        p.evaluate(mock_link)
        p.select_option('#wrist','左腕')
        p.click('#ble')
        def send(nums,moving=False):
            lines=[]
            for n in nums:
                axes=(-123,2,3,4,5,6,7,8,9)
                if moving:
                    t=n/100-.5
                    a=1+(.15*math.pi**2*math.cos(t*math.pi)/9.80665 if 0<=t<12 else 0)
                    axes=(0,0,round(a*32767/16),0,0,0,0,0,0)
                b=struct.pack('<QIH16h',n*10000,n,100,*axes,16384,0,0,0,0,0,0)
                lines.append('M2 '+base64.b64encode(b+struct.pack('<H',binascii.crc_hqx(b,65535))).decode())
            p.evaluate("s=>link.feed(new TextEncoder().encode(s))",'\n'.join(lines)+'\n')
        p.set_default_timeout(4000)
        delayed=[]
        for i,move in enumerate(['卧推','哑铃推肩','哑铃侧平举','Y字侧平举','卧推']):
            p.locator('#moves button',has_text=move).click()
            send([1])
            p.click('#record')
            if i==1:
                p.route('**/offline/*',lambda route:delayed.append(route),times=1)
            if i==2:
                delayed.pop().fulfill(json={'count':99})
                p.route('**/offline/*',lambda route:route.fulfill(status=503),times=1)
            if i==3:
                p.route('**/offline/*',lambda route:route.fulfill(status=404),times=1)
            if i==0:
                p.evaluate("""() => {
                  window.firstCounter=run.counter;
                  window.accepted=[];
                  const push=run.counter.push.bind(run.counter);
                  run.counter.push=f=>{accepted.push(f.seq);return push(f)};
                }""")
            send([2,3,3,2])
            if i==0:
                p.evaluate("link.feed(new TextEncoder().encode('M2 bad\\nS error\\nS missing\\n'))")
                p.wait_for_timeout(1600)
                assert p.evaluate("ready && !run.end && !link.closed && run.lines.length+run.offset===2")
                assert p.evaluate("firstCounter===run.counter && accepted.join(',')==='2,3'")
                assert p.is_enabled('#record')
                assert '等待 IMU' in p.inner_text('#status')
            send(range(5,130))
            assert p.locator('#comparison').is_hidden()
            assert p.locator('#comparison').text_content()==''
            if i==4:p.evaluate('link.lost()')
            else:p.click('#record')
            p.wait_for_function('!run && storage')
            if i in (0,3):
                p.wait_for_function("document.querySelector('#comparison').textContent.includes('离线复核 0 次')")
            if i==2:
                p.wait_for_function("document.querySelector('#comparison').textContent.includes('离线复核失败')")
            if i==4:
                assert p.locator('#comparison').is_hidden()
            assert p.evaluate('records[0].exercise')==move
            assert p.evaluate('records[0].set')==(2 if i==4 else 1)
            assert p.evaluate('records[0].missing')==1
            assert p.evaluate('records[0].rejected')==(3 if i==0 else 2)
            assert p.evaluate('records[0].irregular')==0
        p.locator('.log form button').first.click()
        p.wait_for_function('records[1].actualReps===8')
        p.locator('.log form input').first.fill('6')
        p.locator('.log form button').first.click()
        p.wait_for_function('records[1].actualReps===6')
        p.reload()
        p.wait_for_function('records.length===5')
        assert p.evaluate('records[0].end')=='lost'
        assert p.evaluate('records[1].actualReps')==6
        assert p.locator('.log a').count()==4
        with p.expect_popup() as popup:
            p.locator('.log a').first.click()
        review=popup.value
        review.wait_for_selector('#detail')
        assert '未检出' in review.locator('#detail').inner_text()
        assert review.locator('tbody tr').count()==1
        review.close()
        db=sqlite3.connect(pathlib.Path(root)/'wrist.sqlite')
        assert db.execute('select count(*) from samples').fetchone()==(635,)
        assert db.execute('select count(*), count(start_frame) from reps').fetchone()==(30,0)
        assert db.execute('select count(*) from sets where actual_reps is null').fetchone()==(4,)
        db.close()
        for f in pathlib.Path(root).glob('*/raw.csv'):
            assert len(f.read_text().splitlines())==128 and '-123,2,3,4,5,6,7,8,9' in f.read_text()
        # Replay six vertical lifts in two chunks. No end marker before either reading.
        p.evaluate(mock_link)
        p.click('#ble')
        send([0])
        p.click('#record')
        assert p.inner_text('#liveCount')=='0'
        send(range(1,800),moving=True)
        middle=int(p.inner_text('#liveCount'))
        assert middle>0 and middle==p.evaluate('run.counter.count')
        send(range(800,1301),moving=True)
        count=int(p.inner_text('#liveCount'))
        assert count>middle and count==6 and count==p.evaluate('run.counter.count')
        assert p.locator('#ticks li').count()==count
        assert p.evaluate("""run.counter.events.every((e,i)=>
          document.querySelectorAll('#ticks li')[i].textContent.endsWith((e.detectedMs/1000).toFixed(2)))""")
        p.click('#record')
        p.wait_for_function('!run && storage')
        p.wait_for_function("document.querySelector('#countLabel').textContent.includes('上组')")
        p.wait_for_function("document.querySelector('#comparison').textContent.includes('离线复核 6 次')")
        assert f'上组实时 {count} 次' in p.inner_text('#comparison')
        assert 'V2.4' in p.inner_text('#strokeSummary')
        assert p.locator('#strokeSummary li').count()==count
        assert 'cm' in p.inner_text('#strokeSummary')
        assert p.locator('#strokeSummary a').get_attribute('href')=='/review/'+p.evaluate('records[0].id')
        assert p.evaluate('records[0].actualReps===null')
        with p.expect_popup() as popup:
            p.locator('.log a').first.click()
        review=popup.value
        review.on('pageerror',lambda e:errors.append(str(e)))
        review.wait_for_selector('#rep button')
        assert review.input_value('#basis')=='strokes'
        assert '周期约束' in review.inner_text('#method')
        assert review.locator('#rep button').count()==count
        review.locator('#rep button').last.click()
        assert '第 6 次' in review.inner_text('#readout') and 'cm' in review.inner_text('#readout')
        review.select_option('#basis','reps')
        assert review.locator('#rep button').count()==6
        review.locator('#rep button').first.click()
        assert '第 1 次' in review.inner_text('#readout')
        review.set_viewport_size({'width':320,'height':790})
        assert review.evaluate('document.body.scrollWidth')<=320
        review.close()
        send([1301])
        assert int(p.inner_text('#liveCount'))==count
        assert p.locator('#ticks li').count()==count
        for width in [375,320]:
            p.set_viewport_size({'width':width,'height':790})
            assert p.evaluate('document.body.scrollWidth')<=width
        send([1302])
        p.click('#record')
        assert p.inner_text('#liveCount')=='0'
        assert p.locator('#ticks li').count()==0
        assert p.locator('#strokeSummary').is_hidden()
        # Even an estimator exception must not stop raw data capture.
        p.evaluate("() => {run.counter.push=()=>{throw Error('injected failure')}}")
        send([1303,1304])
        assert p.inner_text('#liveCount')=='—'
        p.click('#record')
        p.wait_for_function('!run && storage')
        assert p.evaluate('ready && !link.closed && records[0].frames===2')
        assert p.locator('#moves button').count()==16
        p.select_option('#wrist','右腕')
        p.locator('#moves button',has_text='引体向上').click()
        assert p.locator('#wrist option').all_text_contents()==['选择大臂','左大臂','右大臂']
        assert p.input_value('#wrist')==''
        p.select_option('#wrist','左大臂')
        p.locator('#moves button',has_text='卧推').click()
        assert p.locator('#wrist option').all_text_contents()==['选择手腕','左腕','右腕']
        assert p.input_value('#wrist')=='右腕'
        p.locator('#moves button',has_text='引体向上').click()
        assert p.input_value('#wrist')=='左大臂'
        for part,move in [('胸部','哑铃飞鸟'),('胸部','器械推胸'),('背部','坐姿划船'),('肩部','器械推肩'),
                          ('手臂','锤式弯举'),('手臂','绳索下压'),('腿臀','杠铃深蹲'),('腿臀','杠铃硬拉')]:
            p.select_option('#muscle',part)
            p.locator('#moves button',has_text=move).click()
            send([1400])
            p.click('#record')
            assert p.is_disabled('#muscle')
            send(range(1401,1451))
            p.click('#record')
            p.wait_for_function('!run && storage')
            assert p.evaluate('[records[0].exercise,records[0].set,records[0].frames]')==[move,1,50]
        p.reload()
        p.wait_for_function('storage')
        assert p.evaluate('new Set(records.map(r=>r.exercise)).size')>=12
        assert not errors,errors
        browser.close()
    finally:
        srv.terminate()
        srv.wait()

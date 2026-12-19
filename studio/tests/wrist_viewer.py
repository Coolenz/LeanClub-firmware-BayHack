from playwright.sync_api import sync_playwright
from tempfile import TemporaryDirectory
from subprocess import Popen,PIPE
import sqlite3
import base64,binascii,struct,json,pathlib
with TemporaryDirectory() as root,sync_playwright() as pw:
    srv=Popen(['node','-e',"require('./tools/wrist')(process.argv[1]).listen(0,'127.0.0.1',function(){console.log(this.address().port)})",root],stdout=PIPE,cwd=pathlib.Path(__file__).resolve().parents[1])
    try:
        port=int(srv.stdout.readline())
        browser=pw.chromium.launch(channel='chrome')
        p=browser.new_page(viewport={'width':1280,'height':850})
        p.on('pageerror',lambda e:print('error',e))
        p.goto('http://127.0.0.1:%d'%port)
        def retry(route):
            res=route.fetch()
            if not retry.once:
                retry.once=True
                route.abort()
            else:route.fulfill(response=res)
        retry.once=False
        p.route('**/batch',retry)
        p.evaluate("""DeviceLink.prototype.open=async function(type){this.protocol=2;this.type=type;this.info={version:'test'}}""")
        p.select_option('#wrist','左腕')
        p.click('#ble')
        def send(nums):
            lines=[]
            for n in nums:
                b=struct.pack('<QIH16h',n*10000,n,100,-123,2,3,4,5,6,7,8,9,16384,0,0,0,0,0,0)
                lines.append('M2 '+base64.b64encode(b+struct.pack('<H',binascii.crc_hqx(b,65535))).decode())
            p.evaluate("s=>link.feed(new TextEncoder().encode(s))",'\n'.join(lines)+'\n')
        p.set_default_timeout(4000)
        for i,move in enumerate(['卧推','哑铃推肩','哑铃侧平举','Y字侧平举','卧推']):
            p.locator('#moves button',has_text=move).click()
            send([1])
            p.click('#record')
            send([2,3,3,2])
            if i==0:
                p.evaluate("link.feed(new TextEncoder().encode('M2 bad\\nS error\\nS missing\\n'))")
                p.wait_for_timeout(1600)
                assert p.evaluate("ready && !run.end && !link.closed && run.lines.length+run.offset===2")
                assert p.is_enabled('#record')
                assert '等待 IMU' in p.inner_text('#status')
            send(range(5,130))
            if i==4:p.evaluate('link.lost()')
            else:p.click('#record')
            p.wait_for_function('!run && storage')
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
        p.set_viewport_size({'width':375,'height':790})
        assert p.evaluate('document.body.scrollWidth')<=375
        browser.close()
    finally:
        srv.terminate()
        srv.wait()

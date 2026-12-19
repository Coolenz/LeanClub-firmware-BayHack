"""V5 public UI regression on the packaged offline viewer. No connected device required."""
from pathlib import Path
import json
from playwright.sync_api import sync_playwright

base = Path(__file__).resolve().parents[1]
research = base/'recordings/research'
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel='chrome', args=['--enable-unsafe-swiftshader'])
    page = browser.new_page()
    page.set_default_timeout(4500)
    errors=[]
    page.on("pageerror",lambda e:errors.append(str(e)))
    page.goto((base/'LeanClub Lab.html').as_uri())
    assert page.input_value('#algorithm')=='offline'
    page.select_option('#algorithm','adaptive')
    page.click('#solve')
    page.wait_for_function('clip.solverParams?.revision===5')
    page.click('#heightReview')
    assert page.locator('#vhPlots svg').count()==3
    page.click('#vhPin')
    wave=page.locator('#vhWave').bounding_box()
    page.mouse.move(wave['x']+20,wave['y']+30)
    page.mouse.down()
    page.mouse.move(wave['x']+wave['width']*.58,wave['y']+50,steps=7)
    page.mouse.up()
    assert 7<float(page.input_value('#vhEnd'))<11
    for direction in ['up','down','all']:
        page.click('#vhPhase [data-part="'+direction+'"]')
        assert page.get_attribute('#vhPhase [data-part="'+direction+'"]','aria-pressed')=='true'
    for w in (1280,915,768,540,390,320):
        page.set_viewport_size(dict(width=w,height=820))
        page.wait_for_timeout(80)
        assert page.evaluate('document.body.scrollWidth<=innerWidth && $("heightDialog").scrollWidth<=$("heightDialog").clientWidth+1'),w
    page.set_viewport_size(dict(width=1280,height=860))
    page.click('#vhClear')
    page.click('#heightClose')
    if (research/'bench-0cm.json').exists():
        for number in [0,5]:
            page.set_input_files('#json',research/f'bench-{number}cm.json')
            page.wait_for_function('clip.name.includes("bench-'+str(number)+'cm")')
            page.click('#heightReview')
            if number==0:
                page.click('#vhPin')
                page.click('#heightClose')
        with page.expect_download() as d:
            page.click('#vhDownload')
        exported=json.loads(d.value.path().read_text(encoding='utf8'))
        assert exported['reference']['name']=='bench-0cm'
        assert exported['params']['revision']==5
        assert exported['delta']['curves']['all']['bend']>.025
        page.click('#heightClose')
        page.click('#solve')
        page.click('#save')
        with page.expect_download() as d:
            page.click('#solution')
        solution=json.loads(d.value.path().read_text(encoding='utf8'))
        assert solution['height']['valid'] and solution['params']['revision']==5
    if (research/'BigThree100/watch-example.json').exists():
        page.set_input_files('#json',research/'BigThree100/watch-example.json')
        page.wait_for_function("clip.mount==='body'")
        page.click('#heightReview')
        assert page.locator('#vhWarn').is_visible()
        assert page.locator('#vhPlots svg').count()==1
    if (research/'LeanClub-V5.html').exists():
        page.goto((research/'LeanClub-V5.html').as_uri())
        assert page.locator('#which option').count()==24
        page.select_option('#dataset','sim')
        assert page.locator('#which option').count()==124
        page.click('#next')
        assert 'V5' in page.inner_text('#detail')
    assert not errors,errors
    print('OK: adaptive method, height, drag, up/down, viewports, reference and available local fixtures')
    browser.close()

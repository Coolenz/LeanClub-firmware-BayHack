"""Exercise the live MotionLab showcase without opening a device connection.

Run with python tests/showcase_viewer.py [showcase URL] while the local
showcase and the acquisition / replay server linked by the page are running.
"""
import json
import re
import sys
import time
from playwright.sync_api import sync_playwright

URL = 'http://127.0.0.1:8766/bay-hack/simulation/fusion_showcase/'


def check_layout(page):
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), page.viewport_size
    for selector in ('#stage canvas', '#trace', '#once', '#contrast'):
        box = page.locator(selector).bounding_box()
        assert box and box['width'] > 60 and box['height'] > 20, (selector, box)
        assert box['x'] >= -1 and box['x'] + box['width'] <= page.viewport_size['width'] + 1


def wait_loaded(page):
    page.wait_for_selector('#once:enabled')
    assert page.is_hidden('#load')
    assert page.locator('#reps option').count() >= 2
    assert '模拟' in page.inner_text('#eyebrow')
    assert re.fullmatch(r'\d+:\d\d\.\d', page.inner_text('#total'))
    assert int(page.get_attribute('#seek', 'max')) > 0
    assert float(page.inner_text('#distance').split()[0]) >= 0
    for selector in ('#up', '#down'):
        assert float(page.inner_text(selector).split()[0]) > 0, selector
    assert 0 < int(page.inner_text('#range').strip('%')) <= 150
    assert page.inner_text('#headline') and page.inner_text('#takeaway')


def check_links(page):
    replay = page.locator('nav a').get_attribute('href')
    assert replay.endswith('/#analysis')
    assert page.locator('aside a').get_attribute('href') == replay+'#dumbbell_curl'
    real = page.context.browser.new_page()
    real.goto(page.locator('aside a').get_attribute('href'))
    line = real.frame_locator('#analysisFrame').locator('#line')
    line.wait_for()
    assert '二头弯举' in line.inner_text()
    real.close()
    page.click('#wear')
    panel = page.locator('#device')
    assert panel.is_visible() and '手环' in panel.inner_text()
    record = panel.locator('a').get_attribute('href')
    assert record == replay.split('#')[0]
    assert page.request.get(record).ok
    assert page.request.get(record + 'motion_lab.html').ok
    panel.locator('button').click()
    assert panel.is_hidden()


def check_demo(page):
    # Exercise the default path before touching any advanced controls.
    before = page.locator('#stage canvas').screenshot()
    assert len(before) > 8000, '3D canvas appears empty'
    initial = page.inner_text('#time')
    start = time.monotonic()
    page.click('#once')
    page.wait_for_function("t => document.querySelector('#time').textContent !== t", arg=initial)
    page.wait_for_selector('#play[aria-pressed="false"]')
    elapsed = time.monotonic() - start
    assert int(page.input_value('#seek')) > 0
    assert re.search('再看|体验', page.inner_text('#once'))
    assert before != page.locator('#stage canvas').screenshot(), '3D pose did not change'
    standard = int(page.inner_text('#range').strip('%'))
    page.select_option('#speed', '4')
    page.click('#contrast')
    wait_loaded(page)
    assert page.input_value('#condition') == 'incomplete_range'
    assert int(page.inner_text('#range').strip('%')) < min(standard, 90)
    assert '幅度' in page.inner_text('#headline')
    page.click('#contrast')
    wait_loaded(page)
    assert page.input_value('#condition') == 'standard'
    page.wait_for_selector('#play[aria-pressed="false"]')
    assert int(page.inner_text('#range').strip('%')) == standard
    return elapsed


def check_controls(page):
    for action in ('dumbbell_shoulder_press', 'dumbbell_lateral_raise',
                   'seated_cable_row', 'dumbbell_curl'):
        page.select_option('#action', action)
        wait_loaded(page)
    for selector, value in (('#side', 'right'), ('#gender', 'female'),
                            ('#condition', 'trajectory_drift')):
        page.select_option(selector, value)
        wait_loaded(page)
        assert page.input_value(selector) == value
    page.select_option('#reps', '1')
    page.wait_for_selector('#play[aria-pressed="false"]')
    assert '第 2 次' in page.inner_text('#repTitle')
    page.click('#rewind')
    page.wait_for_function("document.querySelector('#time').textContent === '00:00.0'")
    page.click('#play')
    page.wait_for_function("Number(document.querySelector('#seek').value) > 300")
    page.click('#play')
    assert page.get_attribute('#play', 'aria-pressed') == 'false'
    page.eval_on_selector('#seek', "s => { s.value = 4200; s.dispatchEvent(new Event('input')); }")
    page.wait_for_function("document.querySelector('#time').textContent === '00:04.2'")
    assert page.input_value('#seek') == '4200'
    page.click('#trace')
    assert page.get_attribute('#play', 'aria-pressed') == 'false'
    focus = page.inner_text('#focus')
    page.click('#focus')
    assert page.inner_text('#focus') != focus
    page.click('#focus')
    assert page.inner_text('#focus') == focus


def check_sensor(page):
    page.click('.lab > summary')
    assert page.is_disabled('#btnSynthetic')
    page.click('#btnBegin')
    page.select_option('#synthHz', '100')
    page.check('#syncPose')
    page.click('#btnSynthetic')
    page.wait_for_function("Number(document.querySelector('#stFrames').textContent) >= 120")
    page.click('#btnSynthetic')
    assert '模拟' in page.inner_text('#sourceBadge')
    assert page.is_disabled('#btnPush')
    assert '100' in page.inner_text('#vTime')
    assert 'NaN' not in page.inner_text('#values')
    page.click('#btnEnd')
    count = int(page.inner_text('#stFrames'))
    assert page.is_disabled('#btnSynthetic')
    with page.expect_download() as download:
        page.click('#btnExport')
    payload = json.loads(download.value.path().read_text(encoding='utf8'))
    assert len(payload['records']) == count
    assert payload['usedSynthetic'] and not payload['usedManual']
    page.click('#btnReset')
    assert all(v == '0' for v in page.locator('#stats strong').all_inner_texts())
    assert not page.is_checked('#syncPose')
    assert page.inner_text('#vTime') == '—'
    assert page.is_disabled('#btnExport')
    page.click('#btnBegin')
    page.click('.m2box > summary')
    page.fill('#m2text', 'M2 invalid\nnot_a_frame')
    page.click('#btnPush')
    assert page.inner_text('#stFrames') == '0'
    assert int(page.inner_text('#stBad')) == 2
    assert page.is_disabled('#btnExport')
    assert page.is_enabled('#btnSynthetic')
    page.click('#btnReset')
    assert page.input_value('#m2text') == ''
    assert all(v == '0' for v in page.locator('#stats strong').all_inner_texts())
    assert page.is_enabled('#btnBegin')
    return count


def run(browser, url, width, height):
    page = browser.new_page(viewport=dict(width=width, height=height),
                            is_mobile=width < 600, has_touch=width < 600)
    page.set_default_timeout(15000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda msg: errors.append(msg.text) if msg.type == 'error' else None)
    try:
        assert page.goto(url).ok
        wait_loaded(page)
        check_layout(page)
        check_links(page)
        elapsed = check_demo(page)
        check_controls(page)
        count = check_sensor(page)
        check_layout(page)
        assert not errors, errors
        print(f'{width}x{height} OK, first repetition {elapsed:.2f}s, {count} simulated frames')
    except Exception:
        print(width, height, errors, page.inner_text('body')[-780:])
        raise
    finally:
        page.close()


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome', args=['--enable-unsafe-swiftshader'])
        run(browser, sys.argv[1] if len(sys.argv) > 1 else URL, 1440, 900)
        browser.close()

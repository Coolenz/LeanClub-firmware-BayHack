"""Optional local end-to-end check for a populated motion replay library."""
from playwright.sync_api import sync_playwright


def check(browser):
    page = browser.new_page(viewport={'width': 1440, 'height': 900})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.set_default_timeout(7000)
    page.goto('http://127.0.0.1:8767/#analysis')
    page.wait_for_selector('#analysisFrame')
    page.frame_locator('#analysisFrame').locator('#moves button').first.wait_for()
    replay = page.frames[1]

    def wait_video():
        replay.wait_for_function("""() => {
          const video = document.querySelector('video');
          return video.readyState >= 2 && !video.seeking && video.currentTime > 0;
        }""")

    wait_video()
    ids = replay.locator('#pick option').evaluate_all('list=>list.map(x=>x.value)')
    for clip in ids:
        replay.select_option('#pick', value=clip)
        wait_video()
        replay.click('#old')
        assert 'T0' in replay.inner_text('#method')
        replay.click('#newer')
        if replay.is_visible('#jumpMask'):
            replay.click('#jumpMask')
            wait_video()
            replay.wait_for_function("document.querySelector('#phase').textContent.includes('视觉已复核')")
            replay.uncheck('#outline')
            replay.check('#outline')
        if replay.is_enabled('#single'):
            assert replay.locator('#repSelect option').count() > 0
            assert replay.inner_text('#line')
        replay.click('#next')
        wait_video()
    replay.select_option('#pick', value=ids[0])
    wait_video()
    if replay.is_enabled('#single'):
        replay.click('#single')
        replay.wait_for_function("!document.querySelector('video').paused")
        replay.wait_for_function("document.querySelector('video').paused", timeout=15000)
        assert replay.inner_text('#phase')
    replay.click('#play')
    page.click('#analysisTab')
    page.wait_for_selector('main')
    assert replay.evaluate("document.querySelector('video').paused")
    page.click('#analysisTab')
    page.wait_for_timeout(300)
    assert replay.evaluate('document.documentElement.scrollWidth <= innerWidth')
    assert not errors, errors
    print('Loaded',len(ids),'videos, checked both views, frame stepping and single playback')
    page.close()


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel='chrome')
        check(browser)
        browser.close()

"""
End-to-end tests for Deepdots, run in a real (headless) browser.

    pip install playwright && python -m playwright install --with-deps chromium
    python tests/e2e.py

Supabase is replaced by tests/mock_supabase.js, so no real data is touched.
Exits with a non-zero code if any check fails.
"""
import asyncio, functools, http.server, json, os, socketserver, sys, threading, time
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))
WWW = os.path.join(ROOT, '..', 'www')
MOCK = open(os.path.join(ROOT, 'mock_supabase.js')).read()
CFG = "window.FOCUS_CONFIG={SUPABASE_URL:'https://example.supabase.co',SUPABASE_ANON_KEY:'test'};"
failures = []

def check(cond, label):
    print(('PASS ' if cond else 'FAIL ') + label)
    if not cond:
        failures.append(label)

def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass
    handler = functools.partial(Quiet, directory=WWW)
    httpd = socketserver.TCPServer(('127.0.0.1', 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f'http://127.0.0.1:{httpd.server_address[1]}'

async def new_page(browser, theme='dark'):
    ctx = await browser.new_context(viewport={'width': 400, 'height': 860}, color_scheme=theme,
                                    service_workers='block', accept_downloads=True)
    page = await ctx.new_page()
    page.errors = []
    page.on('pageerror', lambda e: page.errors.append(str(e)))
    await page.route('https://cdn.jsdelivr.net/**', lambda r: r.fulfill(body=MOCK, content_type='application/javascript'))
    await page.route('**/config.js', lambda r: r.fulfill(body=CFG, content_type='application/javascript'))
    return page

async def db(page):
    return await page.evaluate("JSON.parse(localStorage.getItem('__mockdb') || '{}')")

async def set_db(page, data):
    await page.evaluate(f"localStorage.setItem('__mockdb', JSON.stringify({json.dumps(data)}))")

async def fast_forward(page, ms_left):
    """Move the running timer's end time so it ends in ms_left, then reload."""
    await page.evaluate(f"""(() => {{ const t = JSON.parse(localStorage.getItem('ft.timer.v1'));
        t.endAt = Date.now() + {ms_left}; localStorage.setItem('ft.timer.v1', JSON.stringify(t)); }})()""")
    await page.reload()

async def main():
    base = serve()
    async with async_playwright() as p:
        b = await p.chromium.launch()

        # ---------- Landing ----------
        lp = await new_page(b, 'light')
        await lp.goto(base + '/')
        check('anything' in (await lp.text_content('.eyebrow')).lower(), 'landing intro is general')
        check(await lp.evaluate("document.documentElement.dataset.theme") == 'light', 'landing follows system light theme')

        # ---------- Signed-in flow ----------
        pg = await new_page(b)
        await pg.goto(base + '/app.html')
        await set_db(pg, {'sessions': [], 'tasks': [], 'profiles': []})
        await pg.evaluate("localStorage.setItem('__mocksigned','1')")
        await pg.reload(); await asyncio.sleep(0.8)
        check(await pg.evaluate("document.querySelector('.tabbar button.active').dataset.tab") == 'tasks', 'opens on Tasks')

        for name, hours in [('Exam prep', '50'), ('Guitar', '')]:
            await pg.click('#newTaskBtn'); await pg.fill('#taskName', name); await pg.fill('#targetHours', hours)
            await pg.click('#taskSave'); await asyncio.sleep(0.3)
        d = await db(pg)
        hues = [t['hue'] for t in d['tasks']]
        check(len(d['tasks']) == 2 and d['tasks'][0]['target_minutes'] == 3000, 'tasks saved with hour target')
        check(abs(hues[0] - hues[1]) % 360 > 60, 'tasks get clearly different colours')

        await pg.locator('.task-card', has_text='Exam prep').click(); await asyncio.sleep(0.3)
        check(await pg.text_content('#tvName') == 'Exam prep', 'tapping a task opens its timer page')

        # Stop & save -> partial dot
        await pg.click('[data-min="20"]'); await pg.click('#startBtn')
        d = await db(pg)
        check(len(d.get('active_timers', [])) == 1, 'running timer is saved to the cloud')
        await fast_forward(pg, 10 * 60000 - 2000); await asyncio.sleep(0.8)
        await pg.click('#stopBtn'); await asyncio.sleep(0.4)
        d = await db(pg)
        s = [x for x in d['sessions'] if x['task'] == 'Exam prep']
        check(len(s) == 1 and s[0]['minutes'] == 10 and s[0]['planned_minutes'] == 20, 'stop & save keeps 10 of 20 minutes')
        check(len(d.get('active_timers', [])) == 0, 'stopped timer is removed from the cloud')
        check(await pg.text_content('#alarmTitle') == 'Session saved', 'saved sheet shown')
        await pg.click('#alarmDone')
        bg = await pg.evaluate("document.querySelector('#tvTodayDots .bubble').style.background")
        check('50%' in bg, 'partial dot is half filled')

        # Full session -> alarm sheet with a message, then one-click restart
        await pg.click('[data-min="10"]'); await pg.click('#startBtn')
        await fast_forward(pg, 300); await asyncio.sleep(1.2)
        check(await pg.is_visible('#alarmSheet') and await pg.text_content('#alarmTitle') == "Time's up!", "time's up sheet shown")
        check(len(await pg.text_content('#alarmMotivation')) > 10, 'motivational message shown')
        await pg.click('#alarmRestart'); await asyncio.sleep(0.3)
        check('Pause' in await pg.text_content('#startBtn'), 'restart starts the timer again in one click')
        await pg.click('#resetBtn'); await pg.click('#resetBtn'); await asyncio.sleep(0.2)
        check(await pg.evaluate("localStorage.getItem('ft.timer.v1')") in (None, 'null'), 'discard (two taps) clears the timer')

        # ---------- Running timer on two devices ----------
        await pg.click('[data-min="25"]'); await pg.click('#startBtn'); await asyncio.sleep(0.3)
        phone = await new_page(b)
        await phone.goto(base + '/app.html')
        await set_db(phone, await db(pg)); await phone.evaluate("localStorage.setItem('__mocksigned','1')")
        await phone.reload(); await asyncio.sleep(1.0)
        check(await phone.evaluate("document.querySelector('.tabbar button.active').dataset.tab") == 'timer'
              and 'Pause' in await phone.text_content('#startBtn'), 'second device shows the running timer')
        await phone.click('#stopBtn'); await asyncio.sleep(0.3)  # under a minute: nothing saved, timer cleared
        await phone.click('[data-min="10"]'); await phone.click('#startBtn')
        await fast_forward(phone, 300); await asyncio.sleep(1.2)
        await phone.click('#alarmDone')
        await set_db(pg, await db(phone))
        await pg.evaluate("document.dispatchEvent(new Event('visibilitychange'))"); await asyncio.sleep(0.2)
        await pg.reload(); await asyncio.sleep(1.0)
        d = await db(pg)
        check(len(d.get('active_timers', [])) == 0 and await pg.evaluate("localStorage.getItem('ft.timer.v1')") in (None, 'null'),
              'timer finished on phone is cleared on laptop')
        ids = [x['client_id'] for x in d['sessions']]
        check(len(ids) == len(set(ids)), 'no duplicate dots across devices')

        # ---------- Theme ----------
        await pg.click('.top-actions .theme-toggle'); await pg.reload(); await asyncio.sleep(0.6)
        check(await pg.evaluate("document.documentElement.dataset.theme") == 'light', 'theme choice is remembered')

        # ---------- Export ----------
        await pg.click('#accountBtn')
        async with pg.expect_download() as dl:
            await pg.click('#exportJson')
        data = json.loads(open(await (await dl.value).path()).read())
        check(data['app'] == 'Deepdots' and len(data['sessions']) >= 3, 'JSON export has the sessions')
        async with pg.expect_download() as dl:
            await pg.click('#exportCsv')
        csv = open(await (await dl.value).path(), encoding='utf-8-sig').read().splitlines()
        check(csv[0] == 'date,time,task,minutes,planned_minutes,stopped_early' and len(csv) >= 4, 'CSV export has a header and rows')
        await pg.click('#acctClose')

        # ---------- Error reporting ----------
        await pg.evaluate("setTimeout(() => { throw new Error('test boom') }, 0)"); await asyncio.sleep(0.5)
        d = await db(pg)
        check(any('test boom' in e['message'] for e in d.get('client_errors', [])), 'JS errors are reported')

        # ---------- Delete task ----------
        await pg.locator('.task-card', has_text='Guitar').locator('.icon-btn').click()
        await pg.click('#taskDelete'); await pg.click('#taskDelete'); await asyncio.sleep(0.3)
        d = await db(pg)
        check([t['name'] for t in d['tasks']] == ['Exam prep'], 'task deleted after two taps')

        # ---------- Delete account ----------
        await pg.click('#accountBtn'); await pg.click('#deleteAccountBtn'); await pg.click('#deleteAccountBtn'); await asyncio.sleep(0.5)
        check(await pg.is_visible('#authView') and await pg.evaluate("localStorage.getItem('__accountDeleted')") == '1',
              'delete account wipes data and signs out')

        # ---------- Guest ----------
        gp = await new_page(b)
        await gp.goto(base + '/app.html?guest=1'); await asyncio.sleep(0.6)
        await gp.click('#emptyNewTask'); await gp.fill('#taskName', 'Reading'); await gp.click('#taskSave'); await asyncio.sleep(0.2)
        await gp.click('#accountBtn')
        check(await gp.is_visible('#acctSignIn'), 'guest account sheet offers sign-in')
        await gp.click('#deleteAccountBtn'); await gp.click('#deleteAccountBtn'); await asyncio.sleep(0.3)
        check(await gp.evaluate("localStorage.getItem('ft.tasks.v1')") is None, 'guest can erase local data')

        for page, label in [(lp, 'landing'), (pg, 'laptop'), (phone, 'phone'), (gp, 'guest')]:
            errs = [e for e in page.errors if 'test boom' not in e]
            check(not errs, f'no page errors ({label}) {errs[:2]}')
        await b.close()

    print(f"\n{'ALL PASSED' if not failures else f'{len(failures)} FAILED'}")
    sys.exit(1 if failures else 0)

asyncio.run(main())

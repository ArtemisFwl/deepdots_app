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

# A stand-in for Capacitor inside the Android app: records every plugin call.
NATIVE_STUB = """
(() => {
  window.__native = [];
  const listeners = {};
  window.__fire = (plugin, ev, data) => (listeners[plugin + ':' + ev] || []).forEach((f) => f(data));
  const plugin = (name, impl = {}) => new Proxy(impl, {
    get(target, method) {
      if (method === 'addListener') return (ev, fn) => { (listeners[name + ':' + ev] ||= []).push(fn); return Promise.resolve({ remove() {} }); };
      return async (arg) => {
        window.__native.push([name + '.' + String(method), arg ? JSON.parse(JSON.stringify(arg, (k, v) => (v instanceof Date ? v.getTime() : v))) : null]);
        return target[method] ? target[method](arg) : {};
      };
    },
  });
  let display = 'prompt';
  window.Capacitor = {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    Plugins: {
      App: plugin('App'), Browser: plugin('Browser'), Share: plugin('Share'), SystemBars: plugin('SystemBars'),
      Filesystem: plugin('Filesystem', { writeFile: () => ({ uri: 'file:///cache/export.csv' }) }),
      LocalNotifications: plugin('LocalNotifications', {
        checkPermissions: () => ({ display }),
        requestPermissions: () => { display = 'granted'; return { display }; },
        checkExactNotificationSetting: () => ({ exact_alarm: 'granted' }),
      }),
    },
  };
})();
"""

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
    await page.route('**/vendor/supabase.js', lambda r: r.fulfill(body=MOCK, content_type='application/javascript'))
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

        # ---------- Notes ----------
        await pg.click('.tabbar button[data-tab=timer]'); await asyncio.sleep(0.2)
        check(await pg.is_visible('#addTimerNote') and 'next session' in await pg.text_content('#sessionNotesLabel'), 'note box shows before the timer starts')
        await pg.click('#addTimerNote')
        check(await pg.text_content('#noteTaskTag') == 'Exam prep' and not await pg.is_checked('#notePrivate'), 'note is tagged with the selected task')
        await pg.fill('#noteBody', 'Chapter 4: integration by parts'); await pg.click('#noteForm button[type=submit]'); await asyncio.sleep(0.3)
        check('integration by parts' in await pg.text_content('#sessionNoteList'), 'note written before starting is listed')
        await pg.click('[data-min="20"]'); await pg.click('#startBtn'); await asyncio.sleep(0.4)
        check(await pg.is_visible('#addTimerNote') and 'this session' in await pg.text_content('#sessionNotesLabel'), 'Add note button shows while the timer runs')
        d = await db(pg)
        tid = await pg.evaluate("JSON.parse(localStorage.getItem('ft.timer.v1')).id")
        check(len(d.get('notes', [])) == 1 and d['notes'][0]['session_id'] == tid and d['notes'][0]['task_name'] == 'Exam prep', 'note written before starting joins that session')
        check('integration by parts' in await pg.text_content('#sessionNoteList'), 'note listed under the running timer')
        await pg.screenshot(path='/tmp/timer_notes.png', full_page=True)
        await fast_forward(pg, 10 * 60000 - 2000); await asyncio.sleep(0.8)
        await pg.click('#stopBtn'); await asyncio.sleep(0.4); await pg.click('#alarmDone')
        d = await db(pg)
        check(any(x['client_id'] == tid for x in d['sessions']), 'the dot gets the same id as the timer (note stays attached)')
        check(await pg.locator('#tvStats .mini-stat').count() == 3 and 'This week' not in await pg.text_content('#tvStats'), 'task stats show Today, All time and Dots only')
        check(await pg.locator('#tvHistory .bubble').count() >= 1 and 'Total dots' in await pg.text_content('#timerTab'), 'Total dots box lists the dots')
        sizes = await pg.evaluate("[...document.querySelectorAll('#tvTodayDots .bubble, #tvHistory .bubble')].map(b => b.offsetWidth)")
        check(len(set(round(x) for x in sizes)) == 1, f'all dots are the same size {set(round(x) for x in sizes)}')
        check(not await pg.locator('#todayBubbles').count(), 'Today card removed from the Tasks page')
        dot = pg.locator('#tvTodayDots .bubble.has-notes')
        check(await dot.count() == 1, 'dot with notes shows a note marker')
        await dot.first.click(); await asyncio.sleep(0.2)
        check('integration by parts' in await pg.text_content('#sheetNoteList'), 'tapping the dot shows its notes')
        await pg.screenshot(path='/tmp/dot_notes.png')
        await pg.click('#sheetAddNote'); await pg.fill('#noteBody', 'Felt sleepy, need a break'); await pg.check('#notePrivate')
        await pg.click('#noteForm button[type=submit]'); await asyncio.sleep(0.3)
        d = await db(pg)
        priv = [n for n in d['notes'] if n['private']]
        check(len(d['notes']) == 2 and len(priv) == 1 and priv[0]['session_id'] == tid, 'note added later to a dot (private)')
        await pg.click('.tabbar button[data-tab=notes]'); await asyncio.sleep(0.3)
        check(await pg.locator('#notesList .note').count() == 2, 'Notes tab shows all notes')
        check(await pg.locator('#notesList .note .tag', has_text='Exam prep').count() == 2 and await pg.locator('#notesList .lock').count() == 1, 'notes are tagged with task and private lock')
        await pg.click('#newNoteBtn'); await pg.select_option('#noteTaskSelect', label='Guitar')
        await pg.fill('#noteBody', 'Learned the G chord'); await pg.click('#noteForm button[type=submit]'); await asyncio.sleep(0.3)
        check(await pg.locator('#noteFilters .chip').count() == 3, 'task filter chips appear')
        await pg.screenshot(path='/tmp/notes_tab.png', full_page=True)
        await pg.locator('#noteFilters .chip', has_text='Guitar').click()
        check(await pg.locator('#notesList .note').count() == 1, 'filter by task works')
        await pg.locator('#noteFilters .chip', has_text='All').click()
        await pg.fill('#noteSearch', 'sleepy'); await asyncio.sleep(0.1)
        check(await pg.locator('#notesList .note').count() == 1, 'search works')
        await pg.fill('#noteSearch', ''); await pg.dispatch_event('#noteSearch', 'input')
        await pg.locator('#notesList .note', has_text='integration').click()
        await pg.fill('#noteBody', 'Chapter 4: integration by parts, 10 questions'); await pg.click('#noteForm button[type=submit]'); await asyncio.sleep(0.3)
        d = await db(pg)
        check(any(n['body'].endswith('10 questions') for n in d['notes']) and len(d['notes']) == 3, 'editing a note updates it')
        await pg.locator('#notesList .note', has_text='sleepy').click()
        await pg.click('#noteDelete'); await pg.click('#noteDelete'); await asyncio.sleep(0.3)
        d = await db(pg)
        check(len(d['notes']) == 2 and not any('sleepy' in n['body'] for n in d['notes']), 'deleting a note (two taps)')
        await pg.click('.tabbar button[data-tab=friends]'); await asyncio.sleep(0.3)
        check(not await pg.is_checked('#shareNotesToggle'), 'notes are not shared by default')
        await pg.click('#shareNotesToggle'); await asyncio.sleep(0.3)
        d = await db(pg)
        check(any(c['name'] == 'set_share_notes' and c['args'] == {'share': True} for c in d.get('rpc_calls', [])), 'share-notes switch saves the choice')
        await pg.click('.tabbar button[data-tab=tasks]'); await asyncio.sleep(0.2)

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
        check(csv[0] == 'date,time,task,minutes,planned_minutes,stopped_early,notes' and len(csv) >= 4, 'CSV export has a header and rows')
        check(len(data['notes']) == 2 and any('integration' in r for r in csv), 'exports include notes')
        await pg.click('#acctClose')

        # ---------- Error reporting ----------
        await pg.evaluate("setTimeout(() => { throw new Error('test boom') }, 0)"); await asyncio.sleep(0.5)
        d = await db(pg)
        check(any('test boom' in e['message'] for e in d.get('client_errors', [])), 'JS errors are reported')

        # ---------- Friends ----------
        today = time.strftime('%Y-%m-%d')
        now_iso = lambda mins_ago: time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() - mins_ago * 60))
        end_iso = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(time.time() + 12 * 60))
        d = await db(pg)
        d['mock_shares'] = [
            {'id': 'in1', 'role': 'viewer', 'status': 'pending', 'requestedBy': 'owner', 'mine': False, 'email': 'asha@gmail.com', 'name': 'Asha', 'avatar': None},
            {'id': 'in2', 'role': 'owner', 'status': 'pending', 'requestedBy': 'viewer', 'mine': False, 'email': 'chetan@gmail.com', 'name': 'Chetan', 'avatar': None},
            {'id': 'acc1', 'role': 'viewer', 'status': 'accepted', 'requestedBy': 'owner', 'mine': False, 'email': 'bilal@gmail.com', 'name': 'Bilal', 'avatar': None},
        ]
        d['mock_friends'] = [{
            'shareId': 'acc1', 'email': 'bilal@gmail.com', 'name': 'Bilal', 'avatar': None, 'timezone': 'Asia/Kolkata', 'todayDate': today,
            'today': [{'task': 'Physics', 'hue': 210, 'minutes': 25, 'planned': 25, 'at': now_iso(90)},
                      {'task': 'Guitar', 'hue': 340, 'minutes': 10, 'planned': 20, 'at': now_iso(30)}],
            'days': [{'date': today, 'minutes': 35}],
            'timer': {'status': 'running', 'task': 'Physics', 'hue': 210, 'endAt': end_iso, 'remainingMs': None, 'durationMs': 1500000},
            'sharesNotes': True, 'notes': [{'task': 'Physics', 'hue': 210, 'body': 'Revised optics formulas', 'at': now_iso(60)}],
        }]
        await set_db(pg, d)
        await pg.reload(); await asyncio.sleep(1.0)
        check(await pg.text_content('#friendsBadge') == '2', 'Friends tab shows 2 pending requests')
        await pg.click('.tabbar button[data-tab=friends]'); await asyncio.sleep(0.6)
        reqs = await pg.locator('#requestsList .request').all_text_contents()
        check(any('Asha' in r and 'share their progress' in r for r in reqs) and any('Chetan' in r and 'see your progress' in r for r in reqs), 'incoming invite and request are listed')
        card = await pg.text_content('#friendsList .friend-card')
        check('Bilal' in card and 'Focusing on Physics' in card and 'min left' in card, "friend card shows live 'focusing' status")
        check('35 min' in card and 'Physics' in card and 'Guitar' in card, "friend card shows today's total and time per task")
        check(await pg.locator('#friendsList .friend-card .week-bars .wb').count() == 7, 'friend card shows last 7 days')
        check('Revised optics formulas' in card, "friend card shows the friend's shared notes")
        await pg.screenshot(path='/tmp/friends.png', full_page=True)
        await pg.locator('#requestsList .request', has_text='Asha').get_by_text('Accept').click(); await asyncio.sleep(0.4)
        d = await db(pg)
        check(next(x for x in d['mock_shares'] if x['id'] == 'in1')['status'] == 'accepted', 'accepting an invite calls respond_share')
        await pg.locator('#friendsList .friend-card', has_text='Bilal').get_by_text('Share mine back').click(); await asyncio.sleep(0.4)
        check('You share with each other' in await pg.text_content('#friendsList .friend-card'), 'share back is one tap')
        await pg.fill('#friendEmail', 'Dev@Gmail.com'); await pg.click('#friendForm [data-action=ask]'); await asyncio.sleep(0.4)
        d = await db(pg)
        check(any(c['name'] == 'ask_to_see' and c['args']['friend_email'] == 'dev@gmail.com' for c in d['rpc_calls']), 'ask to see sends a request (email lower-cased)')
        check('waiting for them to approve' in await pg.text_content('#requestsList'), 'sent request is shown as waiting')
        await pg.fill('#friendEmail', 'not-an-email'); await pg.click('#friendForm [data-action=share]')
        check(await pg.is_visible('#friendError'), 'invalid email shows an error')
        await pg.locator('#viewersList .request', has_text='Bilal').get_by_text('Remove').click()
        await pg.locator('#viewersList .request', has_text='Bilal').get_by_text('Sure?').click(); await asyncio.sleep(0.4)
        check('Bilal' not in (await pg.text_content('#viewersList')), 'removing a viewer works (two taps)')
        await pg.click('.tabbar button[data-tab=tasks]'); await asyncio.sleep(0.2)

        # ---------- Delete task ----------
        await pg.locator('.task-card', has_text='Guitar').locator('.icon-btn').click()
        await pg.click('#taskDelete'); await pg.click('#taskDelete'); await asyncio.sleep(0.3)
        d = await db(pg)
        check([t['name'] for t in d['tasks']] == ['Exam prep'], 'task deleted after two taps')
        check(not any(n['task_name'] == 'Guitar' for n in d['notes']), "deleting a task deletes its notes")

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
        await gp.click('#acctClose') if await gp.is_visible('#acctClose') else None
        await gp.click('.tabbar button[data-tab=friends]'); await asyncio.sleep(0.2)
        check(await gp.is_visible('#friendsSignIn'), 'guests are asked to sign in to use Friends')

        # ---------- Android app (simulated: fake Capacitor plugins) ----------
        ap = await new_page(b)
        await ap.add_init_script(NATIVE_STUB)
        await ap.goto(base + '/')
        await asyncio.sleep(0.5)
        check(ap.url.endswith('/app.html'), 'Android app skips the landing page')
        await ap.click('#googleBtn'); await asyncio.sleep(0.3)
        calls = await ap.evaluate('window.__native')
        check(any(c[0] == 'Browser.open' for c in calls) and await ap.evaluate("localStorage.getItem('__oauthRedirect')") == 'app.deepdots://login-callback',
              'Android sign-in opens the browser with the app return link')
        await ap.evaluate("window.__fire('App', 'appUrlOpen', {url: 'app.deepdots://login-callback?code=good-code'})"); await asyncio.sleep(1.0)
        check(await ap.is_visible('#appView'), 'returning from Google signs in to the app')
        await ap.click('#emptyNewTask'); await ap.fill('#taskName', 'Coding'); await ap.click('#taskSave'); await asyncio.sleep(0.2)
        await ap.locator('.task-card', has_text='Coding').click(); await ap.click('[data-min="25"]'); await ap.click('#startBtn'); await asyncio.sleep(0.5)
        calls = await ap.evaluate('window.__native')
        sched = [c for c in calls if c[0] == 'LocalNotifications.schedule']
        check(any(c[0] == 'LocalNotifications.requestPermissions' for c in calls), 'Android asks for notification permission')
        from datetime import datetime
        at = datetime.fromisoformat(sched[-1][1]['notifications'][0]['schedule']['at'].replace('Z', '+00:00')).timestamp() if sched else 0
        check(abs(at - (time.time() + 1500)) < 5, 'Android schedules the alarm notification for the end time')
        check(sched and sched[-1][1]['notifications'][0]['channelId'] == 'deepdots-alarm', 'alarm uses the high-priority alarm channel')
        await ap.click('#startBtn'); await asyncio.sleep(0.4)  # pause
        calls = await ap.evaluate('window.__native')
        check(calls[-1][0] == 'LocalNotifications.cancel', 'pausing cancels the scheduled alarm')
        await ap.evaluate("window.__fire('App', 'backButton', {})"); await asyncio.sleep(0.2)
        check(await ap.evaluate("document.querySelector('.tabbar button.active').dataset.tab") == 'tasks', 'Android back button goes back to Tasks')
        await ap.click('#accountBtn'); await ap.click('#exportCsv'); await asyncio.sleep(0.3)
        calls = await ap.evaluate('window.__native')
        check(any(c[0] == 'Share.share' for c in calls), 'export uses the Android share sheet')

        for page, label in [(lp, 'landing'), (pg, 'laptop'), (phone, 'phone'), (gp, 'guest'), (ap, 'android')]:
            errs = [e for e in page.errors if 'test boom' not in e]
            check(not errs, f'no page errors ({label}) {errs[:2]}')
        await b.close()

    print(f"\n{'ALL PASSED' if not failures else f'{len(failures)} FAILED'}")
    sys.exit(1 if failures else 0)

asyncio.run(main())

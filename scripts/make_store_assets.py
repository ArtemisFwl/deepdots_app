"""Makes the Google Play store graphics into store/ (run: python3 scripts/make_store_assets.py).

- store/icon-512.png            Play app icon (512x512, square; Play rounds the corners)
- store/feature-graphic.png     1024x500 banner
- store/screenshots/NN-*.png    1080x1920 phone screenshots with a caption, from the real app with demo data
"""
import asyncio, base64, functools, http.server, json, os, random, socketserver, threading, time
from playwright.async_api import async_playwright

ROOT = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.join(ROOT, '..')
WWW = os.path.join(REPO, 'www')
OUT = os.path.join(REPO, 'store')
MOCK = open(os.path.join(REPO, 'tests', 'mock_supabase.js')).read()
CFG = "window.FOCUS_CONFIG={SUPABASE_URL:'https://example.supabase.co',SUPABASE_ANON_KEY:'test'};"
ICON_SVG = open(os.path.join(WWW, 'icons', 'icon.svg')).read()

def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    httpd = socketserver.TCPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=WWW))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return f'http://127.0.0.1:{httpd.server_address[1]}'

def iso(ts): return time.strftime('%Y-%m-%dT%H:%M:%S.000Z', time.gmtime(ts))

def demo_db():
    """Ten days of believable study data, in the server's row format."""
    random.seed(7)
    now = time.time()
    tasks = [('t1', 'Exam prep', 215, 3000), ('t2', 'Python course', 150, 1200), ('t3', 'Guitar', 340, 0), ('t4', 'Reading', 35, 600)]
    trows = [{'client_id': i, 'name': n, 'hue': h, 'target_minutes': m or None, 'archived': False,
              'created_at': iso(now - 30 * 86400), 'updated_at': iso(now - 30 * 86400)} for i, n, h, m in tasks]
    # IST day boundaries so "today" matches the screenshot clock
    ist = 5.5 * 3600
    today0 = (now + ist) // 86400 * 86400 - ist
    srows, n = [], 0
    for day in range(9, -1, -1):
        start = today0 - day * 86400 + 7 * 3600
        plan = [('t1', 'Exam prep', 25)] * random.randint(2, 4) + [('t2', 'Python course', 45)] * random.randint(0, 2) \
            + [('t3', 'Guitar', 20)] * random.randint(0, 1) + [('t4', 'Reading', 15)] * random.randint(0, 2)
        if day == 0:
            plan = [('t1', 'Exam prep', 25), ('t1', 'Exam prep', 25), ('t2', 'Python course', 45), ('t3', 'Guitar', 20), ('t1', 'Exam prep', 25)]
        t = start
        for tid, name, mins in plan:
            t += mins * 60 + random.randint(5, 40) * 60
            if t > now - 1800: break
            got = mins if random.random() > 0.15 else max(5, mins // 2)
            n += 1
            srows.append({'client_id': f's{n}', 'task': name, 'task_id': tid, 'minutes': got, 'planned_minutes': mins, 'completed_at': iso(t)})
    today_s = [s for s in srows if s['completed_at'] >= iso(today0)]
    notes = [
        (today_s[0], 'Exam prep', 't1', 'Chapter 4: integration by parts. Solved 12 of 15 questions.'),
        (today_s[1], 'Exam prep', 't1', 'Revise substitution method tomorrow, keep mixing in old questions.'),
        (today_s[2], 'Python course', 't2', 'Finished the decorators lesson. Wrote a @timer decorator for practice.'),
        (today_s[3], 'Guitar', 't3', 'G to C chord change is getting smooth. 80 bpm now.'),
    ]
    nrows = [{'client_id': f'n{i}', 'session_id': s['client_id'], 'task_id': tid, 'task_name': tn, 'body': body, 'private': i == 3,
              'created_at': s['completed_at'], 'updated_at': s['completed_at']} for i, (s, tn, tid, body) in enumerate(notes)]
    week = [{'date': time.strftime('%Y-%m-%d', time.gmtime(today0 + ist - d * 86400)), 'minutes': m}
            for d, m in zip(range(6, -1, -1), [95, 140, 60, 175, 120, 85, 110])]
    friends = [{
        'shareId': 'f1', 'email': 'riya@gmail.com', 'name': 'Riya Sharma', 'avatar': None, 'timezone': 'Asia/Kolkata', 'todayDate': week[-1]['date'],
        'today': [{'task': 'Biology', 'hue': 120, 'minutes': 25, 'planned': 25, 'at': iso(now - 3 * 3600)},
                  {'task': 'Biology', 'hue': 120, 'minutes': 25, 'planned': 25, 'at': iso(now - 2.4 * 3600)},
                  {'task': 'Chemistry', 'hue': 275, 'minutes': 45, 'planned': 45, 'at': iso(now - 1.2 * 3600)},
                  {'task': 'Biology', 'hue': 120, 'minutes': 15, 'planned': 25, 'at': iso(now - 0.4 * 3600)}],
        'days': week,
        'timer': {'status': 'running', 'task': 'Chemistry', 'hue': 275, 'endAt': iso(now + 18 * 60), 'remainingMs': None, 'durationMs': 1500000},
        'sharesNotes': True, 'notes': [{'task': 'Chemistry', 'hue': 275, 'body': 'Organic reactions done. Next: practice paper 3.', 'at': iso(now - 1.2 * 3600)}],
    }]
    shares = [{'id': 'f1', 'role': 'viewer', 'status': 'accepted', 'requestedBy': 'owner', 'mine': False, 'email': 'riya@gmail.com', 'name': 'Riya Sharma', 'avatar': None},
              {'id': 'f1b', 'role': 'owner', 'status': 'accepted', 'requestedBy': 'owner', 'mine': True, 'email': 'riya@gmail.com', 'name': 'Riya Sharma', 'avatar': None}]
    return {'tasks': trows, 'sessions': srows, 'notes': nrows, 'profiles': [{'id': 'u1', 'plan': 'free', 'share_notes': True}],
            'mock_friends': friends, 'mock_shares': shares}

FRAME = """<!DOCTYPE html><html><head><style>
  html,body{{margin:0;width:1080px;height:1920px;overflow:hidden;font-family:Inter,'Segoe UI',Roboto,Arial,sans-serif}}
  body{{background:{bg};display:flex;flex-direction:column;align-items:center}}
  h1{{margin:120px 80px 0;font-size:76px;line-height:1.12;text-align:center;color:{fg};font-weight:800;letter-spacing:-1px}}
  p{{margin:26px 90px 0;font-size:40px;line-height:1.35;text-align:center;color:{muted}}}
  .phone{{margin-top:70px;width:780px;height:1440px;border-radius:64px;overflow:hidden;
    box-shadow:0 40px 90px rgba(0,0,0,.35),0 0 0 14px {bezel}}}
  .phone img{{width:100%;display:block}}
</style></head><body><h1>{title}</h1><p>{sub}</p><div class="phone"><img src="data:image/png;base64,{img}"></div></body></html>"""

FEATURE = """<!DOCTYPE html><html><head><style>
  html,body{margin:0;width:1024px;height:500px;overflow:hidden;font-family:Inter,'Segoe UI',Roboto,Arial,sans-serif}
  body{background:radial-gradient(circle at 78% 40%,#1d2a4a 0,#0f1420 62%);color:#e8ecf6;position:relative}
  .icon{position:absolute;left:84px;top:110px;width:280px;height:280px}
  .t{position:absolute;left:420px;top:150px}
  h1{margin:0;font-size:92px;font-weight:800;letter-spacing:-2px}
  p{margin:14px 0 0;font-size:34px;color:#a9b4cc;line-height:1.3}
  .d{position:absolute;border-radius:50%}
</style></head><body>
  <div class="icon">ICON</div>
  <div class="t"><h1>Deepdots</h1><p>Focus in sessions.<br>Watch your hours grow.</p></div>
  <div class="d" style="right:60px;top:40px;width:34px;height:34px;background:#ff8fa3"></div>
  <div class="d" style="right:118px;top:54px;width:22px;height:22px;background:#7ee0b5"></div>
  <div class="d" style="right:40px;bottom:46px;width:26px;height:26px;background:#ffd27a"></div>
  <div class="d" style="right:84px;bottom:40px;width:44px;height:44px;background:#6ea8ff;opacity:.85"></div>
</body></html>"""

SHOTS = [
    # (file, theme, title, subtitle)
    ('01-tasks', 'dark', 'Track every goal', 'Set hour targets for each task and watch the progress bar fill up'),
    ('02-timer', 'dark', 'Focus, then collect a dot', 'A calm timer with an alarm. Every session you finish becomes a dot'),
    ('03-notes', 'light', 'Notes for every session', 'Write what you did while the timer runs, or tap any dot later'),
    ('04-stats', 'light', 'See your week at a glance', 'Daily totals, streaks and time per task'),
    ('05-friends', 'dark', 'Stay motivated with friends', 'Share progress with friends you choose. Notes stay private unless you say so'),
]

async def main():
    os.makedirs(os.path.join(OUT, 'screenshots'), exist_ok=True)
    base = serve()
    async with async_playwright() as p:
        b = await p.chromium.launch()

        # Icon: full square (Play applies its own rounded mask)
        pg = await b.new_page(viewport={'width': 512, 'height': 512})
        square = ICON_SVG.replace('rx="112" ', '')
        await pg.set_content(f'<html><body style="margin:0">{square.replace("<svg ", "<svg width=512 height=512 ")}</body></html>')
        await pg.screenshot(path=os.path.join(OUT, 'icon-512.png'), omit_background=False)

        # Feature graphic
        pg = await b.new_page(viewport={'width': 1024, 'height': 500})
        await pg.set_content(FEATURE.replace('ICON', ICON_SVG.replace('<rect width="512" height="512" rx="112" fill="#0f1420"/>', '').replace('<svg ', '<svg width=280 height=280 ')))
        await pg.screenshot(path=os.path.join(OUT, 'feature-graphic.png'))

        # App screenshots
        data = demo_db()
        for name, theme, title, sub in SHOTS:
            ctx = await b.new_context(viewport={'width': 360, 'height': 665}, device_scale_factor=3, color_scheme=theme,
                                      service_workers='block', timezone_id='Asia/Kolkata', locale='en-IN')
            page = await ctx.new_page()
            await page.route('**/vendor/supabase.js', lambda r: r.fulfill(body=MOCK, content_type='application/javascript'))
            await page.route('**/config.js', lambda r: r.fulfill(body=CFG, content_type='application/javascript'))
            await page.goto(base + '/app.html')
            await page.evaluate(f"localStorage.setItem('__mockdb', {json.dumps(json.dumps(data))}); localStorage.setItem('__mocksigned','1'); localStorage.setItem('dd.theme', '{theme}')")
            await page.reload(); await asyncio.sleep(1.2)
            if name == '02-timer':
                await page.locator('.task-card', has_text='Exam prep').click(); await asyncio.sleep(0.3)
                await page.click('[data-min="25"]'); await page.click('#startBtn'); await asyncio.sleep(0.3)
                await page.evaluate("""(() => { const t = JSON.parse(localStorage.getItem('ft.timer.v1'));
                    t.endAt = Date.now() + 14 * 60000 + 32000; t.startedAt = t.endAt - t.durationMs;
                    localStorage.setItem('ft.timer.v1', JSON.stringify(t)); })()""")
                await page.reload(); await asyncio.sleep(1.0)
                await page.evaluate("window.scrollTo(0, 0)")
            elif name == '03-notes':
                await page.click('.tabbar button[data-tab=notes]'); await asyncio.sleep(0.5)
            elif name == '04-stats':
                await page.click('.tabbar button[data-tab=stats]'); await asyncio.sleep(0.6)
            elif name == '05-friends':
                await page.click('.tabbar button[data-tab=friends]'); await asyncio.sleep(0.8)
                await page.evaluate("document.querySelector('#friendsRefresh').parentElement.scrollIntoView({block: 'start'}); window.scrollBy(0, -10)")
                await asyncio.sleep(0.3)
            await page.evaluate("document.querySelectorAll('.toast').forEach(t => t.remove())")
            raw = await page.screenshot()
            await ctx.close()
            dark = theme == 'dark'
            fp = await b.new_page(viewport={'width': 1080, 'height': 1920})
            await fp.set_content(FRAME.format(
                bg='linear-gradient(180deg,#16213a,#0b0f19)' if dark else 'linear-gradient(180deg,#eef3ff,#dfe8fb)',
                fg='#f2f5fb' if dark else '#141a2a', muted='#a9b4cc' if dark else '#4a5672',
                bezel='#2a3550' if dark else '#ffffff', title=title, sub=sub, img=base64.b64encode(raw).decode()))
            await fp.screenshot(path=os.path.join(OUT, 'screenshots', f'{name}.png'))
            await fp.close()
            print('made', name)
        await b.close()

asyncio.run(main())

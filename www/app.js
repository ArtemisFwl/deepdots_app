/*
 * Focus Bubbles: a study/work timer where every finished session becomes a bubble.
 *
 * Two modes:
 *   - cloud: signed in with Google through Supabase. Sessions are saved in the
 *            database and synced across devices. A local cache plus a "pending"
 *            queue keep it working offline; changes upload when back online.
 *   - guest: no account. Sessions stay in this browser's localStorage.
 *            When a guest signs in, their local sessions are imported into the account.
 *
 * The running timer itself is kept per device (localStorage). It stores the END
 * time, so it stays accurate if the tab sleeps or the page reloads.
 */
(() => {
  'use strict';

  // ---------- Config / Supabase ----------
  const CFG = window.FOCUS_CONFIG || {};
  const CLOUD_READY = !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && window.supabase);
  const sb = CLOUD_READY
    ? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
      })
    : null;

  // ---------- Storage ----------
  const KEY_GUEST = 'ft.sessions.v1';
  const KEY_TIMER = 'ft.timer.v1';
  const KEY_PREFS = 'ft.prefs.v1';
  const KEY_MODE = 'ft.mode';
  const cacheKey = (uid) => `ft.cache.${uid}`;
  const pendingKey = (uid) => `ft.pending.${uid}`;

  const load = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  };
  const save = (key, value) => {
    try {
      if (value === null || value === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch { /* storage unavailable: app still works for this visit */ }
  };

  // ---------- State ----------
  let mode = null;            // 'guest' | 'cloud'
  let user = null;            // Supabase user when in cloud mode
  let sessions = [];          // [{ id, task, minutes, completedAt }]
  let pending = { inserts: [], deletes: [] };
  let prefs = load(KEY_PREFS, { task: 'Study', minutes: 20 });
  let timer = load(KEY_TIMER, null);
  let statsRange = 7;
  let activeTab = 'timer';

  // ---------- Elements ----------
  const $ = (id) => document.getElementById(id);
  const el = {};
  [
    'loadingView', 'authView', 'appView', 'tabbar', 'googleBtn', 'guestBtn', 'authError',
    'todayLabel', 'accountBtn', 'guestBanner', 'bannerSignIn', 'syncNote',
    'timerTab', 'statsTab', 'taskInput', 'taskChips', 'durationChips', 'customMin',
    'ringFg', 'timeText', 'ringTask', 'startBtn', 'resetBtn',
    'todayBubbles', 'todayEmpty', 'todayTotal', 'todayBreakdown', 'history', 'historyEmpty', 'weekTotal',
    'rangeSeg', 'stTotal', 'stAvg', 'stStreak', 'stBest', 'stBubbles', 'dayChart', 'chartTip', 'taskStats', 'taskStatsEmpty',
    'sheet', 'sheetDot', 'sheetTitle', 'sheetMeta', 'sheetDelete', 'sheetClose',
    'accountSheet', 'acctAvatar', 'acctName', 'acctEmail', 'acctPlan', 'signOutBtn', 'acctClose',
    'toast',
  ].forEach((id) => { el[id] = $(id); });

  const RADIUS = 96;
  const CIRC = 2 * Math.PI * RADIUS;
  el.ringFg.style.strokeDasharray = CIRC;

  // ---------- Helpers ----------
  function hueFor(task) {
    let h = 0;
    for (const c of task.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h % 360;
  }
  const colorFor = (task) => `hsl(${hueFor(task)} 70% 62%)`;

  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function startOfDay(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d; }
  function fmtMin(m) {
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60), r = m % 60;
    return r ? `${h}h ${r}m` : `${h}h`;
  }
  function fmtAxis(m) {
    if (m === 0) return '0';
    if (m < 60) return `${m}m`;
    return m % 60 === 0 ? `${m / 60}h` : `${(m / 60).toFixed(1)}h`;
  }
  function fmtClock(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const mm = String(m).padStart(2, '0'), ss = String(sec).padStart(2, '0');
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const fmtDay = (ts) => new Date(ts).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  const fmtShortDate = (ts) => new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' });
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  const currentTask = () => el.taskInput.value.trim() || 'Focus';

  function remainingMs() {
    if (!timer) return prefs.minutes * 60000;
    if (timer.status === 'running') return timer.endAt - Date.now();
    return timer.remainingMs;
  }

  let toastTimeout = null;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(toastTimeout);
    toastTimeout = setTimeout(() => el.toast.classList.add('hidden'), 3000);
  }

  function setSync(msg) {
    el.syncNote.textContent = msg;
    el.syncNote.classList.toggle('hidden', !msg);
  }

  // ---------- Views ----------
  function showView(name) {
    el.loadingView.classList.toggle('hidden', name !== 'loading');
    el.authView.classList.toggle('hidden', name !== 'auth');
    el.appView.classList.toggle('hidden', name !== 'app');
    el.tabbar.classList.toggle('hidden', name !== 'app');
  }

  function showAuth(errorMsg) {
    mode = null;
    user = null;
    el.authError.textContent = errorMsg || '';
    el.authError.classList.toggle('hidden', !errorMsg);
    showView('auth');
  }

  function renderAccount() {
    const btn = el.accountBtn;
    btn.innerHTML = '';
    btn.classList.remove('text');
    if (mode === 'cloud' && user) {
      const meta = user.user_metadata || {};
      const name = meta.full_name || meta.name || user.email || 'You';
      if (meta.avatar_url) {
        const img = document.createElement('img');
        img.src = meta.avatar_url;
        img.alt = '';
        img.referrerPolicy = 'no-referrer';
        btn.appendChild(img);
      } else {
        btn.textContent = name.charAt(0).toUpperCase();
      }
      btn.classList.remove('hidden');
      el.guestBanner.classList.add('hidden');
    } else {
      btn.textContent = 'Sign in';
      btn.classList.add('text');
      btn.classList.toggle('hidden', !CLOUD_READY);
      el.guestBanner.classList.toggle('hidden', !CLOUD_READY);
    }
  }

  // ---------- Modes ----------
  function enterGuest() {
    mode = 'guest';
    user = null;
    sessions = load(KEY_GUEST, []);
    pending = { inserts: [], deletes: [] };
    save(KEY_MODE, 'guest');
    setSync('');
    showView('app');
    renderAccount();
    renderAll();
    resumeTimer();
  }

  async function enterCloud(u) {
    if (user && user.id === u.id && mode === 'cloud') return;
    mode = 'cloud';
    user = u;
    save(KEY_MODE, null);
    sessions = load(cacheKey(u.id), []);
    pending = load(pendingKey(u.id), { inserts: [], deletes: [] });

    // Bring any guest sessions from this device into the account.
    const guest = load(KEY_GUEST, []);
    let imported = 0;
    if (guest.length) {
      const have = new Set(sessions.map((s) => s.id));
      for (const s of guest) {
        if (!have.has(s.id)) { sessions.push(s); pending.inserts.push(s); imported++; }
      }
      sessions.sort((a, b) => a.completedAt - b.completedAt);
      save(KEY_GUEST, null);
    }
    persist();

    showView('app');
    renderAccount();
    renderAll();
    resumeTimer();
    if (imported) toast(`Moved ${imported} ${imported === 1 ? 'session' : 'sessions'} from this device into your account`);

    await sync();
    loadPlan();
  }

  async function signInWithGoogle() {
    if (!sb) return;
    el.googleBtn.disabled = true;
    const { error } = await sb.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin + window.location.pathname },
    });
    if (error) {
      el.googleBtn.disabled = false;
      showAuth(`Sign-in failed: ${error.message}`);
    }
  }

  async function signOut() {
    closeSheets();
    if (user) save(cacheKey(user.id), null); // keep the pending queue so nothing unsynced is lost
    try { await sb.auth.signOut(); } catch { /* offline: local session is still cleared */ }
    sessions = [];
    showAuth();
  }

  async function loadPlan() {
    if (mode !== 'cloud') return;
    try {
      const { data } = await sb.from('profiles').select('plan').eq('id', user.id).maybeSingle();
      el.acctPlan.textContent = data && data.plan === 'pro' ? 'Pro plan' : 'Free plan';
    } catch { /* ignore */ }
  }

  // ---------- Data layer ----------
  function persist() {
    if (mode === 'guest') {
      save(KEY_GUEST, sessions);
    } else if (mode === 'cloud' && user) {
      save(cacheKey(user.id), sessions);
      save(pendingKey(user.id), pending);
    }
  }

  function addSession(s) {
    sessions.push(s);
    if (mode === 'cloud') pending.inserts.push(s);
    persist();
    renderAll(s.id);
    if (mode === 'cloud') flush();
  }

  function removeSession(id) {
    sessions = sessions.filter((s) => s.id !== id);
    if (mode === 'cloud') {
      const wasPending = pending.inserts.some((s) => s.id === id);
      if (wasPending) pending.inserts = pending.inserts.filter((s) => s.id !== id);
      else pending.deletes.push(id);
    }
    persist();
    renderAll();
    if (mode === 'cloud') flush();
  }

  // Upload pending changes. If a flush is already running, it runs once more
  // afterwards so changes made in the meantime are not left behind.
  let flushing = null;
  let flushAgain = false;
  async function flush() {
    if (mode !== 'cloud') return true;
    if (flushing) { flushAgain = true; return flushing; }
    flushing = (async () => {
      let ok = true;
      do {
        flushAgain = false;
        ok = await flushOnce();
      } while (ok && flushAgain);
      flushing = null;
      return ok;
    })();
    return flushing;
  }

  async function flushOnce() {
    try {
      if (pending.inserts.length) {
        const batch = pending.inserts.slice();
        const rows = batch.map((s) => ({
          client_id: s.id,
          task: s.task.slice(0, 40),
          minutes: Math.max(1, Math.min(240, s.minutes)),
          completed_at: new Date(s.completedAt).toISOString(),
        }));
        const { error } = await sb.from('sessions').upsert(rows, { onConflict: 'user_id,client_id', ignoreDuplicates: true });
        if (error) throw error;
        const done = new Set(batch.map((s) => s.id));
        pending.inserts = pending.inserts.filter((s) => !done.has(s.id));
      }
      if (pending.deletes.length) {
        const batch = pending.deletes.slice();
        const { error } = await sb.from('sessions').delete().in('client_id', batch);
        if (error) throw error;
        pending.deletes = pending.deletes.filter((id) => !batch.includes(id));
      }
      persist();
      setSync('');
      return true;
    } catch (e) {
      console.warn('Sync failed', e);
      setSync('Offline: changes are saved and will sync when you reconnect.');
      return false;
    }
  }

  async function pull() {
    if (mode !== 'cloud') return;
    const since = startOfDay(Date.now());
    since.setDate(since.getDate() - 120); // enough for stats (90 days) + history
    const all = [];
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await sb.from('sessions')
        .select('id, client_id, task, minutes, completed_at')
        .gte('completed_at', since.toISOString())
        .order('completed_at', { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw error;
      all.push(...data);
      if (data.length < PAGE) break;
    }
    const server = all.map((r) => ({
      id: r.client_id || r.id,
      task: r.task,
      minutes: r.minutes,
      completedAt: Date.parse(r.completed_at),
    }));
    const serverIds = new Set(server.map((s) => s.id));
    const deleted = new Set(pending.deletes);
    sessions = [
      ...server.filter((s) => !deleted.has(s.id)),
      ...pending.inserts.filter((s) => !serverIds.has(s.id)),
    ].sort((a, b) => a.completedAt - b.completedAt);
    persist();
    renderAll();
  }

  let lastSync = 0;
  async function sync() {
    if (mode !== 'cloud') return;
    lastSync = Date.now();
    const ok = await flush();
    if (!ok) return;
    try { await pull(); setSync(''); } catch (e) {
      console.warn('Pull failed', e);
      setSync('Offline: showing data saved on this device.');
    }
  }

  // ---------- Sound / vibration / notification ----------
  let audioCtx = null;
  function unlockAudio() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch { audioCtx = null; }
  }
  function chime() {
    if (!audioCtx) return;
    [660, 880, 1100].forEach((freq, i) => {
      const t = audioCtx.currentTime + i * 0.18;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      osc.connect(gain).connect(audioCtx.destination);
      osc.start(t);
      osc.stop(t + 0.55);
    });
  }
  function askNotifyPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }
  function notify(session) {
    try {
      if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
        new Notification('Session complete 🎉', { body: `${session.minutes} min of ${session.task}`, icon: 'icons/icon-192.png' });
      }
    } catch { /* some webviews don't support it */ }
  }

  // ---------- Timer ----------
  let loopId = null;
  function startLoop() { if (!loopId) loopId = setInterval(onTick, 250); }
  function stopLoop() { clearInterval(loopId); loopId = null; }

  function onTick() {
    if (timer && timer.status === 'running' && remainingMs() <= 0) {
      completeSession();
      return;
    }
    renderTimer();
    if (!timer || timer.status !== 'running') stopLoop();
  }

  function startOrPause() {
    unlockAudio();
    if (!timer) {
      const task = currentTask();
      prefs.task = task;
      save(KEY_PREFS, prefs);
      const durationMs = prefs.minutes * 60000;
      timer = { status: 'running', task, durationMs, endAt: Date.now() + durationMs };
      askNotifyPermission();
    } else if (timer.status === 'running') {
      timer = { status: 'paused', task: timer.task, durationMs: timer.durationMs, remainingMs: timer.endAt - Date.now() };
    } else {
      timer = { status: 'running', task: timer.task, durationMs: timer.durationMs, endAt: Date.now() + timer.remainingMs };
    }
    save(KEY_TIMER, timer);
    renderTimer();
    if (timer.status === 'running') startLoop();
  }

  function resetTimer() {
    timer = null;
    save(KEY_TIMER, null);
    stopLoop();
    renderTimer();
  }

  // A timer that finished while the app was closed becomes a bubble now.
  function resumeTimer() {
    if (!timer || timer.status !== 'running') return;
    if (remainingMs() <= 0) completeSession();
    else startLoop();
  }

  function completeSession() {
    const session = {
      id: newId(),
      task: timer.task,
      minutes: Math.round(timer.durationMs / 60000),
      completedAt: Math.min(Date.now(), timer.endAt), // real end time even if the app was closed
    };
    timer = null;
    save(KEY_TIMER, null);
    stopLoop();

    chime();
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    notify(session);
    toast(`Nice! +${session.minutes} min of ${session.task} 🫧`);
    addSession(session);
  }

  // ---------- Render: timer tab ----------
  function renderTimer() {
    const total = timer ? timer.durationMs : prefs.minutes * 60000;
    const rem = Math.max(0, remainingMs());
    const task = timer ? timer.task : currentTask();

    el.timeText.textContent = fmtClock(rem);
    el.ringFg.style.strokeDashoffset = CIRC * (1 - (total ? rem / total : 1));
    el.ringFg.style.stroke = colorFor(task);

    if (!timer) {
      el.ringTask.textContent = 'Ready';
      el.startBtn.textContent = 'Start';
    } else if (timer.status === 'running') {
      el.ringTask.textContent = task;
      el.startBtn.textContent = 'Pause';
    } else {
      el.ringTask.textContent = `Paused · ${task}`;
      el.startBtn.textContent = 'Resume';
    }

    const locked = !!timer;
    el.taskInput.disabled = locked;
    el.customMin.disabled = locked;
    el.timerTab.querySelectorAll('.chip').forEach((b) => { b.disabled = locked; });

    document.title = timer && timer.status === 'running' ? `${fmtClock(rem)} · ${task}` : 'Focus Bubbles';
  }

  function renderDurationChips() {
    let matched = false;
    el.durationChips.querySelectorAll('.chip').forEach((b) => {
      const on = Number(b.dataset.min) === prefs.minutes;
      b.classList.toggle('active', on);
      if (on) matched = true;
    });
    el.customMin.classList.toggle('active', !matched);
    if (!matched) el.customMin.value = prefs.minutes;
  }

  function renderTaskChips() {
    const seen = new Set();
    const list = [];
    for (let i = sessions.length - 1; i >= 0 && list.length < 6; i--) {
      const t = sessions[i].task;
      if (!seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); list.push(t); }
    }
    for (const t of ['Study', 'Work', 'Reading']) {
      if (list.length >= 6) break;
      if (!seen.has(t.toLowerCase())) { seen.add(t.toLowerCase()); list.push(t); }
    }
    el.taskChips.innerHTML = '';
    const current = currentTask().toLowerCase();
    for (const t of list) {
      const b = document.createElement('button');
      b.className = 'chip' + (t.toLowerCase() === current ? ' active' : '');
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = colorFor(t);
      b.append(dot, document.createTextNode(t));
      b.disabled = !!timer;
      b.addEventListener('click', () => {
        el.taskInput.value = t;
        prefs.task = t;
        save(KEY_PREFS, prefs);
        renderTaskChips();
        renderTimer();
      });
      el.taskChips.appendChild(b);
    }
  }

  function makeBubble(s, { small = false, pop = false } = {}) {
    const b = document.createElement('button');
    const size = small
      ? Math.max(26, Math.min(56, 22 + s.minutes * 0.6))
      : Math.max(40, Math.min(96, 30 + s.minutes * 1.1));
    b.className = 'bubble' + (small ? ' small' : '') + (pop ? ' pop' : '');
    b.style.width = b.style.height = `${size}px`;
    b.style.background = colorFor(s.task);
    b.textContent = s.minutes;
    b.title = `${s.task} · ${s.minutes} min · ${fmtTime(s.completedAt)}`;
    b.setAttribute('aria-label', b.title);
    b.addEventListener('click', () => openSheet(s));
    return b;
  }

  function breakdownRow(task, min, max, pct) {
    const row = document.createElement('div');
    row.className = 'brow';
    row.innerHTML = '<span class="name"><span class="dot"></span><span class="nm"></span></span><span class="bar"><span></span></span><span class="val"></span>' + (pct !== undefined ? '<span class="pct"></span>' : '');
    row.querySelector('.dot').style.background = colorFor(task);
    row.querySelector('.nm').textContent = task;
    const fill = row.querySelector('.bar span');
    fill.style.width = `${Math.max(2, (min / max) * 100)}%`;
    fill.style.background = colorFor(task);
    row.querySelector('.val').textContent = fmtMin(min);
    if (pct !== undefined) row.querySelector('.pct').textContent = `${pct}%`;
    return row;
  }

  function renderToday(newSessionId) {
    const todayK = dayKey(Date.now());
    const today = sessions.filter((s) => dayKey(s.completedAt) === todayK);
    const totalMin = today.reduce((a, s) => a + s.minutes, 0);

    el.todayBubbles.innerHTML = '';
    today.forEach((s) => el.todayBubbles.appendChild(makeBubble(s, { pop: s.id === newSessionId })));
    el.todayEmpty.classList.toggle('hidden', today.length > 0);
    el.todayTotal.textContent = `${fmtMin(totalMin)}${today.length ? ` · ${today.length} ${today.length === 1 ? 'bubble' : 'bubbles'}` : ''}`;

    const byTask = new Map();
    for (const s of today) byTask.set(s.task, (byTask.get(s.task) || 0) + s.minutes);
    const rows = [...byTask.entries()].sort((a, b) => b[1] - a[1]);
    el.todayBreakdown.innerHTML = '';
    if (rows.length > 1) rows.forEach(([task, min]) => el.todayBreakdown.appendChild(breakdownRow(task, min, rows[0][1])));
  }

  function renderHistory() {
    const todayK = dayKey(Date.now());
    const groups = new Map();
    for (const s of sessions) {
      const k = dayKey(s.completedAt);
      if (k === todayK) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    }
    const days = [...groups.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 14);

    el.history.innerHTML = '';
    for (const [, list] of days) {
      const total = list.reduce((a, s) => a + s.minutes, 0);
      const day = document.createElement('div');
      day.className = 'day';
      const head = document.createElement('div');
      head.className = 'day-head';
      head.innerHTML = '<span class="d"></span><span class="t"></span>';
      head.querySelector('.d').textContent = fmtDay(list[0].completedAt);
      head.querySelector('.t').textContent = fmtMin(total);
      const wrap = document.createElement('div');
      wrap.className = 'bubbles';
      list.forEach((s) => wrap.appendChild(makeBubble(s, { small: true })));
      day.append(head, wrap);
      el.history.appendChild(day);
    }
    el.historyEmpty.classList.toggle('hidden', days.length > 0);

    const weekAgo = startOfDay(Date.now());
    weekAgo.setDate(weekAgo.getDate() - 6);
    const weekMin = sessions.filter((s) => s.completedAt >= weekAgo.getTime()).reduce((a, s) => a + s.minutes, 0);
    el.weekTotal.textContent = weekMin ? `7 days: ${fmtMin(weekMin)}` : '';
  }

  // ---------- Render: stats tab ----------
  function dailyTotals(range) {
    const byDay = new Map();
    for (const s of sessions) {
      const k = dayKey(s.completedAt);
      const v = byDay.get(k) || { minutes: 0, count: 0 };
      v.minutes += s.minutes;
      v.count += 1;
      byDay.set(k, v);
    }
    const days = [];
    const today = startOfDay(Date.now());
    for (let i = range - 1; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      const v = byDay.get(dayKey(d)) || { minutes: 0, count: 0 };
      days.push({ date: d.getTime(), minutes: v.minutes, count: v.count });
    }
    return { days, byDay };
  }

  function currentStreak(byDay) {
    const d = startOfDay(Date.now());
    if (!byDay.has(dayKey(d))) d.setDate(d.getDate() - 1); // today not done yet: streak still alive
    let n = 0;
    while (byDay.has(dayKey(d))) { n++; d.setDate(d.getDate() - 1); }
    return n;
  }

  function niceScale(max) {
    const steps = [5, 10, 15, 30, 60, 90, 120, 180, 240, 300, 360, 480, 600];
    if (max <= 0) return { top: 60, step: 15 };
    const step = steps.find((s) => max / s <= 4) || Math.ceil(max / 4 / 60) * 60;
    return { top: Math.ceil(max / step) * step, step };
  }

  function renderStats() {
    const range = statsRange;
    const { days, byDay } = dailyTotals(range);
    const total = days.reduce((a, d) => a + d.minutes, 0);
    const count = days.reduce((a, d) => a + d.count, 0);
    const best = days.reduce((b, d) => (d.minutes > (b ? b.minutes : 0) ? d : b), null);
    const streak = currentStreak(byDay);

    el.stTotal.textContent = fmtMin(total);
    el.stAvg.textContent = fmtMin(Math.round(total / range));
    el.stStreak.innerHTML = `${streak} <small>${streak === 1 ? 'day' : 'days'}</small>`;
    if (best) {
      el.stBest.innerHTML = '';
      el.stBest.append(document.createTextNode(fmtMin(best.minutes) + ' '));
      const sm = document.createElement('small');
      sm.textContent = fmtShortDate(best.date);
      el.stBest.appendChild(sm);
    } else {
      el.stBest.textContent = '–';
    }
    el.stBubbles.textContent = `${count} ${count === 1 ? 'bubble' : 'bubbles'}`;

    drawDayChart(days);

    // By task
    const start = days[0].date;
    const byTask = new Map();
    for (const s of sessions) {
      if (s.completedAt < start) continue;
      byTask.set(s.task, (byTask.get(s.task) || 0) + s.minutes);
    }
    const rows = [...byTask.entries()].sort((a, b) => b[1] - a[1]);
    el.taskStats.innerHTML = '';
    rows.forEach(([task, min]) => el.taskStats.appendChild(breakdownRow(task, min, rows[0][1], Math.round((min / total) * 100))));
    el.taskStatsEmpty.classList.toggle('hidden', rows.length > 0);
  }

  function drawDayChart(days) {
    const W = 600, H = 260, padL = 58, padR = 6, padT = 12, padB = 38;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const max = Math.max(...days.map((d) => d.minutes));
    const { top, step } = niceScale(max);
    const band = plotW / days.length;
    const barW = Math.max(3, Math.min(40, band * 0.62));
    const y = (v) => padT + plotH - (v / top) * plotH;
    const NS = 'http://www.w3.org/2000/svg';
    const mk = (tag, attrs) => {
      const n = document.createElementNS(NS, tag);
      for (const k in attrs) n.setAttribute(k, attrs[k]);
      return n;
    };

    const svg = mk('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Focus minutes per day' });

    // Grid + y labels
    for (let v = 0; v <= top; v += step) {
      svg.appendChild(mk('line', { class: 'grid', x1: padL, x2: W - padR, y1: y(v), y2: y(v) }));
      const t = mk('text', { class: 'axis-label', x: padL - 10, y: y(v) + 7, 'text-anchor': 'end' });
      t.textContent = fmtAxis(v);
      svg.appendChild(t);
    }

    // X labels: every day for 7, sparser for longer ranges (always includes today)
    const every = days.length <= 7 ? 1 : days.length <= 30 ? 5 : 15;
    days.forEach((d, i) => {
      const cx = padL + band * i + band / 2;
      if ((days.length - 1 - i) % every === 0) {
        const t = mk('text', { class: 'axis-label', x: cx, y: H - 8, 'text-anchor': 'middle' });
        t.textContent = days.length <= 7
          ? new Date(d.date).toLocaleDateString([], { weekday: 'short' })
          : fmtShortDate(d.date);
        svg.appendChild(t);
      }

      const g = mk('g', { class: 'col' });
      const hit = mk('rect', { class: 'hit', x: padL + band * i, y: padT, width: band, height: plotH });
      g.appendChild(hit);
      if (d.minutes > 0) {
        const x = cx - barW / 2, yt = y(d.minutes), h = padT + plotH - yt;
        const r = Math.min(4, h, barW / 2);
        g.appendChild(mk('path', {
          class: 'bar',
          d: `M${x},${yt + h} V${yt + r} Q${x},${yt} ${x + r},${yt} H${x + barW - r} Q${x + barW},${yt} ${x + barW},${yt + r} V${yt + h} Z`,
        }));
      }
      const show = () => {
        svg.querySelectorAll('.col.hover').forEach((n) => n.classList.remove('hover'));
        g.classList.add('hover');
        const box = svg.getBoundingClientRect();
        const scale = box.width / W;
        el.chartTip.innerHTML = '';
        el.chartTip.append(document.createTextNode(d.minutes ? fmtMin(d.minutes) : 'No sessions'));
        const sub = document.createElement('span');
        sub.textContent = `${fmtDay(d.date)}${d.count ? ` · ${d.count} ${d.count === 1 ? 'bubble' : 'bubbles'}` : ''}`;
        el.chartTip.appendChild(sub);
        el.chartTip.classList.remove('hidden');
        // keep the tooltip inside the screen
        const half = el.chartTip.offsetWidth / 2;
        const left = Math.min(window.innerWidth - half - 8, Math.max(half + 8, box.left + cx * scale));
        el.chartTip.style.left = `${left}px`;
        el.chartTip.style.top = `${box.top + y(d.minutes) * scale - 8}px`;
      };
      g.addEventListener('pointerenter', show);
      g.addEventListener('pointerdown', show);
      g.addEventListener('pointerleave', () => { g.classList.remove('hover'); el.chartTip.classList.add('hidden'); });
      svg.appendChild(g);
    });

    el.dayChart.innerHTML = '';
    el.dayChart.appendChild(svg);
  }

  function renderAll(newSessionId) {
    el.todayLabel.textContent = new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
    renderTimer();
    renderDurationChips();
    renderTaskChips();
    renderToday(newSessionId);
    renderHistory();
    if (activeTab === 'stats') renderStats();
  }

  // ---------- Sheets ----------
  let sheetSession = null;
  function openSheet(s) {
    sheetSession = s;
    el.sheetDot.style.background = colorFor(s.task);
    el.sheetTitle.textContent = `${s.task} · ${fmtMin(s.minutes)}`;
    el.sheetMeta.textContent = `Completed ${fmtDay(s.completedAt)} at ${fmtTime(s.completedAt)}`;
    el.sheet.classList.remove('hidden');
  }
  function openAccount() {
    const meta = user.user_metadata || {};
    const name = meta.full_name || meta.name || 'Your account';
    el.acctAvatar.innerHTML = '';
    if (meta.avatar_url) {
      const img = document.createElement('img');
      img.src = meta.avatar_url;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      el.acctAvatar.appendChild(img);
    } else {
      el.acctAvatar.textContent = name.charAt(0).toUpperCase();
    }
    el.acctName.textContent = name;
    el.acctEmail.textContent = user.email || '';
    el.accountSheet.classList.remove('hidden');
  }
  function closeSheets() {
    sheetSession = null;
    el.sheet.classList.add('hidden');
    el.accountSheet.classList.add('hidden');
  }

  // ---------- Events ----------
  el.googleBtn.addEventListener('click', signInWithGoogle);
  el.guestBtn.addEventListener('click', enterGuest);
  el.bannerSignIn.addEventListener('click', signInWithGoogle);
  el.accountBtn.addEventListener('click', () => (mode === 'cloud' ? openAccount() : signInWithGoogle()));
  el.signOutBtn.addEventListener('click', signOut);
  el.acctClose.addEventListener('click', closeSheets);
  el.sheetClose.addEventListener('click', closeSheets);
  [el.sheet, el.accountSheet].forEach((bg) => bg.addEventListener('click', (e) => { if (e.target === bg) closeSheets(); }));
  el.sheetDelete.addEventListener('click', () => {
    if (!sheetSession) return;
    const id = sheetSession.id;
    closeSheets();
    removeSession(id);
    toast('Bubble deleted');
  });

  el.startBtn.addEventListener('click', startOrPause);
  el.resetBtn.addEventListener('click', resetTimer);

  el.durationChips.querySelectorAll('.chip').forEach((b) => {
    b.addEventListener('click', () => {
      prefs.minutes = Number(b.dataset.min);
      el.customMin.value = '';
      save(KEY_PREFS, prefs);
      renderDurationChips();
      renderTimer();
    });
  });
  el.customMin.addEventListener('input', () => {
    const v = Math.round(Number(el.customMin.value));
    if (!v || v < 1) return;
    prefs.minutes = Math.min(240, v);
    save(KEY_PREFS, prefs);
    renderDurationChips();
    renderTimer();
  });
  el.taskInput.addEventListener('input', () => { renderTaskChips(); renderTimer(); });
  el.taskInput.addEventListener('change', () => { prefs.task = currentTask(); save(KEY_PREFS, prefs); });

  el.tabbar.querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => {
      activeTab = b.dataset.tab;
      el.tabbar.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      el.timerTab.classList.toggle('hidden', activeTab !== 'timer');
      el.statsTab.classList.toggle('hidden', activeTab !== 'stats');
      el.chartTip.classList.add('hidden');
      if (activeTab === 'stats') renderStats();
      window.scrollTo(0, 0);
    });
  });
  el.rangeSeg.querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => {
      statsRange = Number(b.dataset.range);
      el.rangeSeg.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      renderStats();
    });
  });
  window.addEventListener('scroll', () => el.chartTip.classList.add('hidden'), { passive: true });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    onTick();
    if (mode === 'cloud' && Date.now() - lastSync > 30000) sync();
    else if (mode) renderAll(); // e.g. the day changed while the app was in the background
  });
  window.addEventListener('online', () => { if (mode === 'cloud') sync(); });

  document.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && mode && document.activeElement.tagName !== 'INPUT' && document.activeElement.tagName !== 'BUTTON') {
      e.preventDefault();
      startOrPause();
    }
  });

  // ---------- Boot ----------
  async function boot() {
    el.taskInput.value = prefs.task || '';

    if (!CLOUD_READY) {
      enterGuest();
    } else {
      sb.auth.onAuthStateChange((event, session) => {
        if (session && session.user && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION')) {
          setTimeout(() => enterCloud(session.user), 0); // don't call Supabase inside the callback
        } else if (event === 'SIGNED_OUT' && mode === 'cloud') {
          sessions = [];
          showAuth();
        }
      });
      let session = null;
      try {
        ({ data: { session } } = await sb.auth.getSession());
      } catch { /* offline: fall through */ }
      const params = new URLSearchParams(window.location.search + window.location.hash.replace('#', '&'));
      if (params.get('error_description')) {
        history.replaceState(null, '', window.location.pathname);
        showAuth(`Sign-in failed: ${params.get('error_description')}`);
      } else if (session) {
        await enterCloud(session.user);
      } else if (load(KEY_MODE, null) === 'guest') {
        enterGuest();
      } else {
        showAuth();
      }
    }

  }

  boot();

  // Offline support when served over http(s). (Skipped for file:// and inside Capacitor.)
  if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !window.Capacitor) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();

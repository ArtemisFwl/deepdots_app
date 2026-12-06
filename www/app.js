/*
 * Deepdots: a study/work timer where every finished session becomes a dot.
 *
 * Concepts
 *   task    - something you work on ("Python", "Deep Learning"), with an optional
 *             target: N hours per day, per week, or in total.
 *   session - one finished timer run on a task (= one dot).
 *
 * Modes
 *   cloud - signed in with Google through Supabase; tasks and sessions sync across
 *           devices. A local cache plus a "pending" queue keep it working offline.
 *   guest - no account; everything stays in this browser's localStorage. When a
 *           guest signs in, their local tasks and sessions move into the account.
 *
 * The running timer is kept per device. It stores the END time, so it stays accurate
 * when the tab sleeps or reloads. The alarm is scheduled in advance with Web Audio
 * so it rings on time even if the browser slows down background timers.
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
  const KEY_GUEST_TASKS = 'ft.tasks.v1';
  const KEY_TIMER = 'ft.timer.v1';
  const KEY_PREFS = 'ft.prefs.v1';
  const KEY_MODE = 'ft.mode';
  const cacheKey = (uid) => `ft.cache.${uid}`;
  const taskCacheKey = (uid) => `ft.taskcache.${uid}`;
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

  const emptyPending = () => ({ inserts: [], deletes: [], taskUpserts: {} });

  // ---------- State ----------
  let mode = null;            // 'guest' | 'cloud'
  let user = null;
  let sessions = [];          // [{ id, task, taskId, minutes, completedAt }]
  let tasks = [];             // [{ id, name, hue, targetMinutes, targetPeriod, archived, createdAt, updatedAt }]
  let pending = emptyPending();
  let prefs = Object.assign({ taskId: null, minutes: 25 }, load(KEY_PREFS, {}));
  let timer = load(KEY_TIMER, null);
  let statsRange = 7;
  let activeTab = 'timer';

  // ---------- Elements ----------
  const $ = (id) => document.getElementById(id);
  const el = {};
  [
    'loadingView', 'authView', 'appView', 'tabbar', 'googleBtn', 'guestBtn', 'authError',
    'todayLabel', 'accountBtn', 'guestBanner', 'bannerSignIn', 'syncNote',
    'timerTab', 'tasksTab', 'statsTab', 'taskChips', 'taskCard', 'durationChips', 'customMin',
    'ringFg', 'timeText', 'ringTask', 'startBtn', 'resetBtn',
    'todayBubbles', 'todayEmpty', 'todayTotal', 'todayBreakdown', 'history', 'historyEmpty', 'weekTotal',
    'newTaskBtn', 'taskList', 'taskListEmpty', 'archivedBox', 'archivedSummary', 'archivedList',
    'rangeSeg', 'stTotal', 'stAvg', 'stStreak', 'stBest', 'stBubbles', 'dayChart', 'chartTip', 'taskStats', 'taskStatsEmpty',
    'taskSheet', 'taskForm', 'taskSheetTitle', 'taskName', 'targetOn', 'targetFields', 'targetHours', 'targetPeriod',
    'taskSheetSummary', 'taskFormError', 'taskCancel', 'taskArchive',
    'alarmSheet', 'alarmText', 'alarmProgress', 'alarmRestart', 'alarmDone',
    'sheet', 'sheetDot', 'sheetTitle', 'sheetMeta', 'sheetDelete', 'sheetClose',
    'accountSheet', 'acctAvatar', 'acctName', 'acctEmail', 'acctPlan', 'signOutBtn', 'acctClose',
    'toast',
  ].forEach((id) => { el[id] = $(id); });

  const RADIUS = 96;
  const CIRC = 2 * Math.PI * RADIUS;
  el.ringFg.style.strokeDasharray = CIRC;

  // ---------- Helpers ----------
  function hueFromName(name) {
    let h = 0;
    for (const c of name.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return h % 360;
  }
  const hsl = (hue) => `hsl(${hue} 70% 62%)`;

  function dayKey(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function startOfDay(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d; }
  function startOfWeek(ts) { // Monday
    const d = startOfDay(ts);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d;
  }
  function fmtMin(m) {
    m = Math.round(m);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60), r = m % 60;
    return r ? `${h}h ${r}m` : `${h}h`;
  }
  function fmtHoursShort(m) {
    const h = m / 60;
    return Number.isInteger(h) ? `${h}h` : `${+h.toFixed(2)}h`;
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
  const PERIOD_LABEL = { day: 'today', week: 'this week', total: 'in total' };
  const PERIOD_UNIT = { day: 'per day', week: 'per week', total: 'in total' };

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

  // ---------- Tasks ----------
  const taskById = (id) => tasks.find((t) => t.id === id) || null;
  const taskByName = (name) => {
    const n = name.trim().toLowerCase();
    return tasks.find((t) => t.name.toLowerCase() === n) || null;
  };
  const activeTasks = () => tasks.filter((t) => !t.archived).sort((a, b) => a.createdAt - b.createdAt);

  function taskOfSession(s) {
    return (s.taskId && taskById(s.taskId)) || taskByName(s.task || '') || null;
  }
  function colorOfSession(s) {
    const t = taskOfSession(s);
    return hsl(t ? t.hue : hueFromName(s.task || ''));
  }
  function nameOfSession(s) {
    const t = taskOfSession(s);
    return t ? t.name : s.task;
  }

  function makeTask(name, targetMinutes = null, targetPeriod = null) {
    const now = Date.now();
    return {
      id: newId(), name: name.trim().slice(0, 40), hue: hueFromName(name),
      targetMinutes, targetPeriod, archived: false, createdAt: now, updatedAt: now,
    };
  }

  function putTask(task) {
    task.updatedAt = Date.now();
    const i = tasks.findIndex((t) => t.id === task.id);
    if (i >= 0) tasks[i] = task; else tasks.push(task);
    if (mode === 'cloud') pending.taskUpserts[task.id] = task;
  }

  // Older sessions only have a task name: make sure each name has a task.
  function ensureTasksFromSessions() {
    let created = false;
    for (const s of sessions) {
      if (!taskOfSession(s) && s.task) {
        const t = makeTask(s.task);
        t.createdAt = s.completedAt;
        putTask(t);
        created = true;
      }
    }
    return created;
  }

  function minutesForTask(task, period) {
    let since = 0;
    if (period === 'day') since = startOfDay(Date.now()).getTime();
    else if (period === 'week') since = startOfWeek(Date.now()).getTime();
    let total = 0;
    for (const s of sessions) {
      if (s.completedAt >= since && taskOfSession(s) === task) total += s.minutes;
    }
    return total;
  }
  function countForTask(task) {
    return sessions.reduce((n, s) => n + (taskOfSession(s) === task ? 1 : 0), 0);
  }

  function progressOf(task) {
    if (!task || !task.targetMinutes || !task.targetPeriod) return null;
    const done = minutesForTask(task, task.targetPeriod);
    const pct = Math.min(100, Math.round((done / task.targetMinutes) * 100));
    return { done, target: task.targetMinutes, pct, reached: done >= task.targetMinutes, period: task.targetPeriod };
  }

  // A progress block: "3h 20m of 10h this week" + bar
  function progressBlock(task, { compact = false } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'progress-block' + (compact ? ' compact' : '');
    const p = progressOf(task);
    if (!p) return null;
    const label = document.createElement('div');
    label.className = 'progress-label';
    const left = document.createElement('span');
    left.textContent = `${fmtMin(p.done)} of ${fmtHoursShort(p.target)} ${PERIOD_LABEL[p.period]}`;
    const right = document.createElement('span');
    right.className = 'progress-pct';
    right.textContent = p.reached ? 'Target reached 🎉' : `${p.pct}%`;
    label.append(left, right);
    const bar = document.createElement('div');
    bar.className = 'progress-bar';
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(p.pct));
    bar.setAttribute('aria-label', `${task.name} target progress`);
    const fill = document.createElement('span');
    fill.style.width = `${Math.max(p.pct, p.done > 0 ? 2 : 0)}%`;
    fill.style.background = hsl(task.hue);
    bar.appendChild(fill);
    wrap.append(label, bar);
    return wrap;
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

  function afterDataLoaded() {
    if (ensureTasksFromSessions()) persist();
    if (!taskById(prefs.taskId) || taskById(prefs.taskId).archived) {
      const first = activeTasks()[0];
      prefs.taskId = first ? first.id : null;
      save(KEY_PREFS, prefs);
    }
  }

  // ---------- Modes ----------
  function enterGuest() {
    mode = 'guest';
    user = null;
    sessions = load(KEY_GUEST, []);
    tasks = load(KEY_GUEST_TASKS, []);
    pending = emptyPending();
    save(KEY_MODE, 'guest');
    afterDataLoaded();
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
    tasks = load(taskCacheKey(u.id), []);
    pending = Object.assign(emptyPending(), load(pendingKey(u.id), {}));

    // Bring guest tasks and sessions from this device into the account.
    const guestTasks = load(KEY_GUEST_TASKS, []);
    const guestSessions = load(KEY_GUEST, []);
    let imported = 0;
    for (const gt of guestTasks) {
      const existing = taskByName(gt.name);
      if (existing) {
        for (const s of guestSessions) if (s.taskId === gt.id) s.taskId = existing.id;
      } else {
        putTask(gt);
      }
    }
    if (guestSessions.length) {
      const have = new Set(sessions.map((s) => s.id));
      for (const s of guestSessions) {
        if (!have.has(s.id)) { sessions.push(s); pending.inserts.push(s); imported++; }
      }
      sessions.sort((a, b) => a.completedAt - b.completedAt);
    }
    save(KEY_GUEST, null);
    save(KEY_GUEST_TASKS, null);

    afterDataLoaded();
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
    if (user) { save(cacheKey(user.id), null); save(taskCacheKey(user.id), null); }
    try { await sb.auth.signOut(); } catch { /* offline: local session is still cleared */ }
    sessions = [];
    tasks = [];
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
      save(KEY_GUEST_TASKS, tasks);
    } else if (mode === 'cloud' && user) {
      save(cacheKey(user.id), sessions);
      save(taskCacheKey(user.id), tasks);
      save(pendingKey(user.id), pending);
    }
  }

  function saveTaskAndSync(task) {
    putTask(task);
    persist();
    renderAll();
    if (mode === 'cloud') flush();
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
      const taskBatch = Object.values(pending.taskUpserts);
      if (taskBatch.length) {
        const rows = taskBatch.map((t) => ({
          client_id: t.id,
          name: t.name.slice(0, 40),
          hue: t.hue,
          target_minutes: t.targetMinutes || null,
          target_period: t.targetMinutes ? t.targetPeriod : null,
          archived: !!t.archived,
          created_at: new Date(t.createdAt).toISOString(),
          updated_at: new Date(t.updatedAt).toISOString(),
        }));
        const { error } = await sb.from('tasks').upsert(rows, { onConflict: 'user_id,client_id' });
        if (error) throw error;
        for (const t of taskBatch) {
          if (pending.taskUpserts[t.id] === t) delete pending.taskUpserts[t.id];
        }
      }
      if (pending.inserts.length) {
        const batch = pending.inserts.slice();
        const rows = batch.map((s) => ({
          client_id: s.id,
          task: (nameOfSession(s) || 'Focus').slice(0, 40),
          task_id: s.taskId || (taskOfSession(s) ? taskOfSession(s).id : null),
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

  async function pullAll(table, columns, orderCol) {
    const all = [];
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await sb.from(table).select(columns)
        .order(orderCol, { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) throw error;
      all.push(...data);
      if (data.length < PAGE) break;
    }
    return all;
  }

  async function pull() {
    if (mode !== 'cloud') return;
    const [taskRows, sessionRows] = await Promise.all([
      pullAll('tasks', 'client_id, name, hue, target_minutes, target_period, archived, created_at, updated_at', 'created_at'),
      pullAll('sessions', 'id, client_id, task, task_id, minutes, completed_at', 'completed_at'),
    ]);

    const serverTasks = taskRows.map((r) => ({
      id: r.client_id,
      name: r.name,
      hue: r.hue,
      targetMinutes: r.target_minutes,
      targetPeriod: r.target_period,
      archived: r.archived,
      createdAt: Date.parse(r.created_at),
      updatedAt: Date.parse(r.updated_at),
    }));
    const pendingTasks = pending.taskUpserts;
    const merged = serverTasks.map((t) => pendingTasks[t.id] || t);
    for (const id of Object.keys(pendingTasks)) {
      if (!merged.some((t) => t.id === id)) merged.push(pendingTasks[id]);
    }
    tasks = merged;

    const server = sessionRows.map((r) => ({
      id: r.client_id || r.id,
      task: r.task,
      taskId: r.task_id || null,
      minutes: r.minutes,
      completedAt: Date.parse(r.completed_at),
    }));
    const serverIds = new Set(server.map((s) => s.id));
    const deleted = new Set(pending.deletes);
    sessions = [
      ...server.filter((s) => !deleted.has(s.id)),
      ...pending.inserts.filter((s) => !serverIds.has(s.id)),
    ].sort((a, b) => a.completedAt - b.completedAt);

    afterDataLoaded();
    persist();
    renderAll();
    if (Object.keys(pending.taskUpserts).length) flush();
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

  // ---------- Sound: alarm ----------
  // The alarm is scheduled on the audio clock when the timer starts, so it rings
  // at the right moment even if the page's timers are slowed in the background.
  let audioCtx = null;
  let alarmNodes = [];
  let alarmGain = null;
  const ALARM_SECONDS = 60;

  function unlockAudio() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch { audioCtx = null; }
  }

  function scheduleAlarm(atMs) {
    cancelAlarm();
    if (!audioCtx) return;
    const startAt = audioCtx.currentTime + Math.max(0, (atMs - Date.now()) / 1000);
    alarmGain = audioCtx.createGain();
    alarmGain.gain.value = 1;
    alarmGain.connect(audioCtx.destination);
    // A "beep-beep-beep ... pause" pattern every 1.2 s for ALARM_SECONDS.
    for (let t = 0; t < ALARM_SECONDS; t += 1.2) {
      [0, 0.18, 0.36].forEach((offset, i) => {
        const at = startAt + t + offset;
        const osc = audioCtx.createOscillator();
        const g = audioCtx.createGain();
        osc.type = 'square';
        osc.frequency.value = i === 2 ? 1175 : 988;
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(0.18, at + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, at + 0.14);
        osc.connect(g).connect(alarmGain);
        osc.start(at);
        osc.stop(at + 0.15);
        alarmNodes.push(osc);
      });
    }
  }

  function cancelAlarm() {
    for (const n of alarmNodes) { try { n.stop(); } catch { /* already stopped */ } }
    alarmNodes = [];
    if (alarmGain) { try { alarmGain.disconnect(); } catch { /* ignore */ } alarmGain = null; }
    if (navigator.vibrate) navigator.vibrate(0);
  }

  function askNotifyPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }
  function notify(session) {
    try {
      if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
        const n = new Notification("Time's up! ⏰", {
          body: `${session.minutes} min of ${nameOfSession(session)} done. Tap to restart or finish.`,
          icon: 'icons/icon-192.png',
          requireInteraction: true,
          tag: 'deepdots-alarm',
        });
        n.onclick = () => { window.focus(); n.close(); };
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

  function remainingMs() {
    if (!timer) return prefs.minutes * 60000;
    if (timer.status === 'running') return timer.endAt - Date.now();
    return timer.remainingMs;
  }

  function startTimerFor(task, minutes) {
    unlockAudio();
    const durationMs = minutes * 60000;
    timer = { status: 'running', taskId: task.id, taskName: task.name, durationMs, endAt: Date.now() + durationMs };
    save(KEY_TIMER, timer);
    scheduleAlarm(timer.endAt);
    askNotifyPermission();
    renderTimer();
    startLoop();
  }

  function startOrPause() {
    unlockAudio();
    if (!timer) {
      const task = taskById(prefs.taskId);
      if (!task || task.archived) { openTaskSheet(null); return; }
      startTimerFor(task, prefs.minutes);
      return;
    }
    if (timer.status === 'running') {
      timer = { ...timer, status: 'paused', remainingMs: timer.endAt - Date.now() };
      delete timer.endAt;
      cancelAlarm();
    } else {
      timer = { ...timer, status: 'running', endAt: Date.now() + timer.remainingMs };
      delete timer.remainingMs;
      scheduleAlarm(timer.endAt);
    }
    save(KEY_TIMER, timer);
    renderTimer();
    if (timer.status === 'running') startLoop();
  }

  function resetTimer() {
    timer = null;
    save(KEY_TIMER, null);
    cancelAlarm();
    stopLoop();
    renderTimer();
  }

  function resumeTimer() {
    if (!timer || timer.status !== 'running') return;
    if (remainingMs() <= 0) completeSession();
    else startLoop(); // the alarm can't be pre-scheduled after a reload until the user taps something
  }

  function completeSession() {
    const task = taskById(timer.taskId) || taskByName(timer.taskName || '') || null;
    const session = {
      id: newId(),
      task: task ? task.name : (timer.taskName || 'Focus'),
      taskId: task ? task.id : null,
      minutes: Math.round(timer.durationMs / 60000),
      completedAt: Math.min(Date.now(), timer.endAt), // real end time even if the app was closed
    };
    const finishedLate = Date.now() - timer.endAt > 90 * 1000;
    timer = null;
    save(KEY_TIMER, null);
    stopLoop();

    addSession(session);
    if (!finishedLate) {
      // If the alarm wasn't pre-scheduled (e.g. after a reload), try to start it now.
      if (!alarmNodes.length) scheduleAlarm(Date.now());
      if (navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400, 200, 400]);
      notify(session);
      openAlarmSheet(session);
    } else {
      toast(`Finished while you were away: +${session.minutes} min of ${session.task}`);
    }
  }

  // ---------- Alarm sheet ----------
  let alarmSession = null;
  function openAlarmSheet(session) {
    alarmSession = session;
    const task = taskOfSession(session);
    el.alarmText.textContent = `${session.minutes} min of ${nameOfSession(session)} done. New dot added!`;
    el.alarmRestart.textContent = `↻ Restart ${session.minutes} min`;
    el.alarmProgress.innerHTML = '';
    const block = task ? progressBlock(task) : null;
    if (block) el.alarmProgress.appendChild(block);
    el.alarmProgress.classList.toggle('hidden', !block);
    el.alarmSheet.classList.remove('hidden');
    el.alarmRestart.focus();
  }
  function closeAlarmSheet() {
    cancelAlarm();
    el.alarmSheet.classList.add('hidden');
  }
  el.alarmRestart.addEventListener('click', () => {
    const s = alarmSession;
    closeAlarmSheet();
    const task = s && (taskOfSession(s));
    if (task && !task.archived) {
      prefs.taskId = task.id;
      prefs.minutes = s.minutes;
      save(KEY_PREFS, prefs);
      renderAll();
      startTimerFor(task, s.minutes);
    }
  });
  el.alarmDone.addEventListener('click', closeAlarmSheet);

  // ---------- Render: timer tab ----------
  function renderTimer() {
    const total = timer ? timer.durationMs : prefs.minutes * 60000;
    const rem = Math.max(0, remainingMs());
    const selected = taskById(prefs.taskId);
    const task = timer ? (taskById(timer.taskId) || { name: timer.taskName, hue: hueFromName(timer.taskName || '') }) : selected;
    const name = task ? task.name : '';

    el.timeText.textContent = fmtClock(rem);
    el.ringFg.style.strokeDashoffset = CIRC * (1 - (total ? rem / total : 1));
    el.ringFg.style.stroke = task ? hsl(task.hue) : 'var(--accent)';

    if (!timer) {
      el.ringTask.textContent = task ? name : 'Create a task to start';
      el.startBtn.textContent = task ? 'Start' : '+ New task';
    } else if (timer.status === 'running') {
      el.ringTask.textContent = name;
      el.startBtn.textContent = 'Pause';
    } else {
      el.ringTask.textContent = `Paused · ${name}`;
      el.startBtn.textContent = 'Resume';
    }

    const locked = !!timer;
    el.customMin.disabled = locked;
    el.timerTab.querySelectorAll('.chip').forEach((b) => { b.disabled = locked; });

    document.title = timer && timer.status === 'running' ? `${fmtClock(rem)} · ${name}` : 'Deepdots';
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
    else if (document.activeElement !== el.customMin) el.customMin.value = '';
  }

  function renderTaskChips() {
    el.taskChips.innerHTML = '';
    for (const t of activeTasks()) {
      const b = document.createElement('button');
      b.className = 'chip' + (t.id === prefs.taskId ? ' active' : '');
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.style.background = hsl(t.hue);
      b.append(dot, document.createTextNode(t.name));
      b.disabled = !!timer;
      b.addEventListener('click', () => {
        prefs.taskId = t.id;
        save(KEY_PREFS, prefs);
        renderTaskChips();
        renderTaskCard();
        renderTimer();
      });
      el.taskChips.appendChild(b);
    }
    const add = document.createElement('button');
    add.className = 'chip add-chip';
    add.textContent = '+ New task';
    add.disabled = !!timer;
    add.addEventListener('click', () => openTaskSheet(null));
    el.taskChips.appendChild(add);
  }

  function renderTaskCard() {
    const task = taskById(prefs.taskId);
    el.taskCard.innerHTML = '';
    if (!task) { el.taskCard.classList.add('hidden'); return; }
    el.taskCard.classList.remove('hidden');

    const block = progressBlock(task);
    if (block) {
      el.taskCard.appendChild(block);
    } else {
      const row = document.createElement('div');
      row.className = 'progress-label';
      const left = document.createElement('span');
      left.textContent = `${fmtMin(minutesForTask(task, 'day'))} today · ${fmtMin(minutesForTask(task, 'total'))} total`;
      const set = document.createElement('button');
      set.className = 'link-btn tiny';
      set.textContent = 'Set a target';
      set.addEventListener('click', () => openTaskSheet(task, { focusTarget: true }));
      row.append(left, set);
      el.taskCard.appendChild(row);
    }
  }

  function makeDot(s, { small = false, pop = false } = {}) {
    const b = document.createElement('button');
    const size = small
      ? Math.max(26, Math.min(56, 22 + s.minutes * 0.6))
      : Math.max(40, Math.min(96, 30 + s.minutes * 1.1));
    b.className = 'bubble' + (small ? ' small' : '') + (pop ? ' pop' : '');
    b.style.width = b.style.height = `${size}px`;
    b.style.background = colorOfSession(s);
    b.textContent = s.minutes;
    b.title = `${nameOfSession(s)} · ${s.minutes} min · ${fmtTime(s.completedAt)}`;
    b.setAttribute('aria-label', b.title);
    b.addEventListener('click', () => openSheet(s));
    return b;
  }

  function breakdownRow(name, color, min, max, pct) {
    const row = document.createElement('div');
    row.className = 'brow';
    row.innerHTML = '<span class="name"><span class="dot"></span><span class="nm"></span></span><span class="bar"><span></span></span><span class="val"></span>' + (pct !== undefined ? '<span class="pct"></span>' : '');
    row.querySelector('.dot').style.background = color;
    row.querySelector('.nm').textContent = name;
    const fill = row.querySelector('.bar span');
    fill.style.width = `${Math.max(2, (min / max) * 100)}%`;
    fill.style.background = color;
    row.querySelector('.val').textContent = fmtMin(min);
    if (pct !== undefined) row.querySelector('.pct').textContent = `${pct}%`;
    return row;
  }

  function groupByTask(list) {
    const map = new Map();
    for (const s of list) {
      const t = taskOfSession(s);
      const key = t ? t.id : `name:${s.task}`;
      const v = map.get(key) || { name: nameOfSession(s), color: colorOfSession(s), minutes: 0 };
      v.minutes += s.minutes;
      map.set(key, v);
    }
    return [...map.values()].sort((a, b) => b.minutes - a.minutes);
  }

  function renderToday(newSessionId) {
    const todayK = dayKey(Date.now());
    const today = sessions.filter((s) => dayKey(s.completedAt) === todayK);
    const totalMin = today.reduce((a, s) => a + s.minutes, 0);

    el.todayBubbles.innerHTML = '';
    today.forEach((s) => el.todayBubbles.appendChild(makeDot(s, { pop: s.id === newSessionId })));
    el.todayEmpty.classList.toggle('hidden', today.length > 0);
    el.todayTotal.textContent = `${fmtMin(totalMin)}${today.length ? ` · ${today.length} ${today.length === 1 ? 'dot' : 'dots'}` : ''}`;

    const rows = groupByTask(today);
    el.todayBreakdown.innerHTML = '';
    if (rows.length > 1) rows.forEach((r) => el.todayBreakdown.appendChild(breakdownRow(r.name, r.color, r.minutes, rows[0].minutes)));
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
      list.forEach((s) => wrap.appendChild(makeDot(s, { small: true })));
      day.append(head, wrap);
      el.history.appendChild(day);
    }
    el.historyEmpty.classList.toggle('hidden', days.length > 0);

    const weekAgo = startOfDay(Date.now());
    weekAgo.setDate(weekAgo.getDate() - 6);
    const weekMin = sessions.filter((s) => s.completedAt >= weekAgo.getTime()).reduce((a, s) => a + s.minutes, 0);
    el.weekTotal.textContent = weekMin ? `7 days: ${fmtMin(weekMin)}` : '';
  }

  // ---------- Render: tasks tab ----------
  function statCell(label, value) {
    const c = document.createElement('div');
    c.className = 'mini-stat';
    const v = document.createElement('div');
    v.className = 'mini-value';
    v.textContent = value;
    const l = document.createElement('div');
    l.className = 'mini-label';
    l.textContent = label;
    c.append(v, l);
    return c;
  }

  function taskCardEl(task) {
    const card = document.createElement('button');
    card.className = 'task-card';
    card.setAttribute('aria-label', `Edit ${task.name}`);

    const head = document.createElement('div');
    head.className = 'task-card-head';
    const dot = document.createElement('span');
    dot.className = 'dot big-dot';
    dot.style.background = hsl(task.hue);
    const name = document.createElement('span');
    name.className = 'task-card-name';
    name.textContent = task.name;
    const target = document.createElement('span');
    target.className = 'task-card-target';
    target.textContent = task.targetMinutes ? `Target ${fmtHoursShort(task.targetMinutes)} ${PERIOD_UNIT[task.targetPeriod]}` : 'No target';
    head.append(dot, name, target);
    card.appendChild(head);

    const block = progressBlock(task, { compact: true });
    if (block) card.appendChild(block);

    const stats = document.createElement('div');
    stats.className = 'mini-stats';
    const n = countForTask(task);
    stats.append(
      statCell('Today', fmtMin(minutesForTask(task, 'day'))),
      statCell('This week', fmtMin(minutesForTask(task, 'week'))),
      statCell('All time', fmtMin(minutesForTask(task, 'total'))),
      statCell(n === 1 ? 'Dot' : 'Dots', String(n)),
    );
    card.appendChild(stats);
    card.addEventListener('click', () => openTaskSheet(task));
    return card;
  }

  function renderTasksTab() {
    const list = activeTasks();
    el.taskList.innerHTML = '';
    list.forEach((t) => el.taskList.appendChild(taskCardEl(t)));
    el.taskListEmpty.classList.toggle('hidden', list.length > 0);

    const archived = tasks.filter((t) => t.archived);
    el.archivedBox.classList.toggle('hidden', archived.length === 0);
    el.archivedSummary.textContent = `Archived (${archived.length})`;
    el.archivedList.innerHTML = '';
    for (const t of archived) {
      const row = document.createElement('div');
      row.className = 'archived-row';
      const name = document.createElement('span');
      name.innerHTML = '<span class="dot"></span> ';
      name.querySelector('.dot').style.background = hsl(t.hue);
      name.append(document.createTextNode(`${t.name} · ${fmtMin(minutesForTask(t, 'total'))}`));
      const btn = document.createElement('button');
      btn.className = 'link-btn tiny';
      btn.textContent = 'Restore';
      btn.addEventListener('click', () => {
        saveTaskAndSync({ ...t, archived: false });
        toast(`${t.name} restored`);
      });
      row.append(name, btn);
      el.archivedList.appendChild(row);
    }
  }

  // ---------- Task sheet (create / edit) ----------
  let editingTask = null;
  function openTaskSheet(task, { focusTarget = false } = {}) {
    editingTask = task;
    el.taskSheetTitle.textContent = task ? 'Edit task' : 'New task';
    el.taskName.value = task ? task.name : '';
    const hasTarget = !!(task && task.targetMinutes);
    el.targetOn.checked = hasTarget || focusTarget;
    el.targetHours.value = hasTarget ? +(task.targetMinutes / 60).toFixed(2) : 2;
    el.targetPeriod.value = hasTarget ? task.targetPeriod : 'week';
    el.targetFields.classList.toggle('hidden', !el.targetOn.checked);
    el.taskFormError.classList.add('hidden');
    el.taskArchive.classList.toggle('hidden', !task);

    el.taskSheetSummary.innerHTML = '';
    if (task) {
      const stats = document.createElement('div');
      stats.className = 'mini-stats';
      const n = countForTask(task);
      stats.append(
        statCell('Today', fmtMin(minutesForTask(task, 'day'))),
        statCell('This week', fmtMin(minutesForTask(task, 'week'))),
        statCell('All time', fmtMin(minutesForTask(task, 'total'))),
        statCell(n === 1 ? 'Dot' : 'Dots', String(n)),
      );
      el.taskSheetSummary.appendChild(stats);
      const block = progressBlock(task);
      if (block) el.taskSheetSummary.appendChild(block);
    }
    el.taskSheetSummary.classList.toggle('hidden', !task);

    el.taskSheet.classList.remove('hidden');
    setTimeout(() => (focusTarget ? el.targetHours : el.taskName).focus(), 50);
  }
  function closeTaskSheet() {
    editingTask = null;
    el.taskSheet.classList.add('hidden');
  }

  el.targetOn.addEventListener('change', () => {
    el.targetFields.classList.toggle('hidden', !el.targetOn.checked);
    if (el.targetOn.checked) el.targetHours.focus();
  });

  el.taskForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = el.taskName.value.trim();
    const showError = (msg) => {
      el.taskFormError.textContent = msg;
      el.taskFormError.classList.remove('hidden');
    };
    if (!name) return showError('Give the task a name.');
    const clash = tasks.find((t) => !t.archived && t.name.toLowerCase() === name.toLowerCase() && (!editingTask || t.id !== editingTask.id));
    if (clash) return showError(`You already have a task called "${clash.name}".`);

    let targetMinutes = null;
    let targetPeriod = null;
    if (el.targetOn.checked) {
      const hours = Number(el.targetHours.value);
      if (!(hours > 0)) return showError('Enter a target in hours, for example 2 or 1.5.');
      targetMinutes = Math.round(hours * 60);
      targetPeriod = el.targetPeriod.value;
    }

    let task;
    if (editingTask) {
      task = { ...editingTask, name, targetMinutes, targetPeriod };
    } else {
      // Re-use an archived task with the same name instead of making a duplicate.
      const old = tasks.find((t) => t.archived && t.name.toLowerCase() === name.toLowerCase());
      task = old ? { ...old, name, targetMinutes, targetPeriod, archived: false } : makeTask(name, targetMinutes, targetPeriod);
    }
    const isNew = !editingTask;
    closeTaskSheet();
    saveTaskAndSync(task);
    if (isNew) {
      prefs.taskId = task.id;
      save(KEY_PREFS, prefs);
      renderAll();
      toast(`Task "${task.name}" ready. Pick a duration and press Start.`);
    }
  });

  el.taskCancel.addEventListener('click', closeTaskSheet);
  el.taskArchive.addEventListener('click', () => {
    if (!editingTask) return;
    if (timer && timer.taskId === editingTask.id) {
      el.taskFormError.textContent = 'Stop the timer for this task before archiving it.';
      el.taskFormError.classList.remove('hidden');
      return;
    }
    const t = { ...editingTask, archived: true };
    closeTaskSheet();
    saveTaskAndSync(t);
    if (prefs.taskId === t.id) { afterDataLoaded(); renderAll(); }
    toast(`${t.name} archived. Its dots are kept.`);
  });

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
    if (!byDay.has(dayKey(d))) d.setDate(d.getDate() - 1);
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
    el.stBubbles.textContent = `${count} ${count === 1 ? 'dot' : 'dots'}`;

    drawDayChart(days);

    const start = days[0].date;
    const rows = groupByTask(sessions.filter((s) => s.completedAt >= start));
    el.taskStats.innerHTML = '';
    rows.forEach((r) => el.taskStats.appendChild(breakdownRow(r.name, r.color, r.minutes, rows[0].minutes, Math.round((r.minutes / total) * 100))));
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

    for (let v = 0; v <= top; v += step) {
      svg.appendChild(mk('line', { class: 'grid', x1: padL, x2: W - padR, y1: y(v), y2: y(v) }));
      const t = mk('text', { class: 'axis-label', x: padL - 10, y: y(v) + 7, 'text-anchor': 'end' });
      t.textContent = fmtAxis(v);
      svg.appendChild(t);
    }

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
      g.appendChild(mk('rect', { class: 'hit', x: padL + band * i, y: padT, width: band, height: plotH }));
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
        sub.textContent = `${fmtDay(d.date)}${d.count ? ` · ${d.count} ${d.count === 1 ? 'dot' : 'dots'}` : ''}`;
        el.chartTip.appendChild(sub);
        el.chartTip.classList.remove('hidden');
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
    renderTaskCard();
    renderToday(newSessionId);
    renderHistory();
    if (activeTab === 'tasks') renderTasksTab();
    if (activeTab === 'stats') renderStats();
  }

  // ---------- Other sheets ----------
  let sheetSession = null;
  function openSheet(s) {
    sheetSession = s;
    el.sheetDot.style.background = colorOfSession(s);
    el.sheetTitle.textContent = `${nameOfSession(s)} · ${fmtMin(s.minutes)}`;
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
    closeTaskSheet();
  }

  // ---------- Events ----------
  el.googleBtn.addEventListener('click', signInWithGoogle);
  el.guestBtn.addEventListener('click', enterGuest);
  el.bannerSignIn.addEventListener('click', signInWithGoogle);
  el.accountBtn.addEventListener('click', () => (mode === 'cloud' ? openAccount() : signInWithGoogle()));
  el.signOutBtn.addEventListener('click', signOut);
  el.acctClose.addEventListener('click', closeSheets);
  el.sheetClose.addEventListener('click', closeSheets);
  [el.sheet, el.accountSheet, el.taskSheet].forEach((bg) => bg.addEventListener('click', (e) => { if (e.target === bg) closeSheets(); }));
  el.sheetDelete.addEventListener('click', () => {
    if (!sheetSession) return;
    const id = sheetSession.id;
    closeSheets();
    removeSession(id);
    toast('Dot deleted');
  });
  el.newTaskBtn.addEventListener('click', () => openTaskSheet(null));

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

  el.tabbar.querySelectorAll('button').forEach((b) => {
    b.addEventListener('click', () => {
      activeTab = b.dataset.tab;
      el.tabbar.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
      el.timerTab.classList.toggle('hidden', activeTab !== 'timer');
      el.tasksTab.classList.toggle('hidden', activeTab !== 'tasks');
      el.statsTab.classList.toggle('hidden', activeTab !== 'stats');
      el.chartTip.classList.add('hidden');
      if (activeTab === 'tasks') renderTasksTab();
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

  // Tapping anywhere after a reload lets us (re)arm the alarm for a running timer.
  document.addEventListener('pointerdown', () => {
    if (timer && timer.status === 'running' && !alarmNodes.length) {
      unlockAudio();
      scheduleAlarm(timer.endAt);
    }
  }, { capture: true });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    onTick();
    if (mode === 'cloud' && Date.now() - lastSync > 30000) sync();
    else if (mode) renderAll();
  });
  window.addEventListener('online', () => { if (mode === 'cloud') sync(); });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!el.alarmSheet.classList.contains('hidden')) closeAlarmSheet();
      else closeSheets();
      return;
    }
    const tag = document.activeElement.tagName;
    if (e.code === 'Space' && mode && !['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA'].includes(tag)
        && el.taskSheet.classList.contains('hidden') && el.alarmSheet.classList.contains('hidden')) {
      e.preventDefault();
      startOrPause();
    }
  });

  // ---------- Boot ----------
  async function boot() {
    if (!CLOUD_READY) {
      enterGuest();
    } else {
      sb.auth.onAuthStateChange((event, session) => {
        if (session && session.user && (event === 'SIGNED_IN' || event === 'INITIAL_SESSION')) {
          setTimeout(() => enterCloud(session.user), 0); // don't call Supabase inside the callback
        } else if (event === 'SIGNED_OUT' && mode === 'cloud') {
          sessions = [];
          tasks = [];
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
      } else if (load(KEY_MODE, null) === 'guest' || params.get('guest') === '1') {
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

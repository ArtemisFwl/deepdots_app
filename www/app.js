/*
 * Deepdots: a study/work timer where every finished session becomes a dot.
 *
 * Concepts
 *   task    - something you work on ("Python", "Deep Learning"), with an optional
 *             target: a number of hours in total.
 *   session - one timer run on a task (= one dot). A session stopped early with
 *             "Stop & save" keeps the minutes done and the minutes planned; its dot
 *             is filled in proportion.
 *
 * Screens: Tasks (opens first) -> tap a task -> its Timer page -> Stats.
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
  // Running inside the Android app (Capacitor) or in a normal browser?
  const NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const Native = NATIVE ? (window.Capacitor.Plugins || {}) : {};
  const APP_SCHEME_CALLBACK = 'app.deepdots://login-callback';
  const CLOUD_READY = !!(CFG.SUPABASE_URL && CFG.SUPABASE_ANON_KEY && window.supabase);
  const sb = CLOUD_READY
    ? window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          // In the app, Google sign-in comes back as a deep link with a one-time code (PKCE).
          detectSessionInUrl: !NATIVE,
          flowType: NATIVE ? 'pkce' : 'implicit',
        },
      })
    : null;

  const APP_VERSION = '1.8.0';

  // ---------- Error reporting ----------
  // Short reports go to the client_errors table (insert-only; readable only in the
  // Supabase dashboard). At most 5 distinct reports per page load.
  let errorReports = 0;
  const reportedMessages = new Set();
  function reportError(message, detail) {
    try {
      if (!sb || errorReports >= 5) return;
      const msg = String(message || 'Unknown error').slice(0, 500);
      if (reportedMessages.has(msg)) return;
      reportedMessages.add(msg);
      errorReports++;
      sb.from('client_errors').insert({
        message: msg,
        detail: detail ? String(detail).slice(0, 2000) : null,
        page: (location.pathname + location.search).slice(0, 200),
        user_agent: navigator.userAgent.slice(0, 300),
        app_version: APP_VERSION,
      }).then(() => {}, () => {});
    } catch { /* never let reporting break the app */ }
  }
  window.addEventListener('error', (e) => reportError(e.message, (e.error && e.error.stack) || `${e.filename}:${e.lineno}`));
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason || {};
    reportError(`Unhandled: ${r.message || r}`, r.stack || null);
  });
  // Network problems are normal (offline); only report real server-side errors.
  function reportSyncError(where, e) {
    if (navigator.onLine && e && (e.code || e.status)) reportError(`${where}: ${e.message || e.code}`, JSON.stringify(e).slice(0, 2000));
  }

  // ---------- Storage ----------
  const KEY_GUEST = 'ft.sessions.v1';
  const KEY_GUEST_TASKS = 'ft.tasks.v1';
  const KEY_GUEST_NOTES = 'ft.notes.v1';
  const KEY_TIMER = 'ft.timer.v1';
  const KEY_PREFS = 'ft.prefs.v1';
  const KEY_MODE = 'ft.mode';
  const KEY_RECENT_MSGS = 'dd.recentMessages';
  const KEY_TIMER_CLEARED = 'ft.timerCleared';
  const cacheKey = (uid) => `ft.cache.${uid}`;
  const taskCacheKey = (uid) => `ft.taskcache.${uid}`;
  const noteCacheKey = (uid) => `ft.notecache.${uid}`;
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

  const emptyPending = () => ({ inserts: [], deletes: [], taskUpserts: {}, taskDeletes: [], noteUpserts: {}, noteDeletes: [] });

  // ---------- State ----------
  let mode = null;            // 'guest' | 'cloud'
  let user = null;
  let sessions = [];          // [{ id, task, taskId, minutes, plannedMinutes?, completedAt }]
  let tasks = [];             // [{ id, name, hue, targetMinutes, archived, createdAt, updatedAt }]
  let notes = [];             // [{ id, sessionId, taskId, taskName, body, private, createdAt, updatedAt }]
  let pending = emptyPending();
  let prefs = Object.assign({ taskId: null, minutes: 25 }, load(KEY_PREFS, {}));
  let timer = load(KEY_TIMER, null);
  let statsRange = 7;
  let activeTab = 'tasks';

  // ---------- Elements ----------
  const $ = (id) => document.getElementById(id);
  const el = {};
  [
    'loadingView', 'authView', 'appView', 'tabbar', 'googleBtn', 'guestBtn', 'authError',
    'todayLabel', 'accountBtn', 'guestBanner', 'bannerSignIn', 'syncNote',
    'tasksTab', 'timerTab', 'statsTab',
    'todayBubbles', 'todayEmpty', 'todayTotal',
    'newTaskBtn', 'emptyNewTask', 'taskList', 'taskListEmpty', 'archivedBox', 'archivedSummary', 'archivedList',
    'timerEmpty', 'goTasksBtn', 'timerBody', 'backBtn', 'tvDot', 'tvName', 'tvEdit',
    'taskCard', 'durationChips', 'customMin', 'ringFg', 'timeText', 'ringTask', 'startBtn', 'stopBtn', 'resetBtn',
    'tvStats', 'tvTodayName', 'tvTodayTotal', 'tvTodayDots', 'tvTodayEmpty', 'tvHistory', 'tvHistoryEmpty', 'tvAllTotal', 'sessionNotesLabel',
    'rangeSeg', 'stTotal', 'stAvg', 'stStreak', 'stBest', 'stBubbles', 'dayChart', 'chartTip', 'taskStats', 'taskStatsEmpty',
    'history', 'historyEmpty', 'weekTotal',
    'taskSheet', 'taskForm', 'taskSheetTitle', 'taskName', 'targetHours',
    'taskSheetSummary', 'taskFormError', 'taskCancel', 'taskDangerZone', 'taskArchive', 'taskDelete',
    'alarmSheet', 'alarmIcon', 'alarmTitle', 'alarmText', 'alarmMotivation', 'alarmProgress', 'alarmRestart', 'alarmDone',
    'sheet', 'sheetDot', 'sheetTitle', 'sheetMeta', 'sheetDelete', 'sheetClose',
    'accountSheet', 'acctAvatar', 'acctName', 'acctEmail', 'acctPlan', 'signOutBtn', 'acctClose',
    'acctSignIn', 'exportJson', 'exportCsv', 'deleteAccountBtn', 'deleteAccountLabel', 'appVersion',
    'notesTab', 'newNoteBtn', 'noteSearch', 'noteFilters', 'notesList', 'notesEmpty',
    'sessionNotes', 'sessionNoteList', 'addTimerNote', 'sheetNoteList', 'sheetAddNote',
    'noteSheet', 'noteForm', 'noteSheetTitle', 'noteTaskTag', 'noteTaskSelect', 'noteWhen', 'noteBody', 'noteCount',
    'notePrivate', 'noteShareHint', 'noteError', 'noteCancel', 'noteDelete', 'shareNotesToggle',
    'friendsTab', 'friendsGuest', 'friendsSignIn', 'friendsBody', 'friendForm', 'friendEmail', 'friendError', 'copyInvite',
    'requestsCard', 'requestsList', 'friendsRefresh', 'friendsList', 'friendsEmpty', 'viewersList', 'viewersEmpty', 'friendsBadge',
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
  const hslFaded = (hue) => `hsl(${hue} 70% 62% / 0.22)`;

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
  function fmtHours(m) {
    const h = m / 60;
    const n = Number.isInteger(h) ? h : +h.toFixed(1);
    return `${n} ${n === 1 ? 'hour' : 'hours'}`;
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

  // A button that needs a second tap to confirm (no browser pop-ups).
  function armConfirm(btn, armedText, action) {
    if (btn.dataset.armed === '1') {
      btn.dataset.armed = '';
      btn.textContent = btn.dataset.label;
      clearTimeout(btn._armTimer);
      action();
      return;
    }
    btn.dataset.label = btn.dataset.label || btn.textContent;
    btn.dataset.armed = '1';
    btn.textContent = armedText;
    btn.classList.add('armed');
    clearTimeout(btn._armTimer);
    btn._armTimer = setTimeout(() => disarm(btn), 4000);
  }
  function disarm(btn) {
    if (!btn.dataset.label) return;
    btn.dataset.armed = '';
    btn.textContent = btn.dataset.label;
    btn.classList.remove('armed');
  }

  // ---------- Motivational messages ----------
  function pickMessage(kind, ctx) {
    const all = window.DD_MESSAGES || {};
    const pool = all[kind] || all.general || [];
    if (!pool.length) return '';
    const recent = load(KEY_RECENT_MSGS, []);
    const avoid = new Set(recent);
    const fresh = pool.map((_, i) => i).filter((i) => !avoid.has(`${kind}:${i}`));
    const choices = fresh.length ? fresh : pool.map((_, i) => i);
    const i = choices[Math.floor(Math.random() * choices.length)];
    recent.push(`${kind}:${i}`);
    save(KEY_RECENT_MSGS, recent.slice(-50));
    return pool[i].replace(/\{(\w+)\}/g, (m, k) => (ctx[k] !== undefined ? ctx[k] : m));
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
  function hueOfSession(s) {
    const t = taskOfSession(s);
    return t ? t.hue : hueFromName(s.task || '');
  }
  const colorOfSession = (s) => hsl(hueOfSession(s));
  function nameOfSession(s) {
    const t = taskOfSession(s);
    return t ? t.name : s.task;
  }
  const sessionsOf = (task) => sessions.filter((s) => taskOfSession(s) === task);

  // Well-separated colours; a new task takes the one furthest from colours in use.
  const PALETTE = [210, 340, 145, 30, 270, 185, 0, 50, 300, 110, 235, 15, 160, 320, 80, 250];
  const hueDistance = (a, b) => { const d = Math.abs(a - b) % 360; return Math.min(d, 360 - d); };
  function pickHue(excludeId = null) {
    const used = tasks.filter((t) => !t.archived && t.id !== excludeId).map((t) => t.hue);
    if (!used.length) return PALETTE[0];
    let best = PALETTE[0], bestGap = -1;
    for (const h of PALETTE) {
      const gap = Math.min(...used.map((u) => hueDistance(h, u)));
      if (gap > bestGap) { best = h; bestGap = gap; }
    }
    return best;
  }
  // Give tasks that look too alike (e.g. two greens) a new colour.
  function fixClashingHues() {
    let changed = false;
    const list = activeTasks();
    for (let i = 1; i < list.length; i++) {
      const t = list[i];
      const clash = list.slice(0, i).some((o) => hueDistance(o.hue, t.hue) < 28);
      if (clash) {
        const hue = pickHue(t.id);
        if (hue !== t.hue) { putTask({ ...t, hue }); changed = true; }
      }
    }
    return changed;
  }

  function makeTask(name, targetMinutes = null) {
    const now = Date.now();
    return {
      id: newId(), name: name.trim().slice(0, 40), hue: pickHue(),
      targetMinutes, archived: false, createdAt: now, updatedAt: now,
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

  function progressOf(task) {
    if (!task || !task.targetMinutes) return null;
    const done = minutesForTask(task, 'total');
    const pct = Math.min(100, Math.floor((done / task.targetMinutes) * 100));
    return { done, target: task.targetMinutes, pct, reached: done >= task.targetMinutes, left: Math.max(0, task.targetMinutes - done) };
  }

  // "12h 30m of 50 hours" + bar
  function progressBlock(task, { compact = false } = {}) {
    const p = progressOf(task);
    if (!p) return null;
    const wrap = document.createElement('div');
    wrap.className = 'progress-block' + (compact ? ' compact' : '');
    const label = document.createElement('div');
    label.className = 'progress-label';
    const left = document.createElement('span');
    left.textContent = `${fmtMin(p.done)} of ${fmtHours(p.target)}`;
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
    if (!p.reached && !compact) {
      const sub = document.createElement('div');
      sub.className = 'progress-sub';
      sub.textContent = `${fmtMin(p.left)} to go`;
      wrap.appendChild(sub);
    }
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

  function setTab(tab) {
    activeTab = tab;
    el.tabbar.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x.dataset.tab === tab));
    el.tasksTab.classList.toggle('hidden', tab !== 'tasks');
    el.timerTab.classList.toggle('hidden', tab !== 'timer');
    el.statsTab.classList.toggle('hidden', tab !== 'stats');
    el.friendsTab.classList.toggle('hidden', tab !== 'friends');
    el.notesTab.classList.toggle('hidden', tab !== 'notes');
    el.chartTip.classList.add('hidden');
    if (tab === 'friends') { startFriendsRefresh(); loadFriends(); } else stopFriendsRefresh();
    renderAll();
    window.scrollTo(0, 0);
  }

  function openTask(task) {
    if (timer && timer.taskId !== task.id) {
      const running = taskById(timer.taskId);
      toast(`Timer is running on ${running ? running.name : 'another task'}. Stop it first.`);
      prefs.taskId = timer.taskId;
    } else {
      prefs.taskId = task.id;
    }
    save(KEY_PREFS, prefs);
    setTab('timer');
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
    const created = ensureTasksFromSessions();
    const recoloured = fixClashingHues();
    if (created || recoloured) {
      persist();
      if (mode === 'cloud' && (recoloured || created)) setTimeout(flush, 0);
    }
    const sel = taskById(prefs.taskId);
    if (!sel || sel.archived) {
      prefs.taskId = timer ? timer.taskId : null;
      save(KEY_PREFS, prefs);
    }
  }

  function enterApp() {
    showView('app');
    renderAccount();
    // Tasks page opens first, unless a timer is running.
    setTab(timer ? 'timer' : 'tasks');
    if (timer) { prefs.taskId = timer.taskId; renderAll(); }
    resumeTimer();
  }

  // ---------- Modes ----------
  function enterGuest() {
    mode = 'guest';
    user = null;
    sessions = load(KEY_GUEST, []);
    tasks = load(KEY_GUEST_TASKS, []);
    notes = load(KEY_GUEST_NOTES, []);
    pending = emptyPending();
    save(KEY_MODE, 'guest');
    afterDataLoaded();
    setSync('');
    enterApp();
  }

  async function enterCloud(u) {
    if (user && user.id === u.id && mode === 'cloud') return;
    mode = 'cloud';
    user = u;
    save(KEY_MODE, null);
    sessions = load(cacheKey(u.id), []);
    tasks = load(taskCacheKey(u.id), []);
    notes = load(noteCacheKey(u.id), []);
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
    const guestNotes = load(KEY_GUEST_NOTES, []);
    for (const n of guestNotes) {
      if (notes.some((x) => x.id === n.id)) continue;
      const t = taskByName(n.taskName || '');
      const moved = { ...n, taskId: t ? t.id : n.taskId };
      notes.push(moved);
      pending.noteUpserts[moved.id] = moved;
    }
    save(KEY_GUEST, null);
    save(KEY_GUEST_TASKS, null);
    save(KEY_GUEST_NOTES, null);

    afterDataLoaded();
    persist();
    enterApp();
    if (imported) toast(`Moved ${imported} ${imported === 1 ? 'session' : 'sessions'} from this device into your account`);

    await sync();
    loadPlan();
    initSharing();
  }

  async function signInWithGoogle() {
    if (!sb) return;
    if (NATIVE) return nativeSignIn();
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
    shares = []; friends = []; renderFriendsBadge();
    if (user) { save(cacheKey(user.id), null); save(taskCacheKey(user.id), null); save(noteCacheKey(user.id), null); }
    try { await sb.auth.signOut(); } catch { /* offline: local session is still cleared */ }
    sessions = [];
    tasks = [];
    notes = [];
    showAuth();
  }

  async function loadPlan() {
    if (mode !== 'cloud') return;
    try {
      const { data } = await sb.from('profiles').select('plan, share_notes').eq('id', user.id).maybeSingle();
      el.acctPlan.textContent = data && data.plan === 'pro' ? 'Pro plan' : 'Free plan';
      shareNotes = !!(data && data.share_notes);
      el.shareNotesToggle.checked = shareNotes;
    } catch { /* ignore */ }
  }

  // ---------- Data layer ----------
  function persist() {
    if (mode === 'guest') {
      save(KEY_GUEST, sessions);
      save(KEY_GUEST_TASKS, tasks);
      save(KEY_GUEST_NOTES, notes);
    } else if (mode === 'cloud' && user) {
      save(cacheKey(user.id), sessions);
      save(taskCacheKey(user.id), tasks);
      save(noteCacheKey(user.id), notes);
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
    if (sessions.some((x) => x.id === s.id)) { renderAll(); return; } // already saved (e.g. by another device)
    sessions.push(s);
    if (mode === 'cloud') pending.inserts.push(s);
    persist();
    renderAll(s.id);
    if (mode === 'cloud') flush();
  }

  function queueSessionDelete(id) {
    const wasPending = pending.inserts.some((s) => s.id === id);
    if (wasPending) pending.inserts = pending.inserts.filter((s) => s.id !== id);
    else pending.deletes.push(id);
  }

  function removeSession(id) {
    queueNoteDeletes(notesOfSession(id).map((n) => n.id));
    sessions = sessions.filter((s) => s.id !== id);
    if (mode === 'cloud') queueSessionDelete(id);
    persist();
    renderAll();
    if (mode === 'cloud') flush();
  }

  function deleteTask(task) {
    queueNoteDeletes(notes.filter((n) => taskOfNote(n) === task).map((n) => n.id));
    const ids = sessionsOf(task).map((s) => s.id);
    const idSet = new Set(ids);
    sessions = sessions.filter((s) => !idSet.has(s.id));
    tasks = tasks.filter((t) => t.id !== task.id);
    if (mode === 'cloud') {
      ids.forEach(queueSessionDelete);
      delete pending.taskUpserts[task.id];
      pending.taskDeletes.push(task.id);
    }
    if (prefs.taskId === task.id) { prefs.taskId = null; save(KEY_PREFS, prefs); }
    persist();
    renderAll();
    if (mode === 'cloud') flush();
    return ids.length;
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
          target_period: t.targetMinutes ? 'total' : null,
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
          planned_minutes: s.plannedMinutes ? Math.max(1, Math.min(240, s.plannedMinutes)) : null,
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
      const noteBatch = Object.values(pending.noteUpserts);
      if (noteBatch.length) {
        const rows = noteBatch.map((n) => ({
          client_id: n.id,
          session_id: n.sessionId || null,
          task_id: n.taskId || null,
          task_name: (n.taskName || 'Focus').slice(0, 40),
          body: n.body.slice(0, 1000),
          private: !!n.private,
          created_at: new Date(n.createdAt).toISOString(),
          updated_at: new Date(n.updatedAt).toISOString(),
        }));
        const { error } = await sb.from('notes').upsert(rows, { onConflict: 'user_id,client_id' });
        if (error) throw error;
        for (const n of noteBatch) if (pending.noteUpserts[n.id] === n) delete pending.noteUpserts[n.id];
      }
      if (pending.noteDeletes.length) {
        const batch = pending.noteDeletes.slice();
        const { error } = await sb.from('notes').delete().in('client_id', batch);
        if (error) throw error;
        pending.noteDeletes = pending.noteDeletes.filter((id) => !batch.includes(id));
      }
      if (pending.taskDeletes.length) {
        const batch = pending.taskDeletes.slice();
        const { error } = await sb.from('tasks').delete().in('client_id', batch);
        if (error) throw error;
        pending.taskDeletes = pending.taskDeletes.filter((id) => !batch.includes(id));
      }
      persist();
      setSync('');
      return true;
    } catch (e) {
      console.warn('Sync failed', e);
      reportSyncError('Sync failed', e);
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
    const [taskRows, sessionRows, noteRows] = await Promise.all([
      pullAll('tasks', 'client_id, name, hue, target_minutes, archived, created_at, updated_at', 'created_at'),
      pullAll('sessions', 'id, client_id, task, task_id, minutes, planned_minutes, completed_at', 'completed_at'),
      pullAll('notes', 'client_id, session_id, task_id, task_name, body, private, created_at, updated_at', 'created_at'),
    ]);
    const deletedNotes = new Set(pending.noteDeletes);
    const serverNotes = noteRows.filter((r) => !deletedNotes.has(r.client_id)).map((r) => ({
      id: r.client_id,
      sessionId: r.session_id,
      taskId: r.task_id,
      taskName: r.task_name,
      body: r.body,
      private: r.private,
      createdAt: Date.parse(r.created_at),
      updatedAt: Date.parse(r.updated_at),
    }));
    const mergedNotes = serverNotes.map((n) => pending.noteUpserts[n.id] || n);
    for (const id of Object.keys(pending.noteUpserts)) {
      if (!mergedNotes.some((n) => n.id === id)) mergedNotes.push(pending.noteUpserts[id]);
    }
    notes = mergedNotes;

    const deletedTasks = new Set(pending.taskDeletes);
    const serverTasks = taskRows.filter((r) => !deletedTasks.has(r.client_id)).map((r) => ({
      id: r.client_id,
      name: r.name,
      hue: r.hue,
      targetMinutes: r.target_minutes,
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
      plannedMinutes: r.planned_minutes || null,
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
    if (Object.keys(pending.taskUpserts).length || Object.keys(pending.noteUpserts).length) flush();
  }

  let lastSync = 0;
  async function sync() {
    if (mode !== 'cloud') return;
    lastSync = Date.now();
    const ok = await flush();
    if (!ok) return;
    try { await pull(); await pullTimer(); setSync(''); } catch (e) {
      console.warn('Pull failed', e);
      reportSyncError('Pull failed', e);
      setSync('Offline: showing data saved on this device.');
    }
  }

  // ---------- Sound: alarm ----------
  // Scheduled on the audio clock when the timer starts, so it rings at the right
  // moment even if the page's timers are slowed in the background.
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

  function chimeSoft() {
    if (!audioCtx) return;
    [660, 880].forEach((freq, i) => {
      const t = audioCtx.currentTime + i * 0.15;
      const osc = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      osc.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.15, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
      osc.connect(g).connect(audioCtx.destination);
      osc.start(t);
      osc.stop(t + 0.45);
    });
  }

  function askNotifyPermission() {
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }
  }
  function notify(session, message) {
    try {
      if ('Notification' in window && Notification.permission === 'granted' && document.hidden) {
        const n = new Notification("Time's up! ⏰", {
          body: `${session.minutes} min of ${nameOfSession(session)} done. ${message || ''}`.trim(),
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

  // Every change to the running timer goes through here, so other devices hear about it.
  function setTimer(t) {
    timer = t;
    if (t) { t.updatedAt = Date.now(); t.synced = false; }
    else save(KEY_TIMER_CLEARED, Date.now());
    save(KEY_TIMER, timer);
    pushTimer();
    syncNativeAlarm();
  }

  let pushingTimer = Promise.resolve();
  function pushTimer() {
    if (mode !== 'cloud' || !user) return;
    const t = timer;
    pushingTimer = pushingTimer.then(async () => {
      try {
        if (t) {
          const { error } = await sb.from('active_timers').upsert({
            timer_id: t.id,
            task_id: t.taskId,
            task_name: (t.taskName || 'Focus').slice(0, 40),
            status: t.status,
            duration_ms: Math.max(60000, Math.min(14400000, Math.round(t.durationMs))),
            end_at: t.status === 'running' ? new Date(t.endAt).toISOString() : null,
            remaining_ms: t.status === 'paused' ? Math.max(0, Math.round(t.remainingMs)) : null,
            updated_at: new Date(t.updatedAt).toISOString(),
          }, { onConflict: 'user_id' });
          if (error) throw error;
          if (timer === t) { t.synced = true; save(KEY_TIMER, timer); }
        } else {
          const { error } = await sb.from('active_timers').delete().eq('user_id', user.id);
          if (error) throw error;
        }
      } catch (e) {
        reportSyncError('Timer sync failed', e); // offline: reconciled on the next sync
      }
    });
  }

  // Bring this device's timer in line with the one saved in the cloud.
  async function pullTimer() {
    if (mode !== 'cloud' || !user) return;
    const { data: r, error } = await sb.from('active_timers').select('*').eq('user_id', user.id).maybeSingle();
    if (error) throw error;
    const cleared = load(KEY_TIMER_CLEARED, 0);
    if (r) {
      const rUpdated = Date.parse(r.updated_at);
      if (!timer) {
        if (rUpdated > cleared) adoptTimer(r); else pushTimer();
      } else if (rUpdated > (timer.updatedAt || 0) && (r.timer_id !== timer.id || r.status !== timer.status)) {
        adoptTimer(r);
      } else if (!timer.synced) {
        pushTimer();
      }
    } else if (timer) {
      if (timer.synced) {
        // It was stopped or finished on another device.
        timer = null;
        save(KEY_TIMER, null);
        cancelAlarm();
        stopLoop();
        syncNativeAlarm();
        renderAll();
        toast('The timer was stopped on another device.');
      } else {
        pushTimer();
      }
    }
  }

  function adoptTimer(r) {
    timer = {
      id: r.timer_id,
      status: r.status,
      taskId: r.task_id,
      taskName: r.task_name,
      durationMs: r.duration_ms,
      updatedAt: Date.parse(r.updated_at),
      synced: true,
    };
    if (r.status === 'running') timer.endAt = Date.parse(r.end_at);
    else timer.remainingMs = r.remaining_ms;
    save(KEY_TIMER, timer);
    syncNativeAlarm();
    prefs.taskId = timer.taskId;
    save(KEY_PREFS, prefs);
    if (timer.status === 'running') {
      if (remainingMs() <= 0) { completeSession(); return; }
      if (audioCtx) scheduleAlarm(timer.endAt);
      startLoop();
    } else {
      cancelAlarm();
      stopLoop();
    }
    if (activeTab !== 'timer') setTab('timer'); else renderAll();
  }

  function startTimerFor(task, minutes) {
    unlockAudio();
    if (NATIVE) ensureNativeAlarmPermissions();
    const durationMs = minutes * 60000;
    // Notes written before starting were saved under prefs.nextSessionId; use it as this session's id
    const id = prefs.nextSessionId || newId();
    if (prefs.nextSessionId) {
      for (const n of notesOfSession(id)) {
        if (n.taskId !== task.id) putNoteQuiet({ ...n, taskId: task.id, taskName: task.name });
      }
      delete prefs.nextSessionId;
      save(KEY_PREFS, prefs);
    }
    setTimer({ id, status: 'running', taskId: task.id, taskName: task.name, durationMs, endAt: Date.now() + durationMs });
    scheduleAlarm(timer.endAt);
    askNotifyPermission();
    renderTimer();
    startLoop();
  }

  function startOrPause() {
    unlockAudio();
    if (!timer) {
      const task = taskById(prefs.taskId);
      if (!task || task.archived) { setTab('tasks'); return; }
      startTimerFor(task, prefs.minutes);
      return;
    }
    if (timer.status === 'running') {
      const next = { ...timer, status: 'paused', remainingMs: timer.endAt - Date.now() };
      delete next.endAt;
      setTimer(next);
      cancelAlarm();
    } else {
      const next = { ...timer, status: 'running', endAt: Date.now() + timer.remainingMs };
      delete next.remainingMs;
      setTimer(next);
      scheduleAlarm(timer.endAt);
    }
    renderTimer();
    if (timer.status === 'running') startLoop();
  }

  function clearTimer() {
    setTimer(null);
    cancelAlarm();
    stopLoop();
  }

  function discardTimer() {
    clearTimer();
    renderAll();
    toast('Session discarded');
  }

  // Stop early and keep the minutes actually done.
  function stopAndSave() {
    if (!timer) return;
    const elapsedMs = timer.durationMs - Math.max(0, remainingMs());
    const minutes = Math.floor(elapsedMs / 60000);
    const planned = Math.round(timer.durationMs / 60000);
    const task = taskById(timer.taskId) || taskByName(timer.taskName || '');
    const timerId = timer.id || newId();
    const timerTaskName = timer.taskName;
    clearTimer();
    if (minutes < 1) {
      renderAll();
      toast('Less than a minute: nothing saved.');
      return;
    }
    const session = {
      id: timerId, // same id on every device, so the dot is never saved twice
      task: task ? task.name : (timerTaskName || 'Focus'),
      taskId: task ? task.id : null,
      minutes: Math.min(minutes, planned),
      plannedMinutes: planned,
      completedAt: Date.now(),
    };
    const before = task ? progressOf(task) : null;
    addSession(session);
    chimeSoft();
    openEndSheet(session, { early: true, before });
  }

  function resumeTimer() {
    if (!timer || timer.status !== 'running') return;
    if (remainingMs() <= 0) completeSession();
    else startLoop(); // the alarm is re-armed on the next tap (browsers need a gesture for sound)
  }

  function completeSession() {
    const task = taskById(timer.taskId) || taskByName(timer.taskName || '') || null;
    const session = {
      id: timer.id || newId(), // same id on every device, so the dot is never saved twice
      task: task ? task.name : (timer.taskName || 'Focus'),
      taskId: task ? task.id : null,
      minutes: Math.round(timer.durationMs / 60000),
      completedAt: Math.min(Date.now(), timer.endAt), // real end time even if the app was closed
    };
    const finishedLate = Date.now() - timer.endAt > 90 * 1000;
    const already = sessions.some((x) => x.id === session.id);
    setTimer(null);
    stopLoop();
    if (already) { cancelAlarm(); renderAll(); return; } // another device already finished it

    const before = task ? progressOf(task) : null;
    addSession(session);
    if (!finishedLate) {
      if (!alarmNodes.length) scheduleAlarm(Date.now());
      if (navigator.vibrate) navigator.vibrate([400, 200, 400, 200, 400, 200, 400]);
      const msg = openEndSheet(session, { early: false, before });
      notify(session, msg);
    } else {
      toast(`Finished while you were away: +${session.minutes} min of ${session.task}`);
    }
  }

  // ---------- End-of-session sheet ----------
  let endSession = null;
  function openEndSheet(session, { early, before }) {
    endSession = session;
    const task = taskOfSession(session);
    const after = task ? progressOf(task) : null;
    const ctx = {
      task: nameOfSession(session),
      min: session.minutes,
      total: task ? fmtMin(minutesForTask(task, 'total')) : fmtMin(session.minutes),
      left: after ? fmtMin(after.left) : '',
      pct: after ? after.pct : '',
    };
    let kind = 'general';
    if (early) kind = 'early';
    else if (after && after.reached && before && !before.reached) kind = 'reached';
    else if (after && !after.reached && after.pct >= 10 && Math.random() < 0.45) kind = 'goal';
    const message = pickMessage(kind, ctx);

    el.alarmIcon.textContent = early ? '✅' : (kind === 'reached' ? '🏆' : '⏰');
    el.alarmIcon.classList.toggle('ringing', !early);
    el.alarmTitle.textContent = early ? 'Session saved' : "Time's up!";
    el.alarmText.textContent = early
      ? `${session.minutes} of ${session.plannedMinutes} min of ${nameOfSession(session)} saved.`
      : `${session.minutes} min of ${nameOfSession(session)} done. New dot added!`;
    el.alarmMotivation.textContent = message;
    const restartMin = session.plannedMinutes || session.minutes;
    el.alarmRestart.textContent = `↻ Restart ${restartMin} min`;
    el.alarmProgress.innerHTML = '';
    const block = task ? progressBlock(task) : null;
    if (block) el.alarmProgress.appendChild(block);
    el.alarmProgress.classList.toggle('hidden', !block);
    el.alarmSheet.classList.remove('hidden');
    el.alarmRestart.focus();
    return message;
  }
  function closeEndSheet() {
    cancelAlarm();
    el.alarmSheet.classList.add('hidden');
    if (NATIVE && Native.LocalNotifications) Native.LocalNotifications.removeAllDeliveredNotifications().catch(() => {});
  }
  el.alarmRestart.addEventListener('click', () => {
    const s = endSession;
    closeEndSheet();
    const task = s && taskOfSession(s);
    if (task && !task.archived) {
      const minutes = s.plannedMinutes || s.minutes;
      prefs.taskId = task.id;
      prefs.minutes = minutes;
      save(KEY_PREFS, prefs);
      if (activeTab !== 'timer') setTab('timer'); else renderAll();
      startTimerFor(task, minutes);
    }
  });
  el.alarmDone.addEventListener('click', closeEndSheet);

  // ---------- Dots ----------
  const DOT_SIZE = 34;
  function makeDot(s, { small = false, pop = false } = {}) {
    const b = document.createElement('button');
    const planned = s.plannedMinutes || s.minutes;
    const size = DOT_SIZE; // every dot is the same size; a partly done session shows as a partly filled dot
    const hue = s._hue !== undefined ? s._hue : hueOfSession(s);
    const frac = Math.min(1, s.minutes / planned);
    b.className = 'bubble' + (small ? ' small' : '') + (pop ? ' pop' : '') + (frac < 1 ? ' partial' : '');
    b.style.width = b.style.height = `${size}px`;
    b.style.background = frac < 1
      ? `linear-gradient(to top, ${hsl(hue)} ${frac * 100}%, ${hslFaded(hue)} ${frac * 100}%)`
      : hsl(hue);
    if (frac < 1) b.style.setProperty('--ring', hsl(hue));
    b.textContent = s.minutes;
    if (s.id && notesOfSession(s.id).length) b.classList.add('has-notes');
    b.title = frac < 1
      ? `${nameOfSession(s)} · ${s.minutes} of ${planned} min (stopped early) · ${fmtTime(s.completedAt)}`
      : `${nameOfSession(s)} · ${s.minutes} min · ${fmtTime(s.completedAt)}`;
    b.setAttribute('aria-label', b.title);
    if (s.id) b.addEventListener('click', () => openSheet(s));
    return b;
  }

  function historyDays(list, container, { limit = 14, skipToday = true } = {}) {
    const todayK = dayKey(Date.now());
    const groups = new Map();
    for (const s of list) {
      const k = dayKey(s.completedAt);
      if (skipToday && k === todayK) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(s);
    }
    const days = [...groups.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, limit);
    container.innerHTML = '';
    for (const [, items] of days) {
      const total = items.reduce((a, s) => a + s.minutes, 0);
      const day = document.createElement('div');
      day.className = 'day';
      const head = document.createElement('div');
      head.className = 'day-head';
      head.innerHTML = '<span class="d"></span><span class="t"></span>';
      head.querySelector('.d').textContent = fmtDay(items[0].completedAt);
      head.querySelector('.t').textContent = fmtMin(total);
      const wrap = document.createElement('div');
      wrap.className = 'bubbles';
      items.forEach((s) => wrap.appendChild(makeDot(s, { small: true })));
      day.append(head, wrap);
      container.appendChild(day);
    }
    return days.length;
  }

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
  function taskStats(task) {
    const n = sessionsOf(task).length;
    return [
      statCell('Today', fmtMin(minutesForTask(task, 'day'))),
      statCell('All time', fmtMin(minutesForTask(task, 'total'))),
      statCell(n === 1 ? 'Dot' : 'Dots', String(n)),
    ];
  }

  // ---------- Render: tasks tab ----------
  function renderToday(newSessionId) {
    if (!el.todayBubbles) return; // the Today card was removed from the Tasks page
    const todayK = dayKey(Date.now());
    const today = sessions.filter((s) => dayKey(s.completedAt) === todayK);
    const totalMin = today.reduce((a, s) => a + s.minutes, 0);
    el.todayBubbles.innerHTML = '';
    today.forEach((s) => el.todayBubbles.appendChild(makeDot(s, { pop: s.id === newSessionId })));
    el.todayEmpty.classList.toggle('hidden', today.length > 0);
    el.todayTotal.textContent = `${fmtMin(totalMin)}${today.length ? ` · ${today.length} ${today.length === 1 ? 'dot' : 'dots'}` : ''}`;
  }

  function taskCardEl(task) {
    const card = document.createElement('div');
    card.className = 'task-card tinted';
    card.style.setProperty('--hue', task.hue);
    card.tabIndex = 0;
    card.setAttribute('role', 'button');
    card.setAttribute('aria-label', `Open ${task.name}`);
    if (timer && timer.taskId === task.id) card.classList.add('running');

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
    target.textContent = timer && timer.taskId === task.id
      ? (timer.status === 'running' ? '● Running' : 'Paused')
      : (task.targetMinutes ? `Target ${fmtHours(task.targetMinutes)}` : 'No target');
    const edit = document.createElement('button');
    edit.className = 'icon-btn small-icon';
    edit.setAttribute('aria-label', `Edit ${task.name}`);
    edit.title = 'Edit task';
    edit.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg>';
    edit.addEventListener('click', (e) => { e.stopPropagation(); openTaskSheet(task); });
    head.append(dot, name, target, edit);
    card.appendChild(head);

    const block = progressBlock(task, { compact: true });
    if (block) card.appendChild(block);

    const stats = document.createElement('div');
    stats.className = 'mini-stats';
    stats.append(...taskStats(task));
    card.appendChild(stats);

    const go = document.createElement('div');
    go.className = 'task-card-go';
    go.textContent = timer && timer.taskId === task.id ? 'Open timer ›' : '▶ Start timer';
    card.appendChild(go);

    card.addEventListener('click', () => openTask(task));
    card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTask(task); } });
    return card;
  }

  function renderTasksTab(newSessionId) {
    renderToday(newSessionId);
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
      const actions = document.createElement('span');
      const restore = document.createElement('button');
      restore.className = 'link-btn tiny';
      restore.textContent = 'Restore';
      restore.addEventListener('click', () => { saveTaskAndSync({ ...t, archived: false }); toast(`${t.name} restored`); });
      const edit = document.createElement('button');
      edit.className = 'link-btn tiny';
      edit.textContent = 'Edit';
      edit.addEventListener('click', () => openTaskSheet(t));
      actions.append(restore, edit);
      row.append(name, actions);
      el.archivedList.appendChild(row);
    }
  }

  // ---------- Render: timer tab (selected task) ----------
  function renderTimer() {
    renderSessionNotes();
    const selected = taskById(prefs.taskId);
    const running = timer ? (taskById(timer.taskId) || { id: timer.taskId, name: timer.taskName, hue: hueFromName(timer.taskName || '') }) : null;
    const task = running || selected;
    const total = timer ? timer.durationMs : prefs.minutes * 60000;
    const rem = Math.max(0, remainingMs());

    el.timeText.textContent = fmtClock(rem);
    el.ringFg.style.strokeDashoffset = CIRC * (1 - (total ? rem / total : 1));
    el.ringFg.style.stroke = task ? hsl(task.hue) : 'var(--accent)';

    if (!timer) {
      el.ringTask.textContent = 'Ready';
      el.startBtn.textContent = '▶ Start';
    } else if (timer.status === 'running') {
      el.ringTask.textContent = 'Focus…';
      el.startBtn.textContent = '❚❚ Pause';
    } else {
      el.ringTask.textContent = 'Paused';
      el.startBtn.textContent = '▶ Resume';
    }
    el.stopBtn.classList.toggle('hidden', !timer);
    el.resetBtn.classList.toggle('hidden', !timer);
    if (!timer) disarm(el.resetBtn);

    const locked = !!timer;
    el.customMin.disabled = locked;
    el.durationChips.querySelectorAll('.chip').forEach((b) => { b.disabled = locked; });

    document.title = timer && timer.status === 'running' ? `${fmtClock(rem)} · ${task ? task.name : ''}` : 'Deepdots';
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

  function renderTimerTab(newSessionId) {
    const task = timer ? taskById(timer.taskId) : taskById(prefs.taskId);
    el.timerEmpty.classList.toggle('hidden', !!task);
    el.timerBody.classList.toggle('hidden', !task);
    renderTimer();
    renderDurationChips();
    if (!task) return;

    el.tvDot.style.background = hsl(task.hue);
    el.timerBody.style.setProperty('--hue', task.hue);
    el.tvName.textContent = task.name;

    el.taskCard.innerHTML = '';
    const block = progressBlock(task);
    if (block) {
      el.taskCard.appendChild(block);
    } else {
      const row = document.createElement('div');
      row.className = 'progress-label';
      const left = document.createElement('span');
      left.textContent = `${fmtMin(minutesForTask(task, 'total'))} so far`;
      const set = document.createElement('button');
      set.className = 'link-btn tiny';
      set.textContent = 'Set a target';
      set.addEventListener('click', () => openTaskSheet(task, { focusTarget: true }));
      row.append(left, set);
      el.taskCard.appendChild(row);
    }
    el.taskCard.classList.remove('hidden');

    el.tvStats.innerHTML = '';
    el.tvStats.append(...taskStats(task));

    const list = sessionsOf(task);
    const todayK = dayKey(Date.now());
    const today = list.filter((s) => dayKey(s.completedAt) === todayK);
    el.tvTodayName.textContent = task.name;
    el.tvTodayTotal.textContent = today.length ? fmtMin(today.reduce((a, s) => a + s.minutes, 0)) : '';
    el.tvTodayDots.innerHTML = '';
    today.forEach((s) => el.tvTodayDots.appendChild(makeDot(s, { pop: s.id === newSessionId })));
    el.tvTodayEmpty.classList.toggle('hidden', today.length > 0);

    // Total dots: every dot of this task, newest first (the box shows 3 rows, then scrolls)
    el.tvHistory.innerHTML = '';
    [...list].sort((a, b) => b.completedAt - a.completedAt)
      .forEach((s) => el.tvHistory.appendChild(makeDot(s, { pop: s.id === newSessionId })));
    el.tvHistory.scrollTop = 0;
    el.tvAllTotal.textContent = list.length ? `${list.length} · ${fmtMin(list.reduce((a, s) => a + s.minutes, 0))}` : '';
    el.tvHistoryEmpty.classList.toggle('hidden', list.length > 0);
  }

  // ---------- Task sheet (create / edit) ----------
  let editingTask = null;
  function openTaskSheet(task, { focusTarget = false } = {}) {
    editingTask = task;
    el.taskSheetTitle.textContent = task ? 'Edit task' : 'New task';
    el.taskName.value = task ? task.name : '';
    el.targetHours.value = task && task.targetMinutes ? +(task.targetMinutes / 60).toFixed(2) : '';
    el.taskFormError.classList.add('hidden');
    el.taskDangerZone.classList.toggle('hidden', !task);
    disarm(el.taskDelete);
    el.taskArchive.textContent = task && task.archived ? 'Restore' : 'Archive';

    el.taskSheetSummary.innerHTML = '';
    if (task) {
      const stats = document.createElement('div');
      stats.className = 'mini-stats';
      stats.append(...taskStats(task));
      el.taskSheetSummary.appendChild(stats);
    }
    el.taskSheetSummary.classList.toggle('hidden', !task);

    el.taskSheet.classList.remove('hidden');
    setTimeout(() => (focusTarget ? el.targetHours : el.taskName).focus(), 50);
  }
  function closeTaskSheet() {
    editingTask = null;
    disarm(el.taskDelete);
    el.taskSheet.classList.add('hidden');
  }
  function taskFormError(msg) {
    el.taskFormError.textContent = msg;
    el.taskFormError.classList.remove('hidden');
  }

  el.taskForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = el.taskName.value.trim();
    if (!name) return taskFormError('Give the task a name.');
    const clash = tasks.find((t) => t.name.toLowerCase() === name.toLowerCase() && (!editingTask || t.id !== editingTask.id));
    if (clash && !clash.archived) return taskFormError(`You already have a task called "${clash.name}".`);

    let targetMinutes = null;
    const raw = el.targetHours.value.trim();
    if (raw) {
      const hours = Number(raw);
      if (!(hours > 0)) return taskFormError('Enter the target as a number of hours, for example 50 or 2.5.');
      targetMinutes = Math.round(hours * 60);
    }

    let task;
    if (editingTask) {
      task = { ...editingTask, name, targetMinutes };
    } else if (clash && clash.archived) {
      task = { ...clash, name, targetMinutes, archived: false }; // re-use the archived task
    } else {
      task = makeTask(name, targetMinutes);
    }
    const isNew = !editingTask;
    closeTaskSheet();
    saveTaskAndSync(task);
    if (isNew) {
      toast(`"${task.name}" created. Tap it to start the timer.`);
    }
  });

  el.taskCancel.addEventListener('click', closeTaskSheet);

  el.taskArchive.addEventListener('click', () => {
    if (!editingTask) return;
    if (timer && timer.taskId === editingTask.id) return taskFormError('Stop the timer for this task first.');
    const t = { ...editingTask, archived: !editingTask.archived };
    closeTaskSheet();
    saveTaskAndSync(t);
    if (t.archived && prefs.taskId === t.id && activeTab === 'timer') setTab('tasks');
    toast(t.archived ? `${t.name} archived. Its dots are kept.` : `${t.name} restored`);
  });

  el.taskDelete.addEventListener('click', () => {
    if (!editingTask) return;
    if (timer && timer.taskId === editingTask.id) return taskFormError('Stop the timer for this task first.');
    const n = sessionsOf(editingTask).length;
    const nn = notes.filter((x) => taskOfNote(x) === editingTask).length;
    armConfirm(el.taskDelete, n || nn
      ? `Tap again: delete task, its ${n} ${n === 1 ? 'dot' : 'dots'}${nn ? ` and ${nn} ${nn === 1 ? 'note' : 'notes'}` : ''} forever`
      : 'Tap again to delete forever', () => {
      const t = editingTask;
      closeTaskSheet();
      const removed = deleteTask(t);
      if (activeTab === 'timer') setTab('tasks');
      toast(`"${t.name}" deleted${removed ? ` with ${removed} ${removed === 1 ? 'dot' : 'dots'}` : ''}.`);
    });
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

    const n = historyDays(sessions, el.history, { limit: 14 });
    el.historyEmpty.classList.toggle('hidden', n > 0);
    const weekAgo = startOfDay(Date.now());
    weekAgo.setDate(weekAgo.getDate() - 6);
    const weekMin = sessions.filter((s) => s.completedAt >= weekAgo.getTime()).reduce((a, s) => a + s.minutes, 0);
    el.weekTotal.textContent = weekMin ? `7 days: ${fmtMin(weekMin)}` : '';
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
    if (activeTab === 'tasks') renderTasksTab(newSessionId);
    if (activeTab === 'timer') renderTimerTab(newSessionId);
    if (activeTab === 'stats') renderStats();
    if (activeTab === 'friends') renderFriends();
    if (activeTab === 'notes') renderNotesTab();
    renderSessionNotes();
    if (activeTab !== 'timer') renderTimer(); // keeps the tab title up to date
  }

  // ---------- Export / delete ----------
  function download(filename, text, type) {
    if (NATIVE) { nativeShareFile(filename, text); return; }
    const blob = new Blob([text], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  const iso = (ts) => new Date(ts).toISOString();
  const sortedSessions = () => [...sessions].sort((a, b) => a.completedAt - b.completedAt);

  function exportJson() {
    const data = {
      app: 'Deepdots',
      version: APP_VERSION,
      exportedAt: new Date().toISOString(),
      account: user ? { email: user.email } : 'guest (this device only)',
      tasks: tasks.map((t) => ({
        id: t.id, name: t.name,
        targetHours: t.targetMinutes ? t.targetMinutes / 60 : null,
        archived: !!t.archived, createdAt: iso(t.createdAt),
        totalMinutes: minutesForTask(t, 'total'),
      })),
      sessions: sortedSessions().map((s) => ({
        id: s.id, task: nameOfSession(s), minutes: s.minutes,
        plannedMinutes: s.plannedMinutes || s.minutes,
        stoppedEarly: !!(s.plannedMinutes && s.minutes < s.plannedMinutes),
        completedAt: iso(s.completedAt),
      })),
      notes: [...notes].sort((a, b) => a.createdAt - b.createdAt).map((n) => ({
        id: n.id, task: taskOfNote(n) ? taskOfNote(n).name : n.taskName, sessionId: n.sessionId,
        text: n.body, private: !!n.private, createdAt: iso(n.createdAt), updatedAt: iso(n.updatedAt),
      })),
    };
    download(`deepdots-export-${dayKey(Date.now())}.json`, JSON.stringify(data, null, 2), 'application/json');
    toast('Your data was downloaded');
  }

  function exportCsv() {
    const cell = (v) => {
      let x = String(v === null || v === undefined ? '' : v);
      if (/^[=+\-@]/.test(x)) x = `'${x}`; // keep spreadsheets from running it as a formula
      return /[",\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x;
    };
    const rows = [['date', 'time', 'task', 'minutes', 'planned_minutes', 'stopped_early', 'notes']];
    for (const s of sortedSessions()) {
      const d = new Date(s.completedAt);
      rows.push([
        dayKey(s.completedAt),
        `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`,
        nameOfSession(s), s.minutes, s.plannedMinutes || s.minutes,
        s.plannedMinutes && s.minutes < s.plannedMinutes ? 'yes' : 'no',
        notesOfSession(s.id).map((n) => `[${fmtTime(n.createdAt)}] ${n.body}`).join(' | '),
      ]);
    }
    download(`deepdots-sessions-${dayKey(Date.now())}.csv`, '\ufeff' + rows.map((r) => r.map(cell).join(',')).join('\r\n'), 'text/csv;charset=utf-8');
    toast(`${rows.length - 1} sessions downloaded`);
  }

  function forgetLocalTimer() {
    timer = null;
    save(KEY_TIMER, null);
    cancelAlarm();
    stopLoop();
    syncNativeAlarm();
  }

  function deleteGuestData() {
    [KEY_GUEST, KEY_GUEST_TASKS, KEY_GUEST_NOTES, KEY_PREFS, KEY_RECENT_MSGS].forEach((k) => save(k, null));
    forgetLocalTimer();
    sessions = [];
    tasks = [];
    notes = [];
    prefs = { taskId: null, minutes: 25 };
    closeSheets();
    setTab('tasks');
    toast('All data on this device was erased.');
  }

  async function deleteAccount() {
    el.deleteAccountBtn.disabled = true;
    const { error } = await sb.rpc('delete_my_account');
    el.deleteAccountBtn.disabled = false;
    if (error) {
      reportError('delete_my_account failed', error.message);
      toast(navigator.onLine ? `Could not delete the account: ${error.message}` : 'You are offline. Connect to the internet and try again.');
      return;
    }
    const uid = user.id;
    [cacheKey(uid), taskCacheKey(uid), noteCacheKey(uid), pendingKey(uid), KEY_PREFS, KEY_TIMER_CLEARED].forEach((k) => save(k, null));
    forgetLocalTimer();
    closeSheets();
    try { await sb.auth.signOut({ scope: 'local' }); } catch { /* the account is already gone */ }
    try { Object.keys(localStorage).filter((k) => /^sb-.*-auth-token/.test(k)).forEach((k) => localStorage.removeItem(k)); } catch { /* ignore */ }
    sessions = [];
    tasks = [];
    notes = [];
    prefs = { taskId: null, minutes: 25 };
    showAuth();
    toast('Your account and all its data were deleted.');
  }


  // ---------- Friends & sharing ----------
  // All of this goes through database functions (supabase/migration_005_friends.sql):
  // friends only ever get a summary, and only after the owner said yes.
  let shares = [];   // my_shares(): every share I'm part of
  let friends = [];  // friends_progress(): people who share with me
  let friendsLoadedAt = 0;
  let friendsTimerId = null;
  let friendsLoading = null;

  async function initSharing() {
    if (mode !== 'cloud' || !sb.rpc) return;
    try {
      await sb.rpc('claim_shares');
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) sb.rpc('set_my_timezone', { tz }).then(() => {}, () => {});
    } catch { /* offline */ }
    loadFriends({ quiet: true });
  }

  async function loadFriends({ quiet = false } = {}) {
    if (mode !== 'cloud' || !sb.rpc) { renderFriends(); return; }
    if (friendsLoading) return friendsLoading;
    friendsLoading = (async () => {
      try {
        const [a, b] = await Promise.all([sb.rpc('my_shares'), sb.rpc('friends_progress')]);
        if (a.error) throw a.error;
        if (b.error) throw b.error;
        shares = a.data || [];
        friends = b.data || [];
        friendsLoadedAt = Date.now();
      } catch (e) {
        reportSyncError('Friends load failed', e);
        if (!quiet && activeTab === 'friends') toast(navigator.onLine ? "Couldn't load friends. Try again." : 'You are offline.');
      } finally {
        friendsLoading = null;
        renderFriendsBadge();
        if (activeTab === 'friends') renderFriends();
      }
    })();
    return friendsLoading;
  }

  function startFriendsRefresh() {
    if (friendsTimerId) return;
    let tick = 0;
    friendsTimerId = setInterval(() => {
      if (document.hidden) return;
      tick++;
      if (tick % 2 === 0) loadFriends({ quiet: true }); // every 60 s
      else renderFriends();                          // keep "min left" fresh
    }, 30000);
  }
  function stopFriendsRefresh() { clearInterval(friendsTimerId); friendsTimerId = null; }

  const incoming = () => shares.filter((x) => x.status === 'pending' && !x.mine);
  function renderFriendsBadge() {
    const n = mode === 'cloud' ? incoming().length : 0;
    el.friendsBadge.textContent = n;
    el.friendsBadge.classList.toggle('hidden', n === 0);
  }

  function avatarEl(name, url, cls = 'small') {
    const a = document.createElement('div');
    a.className = `avatar ${cls}`;
    if (url) {
      const img = document.createElement('img');
      img.src = url; img.alt = ''; img.referrerPolicy = 'no-referrer';
      a.appendChild(img);
    } else {
      a.textContent = (name || '?').trim().charAt(0).toUpperCase();
    }
    return a;
  }
  function miniBtn(label, cls, onClick) {
    const b = document.createElement('button');
    b.className = `btn mini ${cls}`;
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }
  function requestRow(x, text, actions) {
    const row = document.createElement('div');
    row.className = 'request';
    row.appendChild(avatarEl(x.name || x.email, x.avatar));
    const who = document.createElement('div');
    who.className = 'who';
    const strong = document.createElement('strong');
    strong.textContent = x.name || x.email;
    who.append(strong, document.createTextNode(` ${text}`));
    if (x.name) { const sm = document.createElement('small'); sm.textContent = x.email; who.appendChild(sm); }
    const act = document.createElement('div');
    act.className = 'actions';
    actions.forEach((a) => act.appendChild(a));
    row.append(who, act);
    return row;
  }

  async function callShare(fn, args, okMsg) {
    try {
      const { data, error } = await sb.rpc(fn, args);
      if (error) throw error;
      if (okMsg) toast(typeof okMsg === 'function' ? okMsg(data) : okMsg);
      await loadFriends({ quiet: true });
      return data;
    } catch (e) {
      reportSyncError(`${fn} failed`, e);
      toast(e && e.message && !/fetch/i.test(e.message) ? e.message : 'Something went wrong. Check your connection.');
      return null;
    }
  }

  // "a2 b" -> list of the last 7 dates (YYYY-MM-DD) ending at todayDate
  function lastDays(todayDate, n) {
    const out = [];
    const base = Date.parse(`${todayDate}T00:00:00Z`);
    for (let i = n - 1; i >= 0; i--) out.push(new Date(base - i * 86400000).toISOString().slice(0, 10));
    return out;
  }
  function friendStreak(f) {
    const byDay = new Map(f.days.map((d) => [d.date, d.minutes]));
    let i = byDay.get(f.todayDate) ? 0 : 1;
    let n = 0;
    const base = Date.parse(`${f.todayDate}T00:00:00Z`);
    for (;; i++) {
      const k = new Date(base - i * 86400000).toISOString().slice(0, 10);
      if (!byDay.get(k)) break;
      n++;
    }
    return n;
  }

  function liveStatus(f) {
    const span = document.createElement('span');
    span.className = 'live';
    const t = f.timer;
    if (t && t.status === 'running' && Date.parse(t.endAt) > Date.now()) {
      const left = Math.max(1, Math.ceil((Date.parse(t.endAt) - Date.now()) / 60000));
      span.classList.add('on');
      span.textContent = `Focusing on ${t.task} · ${left} min left`;
    } else if (t && t.status === 'paused') {
      span.textContent = `❚❚ Paused · ${t.task}`;
    } else if (f.today.length) {
      const last = f.today[f.today.length - 1];
      const mins = Math.round((Date.now() - Date.parse(last.at)) / 60000);
      span.textContent = mins < 60 ? `Last session ${mins} min ago` : `Last session at ${fmtTime(Date.parse(last.at))}`;
    } else {
      span.textContent = 'No sessions yet today';
    }
    return span;
  }

  function friendCard(f) {
    const card = document.createElement('div');
    card.className = 'friend-card';

    const head = document.createElement('div');
    head.className = 'friend-head';
    const info = document.createElement('div');
    const nm = document.createElement('div'); nm.className = 'friend-name'; nm.textContent = f.name;
    const sub = document.createElement('div'); sub.className = 'friend-sub'; sub.textContent = f.email;
    info.append(nm, sub);
    head.append(avatarEl(f.name, f.avatar, 'mid'), info);
    card.append(head, liveStatus(f));

    const todayMin = f.today.reduce((a, x) => a + x.minutes, 0);
    const week = lastDays(f.todayDate, 7);
    const byDay = new Map(f.days.map((d) => [d.date, d.minutes]));
    const weekMin = week.reduce((a, d) => a + (byDay.get(d) || 0), 0);
    const streak = friendStreak(f);
    const stats = document.createElement('div');
    stats.className = 'mini-stats';
    stats.append(
      statCell('Today', fmtMin(todayMin)),
      statCell(f.today.length === 1 ? 'Dot' : 'Dots', String(f.today.length)),
      statCell('7 days', fmtMin(weekMin)),
      statCell('Streak', `${streak} ${streak === 1 ? 'day' : 'days'}`),
    );
    card.appendChild(stats);

    if (f.today.length) {
      const dots = document.createElement('div');
      dots.className = 'bubbles';
      for (const x of f.today) {
        const d = makeDot({ id: '', task: x.task, minutes: x.minutes, plannedMinutes: x.planned, completedAt: Date.parse(x.at), _hue: x.hue }, { small: true });
        d.disabled = true;
        dots.appendChild(d);
      }
      card.appendChild(dots);
      const byTask = new Map();
      for (const x of f.today) {
        const v = byTask.get(x.task) || { name: x.task, color: hsl(x.hue), minutes: 0 };
        v.minutes += x.minutes;
        byTask.set(x.task, v);
      }
      const rows = [...byTask.values()].sort((a, b) => b.minutes - a.minutes);
      const br = document.createElement('div');
      br.className = 'breakdown';
      rows.forEach((r) => br.appendChild(breakdownRow(r.name, r.color, r.minutes, rows[0].minutes)));
      card.appendChild(br);
    }

    if (f.notes && f.notes.length) {
      const wrap = document.createElement('div');
      wrap.className = 'friend-notes';
      const t = document.createElement('div');
      t.className = 'friend-notes-title';
      t.textContent = "📝 Today's notes";
      wrap.appendChild(t);
      for (const n of f.notes) {
        const d = document.createElement('div');
        d.className = 'note';
        const top = document.createElement('div');
        top.className = 'note-top';
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.style.setProperty('--hue', n.hue);
        tag.textContent = n.task;
        const when = document.createElement('span');
        when.textContent = fmtTime(Date.parse(n.at));
        top.append(tag, when);
        const body = document.createElement('div');
        body.className = 'note-body';
        body.textContent = n.body;
        d.append(top, body);
        wrap.appendChild(d);
      }
      card.appendChild(wrap);
    }

    const max = Math.max(1, ...week.map((d) => byDay.get(d) || 0));
    const bars = document.createElement('div');
    bars.className = 'week-bars';
    bars.setAttribute('aria-label', `Last 7 days: ${fmtMin(weekMin)}`);
    week.forEach((d, i) => {
      const m = byDay.get(d) || 0;
      const col = document.createElement('div');
      col.className = 'wb' + (m ? '' : ' zero') + (i === 6 ? ' today' : '');
      col.title = `${new Date(`${d}T12:00:00Z`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}: ${fmtMin(m)}`;
      const bar = document.createElement('span');
      bar.style.height = `${Math.max(3, (m / max) * 100)}%`;
      const lab = document.createElement('small');
      lab.textContent = new Date(`${d}T12:00:00Z`).toLocaleDateString([], { weekday: 'narrow', timeZone: 'UTC' });
      col.append(bar, lab);
      bars.appendChild(col);
    });
    card.appendChild(bars);

    const foot = document.createElement('div');
    foot.className = 'friend-foot';
    const back = shares.find((x) => x.role === 'owner' && x.email === f.email);
    if (back && back.status === 'accepted') {
      const m = document.createElement('span'); m.className = 'mutual'; m.textContent = '✓ You share with each other';
      foot.appendChild(m);
    } else if (back) {
      const m = document.createElement('span'); m.className = 'muted-note';
      m.textContent = back.mine ? 'Shared back · waiting for them' : 'They asked to see yours (see Requests)';
      foot.appendChild(m);
    } else {
      foot.appendChild(miniBtn('Share mine back', 'primary', () => callShare('share_with', { friend_email: f.email },
        (r) => (r === 'accepted' ? `${f.name} can now see your progress too.` : `Sent. ${f.name} will see it next time.`))));
    }
    const stop = document.createElement('button');
    stop.className = 'link-btn tiny';
    stop.textContent = 'Stop seeing';
    stop.addEventListener('click', () => armConfirm(stop, 'Tap again to stop seeing', () =>
      callShare('remove_share', { share_id: f.shareId }, `You no longer see ${f.name}'s progress.`)));
    foot.appendChild(stop);
    card.appendChild(foot);
    return card;
  }

  function renderFriends() {
    const guest = mode !== 'cloud';
    el.friendsGuest.classList.toggle('hidden', !guest || !CLOUD_READY);
    el.friendsBody.classList.toggle('hidden', guest);
    if (guest) return;

    // Requests: ones waiting for me first, then ones I sent
    el.requestsList.innerHTML = '';
    for (const x of incoming()) {
      if (x.role === 'viewer') {
        el.requestsList.appendChild(requestRow(x, 'wants to share their progress with you.', [
          miniBtn('Accept', 'primary', () => callShare('respond_share', { share_id: x.id, accept: true }, `You can now see ${x.name || x.email}'s progress.`)),
          miniBtn('Decline', 'ghost', () => callShare('respond_share', { share_id: x.id, accept: false }, 'Declined.')),
        ]));
      } else {
        el.requestsList.appendChild(requestRow(x, 'wants to see your progress.', [
          miniBtn('Allow', 'primary', () => callShare('respond_share', { share_id: x.id, accept: true }, `${x.name || x.email} can now see your progress.`)),
          miniBtn('Decline', 'ghost', () => callShare('respond_share', { share_id: x.id, accept: false }, 'Declined.')),
        ]));
      }
    }
    for (const x of shares.filter((y) => y.status === 'pending' && y.mine && y.role === 'viewer')) {
      el.requestsList.appendChild(requestRow(x, '· waiting for them to approve your request.', [
        miniBtn('Cancel', 'ghost', () => callShare('remove_share', { share_id: x.id }, 'Request cancelled.')),
      ]));
    }
    el.requestsCard.classList.toggle('hidden', !el.requestsList.children.length);

    el.friendsList.innerHTML = '';
    friends.forEach((f) => el.friendsList.appendChild(friendCard(f)));
    el.friendsEmpty.classList.toggle('hidden', friends.length > 0);

    el.viewersList.innerHTML = '';
    for (const x of shares.filter((y) => y.role === 'owner' && (y.status === 'accepted' || y.mine))) {
      if (x.status === 'accepted') {
        el.viewersList.appendChild(requestRow(x, 'can see your progress.', [
          miniBtn('Remove', 'ghost', function () {
            armConfirm(this, 'Sure?', () => callShare('remove_share', { share_id: x.id }, `${x.name || x.email} can no longer see your progress.`));
          }),
        ]));
      } else {
        el.viewersList.appendChild(requestRow(x, '· invitation sent, waiting for them to accept.', [
          miniBtn('Cancel', 'ghost', () => callShare('remove_share', { share_id: x.id }, 'Invitation cancelled.')),
        ]));
      }
    }
    el.viewersEmpty.classList.toggle('hidden', el.viewersList.children.length > 0);
  }

  el.friendForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const action = (e.submitter && e.submitter.dataset.action) || 'share';
    const email = el.friendEmail.value.trim().toLowerCase();
    el.friendError.classList.add('hidden');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      el.friendError.textContent = 'Enter a valid email address, like friend@gmail.com.';
      el.friendError.classList.remove('hidden');
      return;
    }
    const buttons = el.friendForm.querySelectorAll('button');
    buttons.forEach((b) => { b.disabled = true; });
    const result = action === 'share'
      ? await callShare('share_with', { friend_email: email }, (r) => ({
          accepted: `Done! ${email} can now see your progress.`,
          already: `${email} can already see your progress.`,
        }[r] || `Invitation sent. ${email} will see it next time they open Deepdots.`))
      : await callShare('ask_to_see', { friend_email: email }, (r) => ({
          accepted: `You can now see ${email}'s progress.`,
          already: `You can already see ${email}'s progress.`,
        }[r] || `Request sent. You'll see their progress once they approve.`));
    buttons.forEach((b) => { b.disabled = false; });
    if (result) el.friendEmail.value = '';
  });

  el.copyInvite.addEventListener('click', async () => {
    const text = "I'm tracking my focus time on Deepdots. Join me, then we can see each other's progress: https://deepdots.netlify.app";
    try {
      if (NATIVE && Native.Share) { await Native.Share.share({ title: 'Deepdots', text, dialogTitle: 'Invite a friend' }); return; }
      if (navigator.share) { await navigator.share({ title: 'Deepdots', text }); return; }
      await navigator.clipboard.writeText(text);
      toast('Invite message copied. Paste it in WhatsApp or email.');
    } catch { /* share sheet closed */ }
  });
  el.friendsRefresh.addEventListener('click', () => loadFriends());
  el.friendsSignIn.addEventListener('click', signInWithGoogle);



  // ---------- Notes ----------
  // A note belongs to a task and (usually) to a dot: sessionId = the session's id,
  // which is the same as the running timer's id, so notes written while the timer
  // runs automatically belong to the dot it becomes.
  const NOTE_MAX = 1000;
  const noteFilter = { task: 'all', q: '' };
  const fmtStamp = (ts) => new Date(ts).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

  function makeNote({ body, sessionId = null, taskId = null, taskName = 'Focus', isPrivate = false }) {
    const now = Date.now();
    return { id: newId(), sessionId, taskId, taskName: String(taskName).slice(0, 40), body: body.slice(0, NOTE_MAX), private: !!isPrivate, createdAt: now, updatedAt: now };
  }
  const notesOfSession = (sid) => (sid ? notes.filter((n) => n.sessionId === sid) : []).sort((a, b) => a.createdAt - b.createdAt);
  function taskOfNote(n) { return (n.taskId && taskById(n.taskId)) || taskByName(n.taskName || '') || null; }
  function hueOfNote(n) { const t = taskOfNote(n); return t ? t.hue : hueFromName(n.taskName || ''); }

  function putNoteQuiet(n) {
    n.updatedAt = Date.now();
    const i = notes.findIndex((x) => x.id === n.id);
    if (i >= 0) notes[i] = n; else notes.push(n);
    if (mode === 'cloud') pending.noteUpserts[n.id] = n;
    persist();
  }
  function putNote(n) {
    n.updatedAt = Date.now();
    const i = notes.findIndex((x) => x.id === n.id);
    if (i >= 0) notes[i] = n; else notes.push(n);
    if (mode === 'cloud') pending.noteUpserts[n.id] = n;
    persist();
    renderAll();
    if (mode === 'cloud') flush();
  }
  function queueNoteDeletes(ids) {
    if (!ids.length) return;
    const set = new Set(ids);
    notes = notes.filter((n) => !set.has(n.id));
    if (mode === 'cloud') {
      for (const id of ids) {
        if (pending.noteUpserts[id]) delete pending.noteUpserts[id];
        pending.noteDeletes.push(id);
      }
    }
  }
  function deleteNote(id) {
    queueNoteDeletes([id]);
    persist();
    renderAll();
    if (mode === 'cloud') flush();
  }

  function noteEl(n, { showTask = true, showSession = false } = {}) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'note';
    const top = document.createElement('div');
    top.className = 'note-top';
    if (showTask) {
      const tag = document.createElement('span');
      tag.className = 'tag';
      tag.style.setProperty('--hue', hueOfNote(n));
      tag.textContent = taskOfNote(n) ? taskOfNote(n).name : n.taskName;
      top.appendChild(tag);
    }
    const when = document.createElement('span');
    when.textContent = fmtStamp(n.createdAt) + (n.updatedAt - n.createdAt > 60000 ? ' · edited' : '');
    top.appendChild(when);
    if (showSession) {
      const s = sessions.find((x) => x.id === n.sessionId);
      const info = document.createElement('span');
      info.className = 'note-dot-info';
      if (s) info.textContent = `· ${s.minutes}${s.plannedMinutes && s.minutes < s.plannedMinutes ? ` of ${s.plannedMinutes}` : ''} min session`;
      else if (timer && n.sessionId === timer.id) info.textContent = '· session in progress';
      else if (n.sessionId && n.sessionId === prefs.nextSessionId) info.textContent = '· for your next session';
      if (info.textContent) top.appendChild(info);
    }
    if (n.private) {
      const lock = document.createElement('span');
      lock.className = 'lock';
      lock.title = 'Private: never shown to friends';
      lock.textContent = '🔒';
      top.appendChild(lock);
    }
    const body = document.createElement('div');
    body.className = 'note-body';
    body.textContent = n.body;
    b.append(top, body);
    b.addEventListener('click', () => openNoteSheet(n));
    return b;
  }

  // ----- note sheet -----
  let noteCtx = null; // { note } for editing, or { sessionId, taskId, taskName } for a new one
  function openNoteSheet(note, ctx = {}) {
    noteCtx = note ? { note } : ctx;
    const isNew = !note;
    el.noteSheetTitle.textContent = isNew ? 'New note' : 'Edit note';
    el.noteBody.value = note ? note.body : '';
    el.notePrivate.checked = note ? !!note.private : false;
    el.noteError.classList.add('hidden');
    el.noteDelete.classList.toggle('hidden', isNew);
    disarm(el.noteDelete);
    el.noteWhen.textContent = note ? fmtStamp(note.createdAt) : `Now · ${fmtStamp(Date.now())}`;

    // Task: fixed for notes on a dot or a running timer; choosable for a free note
    const fixedTaskName = note ? (taskOfNote(note) ? taskOfNote(note).name : note.taskName) : ctx.taskName;
    const choose = !note && !ctx.taskName;
    el.noteTaskSelect.classList.toggle('hidden', !choose);
    el.noteTaskTag.classList.toggle('hidden', choose);
    if (choose) {
      el.noteTaskSelect.innerHTML = '';
      for (const t of activeTasks()) {
        const o = document.createElement('option');
        o.value = t.id; o.textContent = t.name;
        el.noteTaskSelect.appendChild(o);
      }
      const pre = noteFilter.task !== 'all' ? noteFilter.task : prefs.taskId;
      if (pre && taskById(pre)) el.noteTaskSelect.value = pre;
    } else {
      el.noteTaskTag.textContent = fixedTaskName || 'Focus';
      el.noteTaskTag.style.setProperty('--hue', note ? hueOfNote(note) : (taskById(ctx.taskId) || { hue: hueFromName(fixedTaskName || '') }).hue);
    }
    el.noteShareHint.textContent = mode === 'cloud'
      ? (shareNotes ? 'Friends who can see your progress will see this note today, unless it is private.' : 'Your notes are private. You can share them with friends in the Friends tab.')
      : '';
    updateNoteCount();
    el.noteSheet.classList.remove('hidden');
    setTimeout(() => el.noteBody.focus(), 60);
  }
  function closeNoteSheet() { noteCtx = null; el.noteSheet.classList.add('hidden'); }
  function updateNoteCount() { el.noteCount.textContent = `${el.noteBody.value.length} / ${NOTE_MAX}`; }

  el.noteBody.addEventListener('input', updateNoteCount);
  el.noteCancel.addEventListener('click', closeNoteSheet);
  el.noteSheet.addEventListener('click', (e) => { if (e.target === el.noteSheet) closeNoteSheet(); });
  el.noteForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const body = el.noteBody.value.trim();
    if (!body) { el.noteError.textContent = 'Write something first.'; el.noteError.classList.remove('hidden'); return; }
    if (!noteCtx) return;
    if (noteCtx.note) {
      putNote({ ...noteCtx.note, body: body.slice(0, NOTE_MAX), private: el.notePrivate.checked });
      toast('Note updated');
    } else {
      let { sessionId = null, taskId = null, taskName = null } = noteCtx;
      if (!taskName) {
        const t = taskById(el.noteTaskSelect.value);
        if (!t) { el.noteError.textContent = 'Create a task first, then add notes to it.'; el.noteError.classList.remove('hidden'); return; }
        taskId = t.id; taskName = t.name;
      }
      putNote(makeNote({ body, sessionId, taskId, taskName, isPrivate: el.notePrivate.checked }));
      toast('Note saved');
    }
    closeNoteSheet();
  });
  el.noteDelete.addEventListener('click', () => {
    if (!noteCtx || !noteCtx.note) return;
    armConfirm(el.noteDelete, 'Tap again to delete this note', () => {
      const id = noteCtx.note.id;
      closeNoteSheet();
      deleteNote(id);
      toast('Note deleted');
    });
  });

  // Add a note while the timer runs
  el.addTimerNote.addEventListener('click', () => {
    if (timer) { openNoteSheet(null, { sessionId: timer.id, taskId: timer.taskId, taskName: timer.taskName }); return; }
    const task = taskById(prefs.taskId);
    if (!task) return;
    openNoteSheet(null, { sessionId: nextSessionId(), taskId: task.id, taskName: task.name });
  });
  // Before the timer starts, notes go to the session that starts next
  function nextSessionId() {
    if (!prefs.nextSessionId) { prefs.nextSessionId = newId(); save(KEY_PREFS, prefs); }
    return prefs.nextSessionId;
  }
  // Add a note to a dot (now or later)
  el.sheetAddNote.addEventListener('click', () => {
    if (!sheetSession) return;
    const t = taskOfSession(sheetSession);
    const ctx = { sessionId: sheetSession.id, taskId: t ? t.id : sheetSession.taskId, taskName: nameOfSession(sheetSession) };
    el.sheet.classList.add('hidden');
    openNoteSheet(null, ctx);
  });
  el.newNoteBtn.addEventListener('click', () => {
    if (!activeTasks().length) { toast('Create a task first, then add notes to it.'); setTab('tasks'); return; }
    openNoteSheet(null, {});
  });

  let lastSessionNotesSig = '';
  function renderSessionNotes() {
    const idleTask = !timer && taskById(prefs.taskId);
    const show = activeTab === 'timer' && (!!timer || !!idleTask);
    el.sessionNotes.classList.toggle('hidden', !show);
    if (!show) { lastSessionNotesSig = ''; return; }
    const sid = timer ? timer.id : (prefs.nextSessionId || '');
    el.sessionNotesLabel.textContent = timer ? 'Notes this session' : 'Notes for your next session';
    const list = notesOfSession(sid);
    const sig = sid + '|' + list.map((n) => n.id + n.updatedAt + (n.private ? 'p' : '')).join(',');
    if (sig === lastSessionNotesSig) return; // the timer re-renders 4×/second; only rebuild on change
    lastSessionNotesSig = sig;
    el.sessionNoteList.innerHTML = '';
    list.forEach((n) => el.sessionNoteList.appendChild(noteEl(n, { showTask: false })));
  }

  // ----- Notes tab -----
  el.noteSearch.addEventListener('input', () => { noteFilter.q = el.noteSearch.value.trim().toLowerCase(); renderNotesTab(); });

  function renderNotesTab() {
    // Task filter chips (only tasks that have notes)
    const withNotes = new Map();
    for (const n of notes) {
      const t = taskOfNote(n);
      const key = t ? t.id : `name:${n.taskName}`;
      if (!withNotes.has(key)) withNotes.set(key, { key, name: t ? t.name : n.taskName, hue: hueOfNote(n), count: 0 });
      withNotes.get(key).count++;
    }
    el.noteFilters.innerHTML = '';
    const chip = (key, label, hue) => {
      const b = document.createElement('button');
      b.className = 'chip' + (noteFilter.task === key ? ' active' : '');
      if (hue !== undefined) { const d = document.createElement('span'); d.className = 'dot'; d.style.background = hsl(hue); b.appendChild(d); }
      b.appendChild(document.createTextNode(label));
      b.addEventListener('click', () => { noteFilter.task = key; renderNotesTab(); });
      el.noteFilters.appendChild(b);
    };
    if (withNotes.size > 1 || noteFilter.task !== 'all') {
      chip('all', `All (${notes.length})`);
      [...withNotes.values()].sort((a, b) => b.count - a.count).forEach((v) => chip(v.key, `${v.name} (${v.count})`, v.hue));
    }
    if (noteFilter.task !== 'all' && !withNotes.has(noteFilter.task)) noteFilter.task = 'all';

    const list = notes.filter((n) => {
      const t = taskOfNote(n);
      const key = t ? t.id : `name:${n.taskName}`;
      if (noteFilter.task !== 'all' && key !== noteFilter.task) return false;
      if (noteFilter.q && !(`${n.body} ${t ? t.name : n.taskName}`.toLowerCase().includes(noteFilter.q))) return false;
      return true;
    }).sort((a, b) => b.createdAt - a.createdAt);

    el.notesList.innerHTML = '';
    const todayK = dayKey(Date.now());
    const y = new Date(); y.setDate(y.getDate() - 1);
    const yK = dayKey(y);
    let currentDay = null, group = null;
    for (const n of list) {
      const k = dayKey(n.createdAt);
      if (k !== currentDay) {
        currentDay = k;
        group = document.createElement('div');
        group.className = 'notes-day';
        const h = document.createElement('h3');
        h.textContent = k === todayK ? 'Today' : k === yK ? 'Yesterday' : fmtDay(n.createdAt);
        const ul = document.createElement('div');
        ul.className = 'note-list';
        group.append(h, ul);
        el.notesList.appendChild(group);
      }
      group.querySelector('.note-list').appendChild(noteEl(n, { showSession: true }));
    }
    el.notesEmpty.classList.toggle('hidden', list.length > 0);
    el.notesEmpty.querySelector('p').textContent = notes.length
      ? 'No notes match your search.'
      : 'Your notes show up here, tagged with their task. Add one while the timer runs (📝 Add note), or tap any dot later.';
  }

  // ----- Share-notes switch (Friends tab) -----
  let shareNotes = false;
  el.shareNotesToggle.addEventListener('change', async () => {
    const want = el.shareNotesToggle.checked;
    try {
      const { error } = await sb.rpc('set_share_notes', { share: want });
      if (error) throw error;
      shareNotes = want;
      toast(want ? 'Friends can now see your notes from today (except private ones).' : 'Your notes are private again.');
    } catch (e) {
      el.shareNotesToggle.checked = shareNotes;
      reportSyncError('set_share_notes failed', e);
      toast("Couldn't change this. Check your connection.");
    }
  });

  // ---------- Android app (Capacitor) ----------
  // Everything here only runs inside the Android app; the website ignores it.
  const ALARM_NOTIFICATION_ID = 7001;
  const ALARM_CHANNEL = 'deepdots-alarm';
  let channelReady = false;

  async function nativeSignIn() {
    el.googleBtn.disabled = true;
    try {
      const { data, error } = await sb.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: APP_SCHEME_CALLBACK, skipBrowserRedirect: true },
      });
      if (error) throw error;
      await Native.Browser.open({ url: data.url });
    } catch (e) {
      showAuth(`Sign-in failed: ${e.message || e}`);
    } finally {
      el.googleBtn.disabled = false;
    }
  }

  async function handleAppUrl(url) {
    if (!url || !url.startsWith(APP_SCHEME_CALLBACK)) return;
    try { await Native.Browser.close(); } catch { /* already closed */ }
    const u = new URL(url);
    const hash = new URLSearchParams((u.hash || '').replace(/^#/, ''));
    const problem = u.searchParams.get('error_description') || hash.get('error_description');
    if (problem) { showAuth(`Sign-in failed: ${problem}`); return; }
    const code = u.searchParams.get('code');
    if (!code) return;
    showView('loading');
    const { data, error } = await sb.auth.exchangeCodeForSession(code);
    if (error) { reportError('exchangeCodeForSession failed', error.message); showAuth(`Sign-in failed: ${error.message}`); return; }
    if (data && data.session) enterCloud(data.session.user);
  }

  async function ensureNativeChannel() {
    if (channelReady || !Native.LocalNotifications) return;
    try {
      await Native.LocalNotifications.createChannel({
        id: ALARM_CHANNEL,
        name: 'Timer alarm',
        description: 'Rings when a focus session ends',
        importance: 5,     // high: makes sound and pops up on screen
        visibility: 1,     // show on the lock screen
        vibration: true,
        lights: true,
        lightColor: '#6ea8ff',
      });
      channelReady = true;
    } catch (e) { reportError('createChannel failed', e && e.message); }
  }

  // Asked once: permission to show notifications, and (Android 12+) to ring at the exact time.
  async function ensureNativeAlarmPermissions() {
    const LN = Native.LocalNotifications;
    if (!LN) return;
    try {
      let perm = await LN.checkPermissions();
      if (perm.display === 'prompt' || perm.display === 'prompt-with-rationale') perm = await LN.requestPermissions();
      if (perm.display !== 'granted') {
        if (!load('dd.notifyDeniedToast', false)) {
          toast('Notifications are off, so the alarm can only ring while Deepdots is open.');
          save('dd.notifyDeniedToast', true);
        }
        return;
      }
      syncNativeAlarm(); // permission may have just been given: schedule the running timer's alarm
      if (LN.checkExactNotificationSetting) {
        const exact = await LN.checkExactNotificationSetting();
        if (exact.exact_alarm !== 'granted' && !load('dd.exactAsked', false)) {
          save('dd.exactAsked', true);
          toast('Allow "Alarms & reminders" so the alarm rings exactly on time.');
          setTimeout(() => { LN.changeExactNotificationSetting().catch(() => {}); }, 1800);
        }
      }
    } catch (e) { reportError('notification permission failed', e && e.message); }
  }

  // Keep the scheduled system notification in step with the running timer.
  let alarmSyncChain = Promise.resolve();
  function syncNativeAlarm() {
    if (!NATIVE || !Native.LocalNotifications) return;
    const t = timer;
    alarmSyncChain = alarmSyncChain.then(async () => {
      const LN = Native.LocalNotifications;
      try {
        await LN.cancel({ notifications: [{ id: ALARM_NOTIFICATION_ID }] });
        if (!t || t.status !== 'running' || !(t.endAt > Date.now() + 1000)) return;
        const perm = await LN.checkPermissions();
        if (perm.display !== 'granted') return;
        await ensureNativeChannel();
        const minutes = Math.round(t.durationMs / 60000);
        await LN.schedule({
          notifications: [{
            id: ALARM_NOTIFICATION_ID,
            title: "Time's up! ⏰",
            body: `${minutes} min of ${t.taskName || 'focus'} done. Tap to collect your dot.`,
            schedule: { at: new Date(t.endAt), allowWhileIdle: true },
            channelId: ALARM_CHANNEL,
            smallIcon: 'ic_stat_deepdots',
            iconColor: '#6ea8ff',
            autoCancel: true,
          }],
        });
      } catch (e) {
        reportError('alarm notification failed', e && e.message);
      }
    });
  }

  async function nativeShareFile(filename, text) {
    try {
      const res = await Native.Filesystem.writeFile({ path: filename, data: text, directory: 'CACHE', encoding: 'utf8' });
      await Native.Share.share({ title: filename, files: [res.uri], dialogTitle: 'Save or send your data' });
    } catch (e) {
      if (!/cancel/i.test(String(e && e.message))) toast("Couldn't export the file. Please try again.");
    }
  }

  function applySystemBars() {
    if (!NATIVE || !Native.SystemBars) return;
    const light = document.documentElement.getAttribute('data-theme') === 'light';
    Native.SystemBars.setStyle({ style: light ? 'LIGHT' : 'DARK' }).catch(() => {});
  }

  function anySheetOpen() {
    return [el.alarmSheet, el.taskSheet, el.sheet, el.accountSheet, el.noteSheet].some((x) => !x.classList.contains('hidden'));
  }

  if (NATIVE) {
    document.documentElement.classList.add('native');
    if (Native.App) {
      Native.App.addListener('appUrlOpen', (e) => handleAppUrl(e.url));
      Native.App.addListener('backButton', () => {
        if (!el.alarmSheet.classList.contains('hidden')) closeEndSheet();
        else if (anySheetOpen()) closeSheets();
        else if (mode && activeTab !== 'tasks') setTab('tasks');
        else Native.App.minimizeApp();
      });
      Native.App.addListener('resume', () => {
        onTick();
        if (mode === 'cloud') { sync(); loadFriends({ quiet: true }); }
      });
    }
    applySystemBars();
    document.addEventListener('dd:theme', applySystemBars);
    ensureNativeChannel();
  }

  // ---------- Other sheets ----------
  let sheetSession = null;
  function openSheet(s) {
    sheetSession = s;
    const planned = s.plannedMinutes || s.minutes;
    const hue = hueOfSession(s);
    const frac = Math.min(1, s.minutes / planned);
    el.sheetDot.style.background = frac < 1
      ? `linear-gradient(to top, ${hsl(hue)} ${frac * 100}%, ${hslFaded(hue)} ${frac * 100}%)`
      : hsl(hue);
    el.sheetTitle.textContent = frac < 1
      ? `${nameOfSession(s)} · ${s.minutes} of ${planned} min`
      : `${nameOfSession(s)} · ${fmtMin(s.minutes)}`;
    el.sheetMeta.textContent = `${frac < 1 ? 'Stopped early · ' : ''}${fmtDay(s.completedAt)} at ${fmtTime(s.completedAt)}`;
    el.sheetNoteList.innerHTML = '';
    notesOfSession(s.id).forEach((n) => el.sheetNoteList.appendChild(noteEl(n, { showTask: false })));
    el.sheetAddNote.textContent = notesOfSession(s.id).length ? '📝 Add another note' : '📝 Add a note to this dot';
    disarm(el.sheetDelete);
    el.sheet.classList.remove('hidden');
  }
  function openAccount() {
    const guest = mode !== 'cloud' || !user;
    el.acctPlan.classList.toggle('hidden', guest);
    el.acctSignIn.classList.toggle('hidden', !guest || !CLOUD_READY);
    el.signOutBtn.classList.toggle('hidden', guest);
    disarm(el.deleteAccountLabel);
    el.deleteAccountLabel.textContent = guest ? 'Delete all data on this device' : 'Delete my account';
    el.deleteAccountLabel.dataset.label = el.deleteAccountLabel.textContent;
    el.appVersion.textContent = `Deepdots v${APP_VERSION}`;
    if (guest) {
      el.acctAvatar.textContent = 'G';
      el.acctName.textContent = 'Guest';
      el.acctEmail.textContent = 'Your data is saved only on this device.';
      el.accountSheet.classList.remove('hidden');
      return;
    }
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
    closeNoteSheet();
    el.sheet.classList.add('hidden');
    el.accountSheet.classList.add('hidden');
    closeTaskSheet();
  }

  // ---------- Events ----------
  el.googleBtn.addEventListener('click', signInWithGoogle);
  el.guestBtn.addEventListener('click', enterGuest);
  el.bannerSignIn.addEventListener('click', signInWithGoogle);
  el.accountBtn.addEventListener('click', openAccount);
  el.acctSignIn.addEventListener('click', () => { closeSheets(); signInWithGoogle(); });
  el.exportJson.addEventListener('click', exportJson);
  el.exportCsv.addEventListener('click', exportCsv);
  el.deleteAccountBtn.addEventListener('click', () => {
    const guest = mode !== 'cloud' || !user;
    armConfirm(el.deleteAccountLabel,
      guest ? 'Tap again: erase everything on this device' : 'Tap again: delete account and ALL data forever',
      guest ? deleteGuestData : deleteAccount);
  });
  el.signOutBtn.addEventListener('click', signOut);
  el.acctClose.addEventListener('click', closeSheets);
  el.sheetClose.addEventListener('click', closeSheets);
  [el.sheet, el.accountSheet, el.taskSheet].forEach((bg) => bg.addEventListener('click', (e) => { if (e.target === bg) closeSheets(); }));
  el.sheetDelete.addEventListener('click', () => {
    if (!sheetSession) return;
    armConfirm(el.sheetDelete, notesOfSession(sheetSession.id).length ? 'Tap again to delete (and its notes)' : 'Tap again to delete', () => {
      const id = sheetSession.id;
      closeSheets();
      removeSession(id);
      toast('Dot deleted');
    });
  });
  el.newTaskBtn.addEventListener('click', () => openTaskSheet(null));
  el.emptyNewTask.addEventListener('click', () => openTaskSheet(null));
  el.goTasksBtn.addEventListener('click', () => setTab('tasks'));
  el.backBtn.addEventListener('click', () => setTab('tasks'));
  el.tvEdit.addEventListener('click', () => {
    const t = taskById(timer ? timer.taskId : prefs.taskId);
    if (t) openTaskSheet(t);
  });

  el.startBtn.addEventListener('click', startOrPause);
  el.stopBtn.addEventListener('click', stopAndSave);
  el.resetBtn.addEventListener('click', () => armConfirm(el.resetBtn, 'Tap again to discard (nothing is saved)', discardTimer));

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
      if (b.dataset.tab === 'timer' && timer) prefs.taskId = timer.taskId;
      setTab(b.dataset.tab);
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
    if (mode === 'cloud' && Date.now() - lastSync > (timer ? 5000 : 30000)) sync();
    if (mode === 'cloud') loadFriends({ quiet: true });
    else if (mode) renderAll();
  });
  window.addEventListener('online', () => { if (mode === 'cloud') sync(); });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!el.alarmSheet.classList.contains('hidden')) closeEndSheet();
      else closeSheets();
      return;
    }
    const tag = document.activeElement.tagName;
    if (e.code === 'Space' && mode && activeTab === 'timer' && !['INPUT', 'BUTTON', 'SELECT', 'TEXTAREA'].includes(tag)
        && el.taskSheet.classList.contains('hidden') && el.alarmSheet.classList.contains('hidden')) {
      e.preventDefault();
      startOrPause();
    }
  });

  // ---------- Boot ----------
  async function boot() {
    if (!CLOUD_READY) {
      enterGuest();
      return;
    }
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

  boot();

  // Offline support when served over http(s). (Skipped for file:// and inside Capacitor.)
  if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !window.Capacitor) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();

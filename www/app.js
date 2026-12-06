/*
 * Focus Bubbles — a simple study/work timer.
 * Every completed session becomes a "bubble" in the Today section.
 *
 * Data is stored in localStorage:
 *   ft.sessions.v1 -> [{ id, task, minutes, completedAt }]
 *   ft.timer.v1    -> the running/paused timer (so a refresh doesn't lose it)
 *   ft.prefs.v1    -> last used task + duration
 *
 * The timer is timestamp-based (it stores the END time, not a countdown),
 * so it stays accurate even if the tab sleeps or the page reloads.
 */
(() => {
  'use strict';

  // ---------- Storage ----------
  const KEY_SESSIONS = 'ft.sessions.v1';
  const KEY_TIMER = 'ft.timer.v1';
  const KEY_PREFS = 'ft.prefs.v1';

  const load = (key, fallback) => {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  };
  const save = (key, value) => {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch { /* storage unavailable — app still works for this visit */ }
  };

  let sessions = load(KEY_SESSIONS, []);
  let prefs = load(KEY_PREFS, { task: 'Study', minutes: 20 });
  // timer: null | { status: 'running', task, durationMs, endAt } | { status: 'paused', task, durationMs, remainingMs }
  let timer = load(KEY_TIMER, null);

  // ---------- Elements ----------
  const $ = (id) => document.getElementById(id);
  const el = {
    todayLabel: $('todayLabel'),
    taskInput: $('taskInput'),
    taskChips: $('taskChips'),
    durationChips: $('durationChips'),
    customMin: $('customMin'),
    ringFg: $('ringFg'),
    timeText: $('timeText'),
    ringTask: $('ringTask'),
    startBtn: $('startBtn'),
    resetBtn: $('resetBtn'),
    todayBubbles: $('todayBubbles'),
    todayEmpty: $('todayEmpty'),
    todayTotal: $('todayTotal'),
    todayBreakdown: $('todayBreakdown'),
    history: $('history'),
    historyEmpty: $('historyEmpty'),
    weekTotal: $('weekTotal'),
    sheet: $('sheet'),
    sheetDot: $('sheetDot'),
    sheetTitle: $('sheetTitle'),
    sheetMeta: $('sheetMeta'),
    sheetDelete: $('sheetDelete'),
    sheetClose: $('sheetClose'),
    toast: $('toast'),
  };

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
  function fmtMin(m) {
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60), r = m % 60;
    return r ? `${h}h ${r}m` : `${h}h`;
  }
  function fmtClock(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    const mm = String(m).padStart(2, '0'), ss = String(sec).padStart(2, '0');
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }
  const fmtTime = (ts) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const fmtDay = (ts) => new Date(ts).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });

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
    const notes = [660, 880, 1100];
    notes.forEach((freq, i) => {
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

  // ---------- Timer logic ----------
  let loopId = null;

  function startLoop() {
    if (loopId) return;
    loopId = setInterval(onTick, 250);
  }
  function stopLoop() {
    clearInterval(loopId);
    loopId = null;
  }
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

  function completeSession() {
    const session = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      task: timer.task,
      minutes: Math.round(timer.durationMs / 60000),
      // If the app was closed when the timer ended, record the real end time.
      completedAt: Math.min(Date.now(), timer.endAt),
    };
    sessions.push(session);
    save(KEY_SESSIONS, sessions);
    timer = null;
    save(KEY_TIMER, null);
    stopLoop();

    chime();
    if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    notify(session);
    toast(`Nice! +${session.minutes} min of ${session.task} 🫧`);

    renderAll(session.id);
  }

  // ---------- Rendering ----------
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
    document.querySelectorAll('.chip').forEach((b) => { b.disabled = locked; });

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
    // Most recently used tasks first, then some defaults.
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

  function renderToday(newId) {
    const todayK = dayKey(Date.now());
    const today = sessions.filter((s) => dayKey(s.completedAt) === todayK);
    const totalMin = today.reduce((a, s) => a + s.minutes, 0);

    el.todayBubbles.innerHTML = '';
    today.forEach((s) => el.todayBubbles.appendChild(makeBubble(s, { pop: s.id === newId })));
    el.todayEmpty.classList.toggle('hidden', today.length > 0);
    el.todayTotal.textContent = `${fmtMin(totalMin)}${today.length ? ` · ${today.length} ${today.length === 1 ? 'bubble' : 'bubbles'}` : ''}`;

    // Per-task breakdown
    const byTask = new Map();
    for (const s of today) byTask.set(s.task, (byTask.get(s.task) || 0) + s.minutes);
    const rows = [...byTask.entries()].sort((a, b) => b[1] - a[1]);
    const max = rows.length ? rows[0][1] : 1;
    el.todayBreakdown.innerHTML = '';
    if (rows.length > 1) {
      for (const [task, min] of rows) {
        const row = document.createElement('div');
        row.className = 'brow';
        row.innerHTML = '<span class="name"></span><span class="bar"><span></span></span><span class="val"></span>';
        row.querySelector('.name').textContent = task;
        const fill = row.querySelector('.bar span');
        fill.style.width = `${(min / max) * 100}%`;
        fill.style.background = colorFor(task);
        row.querySelector('.val').textContent = fmtMin(min);
        el.todayBreakdown.appendChild(row);
      }
    }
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

    // Last 7 days total (including today)
    const weekAgo = new Date();
    weekAgo.setHours(0, 0, 0, 0);
    weekAgo.setDate(weekAgo.getDate() - 6);
    const weekMin = sessions.filter((s) => s.completedAt >= weekAgo.getTime()).reduce((a, s) => a + s.minutes, 0);
    el.weekTotal.textContent = weekMin ? `7 days: ${fmtMin(weekMin)}` : '';
  }

  function renderAll(newId) {
    el.todayLabel.textContent = new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' });
    renderTimer();
    renderDurationChips();
    renderTaskChips();
    renderToday(newId);
    renderHistory();
  }

  // ---------- Bubble details sheet ----------
  let sheetSession = null;
  function openSheet(s) {
    sheetSession = s;
    el.sheetDot.style.background = colorFor(s.task);
    el.sheetTitle.textContent = `${s.task} · ${fmtMin(s.minutes)}`;
    el.sheetMeta.textContent = `Completed ${fmtDay(s.completedAt)} at ${fmtTime(s.completedAt)}`;
    el.sheet.classList.remove('hidden');
  }
  function closeSheet() {
    sheetSession = null;
    el.sheet.classList.add('hidden');
  }
  el.sheetClose.addEventListener('click', closeSheet);
  el.sheet.addEventListener('click', (e) => { if (e.target === el.sheet) closeSheet(); });
  el.sheetDelete.addEventListener('click', () => {
    if (!sheetSession) return;
    const removed = sheetSession;
    sessions = sessions.filter((s) => s.id !== removed.id);
    save(KEY_SESSIONS, sessions);
    closeSheet();
    renderAll();
    toast('Bubble deleted');
  });

  // ---------- Inputs ----------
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

  el.taskInput.addEventListener('input', () => {
    renderTaskChips();
    renderTimer();
  });
  el.taskInput.addEventListener('change', () => {
    prefs.task = currentTask();
    save(KEY_PREFS, prefs);
  });

  // When the user comes back to the tab/app, catch up immediately.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) onTick();
  });

  // Keyboard: space to start/pause (when not typing)
  document.addEventListener('keydown', (e) => {
    if (e.code === 'Space' && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault();
      startOrPause();
    }
  });

  // ---------- Boot ----------
  el.taskInput.value = prefs.task || '';
  if (timer && timer.status === 'running' && remainingMs() <= 0) {
    completeSession(); // finished while the app was closed
  } else {
    renderAll();
    if (timer && timer.status === 'running') startLoop();
  }

  // Offline support when served over http(s). (Skipped for file:// and inside Capacitor.)
  if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !window.Capacitor) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();

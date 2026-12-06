/*
 * A small in-memory stand-in for supabase-js, used only by the tests.
 * The "database" lives in localStorage key __mockdb, so a test can copy it between
 * browser contexts to simulate two devices of the same user.
 */
(function () {
  const USER = { id: 'u1', email: 'tester@example.com', user_metadata: { full_name: 'Test User' } };
  const dbLoad = () => JSON.parse(localStorage.getItem('__mockdb') || '{}');
  const dbSave = (d) => localStorage.setItem('__mockdb', JSON.stringify(d));
  const signed = () => localStorage.getItem('__mocksigned') === '1';

  function query(table) {
    const st = { op: 'select', filters: [], range: null, rows: null, opts: {}, single: false };
    const api = {
      select() { return api; },
      eq(c, v) { st.filters.push((r) => r[c] === v); return api; },
      gte(c, v) { st.filters.push((r) => r[c] >= v); return api; },
      in(c, vs) { st.filters.push((r) => vs.includes(r[c])); return api; },
      order() { return api; },
      range(a, b) { st.range = [a, b]; return api; },
      upsert(rows, opts) { st.op = 'upsert'; st.rows = [].concat(rows); st.opts = opts || {}; return api; },
      insert(rows) { st.op = 'insert'; st.rows = [].concat(rows); return api; },
      delete() { st.op = 'delete'; return api; },
      maybeSingle() { st.single = true; return api; },
      then(resolve, reject) {
        if (window.__offline) return Promise.resolve({ data: null, error: { message: 'offline' } }).then(resolve, reject);
        const d = dbLoad();
        d[table] = d[table] || [];
        let out = { data: null, error: null };
        if (st.op === 'upsert') {
          const keys = (st.opts.onConflict || 'id').split(',');
          for (const raw of st.rows) {
            const r = { user_id: 'u1', ...raw };
            const i = d[table].findIndex((x) => keys.every((k) => x[k] === r[k]));
            if (i < 0) d[table].push({ id: 'srv-' + Math.random().toString(36).slice(2), created_at: new Date().toISOString(), ...r });
            else if (!st.opts.ignoreDuplicates) d[table][i] = { ...d[table][i], ...r };
          }
          dbSave(d);
        } else if (st.op === 'insert') {
          for (const r of st.rows) d[table].push({ id: 'srv-' + Math.random().toString(36).slice(2), created_at: new Date().toISOString(), ...r });
          dbSave(d);
        } else if (st.op === 'delete') {
          d[table] = d[table].filter((r) => !st.filters.every((f) => f(r)));
          dbSave(d);
        } else {
          let rows = d[table].filter((r) => st.filters.every((f) => f(r)));
          if (st.range) rows = rows.slice(st.range[0], st.range[1] + 1);
          out.data = st.single ? (rows[0] || null) : rows;
        }
        return Promise.resolve(out).then(resolve, reject);
      },
    };
    return api;
  }

  window.supabase = {
    createClient() {
      const listeners = [];
      return {
        auth: {
          onAuthStateChange(cb) {
            listeners.push(cb);
            setTimeout(() => cb('INITIAL_SESSION', signed() ? { user: USER } : null), 0);
            return { data: { subscription: { unsubscribe() {} } } };
          },
          async getSession() { return { data: { session: signed() ? { user: USER } : null } }; },
          async signInWithOAuth() { localStorage.setItem('__mocksigned', '1'); location.reload(); return { error: null }; },
          async signOut() { localStorage.removeItem('__mocksigned'); listeners.forEach((cb) => cb('SIGNED_OUT', null)); return { error: null }; },
        },
        from: query,
        async rpc(name) {
          if (name === 'delete_my_account') {
            dbSave({});
            localStorage.setItem('__accountDeleted', '1');
            return { data: null, error: null };
          }
          return { data: new Date().toISOString(), error: null };
        },
      };
    },
  };
})();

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
          async signInWithOAuth(opts) {
            if (opts && opts.options && opts.options.skipBrowserRedirect) {
              localStorage.setItem('__oauthRedirect', opts.options.redirectTo);
              return { data: { url: 'https://accounts.google.com/o/oauth2/auth?mock=1' }, error: null };
            }
            localStorage.setItem('__mocksigned', '1'); location.reload(); return { error: null };
          },
          async exchangeCodeForSession(code) {
            if (code !== 'good-code') return { data: null, error: { message: 'bad code' } };
            localStorage.setItem('__mocksigned', '1');
            return { data: { session: { user: USER } }, error: null };
          },
          async signOut() { localStorage.removeItem('__mocksigned'); listeners.forEach((cb) => cb('SIGNED_OUT', null)); return { error: null }; },
        },
        from: query,
        async rpc(name, args = {}) {
          // Friends: the mock keeps my_shares()/friends_progress() results as fixtures.
          const d = dbLoad();
          d.mock_shares = d.mock_shares || [];
          d.mock_friends = d.mock_friends || [];
          d.rpc_calls = (d.rpc_calls || []).concat([{ name, args }]);
          const done = (data) => { dbSave(d); return { data, error: null }; };
          if (name === 'my_shares') return done(d.mock_shares);
          if (name === 'friends_progress') return done(d.mock_friends);
          if (name === 'claim_shares' || name === 'set_my_timezone' || name === 'set_share_notes') return done(null);
          if (name === 'share_with' || name === 'ask_to_see') {
            const email = String(args.friend_email || '').toLowerCase();
            if (email === USER.email) return { data: null, error: { message: 'That is your own email address' } };
            const role = name === 'share_with' ? 'owner' : 'viewer';
            const other = d.mock_shares.find((x) => x.email === email && x.role === role);
            if (other && other.status === 'accepted') return done('already');
            if (other && !other.mine) { other.status = 'accepted'; return done('accepted'); }
            const backAccepted = role === 'owner' && d.mock_shares.some((x) => x.email === email && x.role === 'viewer' && x.status === 'accepted');
            d.mock_shares.push({ id: 'sh-' + Math.random().toString(36).slice(2), role, status: backAccepted ? 'accepted' : 'pending', requestedBy: role, mine: true, email, name: null, avatar: null });
            return done(backAccepted ? 'accepted' : 'pending');
          }
          if (name === 'respond_share') {
            const x = d.mock_shares.find((y) => y.id === args.share_id);
            if (!x || x.mine) return { data: null, error: { message: 'Request not found' } };
            if (args.accept) x.status = 'accepted'; else d.mock_shares = d.mock_shares.filter((y) => y !== x);
            return done(null);
          }
          if (name === 'remove_share') {
            d.mock_shares = d.mock_shares.filter((y) => y.id !== args.share_id);
            d.mock_friends = d.mock_friends.filter((f) => f.shareId !== args.share_id);
            return done(null);
          }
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

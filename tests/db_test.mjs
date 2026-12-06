// Database tests: runs supabase/schema.sql on an in-memory Postgres (PGlite) with
// Supabase-like auth stubs, then checks sharing permissions as different users.
//   cd tests && npm install && node db_test.mjs
import { PGlite } from '@electric-sql/pglite';
import fs from 'fs';
const db = new PGlite();
const SCHEMA = fs.readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');
const MIG5 = fs.readFileSync(new URL('../supabase/migration_005_friends.sql', import.meta.url), 'utf8');
let fails = 0;
const check = (c, label) => { console.log((c ? 'PASS ' : 'FAIL ') + label); if (!c) fails++; };

// --- Supabase-like stubs: auth schema, roles, auth.uid()
await db.exec(`
  create role anon nologin; create role authenticated nologin;
  create schema auth;
  create table auth.users (id uuid primary key, email text, raw_user_meta_data jsonb default '{}'::jsonb);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated;
  grant usage on schema public to anon, authenticated;
`);
await db.exec(SCHEMA);
await db.exec(MIG5); // must be safe to re-run
check(true, 'schema.sql + migration 005 run (and re-run) without errors');

const U = { asha: '11111111-1111-1111-1111-111111111111', bilal: '22222222-2222-2222-2222-222222222222', chetan: '33333333-3333-3333-3333-333333333333' };
for (const [n, id] of Object.entries(U)) {
  await db.query(`insert into auth.users (id, email, raw_user_meta_data) values ($1, $2, $3)`, [id, `${n}@Gmail.com`, { full_name: n[0].toUpperCase() + n.slice(1) }]);
}
check((await db.query(`select count(*)::int n from public.profiles`)).rows[0].n === 3, 'signup trigger creates profiles');

async function as(user, sql, params = []) {
  await db.exec(`reset role`);
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [user ? U[user] : '']);
  await db.exec(user ? `set role authenticated` : `set role anon`);
  try { return await db.query(sql, params); } finally { await db.exec(`reset role`); }
}
async function err(user, sql, params = []) { try { await as(user, sql, params); return null; } catch (e) { return e.message; } }

// Asha's data: a task, two sessions today, one yesterday, running timer
await as('asha', `select public.set_my_timezone('Asia/Kolkata')`);
await as('asha', `insert into public.tasks (client_id, name, hue) values ('t-py', 'Python', 210)`);
await as('asha', `insert into public.sessions (client_id, task, task_id, minutes, planned_minutes, completed_at) values
  ('s1','Python','t-py',25,null, now() - interval '3 minutes'),
  ('s2','Python','t-py',10,20, now() - interval '2 minutes'),
  ('s3','Python','t-py',45,null, now() - interval '1 day')`);
await as('asha', `insert into public.active_timers (timer_id, task_id, task_name, status, duration_ms, end_at) values ('tm1','t-py','Python','running',1500000, now() + interval '12 minutes')`);

// Direct table access is blocked
check(!!(await err('bilal', `select * from public.shares`)), 'shares table not readable directly');
check((await as('bilal', `select count(*)::int n from public.sessions`)).rows[0].n === 0, "Bilal can't read Asha's sessions directly");
check(!!(await err(null, `select public.friends_progress()`)), 'anonymous users cannot call friends_progress');
check(!!(await err('bilal', `select public._share_precheck('x@y.com')`)), 'internal helper not callable');

// Flow 1: Asha shares with Bilal -> Bilal accepts
check((await as('asha', `select public.share_with('Bilal@gmail.com ') r`)).rows[0].r === 'pending', 'Asha invites Bilal: pending');
check(JSON.stringify((await as('bilal', `select public.friends_progress() r`)).rows[0].r) === '[]', 'Bilal sees nothing before accepting');
let bilalShares = (await as('bilal', `select public.my_shares() r`)).rows[0].r;
check(bilalShares.length === 1 && bilalShares[0].role === 'viewer' && !bilalShares[0].mine && bilalShares[0].name === 'Asha', "Bilal sees Asha's invite with her name");
let ashaShares = (await as('asha', `select public.my_shares() r`)).rows[0].r;
check(ashaShares[0].name === null, "Asha doesn't see Bilal's name before he accepts (no account leak)");
check(!!(await err('asha', `select public.respond_share($1, true)`, [ashaShares[0].id])), "Asha can't accept her own invite");
check(!!(await err('chetan', `select public.respond_share($1, true)`, [ashaShares[0].id])), "Chetan can't accept someone else's invite");
await as('bilal', `select public.respond_share($1, true)`, [bilalShares[0].id]);
let prog = (await as('bilal', `select public.friends_progress() r`)).rows[0].r;
check(prog.length === 1 && prog[0].name === 'Asha', 'after accepting, Bilal sees Asha');
check(prog[0].today.length === 2 && prog[0].today.reduce((a, s) => a + s.minutes, 0) === 35, "Asha's today: 2 dots, 35 min");
check(prog[0].today[1].planned === 20, 'partial session keeps planned minutes');
check(prog[0].days.length === 2, 'daily totals include yesterday');
check(prog[0].timer && prog[0].timer.status === 'running' && prog[0].timer.task === 'Python', 'live timer visible');
check(prog[0].timezone === 'Asia/Kolkata', "uses Asha's time zone");
check(JSON.stringify((await as('chetan', `select public.friends_progress() r`)).rows[0].r) === '[]', 'Chetan sees nothing');
check(JSON.stringify((await as('asha', `select public.friends_progress() r`)).rows[0].r) === '[]', 'one-way: Asha does not see Bilal');

// Share back: no second approval because Asha already shares with Bilal
check((await as('bilal', `select public.share_with('asha@gmail.com') r`)).rows[0].r === 'accepted', 'Bilal shares back: accepted immediately');
check((await as('asha', `select public.friends_progress() r`)).rows[0].r.length === 1, 'now Asha sees Bilal');

// Notes: private by default, shared only when Asha turns sharing on, never private ones
await db.exec(`reset role`);
await db.exec(fs.readFileSync(new URL('../supabase/migration_006_notes.sql', import.meta.url), 'utf8')); // re-run is safe
await as('asha', `insert into public.notes (client_id, session_id, task_id, task_name, body, private) values
  ('n1', 's2', 't-py', 'Python', 'Loops and functions, chapter 4', false),
  ('n2', 's2', 't-py', 'Python', 'Felt sleepy, need more coffee', true)`);
check((await as('asha', `select count(*)::int n from public.notes`)).rows[0].n === 2, 'Asha can read her own notes');
check((await as('bilal', `select count(*)::int n from public.notes`)).rows[0].n === 0, "Bilal can't read Asha's notes table directly");
prog = (await as('bilal', `select public.friends_progress() r`)).rows[0].r;
check(prog[0].sharesNotes === false && prog[0].notes.length === 0, 'notes are not shared by default');
await as('asha', `select public.set_share_notes(true)`);
prog = (await as('bilal', `select public.friends_progress() r`)).rows[0].r;
check(prog[0].sharesNotes === true && prog[0].notes.length === 1 && prog[0].notes[0].body.startsWith('Loops'), 'with sharing on, friends see non-private notes only');
check(JSON.stringify((await as('chetan', `select public.friends_progress() r`)).rows[0].r) === '[]', 'non-friends still see nothing');
await as('bilal', `select public.set_share_notes(false)`);
check((await as('bilal', `select public.friends_progress() r`)).rows[0].r[0].sharesNotes === true, "Bilal's switch doesn't change Asha's");
check(!!(await err('bilal', `update public.notes set body = 'hacked' where client_id = 'n1'`)) ||
      (await as('asha', `select body from public.notes where client_id = 'n1'`)).rows[0].body.startsWith('Loops'), "Bilal can't edit Asha's notes");
check(!!(await err(null, `select public.set_share_notes(true)`)), 'anonymous users cannot change sharing');

// Flow 2: Chetan asks to see Asha -> Asha approves
check((await as('chetan', `select public.ask_to_see('asha@gmail.com') r`)).rows[0].r === 'pending', 'Chetan asks to see Asha: pending');
ashaShares = (await as('asha', `select public.my_shares() r`)).rows[0].r;
const req = ashaShares.find((s) => s.email === 'chetan@gmail.com');
check(req && req.role === 'owner' && !req.mine && req.name === 'Chetan', 'Asha sees Chetan\'s request');
check(!!(await err('chetan', `select public.respond_share($1, true)`, [req.id])), "Chetan can't approve his own request");
await as('asha', `select public.respond_share($1, true)`, [req.id]);
check((await as('chetan', `select public.friends_progress() r`)).rows[0].r.length === 1, 'Chetan sees Asha after approval');

// Remove / stop
await as('asha', `select public.remove_share($1)`, [req.id]);
check(JSON.stringify((await as('chetan', `select public.friends_progress() r`)).rows[0].r) === '[]', 'Asha removes Chetan: he no longer sees her');
check((await as('chetan', `select public.ask_to_see('asha@gmail.com') r`)).rows[0].r === 'pending', 'Chetan can ask again');
const s2 = (await as('asha', `select public.my_shares() r`)).rows[0].r.find((s) => s.email === 'chetan@gmail.com');
await as('asha', `select public.respond_share($1, false)`, [s2.id]);
check(!(await as('asha', `select public.my_shares() r`)).rows[0].r.some((s) => s.email === 'chetan@gmail.com'), 'declining removes the request');

// Cross-accept: invite and request meet each other
await as('chetan', `select public.ask_to_see('bilal@gmail.com')`);
check((await as('bilal', `select public.share_with('chetan@gmail.com') r`)).rows[0].r === 'accepted', 'sharing with someone who asked = approval');

// Inviting someone without an account, then they sign up
check((await as('asha', `select public.share_with('newperson@gmail.com') r`)).rows[0].r === 'pending', 'invite a non-user: pending (no leak)');
await db.query(`insert into auth.users (id, email) values ('44444444-4444-4444-4444-444444444444','newperson@gmail.com')`);
U.newp = '44444444-4444-4444-4444-444444444444';
await as('newp', `select public.claim_shares()`);
const np = (await as('newp', `select public.my_shares() r`)).rows[0].r;
check(np.length === 1 && np[0].role === 'viewer' && np[0].status === 'pending', 'new user sees the invite after signing up');
await as('newp', `select public.respond_share($1, true)`, [np[0].id]);
check((await as('newp', `select public.friends_progress() r`)).rows[0].r.length === 1, 'and can accept it');

// Validation
check(/own email/.test(await err('asha', `select public.share_with('ASHA@gmail.com')`)), "can't share with yourself");
check(/valid email/.test(await err('asha', `select public.share_with('not-an-email')`)), 'invalid email rejected');
check(/time zone/.test(await err('asha', `select public.set_my_timezone('Mars/Base')`)), 'invalid time zone rejected');

// Deleting an account removes their shares
await as('asha', `select public.delete_my_account()`);
check((await db.query(`select count(*)::int n from public.shares where owner_email = 'asha@gmail.com' or viewer_email = 'asha@gmail.com'`)).rows[0].n === 0, "deleting Asha's account removes her shares");
check(JSON.stringify((await as('bilal', `select public.friends_progress() r`)).rows[0].r) === '[]', 'Bilal no longer sees Asha');
check((await db.query(`select count(*)::int n from public.notes where user_id = '${U.asha}'`)).rows[0].n === 0, "deleting Asha's account deletes her notes");

console.log(fails ? `\n${fails} FAILED` : '\nALL SQL TESTS PASSED');
process.exit(fails ? 1 : 0);

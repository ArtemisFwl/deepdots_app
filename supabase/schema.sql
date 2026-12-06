-- Deepdots database schema for Supabase.
-- To run it: Supabase dashboard -> SQL Editor -> New query -> paste this file -> Run.
-- It is safe to run more than once.

-- 1) One profile row per user (plan is ready for paid tiers later)
create table if not exists public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  email       text,
  full_name   text,
  avatar_url  text,
  plan        text not null default 'free' check (plan in ('free', 'pro')),
  created_at  timestamptz not null default now()
);

-- 2) Every completed timer session (= one dot)
create table if not exists public.sessions (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null default auth.uid() references auth.users (id) on delete cascade,
  task          text not null check (char_length(task) between 1 and 40),
  minutes       integer not null check (minutes between 1 and 240),
  completed_at  timestamptz not null,
  created_at    timestamptz not null default now(),
  client_id     text,                         -- id made on the device, prevents duplicates on retry
  unique (user_id, client_id)
);

create index if not exists sessions_user_time_idx on public.sessions (user_id, completed_at desc);

-- 3) Row Level Security: each user can only see and change their own rows
alter table public.profiles enable row level security;
alter table public.sessions enable row level security;

drop policy if exists "profiles: read own"   on public.profiles;
create policy "profiles: read own" on public.profiles for select using (auth.uid() = id);
-- No update policy on purpose: users can't change their own plan. Plans are changed
-- only by the server (later, by the payment webhook using the service key).

drop policy if exists "sessions: read own"   on public.sessions;
drop policy if exists "sessions: insert own" on public.sessions;
drop policy if exists "sessions: delete own" on public.sessions;
create policy "sessions: read own"   on public.sessions for select using (auth.uid() = user_id);
create policy "sessions: insert own" on public.sessions for insert with check (auth.uid() = user_id);
create policy "sessions: delete own" on public.sessions for delete using (auth.uid() = user_id);

-- API access: only signed-in users can reach these tables (RLS above still limits them to their own rows).
-- Explicit because new tables are not exposed to the API automatically.
revoke all on public.profiles from anon, authenticated;
revoke all on public.sessions from anon, authenticated;
grant select on public.profiles to authenticated;
grant select, insert, delete on public.sessions to authenticated;

-- 4) Create a profile automatically when someone signs up (Google login fills name + photo)
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer set search_path = ''
as $$
begin
  insert into public.profiles (id, email, full_name, avatar_url)
  values (
    new.id,
    new.email,
    new.raw_user_meta_data ->> 'full_name',
    new.raw_user_meta_data ->> 'avatar_url'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ============================================================
-- v2: Tasks with optional targets
-- ============================================================

-- 5) Tasks the user times (e.g. "Python", "Deep Learning"), with an optional target
create table if not exists public.tasks (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid() references auth.users (id) on delete cascade,
  client_id       text not null,              -- id made on the device
  name            text not null check (char_length(name) between 1 and 40),
  hue             integer not null default 210 check (hue between 0 and 359),
  target_minutes  integer check (target_minutes is null or target_minutes between 1 and 1000000),
  target_period   text check (target_period is null or target_period in ('day', 'week', 'total')),
  archived        boolean not null default false,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (user_id, client_id)
);

-- Which task a session belongs to (the task's client_id)
alter table public.sessions add column if not exists task_id text;

alter table public.tasks enable row level security;

drop policy if exists "tasks: read own"   on public.tasks;
drop policy if exists "tasks: insert own" on public.tasks;
drop policy if exists "tasks: update own" on public.tasks;
drop policy if exists "tasks: delete own" on public.tasks;
create policy "tasks: read own"   on public.tasks for select using (auth.uid() = user_id);
create policy "tasks: insert own" on public.tasks for insert with check (auth.uid() = user_id);
create policy "tasks: update own" on public.tasks for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "tasks: delete own" on public.tasks for delete using (auth.uid() = user_id);

revoke all on public.tasks from anon, authenticated;
grant select, insert, update, delete on public.tasks to authenticated;

-- ============================================================
-- v3: partial sessions + hours-only targets
-- ============================================================

-- How long the timer was set for. "minutes" is what was actually done.
alter table public.sessions add column if not exists planned_minutes integer
  check (planned_minutes is null or planned_minutes between 1 and 240);

-- Targets are now a plain number of hours (in total).
update public.tasks set target_period = 'total' where target_minutes is not null and target_period is distinct from 'total';

-- ============================================================
-- v4: delete account, cross-device timer, error log, keep-alive
-- ============================================================

-- 1) Users can delete their own account. Their profile, tasks, sessions and timer
--    are removed automatically (they all reference auth.users "on delete cascade").
create or replace function public.delete_my_account()
returns void
language plpgsql
security definer set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in';
  end if;
  delete from auth.users where id = auth.uid();
end;
$$;
revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;

-- 2) The running timer (one per user), so it shows on every device.
create table if not exists public.active_timers (
  user_id      uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  timer_id     text not null,
  task_id      text not null,
  task_name    text not null check (char_length(task_name) between 1 and 40),
  status       text not null check (status in ('running', 'paused')),
  duration_ms  integer not null check (duration_ms between 60000 and 14400000),
  end_at       timestamptz,
  remaining_ms integer check (remaining_ms is null or remaining_ms between 0 and 14400000),
  updated_at   timestamptz not null default now()
);
alter table public.active_timers enable row level security;
drop policy if exists "active_timers: read own"   on public.active_timers;
drop policy if exists "active_timers: insert own" on public.active_timers;
drop policy if exists "active_timers: update own" on public.active_timers;
drop policy if exists "active_timers: delete own" on public.active_timers;
create policy "active_timers: read own"   on public.active_timers for select using (auth.uid() = user_id);
create policy "active_timers: insert own" on public.active_timers for insert with check (auth.uid() = user_id);
create policy "active_timers: update own" on public.active_timers for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "active_timers: delete own" on public.active_timers for delete using (auth.uid() = user_id);
revoke all on public.active_timers from anon, authenticated;
grant select, insert, update, delete on public.active_timers to authenticated;

-- 3) Error reports from the app. Anyone can add one; nobody can read them through
--    the API. Only you can see them, in the Supabase dashboard (Table Editor).
create table if not exists public.client_errors (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  user_id     uuid default auth.uid(),
  message     text not null check (char_length(message) <= 500),
  detail      text check (detail is null or char_length(detail) <= 2000),
  page        text check (page is null or char_length(page) <= 200),
  user_agent  text check (user_agent is null or char_length(user_agent) <= 300),
  app_version text check (app_version is null or char_length(app_version) <= 20)
);
alter table public.client_errors enable row level security;
drop policy if exists "client_errors: anyone can report" on public.client_errors;
create policy "client_errors: anyone can report" on public.client_errors
  for insert to anon, authenticated with check (user_id is null or user_id = auth.uid());
revoke all on public.client_errors from anon, authenticated;
grant insert on public.client_errors to anon, authenticated;

-- 4) Keep-alive: a tiny write that a scheduled GitHub Action makes every 2 days,
--    so the free Supabase project is not paused for inactivity.
create table if not exists public.heartbeat (
  id        integer primary key default 1 check (id = 1),
  last_ping timestamptz not null default now()
);
insert into public.heartbeat (id) values (1) on conflict (id) do nothing;
alter table public.heartbeat enable row level security;
revoke all on public.heartbeat from anon, authenticated;

create or replace function public.keep_alive()
returns timestamptz
language sql
security definer set search_path = ''
as $$
  update public.heartbeat set last_ping = now() where id = 1 returning last_ping;
$$;
revoke all on function public.keep_alive() from public;
grant execute on function public.keep_alive() to anon, authenticated;

-- ============================================================
-- v5: friends & sharing
-- ============================================================
--
-- How it works
--   A "share" lets one user (the viewer) see another user's (the owner's) progress.
--   Either side can start it:
--     share_with(email)  - the owner invites a viewer         (requested_by = 'owner')
--     ask_to_see(email)  - the viewer asks to see an owner     (requested_by = 'viewer')
--   The other side then accepts or declines with respond_share().
--   Either side can end it at any time with remove_share().
--
-- Privacy
--   The shares table has no API access at all; everything goes through the functions
--   below. Viewers never read raw rows: friends_progress() returns only a summary
--   (today's dots and time per task, the last 120 days' daily totals, and the live
--   timer) for owners who accepted. Names are only shown once a share is accepted or
--   when the other person made the request, so typing an email does not reveal who
--   has an account.

-- Each user's time zone, so "today" means the owner's today.
alter table public.profiles add column if not exists timezone text;

create table if not exists public.shares (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid references auth.users (id) on delete cascade,  -- whose progress is shared
  owner_email   text not null check (char_length(owner_email) between 3 and 254),
  viewer_id     uuid references auth.users (id) on delete cascade,  -- who can see it
  viewer_email  text not null check (char_length(viewer_email) between 3 and 254),
  status        text not null check (status in ('pending', 'accepted')),
  requested_by  text not null check (requested_by in ('owner', 'viewer')),
  created_at    timestamptz not null default now(),
  responded_at  timestamptz,
  unique (owner_email, viewer_email),
  check (owner_id is not null or viewer_id is not null)
);
create index if not exists shares_owner_idx  on public.shares (owner_id);
create index if not exists shares_viewer_idx on public.shares (viewer_id);
alter table public.shares enable row level security;
revoke all on public.shares from anon, authenticated;

-- Link invitations sent to an email before that person signed up.
create or replace function public.claim_shares()
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  my_email text;
begin
  if me is null then raise exception 'not signed in'; end if;
  select lower(email) into my_email from auth.users where id = me;
  if my_email is null then return; end if;
  update public.shares set owner_id = me where owner_id is null and owner_email = my_email;
  update public.shares set viewer_id = me where viewer_id is null and viewer_email = my_email;
end;
$$;

create or replace function public.set_my_timezone(tz text)
returns void
language plpgsql
security definer set search_path = ''
as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if tz is null or not exists (select 1 from pg_catalog.pg_timezone_names where name = tz) then
    raise exception 'unknown time zone';
  end if;
  update public.profiles set timezone = tz where id = auth.uid();
end;
$$;

-- Shared checks for share_with / ask_to_see. Returns the caller's email.
create or replace function public._share_precheck(other_email text)
returns text
language plpgsql
security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  my_email text;
  n integer;
begin
  if me is null then raise exception 'not signed in'; end if;
  if other_email is null or other_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'Enter a valid email address';
  end if;
  select lower(email) into my_email from auth.users where id = me;
  if my_email is null then raise exception 'Your account has no email address'; end if;
  if other_email = my_email then raise exception 'That is your own email address'; end if;
  select count(*) into n from public.shares where owner_id = me or viewer_id = me;
  if n >= 100 then raise exception 'You have reached the limit of 100 friends'; end if;
  return my_email;
end;
$$;

-- The caller (owner) lets friend_email see their progress.
-- Returns 'accepted', 'pending' or 'already'.
create or replace function public.share_with(friend_email text)
returns text
language plpgsql
security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  e text := lower(trim(friend_email));
  my_email text;
  friend_id uuid;
  s public.shares;
  shares_back boolean;
begin
  my_email := public._share_precheck(e);
  select * into s from public.shares where owner_email = my_email and viewer_email = e;
  if found then
    if s.status = 'accepted' then return 'already'; end if;
    if s.requested_by = 'viewer' then
      -- they had asked to see my progress: this approves it
      update public.shares set status = 'accepted', responded_at = now(), owner_id = me where id = s.id;
      return 'accepted';
    end if;
    return 'pending';
  end if;
  select id into friend_id from auth.users where lower(email) = e;
  -- If they already share with me, sharing back needs no second approval.
  select exists (
    select 1 from public.shares
    where owner_email = e and viewer_email = my_email and status = 'accepted'
  ) into shares_back;
  insert into public.shares (owner_id, owner_email, viewer_id, viewer_email, status, requested_by, responded_at)
  values (me, my_email, friend_id, e,
          case when shares_back then 'accepted' else 'pending' end, 'owner',
          case when shares_back then now() end);
  return case when shares_back then 'accepted' else 'pending' end;
end;
$$;

-- The caller (viewer) asks friend_email to let them see their progress.
-- Returns 'accepted', 'pending' or 'already'.
create or replace function public.ask_to_see(friend_email text)
returns text
language plpgsql
security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  e text := lower(trim(friend_email));
  my_email text;
  friend_id uuid;
  s public.shares;
begin
  my_email := public._share_precheck(e);
  select * into s from public.shares where owner_email = e and viewer_email = my_email;
  if found then
    if s.status = 'accepted' then return 'already'; end if;
    if s.requested_by = 'owner' then
      -- they had already invited me: this accepts it
      update public.shares set status = 'accepted', responded_at = now(), viewer_id = me where id = s.id;
      return 'accepted';
    end if;
    return 'pending';
  end if;
  select id into friend_id from auth.users where lower(email) = e;
  insert into public.shares (owner_id, owner_email, viewer_id, viewer_email, status, requested_by)
  values (friend_id, e, me, my_email, 'pending', 'viewer');
  return 'pending';
end;
$$;

-- Accept or decline a request that the other person made.
create or replace function public.respond_share(share_id uuid, accept boolean)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  s public.shares;
begin
  if me is null then raise exception 'not signed in'; end if;
  select * into s from public.shares where id = share_id;
  if not found or s.status <> 'pending'
     or not ((s.requested_by = 'owner' and s.viewer_id = me) or (s.requested_by = 'viewer' and s.owner_id = me)) then
    raise exception 'Request not found';
  end if;
  if accept then
    update public.shares set status = 'accepted', responded_at = now() where id = share_id;
  else
    delete from public.shares where id = share_id;
  end if;
end;
$$;

-- Stop sharing, stop seeing, or cancel a request. Either side may do this.
create or replace function public.remove_share(share_id uuid)
returns void
language plpgsql
security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then raise exception 'not signed in'; end if;
  delete from public.shares where id = share_id and (owner_id = me or viewer_id = me);
end;
$$;

-- Every share the caller is part of, from the caller's point of view.
create or replace function public.my_shares()
returns jsonb
language plpgsql
stable
security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  result jsonb;
begin
  if me is null then raise exception 'not signed in'; end if;
  select coalesce(jsonb_agg(row_data order by created_at), '[]'::jsonb) into result
  from (
    select s.created_at,
      jsonb_build_object(
        'id', s.id,
        'role', case when s.owner_id = me then 'owner' else 'viewer' end,
        'status', s.status,
        'requestedBy', s.requested_by,
        'mine', (s.requested_by = 'owner') = (s.owner_id = me),
        'email', case when s.owner_id = me then s.viewer_email else s.owner_email end,
        -- reveal name/photo only once accepted, or when they made the request
        'name', case when s.status = 'accepted' or (s.requested_by = 'owner') <> (s.owner_id = me) then p.full_name end,
        'avatar', case when s.status = 'accepted' or (s.requested_by = 'owner') <> (s.owner_id = me) then p.avatar_url end,
        'createdAt', s.created_at
      ) as row_data
    from public.shares s
    left join public.profiles p on p.id = case when s.owner_id = me then s.viewer_id else s.owner_id end
    where s.owner_id = me or s.viewer_id = me
  ) q;
  return result;
end;
$$;

-- Progress summary of everyone who shares with the caller.
create or replace function public.friends_progress()
returns jsonb
language plpgsql
stable
security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  result jsonb;
begin
  if me is null then raise exception 'not signed in'; end if;
  select coalesce(jsonb_agg(f order by lower(f ->> 'name')), '[]'::jsonb) into result
  from (
    select jsonb_build_object(
      'shareId', s.id,
      'email', s.owner_email,
      'name', coalesce(p.full_name, s.owner_email),
      'avatar', p.avatar_url,
      'timezone', z.tz,
      'todayDate', (now() at time zone z.tz)::date,
      'today', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'task', coalesce(t.name, x.task),
                 'hue', coalesce(t.hue, 210),
                 'minutes', x.minutes,
                 'planned', coalesce(x.planned_minutes, x.minutes),
                 'at', x.completed_at) order by x.completed_at), '[]'::jsonb)
        from public.sessions x
        left join public.tasks t on t.user_id = x.user_id and t.client_id = x.task_id
        where x.user_id = s.owner_id
          and x.completed_at > now() - interval '2 days'
          and (x.completed_at at time zone z.tz)::date = (now() at time zone z.tz)::date
      ),
      'days', (
        select coalesce(jsonb_agg(jsonb_build_object('date', d.day, 'minutes', d.minutes) order by d.day), '[]'::jsonb)
        from (
          select (x.completed_at at time zone z.tz)::date as day, sum(x.minutes)::integer as minutes
          from public.sessions x
          where x.user_id = s.owner_id and x.completed_at > now() - interval '120 days'
          group by 1
        ) d
      ),
      'timer', (
        select jsonb_build_object(
          'status', a.status, 'task', coalesce(t2.name, a.task_name), 'hue', coalesce(t2.hue, 210),
          'endAt', a.end_at, 'remainingMs', a.remaining_ms, 'durationMs', a.duration_ms)
        from public.active_timers a
        left join public.tasks t2 on t2.user_id = a.user_id and t2.client_id = a.task_id
        where a.user_id = s.owner_id
      )
    ) as f
    from public.shares s
    left join public.profiles p on p.id = s.owner_id
    cross join lateral (select coalesce(p.timezone, 'UTC') as tz) z
    where s.viewer_id = me and s.status = 'accepted' and s.owner_id is not null
  ) q;
  return result;
end;
$$;

-- Only signed-in users may call these; the helper is internal.
revoke all on function public.claim_shares()                from public, anon;
revoke all on function public.set_my_timezone(text)         from public, anon;
revoke all on function public._share_precheck(text)         from public, anon, authenticated;
revoke all on function public.share_with(text)              from public, anon;
revoke all on function public.ask_to_see(text)              from public, anon;
revoke all on function public.respond_share(uuid, boolean)  from public, anon;
revoke all on function public.remove_share(uuid)            from public, anon;
revoke all on function public.my_shares()                   from public, anon;
revoke all on function public.friends_progress()            from public, anon;
grant execute on function public.claim_shares()               to authenticated;
grant execute on function public.set_my_timezone(text)        to authenticated;
grant execute on function public.share_with(text)             to authenticated;
grant execute on function public.ask_to_see(text)             to authenticated;
grant execute on function public.respond_share(uuid, boolean) to authenticated;
grant execute on function public.remove_share(uuid)           to authenticated;
grant execute on function public.my_shares()                  to authenticated;
grant execute on function public.friends_progress()           to authenticated;

-- ============================================================
-- v6: notes
-- ============================================================
--
-- Notes are short texts a user writes while a timer runs or later on a dot (session).
-- Each note is tagged with its task. Notes are private unless the user turns on
-- "Let friends see my notes" (profiles.share_notes); even then a single note can be
-- kept private (notes.private). Friends only ever see today's shared notes, through
-- friends_progress().

create table if not exists public.notes (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users (id) on delete cascade,
  client_id   text not null,                 -- id made on the device
  session_id  text,                          -- the dot (session client_id) it belongs to, if any
  task_id     text,                          -- the task's client_id
  task_name   text not null check (char_length(task_name) between 1 and 40),
  body        text not null check (char_length(body) between 1 and 1000),
  private     boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (user_id, client_id)
);
create index if not exists notes_user_time_idx on public.notes (user_id, created_at desc);

alter table public.notes enable row level security;
drop policy if exists "notes: read own"   on public.notes;
drop policy if exists "notes: insert own" on public.notes;
drop policy if exists "notes: update own" on public.notes;
drop policy if exists "notes: delete own" on public.notes;
create policy "notes: read own"   on public.notes for select using (auth.uid() = user_id);
create policy "notes: insert own" on public.notes for insert with check (auth.uid() = user_id);
create policy "notes: update own" on public.notes for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "notes: delete own" on public.notes for delete using (auth.uid() = user_id);
revoke all on public.notes from anon, authenticated;
grant select, insert, update, delete on public.notes to authenticated;

-- The user's choice: may friends see my (non-private) notes? Off by default.
alter table public.profiles add column if not exists share_notes boolean not null default false;

create or replace function public.set_share_notes(share boolean)
returns void
language plpgsql
security definer set search_path = ''
as $$
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  update public.profiles set share_notes = coalesce(share, false) where id = auth.uid();
end;
$$;
revoke all on function public.set_share_notes(boolean) from public, anon;
grant execute on function public.set_share_notes(boolean) to authenticated;

-- Progress summary of everyone who shares with the caller.
create or replace function public.friends_progress()
returns jsonb
language plpgsql
stable
security definer set search_path = ''
as $$
declare
  me uuid := auth.uid();
  result jsonb;
begin
  if me is null then raise exception 'not signed in'; end if;
  select coalesce(jsonb_agg(f order by lower(f ->> 'name')), '[]'::jsonb) into result
  from (
    select jsonb_build_object(
      'shareId', s.id,
      'email', s.owner_email,
      'name', coalesce(p.full_name, s.owner_email),
      'avatar', p.avatar_url,
      'timezone', z.tz,
      'todayDate', (now() at time zone z.tz)::date,
      'today', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'task', coalesce(t.name, x.task),
                 'hue', coalesce(t.hue, 210),
                 'minutes', x.minutes,
                 'planned', coalesce(x.planned_minutes, x.minutes),
                 'at', x.completed_at) order by x.completed_at), '[]'::jsonb)
        from public.sessions x
        left join public.tasks t on t.user_id = x.user_id and t.client_id = x.task_id
        where x.user_id = s.owner_id
          and x.completed_at > now() - interval '2 days'
          and (x.completed_at at time zone z.tz)::date = (now() at time zone z.tz)::date
      ),
      'days', (
        select coalesce(jsonb_agg(jsonb_build_object('date', d.day, 'minutes', d.minutes) order by d.day), '[]'::jsonb)
        from (
          select (x.completed_at at time zone z.tz)::date as day, sum(x.minutes)::integer as minutes
          from public.sessions x
          where x.user_id = s.owner_id and x.completed_at > now() - interval '120 days'
          group by 1
        ) d
      ),
      'sharesNotes', coalesce(p.share_notes, false),
      -- Today's notes, only if the owner turned on "Let friends see my notes" (private notes never)
      'notes', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'task', n.task_name,
                 'hue', coalesce(t3.hue, 210),
                 'body', n.body,
                 'at', n.created_at) order by n.created_at), '[]'::jsonb)
        from public.notes n
        left join public.tasks t3 on t3.user_id = n.user_id and t3.client_id = n.task_id
        where coalesce(p.share_notes, false)
          and n.user_id = s.owner_id
          and not n.private
          and n.created_at > now() - interval '2 days'
          and (n.created_at at time zone z.tz)::date = (now() at time zone z.tz)::date
      ),
      'timer', (
        select jsonb_build_object(
          'status', a.status, 'task', coalesce(t2.name, a.task_name), 'hue', coalesce(t2.hue, 210),
          'endAt', a.end_at, 'remainingMs', a.remaining_ms, 'durationMs', a.duration_ms)
        from public.active_timers a
        left join public.tasks t2 on t2.user_id = a.user_id and t2.client_id = a.task_id
        where a.user_id = s.owner_id
      )
    ) as f
    from public.shares s
    left join public.profiles p on p.id = s.owner_id
    cross join lateral (select coalesce(p.timezone, 'UTC') as tz) z
    where s.viewer_id = me and s.status = 'accepted' and s.owner_id is not null
  ) q;
  return result;
end;
$$;

revoke all on function public.friends_progress() from public, anon;
grant execute on function public.friends_progress() to authenticated;

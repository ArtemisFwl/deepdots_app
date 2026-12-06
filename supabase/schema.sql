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

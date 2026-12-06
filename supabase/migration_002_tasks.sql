-- Migration 002: run this once on an existing database (already included in schema.sql).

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

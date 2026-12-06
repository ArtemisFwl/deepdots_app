-- Migration 004: delete-my-account, cross-device running timer, error log, keep-alive.
-- Safe to run more than once. Already included in schema.sql.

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

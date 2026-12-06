-- Migration 006: notes.
-- Safe to run more than once. Already included in schema.sql.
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

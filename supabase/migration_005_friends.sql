-- Migration 005: friends & sharing progress.
-- Safe to run more than once. Already included in schema.sql.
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

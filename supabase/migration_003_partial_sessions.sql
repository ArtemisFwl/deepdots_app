-- Migration 003: partial sessions (Stop & save) and hours-only targets.
-- Safe to run more than once. Already included in schema.sql.

-- How long the timer was set for. "minutes" is what was actually done.
alter table public.sessions add column if not exists planned_minutes integer
  check (planned_minutes is null or planned_minutes between 1 and 240);

-- Targets are now a plain number of hours (in total).
update public.tasks set target_period = 'total' where target_minutes is not null and target_period is distinct from 'total';

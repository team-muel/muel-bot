-- Conversation window controls. No conversation text is stored here or anywhere
-- else in this database: only who turned the window off, and the time before
-- which their DM may not be read back. Service role only, no seed rows, no cron.
create table if not exists public.muel_context_window_prefs (
  user_id text primary key check (user_id ~ '^[1-9][0-9]{16,19}$'),
  opted_out boolean not null default false,
  forget_before timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.muel_context_window_prefs enable row level security;
revoke all on public.muel_context_window_prefs from public, anon, authenticated, service_role;
grant select, insert, update, delete on public.muel_context_window_prefs to service_role;

-- Review-only candidate for MUE-136. Not a canonical migration.
-- Apply only in an isolated database after the two exact Tree review copies.
revoke all privileges on table public.muel_admin_oauth_transactions,
  public.muel_admin_sessions, public.muel_admin_settings
  from public, anon, authenticated, service_role;
grant select, insert, delete on public.muel_admin_oauth_transactions,
  public.muel_admin_sessions to service_role;
grant select, insert, update, delete on public.muel_admin_settings to service_role;
revoke execute on function public.touch_muel_admin_settings_updated_at()
  from public, anon, authenticated, service_role;

-- Contract has absolute 5/30 minute TTLs. Created-at is not the access clock.
alter table public.muel_admin_oauth_transactions
  add constraint muel_admin_transaction_lifetime_check
  check (expires_at > created_at and expires_at <= created_at + interval '5 minutes');
alter table public.muel_admin_sessions
  add constraint muel_admin_session_lifetime_check
  check (expires_at > created_at and expires_at <= created_at + interval '30 minutes');

-- Bounded cleanup per table, no scheduling or retention policy change here.
-- Caller: server credential / future reviewed scheduler, no raw payload output.
-- No FOR UPDATE: it requires UPDATE privilege. A concurrent delete may wait;
-- a reviewed caller must impose lock/statement timeouts, retry and observe failures.
create function public.cleanup_muel_admin_auth_expired()
returns table (transactions_removed bigint, sessions_removed bigint)
language sql security invoker set search_path = '' as $$
  with expired_tx as (
    select handle_hash from public.muel_admin_oauth_transactions
    where expires_at <= now()
    order by expires_at, handle_hash limit 100
  ), removed_tx as (
    delete from public.muel_admin_oauth_transactions t using expired_tx e
    where t.handle_hash = e.handle_hash and t.expires_at <= now() returning 1
  ), expired_sessions as (
    select session_id_hash from public.muel_admin_sessions
    where expires_at <= now()
    order by expires_at, session_id_hash limit 100
  ), removed_sessions as (
    delete from public.muel_admin_sessions s using expired_sessions e
    where s.session_id_hash = e.session_id_hash and s.expires_at <= now() returning 1
  )
  select (select count(*) from removed_tx), (select count(*) from removed_sessions);
$$;
revoke all on function public.cleanup_muel_admin_auth_expired()
  from public, anon, authenticated, service_role;
grant execute on function public.cleanup_muel_admin_auth_expired() to service_role;

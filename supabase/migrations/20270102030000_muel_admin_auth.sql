-- Login storage for the Muel web admin panel (muel-tree /admin): pending OAuth
-- transactions and server-side sessions. This is the canonical copy; the files
-- in muel-tree/supabase/migrations are review copies (MUE-136).
--
-- Payloads are AES-256-GCM sealed by muel-tree before they get here, and rows
-- are keyed by SHA-256 hashes, so a database read alone exposes no Discord
-- token. account_hash is a keyed HMAC of the Discord user id.
--
-- Limits chosen by Kim on 2026-12-31: 64 pending rows of 4 KiB for 5 minutes,
-- 64 session rows of 8 KiB for 30 minutes, 2 sessions per account. A live row is
-- never evicted to make room: a full store refuses, and recovers by expiry or
-- logout. Every insert goes through the two functions below, which count under a
-- lock, so service_role has no direct INSERT or UPDATE.
--
-- Service role only. Additive; drop both tables and the three functions, and
-- unschedule muel_admin_auth_purge, to revert (everyone signs in again).

begin;

-- Never leave the login store partially installed without idle expiry.
do $$ begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise exception 'admin auth requires pg_cron before migration';
  end if;
end $$;

create table if not exists public.muel_admin_oauth_transactions (
  handle_hash text primary key check (handle_hash ~ '^[0-9a-f]{64}$'),
  state_hash text not null check (state_hash ~ '^[0-9a-f]{64}$'),
  payload text not null check (octet_length(payload) between 1 and 4096),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check (expires_at > created_at and expires_at <= created_at + interval '5 minutes')
);

create table if not exists public.muel_admin_sessions (
  session_id_hash text primary key check (session_id_hash ~ '^[0-9a-f]{64}$'),
  account_hash text not null check (account_hash ~ '^[0-9a-f]{64}$'),
  payload text not null check (octet_length(payload) between 1 and 8192),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check (expires_at > created_at and expires_at <= created_at + interval '30 minutes')
);

alter table public.muel_admin_oauth_transactions enable row level security;
alter table public.muel_admin_sessions enable row level security;

revoke all on public.muel_admin_oauth_transactions, public.muel_admin_sessions
  from public, anon, authenticated, service_role;
grant select, delete on public.muel_admin_oauth_transactions, public.muel_admin_sessions
  to service_role;

-- Both return 'ok', 'full', 'invalid', 'payload_too_large' or 'duplicate'; the session one also 'account_full'.
-- A refusal is a return value, not an error, so the expired rows it removed stay
-- removed. The lock is taken before counting, and under READ COMMITTED each
-- statement after it sees every earlier caller's committed row.
create or replace function public.muel_admin_auth_admit_transaction(
  p_handle_hash text, p_state_hash text, p_payload text, p_expires_at timestamptz
) returns text
language plpgsql security definer
set search_path = '' set lock_timeout = '3s'
as $$
declare v_now timestamptz;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'muel_admin_auth needs read committed';
  end if;
  if octet_length(p_payload) > 4096 then return 'payload_too_large'; end if;
  if p_payload is null or octet_length(p_payload) = 0
    or p_handle_hash is null or p_handle_hash !~ '^[0-9a-f]{64}$'
    or p_state_hash is null or p_state_hash !~ '^[0-9a-f]{64}$'
    or p_expires_at is null then return 'invalid'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('muel_admin_auth:transaction', 0));
  v_now := clock_timestamp();
  if p_expires_at <= v_now then return 'invalid'; end if;
  delete from public.muel_admin_oauth_transactions where expires_at <= v_now;
  if exists (select 1 from public.muel_admin_oauth_transactions where handle_hash=p_handle_hash) then return 'duplicate'; end if;
  if (select count(*) from public.muel_admin_oauth_transactions) >= 64 then
    return 'full';
  end if;
  v_now := clock_timestamp();
  if p_expires_at <= v_now then return 'invalid'; end if;
  insert into public.muel_admin_oauth_transactions (handle_hash, state_hash, payload, created_at, expires_at)
  values (p_handle_hash, p_state_hash, p_payload, v_now, least(p_expires_at, v_now + interval '5 minutes'));
  return 'ok';
end;
$$;

create or replace function public.muel_admin_auth_admit_session(
  p_session_id_hash text, p_account_hash text, p_payload text, p_expires_at timestamptz
) returns text
language plpgsql security definer
set search_path = '' set lock_timeout = '3s'
as $$
declare v_now timestamptz;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'muel_admin_auth needs read committed';
  end if;
  if octet_length(p_payload) > 8192 then return 'payload_too_large'; end if;
  if p_payload is null or octet_length(p_payload) = 0
    or p_session_id_hash is null or p_session_id_hash !~ '^[0-9a-f]{64}$'
    or p_account_hash is null or p_account_hash !~ '^[0-9a-f]{64}$'
    or p_expires_at is null then return 'invalid'; end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('muel_admin_auth:session', 0));
  v_now := clock_timestamp();
  if p_expires_at <= v_now then return 'invalid'; end if;
  delete from public.muel_admin_sessions where expires_at <= v_now;
  if exists (select 1 from public.muel_admin_sessions where session_id_hash=p_session_id_hash) then return 'duplicate'; end if;
  if (select count(*) from public.muel_admin_sessions where account_hash = p_account_hash) >= 2 then
    return 'account_full';
  end if;
  if (select count(*) from public.muel_admin_sessions) >= 64 then
    return 'full';
  end if;
  v_now := clock_timestamp();
  if p_expires_at <= v_now then return 'invalid'; end if;
  insert into public.muel_admin_sessions (session_id_hash, account_hash, payload, created_at, expires_at)
  values (p_session_id_hash, p_account_hash, p_payload, v_now, least(p_expires_at, v_now + interval '30 minutes'));
  return 'ok';
end;
$$;

-- At most 128 rows exist, so one unbatched pass is already bounded.
create or replace function public.muel_admin_auth_purge() returns void
language sql security invoker
set search_path = '' set lock_timeout = '3s'
as $$
  delete from public.muel_admin_oauth_transactions where expires_at <= clock_timestamp();
  delete from public.muel_admin_sessions where expires_at <= clock_timestamp();
$$;

revoke all on function public.muel_admin_auth_admit_transaction(text, text, text, timestamptz),
  public.muel_admin_auth_admit_session(text, text, text, timestamptz),
  public.muel_admin_auth_purge()
  from public, anon, authenticated, service_role;
grant execute on function public.muel_admin_auth_admit_transaction(text, text, text, timestamptz),
  public.muel_admin_auth_admit_session(text, text, text, timestamptz)
  to service_role;

-- Sealed tokens must not outlive their session just because nobody signs in.
-- pg_cron is already enabled; no new extension.
do $$ begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise exception 'admin auth requires pg_cron before migration';
  end if;
  perform cron.schedule('muel_admin_auth_purge', '*/5 * * * *', 'select public.muel_admin_auth_purge()');
end $$;

commit;

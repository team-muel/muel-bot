-- REVIEW-ONLY, synthetic cap constants, NEVER deploy or apply in production.
-- AFTER row triggers count actual inserted/deleted rows, including multirow,
-- conflict-do-nothing and rollback. A conditional UPDATE serializes contenders
-- on one counter row per table (RR/SERIALIZABLE retry is safe).
create table public.fixture_auth_cap(
  kind text primary key, used integer not null check(used between 0 and 4)
);
alter table public.fixture_auth_cap enable row level security;
revoke all on public.fixture_auth_cap from public,anon,authenticated,authenticator,service_role;
insert into public.fixture_auth_cap values
 ('tx',(select count(*)::int from public.muel_admin_oauth_transactions)),
 ('ss',(select count(*)::int from public.muel_admin_sessions));
alter table public.muel_admin_oauth_transactions add constraint fixture_tx_payload_bytes check(octet_length(payload)<=255);
alter table public.muel_admin_sessions add constraint fixture_ss_payload_bytes check(octet_length(payload)<=255);
create function public.fixture_count_auth_cap() returns trigger
language plpgsql security definer set search_path='' as $$
declare k text;
begin
 if tg_relid='public.muel_admin_oauth_transactions'::regclass then k:='tx';
 elsif tg_relid='public.muel_admin_sessions'::regclass then k:='ss';
 else raise exception 'unexpected table'; end if;
 if tg_op='INSERT' then
   update public.fixture_auth_cap set used=used+1 where kind=k and used<4;
   if not found then raise exception using errcode='23514',message='synthetic auth row limit'; end if;
 elsif tg_op='DELETE' then
   update public.fixture_auth_cap set used=used-1 where kind=k and used>0;
   if not found then raise exception using errcode='23514',message='synthetic counter underflow'; end if;
 else raise exception 'unexpected operation'; end if;
 return null;
end $$;
revoke all on function public.fixture_count_auth_cap() from public,anon,authenticated,authenticator,service_role;
create trigger fixture_auth_cap_tx after insert or delete on public.muel_admin_oauth_transactions for each row execute function public.fixture_count_auth_cap();
create trigger fixture_auth_cap_ss after insert or delete on public.muel_admin_sessions for each row execute function public.fixture_count_auth_cap();

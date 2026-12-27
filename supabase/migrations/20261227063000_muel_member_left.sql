-- MUE-133: scoped, deliberately disabled member-left module. No seed/set of
-- enabled config, no public access and no new cron. Apply before enabling runtime.
create table if not exists public.muel_member_left_configs (
  guild_id text primary key check (guild_id ~ '^[0-9]{17,20}$'),
  channel_id text not null check (channel_id ~ '^[0-9]{17,20}$'),
  enabled boolean not null default false,
  message_template text not null default '{user} 님이 {server} 서버를 떠났어요. 현재 멤버 {memberCount}명'
    check (char_length(message_template) between 1 and 1000),
  show_nickname boolean not null default true,
  show_joined_at boolean not null default true,
  show_created_at boolean not null default true,
  show_banner boolean not null default true,
  dyno_disabled_confirmed boolean not null default false,
  alrohang_disabled_confirmed boolean not null default false,
  updated_at timestamptz not null default now(),
  check (not enabled or (dyno_disabled_confirmed and alrohang_disabled_confirmed))
);

-- Compare-and-set editor revision, using actual database time.
create or replace function public.muel_member_left_config_revision() returns trigger
language plpgsql security invoker set search_path=pg_catalog,public as $
begin
  new.updated_at=greatest(clock_timestamp(),old.updated_at+interval '1 microsecond');
  return new;
end $;
revoke all on function public.muel_member_left_config_revision() from public,anon,authenticated;
grant execute on function public.muel_member_left_config_revision() to service_role;
drop trigger if exists muel_member_left_config_revision on public.muel_member_left_configs;
create trigger muel_member_left_config_revision before update on public.muel_member_left_configs
for each row execute function public.muel_member_left_config_revision();

create table if not exists public.muel_member_left_deliveries (
  id bigint generated always as identity primary key,
  guild_id text not null check (guild_id ~ '^[0-9]{17,20}$'),
  dedupe_key text not null check (dedupe_key ~ '^[0-9a-f]{64}$'),
  membership_key text check (membership_key is null or membership_key ~ '^[0-9a-f]{64}
  status text not null default 'claimed' check (status in ('claimed','sent','failed','uncertain')),
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  message_id text check (message_id is null or message_id ~ '^[0-9]{17,20}$'),
  check ((status = 'sent' and sent_at is not null and message_id is not null)
      or (status <> 'sent' and sent_at is null and message_id is null))
);
create index if not exists muel_member_left_dedupe_idx on public.muel_member_left_deliveries(guild_id,dedupe_key,created_at desc);
create index if not exists muel_member_left_retention_idx on public.muel_member_left_deliveries(created_at);
create index if not exists muel_member_left_recent_idx on public.muel_member_left_deliveries(guild_id,created_at desc);
create unique index if not exists muel_member_left_test_once on public.muel_member_left_deliveries(guild_id,dedupe_key) where kind='test';

create table if not exists public.muel_member_left_admin_requests (
  id uuid primary key,
  guild_id text not null check (guild_id ~ '^[0-9]{17,20}$'),
  actor_id text not null check (actor_id ~ '^[0-9]{17,20}$'),
  operation text not null check (operation in ('read','save','test')),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload)='object' and octet_length(payload::text)<=8192),
  state text not null default 'pending' check (state in ('pending','claimed','done','denied','failed')),
  result jsonb check (result is null or (jsonb_typeof(result)='object' and octet_length(result::text)<=65536)),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  completed_at timestamptz,
  check (expires_at>created_at and expires_at<=created_at+interval '60 seconds'),
  check ((state in ('pending','claimed') and result is null and completed_at is null)
      or (state in ('denied','failed') and result is null and completed_at is not null)
      or (state='done' and result is not null and completed_at is not null))
);
-- Strip expired request bodies/actor IDs without making an immediate replay
-- possible. Opaque request IDs alone survive for seven days.
create table if not exists public.muel_member_left_admin_request_keys (
  id uuid primary key, created_at timestamptz not null default now()
);
create index if not exists muel_member_left_request_key_created_idx on public.muel_member_left_admin_request_keys(created_at);
alter table public.muel_member_left_admin_request_keys enable row level security;
revoke all on public.muel_member_left_admin_request_keys from public,anon,authenticated;
grant select,insert,delete on public.muel_member_left_admin_request_keys to service_role;
create table if not exists public.muel_member_left_admin_admissions (
  id uuid primary key, actor_id text not null, guild_id text not null,
  operation text not null, admitted_at timestamptz not null default now()
);
create index if not exists muel_member_left_admission_time_idx on public.muel_member_left_admin_admissions(admitted_at);
alter table public.muel_member_left_admin_admissions enable row level security;
revoke all on public.muel_member_left_admin_admissions from public,anon,authenticated;
grant select,insert,delete on public.muel_member_left_admin_admissions to service_role;

create or replace function public.muel_member_left_remember_request() returns trigger
language plpgsql security invoker set search_path=pg_catalog,public as $
begin
  -- Global advisory lock makes admission bounds atomic across Tree instances.
  perform pg_advisory_xact_lock(hashtextextended('muel-member-left-admin-admission-v1',0));
  delete from public.muel_member_left_admin_admissions where admitted_at<now()-interval '60 seconds';
  if (select count(*) from public.muel_member_left_admin_requests where expires_at>now() and state in ('pending','claimed'))>=20
    or (select count(*) from public.muel_member_left_admin_requests where guild_id=new.guild_id and expires_at>now() and state in ('pending','claimed'))>=8
    or (select count(*) from public.muel_member_left_admin_admissions)>=60
    or (select count(*) from public.muel_member_left_admin_admissions where guild_id=new.guild_id)>=12
    or (select count(*) from public.muel_member_left_admin_admissions where actor_id=new.actor_id)>=6
    or (select count(*) from public.muel_member_left_admin_admissions where actor_id=new.actor_id and guild_id=new.guild_id)>=4
    or (new.operation='test' and exists(select 1 from public.muel_member_left_admin_admissions where actor_id=new.actor_id and guild_id=new.guild_id and operation='test'))
  then raise exception 'member_left_rate_limited'; end if;
  insert into public.muel_member_left_admin_request_keys(id) values(new.id);
  insert into public.muel_member_left_admin_admissions(id,actor_id,guild_id,operation) values(new.id,new.actor_id,new.guild_id,new.operation);
  return new;
end $;
revoke all on function public.muel_member_left_remember_request() from public,anon,authenticated;
grant execute on function public.muel_member_left_remember_request() to service_role;
drop trigger if exists muel_member_left_remember_request on public.muel_member_left_admin_requests;
create trigger muel_member_left_remember_request before insert on public.muel_member_left_admin_requests
for each row execute function public.muel_member_left_remember_request();

create index if not exists muel_member_left_request_expiry_idx on public.muel_member_left_admin_requests(expires_at);
create index if not exists muel_member_left_request_pending_idx on public.muel_member_left_admin_requests(created_at) where state='pending';

alter table public.muel_member_left_configs enable row level security;
alter table public.muel_member_left_deliveries enable row level security;
alter table public.muel_member_left_admin_requests enable row level security;
revoke all on public.muel_member_left_configs,public.muel_member_left_deliveries,public.muel_member_left_admin_requests from public,anon,authenticated;
grant select,insert,update,delete on public.muel_member_left_configs,public.muel_member_left_deliveries,public.muel_member_left_admin_requests to service_role;
revoke all on sequence public.muel_member_left_deliveries_id_seq from public,anon,authenticated;
grant usage,select on sequence public.muel_member_left_deliveries_id_seq to service_role;

-- Gateway remove has no durable event ID, so the keyed digest deduplicates one
-- guild/member/membership when join timestamp is available. Distinct known
-- joins can post immediately; if either snapshot lacks membership, use a
-- rolling 120s conservative suppression even across restart. A rapid genuine
-- rejoin/releave with unknown membership may be suppressed. An ambiguous send is never automatically retried.
create or replace function public.muel_member_left_claim_departure(p_guild_id text,p_key text,p_membership_key text,p_revision timestamptz)
returns text language plpgsql security invoker set search_path=pg_catalog,public as $$
declare claimed_id bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_guild_id||':'||p_key,0));
  if not exists(select 1 from public.muel_member_left_configs
    where guild_id=p_guild_id and updated_at=p_revision and enabled
      and dyno_disabled_confirmed and alrohang_disabled_confirmed) then return null; end if;
  delete from public.muel_member_left_deliveries where guild_id=p_guild_id and created_at<now()-interval '7 days';
  if exists(select 1 from public.muel_member_left_deliveries
    where guild_id=p_guild_id and dedupe_key=p_key and kind='departure'
      and ((membership_key is not null and p_membership_key is not null and membership_key=p_membership_key)
        or ((membership_key is null or p_membership_key is null) and created_at>=now()-interval '120 seconds'))) then return null; end if;
  insert into public.muel_member_left_deliveries(guild_id,dedupe_key,membership_key,kind) values(p_guild_id,p_key,p_membership_key,'departure') returning id into claimed_id;
  return claimed_id::text;
end $$;

-- Per-guild hard test send admission: one real dispatch in 60s, regardless
-- of the number of operators. A claimed/uncertain test also consumes it.
create or replace function public.muel_member_left_claim_test(p_guild_id text,p_key text)
returns text language plpgsql security invoker set search_path=pg_catalog,public as $
declare claimed_id bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended('muel-member-left-test:'||p_guild_id,0));
  if exists(select 1 from public.muel_member_left_deliveries where guild_id=p_guild_id and kind='test'
    and (dedupe_key=p_key or created_at>=now()-interval '60 seconds')) then return null; end if;
  insert into public.muel_member_left_deliveries(guild_id,dedupe_key,kind) values(p_guild_id,p_key,'test') returning id into claimed_id;
  return claimed_id::text;
end $;

-- A consumed request is never requeued, even after worker interruption. The
-- client sees timeout/uncertain, not a replay that could send another card.
create or replace function public.muel_member_left_claim_request()
returns setof public.muel_member_left_admin_requests language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  delete from public.muel_member_left_admin_requests where expires_at<=now();
  delete from public.muel_member_left_admin_request_keys where created_at<now()-interval '7 days';
  delete from public.muel_member_left_admin_admissions where admitted_at<now()-interval '60 seconds';
  delete from public.muel_member_left_deliveries where created_at<now()-interval '7 days';
  return query with chosen as (
    select id from public.muel_member_left_admin_requests
      where state='pending' and expires_at>now()
      order by created_at,id for update skip locked limit 1
  )
  update public.muel_member_left_admin_requests q set state='claimed'
  from chosen where q.id=chosen.id returning q.*;
end $$;
revoke all on function public.muel_member_left_claim_departure(text,text,text,timestamptz),public.muel_member_left_claim_test(text,text),public.muel_member_left_claim_request() from public,anon,authenticated;
grant execute on function public.muel_member_left_claim_departure(text,text,text,timestamptz),public.muel_member_left_claim_test(text,text),public.muel_member_left_claim_request() to service_role;
),
  kind text not null check (kind in ('departure','test')),
  status text not null default 'claimed' check (status in ('claimed','sent','failed','uncertain')),
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  message_id text check (message_id is null or message_id ~ '^[0-9]{17,20}$'),
  check ((status = 'sent' and sent_at is not null and message_id is not null)
      or (status <> 'sent' and sent_at is null and message_id is null))
);
create index if not exists muel_member_left_dedupe_idx on public.muel_member_left_deliveries(guild_id,dedupe_key,created_at desc);
create index if not exists muel_member_left_recent_idx on public.muel_member_left_deliveries(guild_id,created_at desc);
create unique index if not exists muel_member_left_test_once on public.muel_member_left_deliveries(guild_id,dedupe_key) where kind='test';

create table if not exists public.muel_member_left_admin_requests (
  id uuid primary key,
  guild_id text not null check (guild_id ~ '^[0-9]{17,20}$'),
  actor_id text not null check (actor_id ~ '^[0-9]{17,20}$'),
  operation text not null check (operation in ('read','save','test')),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload)='object' and octet_length(payload::text)<=8192),
  state text not null default 'pending' check (state in ('pending','claimed','done','denied','failed')),
  result jsonb check (result is null or (jsonb_typeof(result)='object' and octet_length(result::text)<=65536)),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  completed_at timestamptz,
  check (expires_at>created_at and expires_at<=created_at+interval '60 seconds'),
  check ((state in ('pending','claimed') and result is null and completed_at is null)
      or (state in ('denied','failed') and result is null and completed_at is not null)
      or (state='done' and result is not null and completed_at is not null))
);
-- Strip expired request bodies/actor IDs without making an immediate replay
-- possible. Opaque request IDs alone survive for seven days.
create table if not exists public.muel_member_left_admin_request_keys (
  id uuid primary key, created_at timestamptz not null default now()
);
create index if not exists muel_member_left_request_key_created_idx on public.muel_member_left_admin_request_keys(created_at);
alter table public.muel_member_left_admin_request_keys enable row level security;
revoke all on public.muel_member_left_admin_request_keys from public,anon,authenticated;
grant select,insert,delete on public.muel_member_left_admin_request_keys to service_role;
create or replace function public.muel_member_left_remember_request() returns trigger
language plpgsql security invoker set search_path=pg_catalog,public as $
begin
  insert into public.muel_member_left_admin_request_keys(id) values(new.id);
  return new;
end $;
revoke all on function public.muel_member_left_remember_request() from public,anon,authenticated;
grant execute on function public.muel_member_left_remember_request() to service_role;
drop trigger if exists muel_member_left_remember_request on public.muel_member_left_admin_requests;
create trigger muel_member_left_remember_request before insert on public.muel_member_left_admin_requests
for each row execute function public.muel_member_left_remember_request();

create index if not exists muel_member_left_request_pending_idx on public.muel_member_left_admin_requests(created_at) where state='pending';

alter table public.muel_member_left_configs enable row level security;
alter table public.muel_member_left_deliveries enable row level security;
alter table public.muel_member_left_admin_requests enable row level security;
revoke all on public.muel_member_left_configs,public.muel_member_left_deliveries,public.muel_member_left_admin_requests from public,anon,authenticated;
grant select,insert,update,delete on public.muel_member_left_configs,public.muel_member_left_deliveries,public.muel_member_left_admin_requests to service_role;
grant usage,select on sequence public.muel_member_left_deliveries_id_seq to service_role;

-- Gateway remove has no durable event ID, so the keyed digest deduplicates one
-- guild/member in a rolling 120s window even after reconnect/restart or a
-- different partial snapshot. Rapid genuine rejoin/releave may be conservatively
-- suppressed in this window. An ambiguous send is never automatically retried.
create or replace function public.muel_member_left_claim_departure(p_guild_id text,p_key text,p_revision timestamptz)
returns text language plpgsql security invoker set search_path=pg_catalog,public as $$
declare claimed_id bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_guild_id||':'||p_key,0));
  if not exists(select 1 from public.muel_member_left_configs
    where guild_id=p_guild_id and updated_at=p_revision and enabled
      and dyno_disabled_confirmed and alrohang_disabled_confirmed) then return null; end if;
  delete from public.muel_member_left_deliveries where guild_id=p_guild_id and created_at<now()-interval '7 days';
  if exists(select 1 from public.muel_member_left_deliveries
    where guild_id=p_guild_id and dedupe_key=p_key and kind='departure'
      and created_at>=now()-interval '120 seconds') then return null; end if;
  insert into public.muel_member_left_deliveries(guild_id,dedupe_key,kind) values(p_guild_id,p_key,'departure') returning id into claimed_id;
  return claimed_id::text;
end $$;

-- A consumed request is never requeued, even after worker interruption. The
-- client sees timeout/uncertain, not a replay that could send another card.
create or replace function public.muel_member_left_claim_request()
returns setof public.muel_member_left_admin_requests language plpgsql security invoker set search_path=pg_catalog,public as $$
begin
  delete from public.muel_member_left_admin_requests where expires_at<=now();
  delete from public.muel_member_left_admin_request_keys where created_at<now()-interval '7 days';
  delete from public.muel_member_left_deliveries where created_at<now()-interval '7 days';
  return query with chosen as (
    select id from public.muel_member_left_admin_requests
      where state='pending' and expires_at>now()
      order by created_at,id for update skip locked limit 1
  )
  update public.muel_member_left_admin_requests q set state='claimed'
  from chosen where q.id=chosen.id returning q.*;
end $$;
revoke all on function public.muel_member_left_claim_departure(text,text,text,timestamptz),public.muel_member_left_claim_test(text,text),public.muel_member_left_claim_request() from public,anon,authenticated;
grant execute on function public.muel_member_left_claim_departure(text,text,text,timestamptz),public.muel_member_left_claim_test(text,text),public.muel_member_left_claim_request() to service_role;

\set ON_ERROR_STOP on
-- Disconnected contract prototype. Never apply to a real Supabase project.
do $$ begin if current_database() <> 'flex_contract_test' then raise exception 'isolated test database required'; end if; end $$;
create role flex_reviewer noinherit nologin;
create role flex_worker noinherit nologin;
create role flex_owner noinherit nologin;
create role anon noinherit nologin;
create role authenticated noinherit nologin;
create role service_role noinherit nologin;
-- Exercise accidental broad defaults as in exposed Supabase schemas.
alter default privileges for role flex_owner grant select,insert,update,delete on tables to anon,authenticated,service_role;
alter default privileges for role flex_owner grant execute on functions to anon,authenticated,service_role;
-- Minimal synthetic tables representing actual inspected columns; no real rows.
create table public.sources(id integer primary key,url text not null,user_id text,guild_id text,channel_id text,is_active boolean not null);
create table public.muel_youtube_items(source_id integer,kind text,youtube_id text,channel_id text,description text,url text not null,primary key(kind,youtube_id));
create table public.muel_youtube_deliveries(source_id bigint,youtube_id text,kind text,channel_id text,status text,delivered_at timestamptz,message_receipts jsonb,primary key(source_id,youtube_id));
revoke all on public.sources,public.muel_youtube_items,public.muel_youtube_deliveries from public,anon,authenticated,service_role,flex_worker,flex_reviewer;
grant select on public.sources,public.muel_youtube_items,public.muel_youtube_deliveries to flex_owner;
create schema flex_private authorization flex_owner;
revoke all on schema flex_private from public,anon,authenticated,service_role;
grant usage on schema flex_private to flex_worker,flex_reviewer;
set role flex_owner;
-- Review role owns the human/evidence decision. It must *independently* verify
-- exact delivered content revision and public destination, not infer from cache.
create table flex_private.review (
  id uuid primary key, source_id integer not null, youtube_id text not null,
  channel_id text not null check(channel_id ~ '^UC[A-Za-z0-9_-]{22}$'),
  source_url text not null, public_post_url text not null,
  content_hash text not null check(content_hash ~ '^[0-9a-f]{64}$'),
  delivery_revision_hash text not null check(delivery_revision_hash ~ '^[0-9a-f]{64}$'),
  receipt_hash text not null check(receipt_hash ~ '^[0-9a-f]{64}$'),
  destination_id text not null, delivered_at timestamptz not null,
  independently_verified_public boolean not null default false,
  independently_reviewed_nonpersonal boolean not null default false,
  reviewed_at timestamptz not null default clock_timestamp(), expires_at timestamptz not null,
  revoked boolean not null default false,
  check(expires_at > reviewed_at and expires_at<=reviewed_at+interval '24 hours')
);
create table flex_private.policy (
  singleton boolean primary key check(singleton), enabled boolean not null default false,
  daily_jobs integer not null check(daily_jobs between 1 and 100),
  daily_tokens integer not null check(daily_tokens between 1 and 1000000)
);
create table flex_private.allowed_channel(channel_id text primary key check(channel_id ~ '^UC[A-Za-z0-9_-]{22}$'));
create table flex_private.attempt (
  id uuid primary key default gen_random_uuid(), review_id uuid not null references flex_private.review(id),
  source_key text not null unique, utc_day date not null, reserved_tokens integer not null,
  status text not null default 'reserved' check(status in ('reserved','ambiguous','review_required','invalid')),
  created_at timestamptz not null default clock_timestamp(), finalized_at timestamptz
);
alter table flex_private.review enable row level security;
alter table flex_private.policy enable row level security;
alter table flex_private.allowed_channel enable row level security;
alter table flex_private.attempt enable row level security;
revoke all on all tables in schema flex_private from public,anon,authenticated,service_role,flex_worker,flex_reviewer;
grant select,insert,update on flex_private.review,flex_private.policy,flex_private.allowed_channel to flex_reviewer;
create policy reviewer_review on flex_private.review for all to flex_reviewer using(true) with check(true);
create policy reviewer_policy on flex_private.policy for all to flex_reviewer using(true) with check(true);
create policy reviewer_channel on flex_private.allowed_channel for all to flex_reviewer using(true) with check(true);

-- Owner role is nonlogin and only has read access to fixture source tables.
-- No public RPC; worker gets just the narrow private functions after explicit grant.
create function flex_private.resolve_verified(p_review uuid) returns jsonb
language sql security definer set search_path='' stable as $$
  select jsonb_build_object(
    'channelId',r.channel_id,'postId',r.youtube_id,'url',r.public_post_url,
    'content',i.description,'contentSha256',r.content_hash,'approvedReviewSha256',r.content_hash,
    'provenance','verified-official-public-channel-post','deliveryStatus','delivered',
    'deliveryProof','verified-public-delivery','deliveredAt',floor(extract(epoch from d.delivered_at)*1000),
    'nonpersonalReview','approved')
  from flex_private.review r
  join flex_private.allowed_channel c on c.channel_id=r.channel_id
  join flex_private.policy p on p.singleton and p.enabled
  join public.sources s on s.id=r.source_id and s.is_active and s.user_id is null and s.guild_id is not null
     and s.url=r.source_url and s.channel_id=r.destination_id
  join public.muel_youtube_items i on i.source_id=s.id and i.kind='community_post' and i.youtube_id=r.youtube_id
     and i.channel_id=r.channel_id and i.url=r.public_post_url
  join public.muel_youtube_deliveries d on d.source_id=s.id and d.kind='community_post' and d.youtube_id=r.youtube_id
     and d.status='delivered' and d.channel_id=r.destination_id and d.delivered_at=r.delivered_at
  where r.id=p_review and not r.revoked and r.independently_verified_public and r.independently_reviewed_nonpersonal
    and r.reviewed_at<=statement_timestamp() and r.expires_at>statement_timestamp() and r.delivered_at<=statement_timestamp()-interval '24 hours'
    and r.youtube_id~'^Ug[A-Za-z0-9_-]{8,100}$' and r.public_post_url='https://www.youtube.com/post/'||r.youtube_id
    and r.source_url in ('https://www.youtube.com/channel/'||r.channel_id||'/community',
                       'https://www.youtube.com/channel/'||r.channel_id||'#posts')
    and octet_length(i.description) between 1 and 8000
    and encode(sha256(convert_to(i.description,'UTF8')),'hex')=r.content_hash
    and r.delivery_revision_hash=r.content_hash
    and jsonb_typeof(d.message_receipts)='array'
    and case when jsonb_typeof(d.message_receipts)='array' then jsonb_array_length(d.message_receipts)>0 else false end
    and encode(sha256(convert_to(d.message_receipts::text,'UTF8')),'hex')=r.receipt_hash;
$$;

create function flex_private.claim_verified(p_review uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare proof jsonb; k text; today date; reserved integer; lim flex_private.policy%rowtype; new_id uuid;
begin
  perform pg_advisory_xact_lock(724319028918::bigint);
  -- Authoritative policy and evidence are reread under common transaction lock.
  select * into lim from flex_private.policy where singleton for share;
  if not found or not lim.enabled then return jsonb_build_object('status','disabled'); end if;
  perform 1 from flex_private.review where id=p_review for share;
  proof:=flex_private.resolve_verified(p_review);
  if proof is null then return jsonb_build_object('status','unverified-source'); end if;
  k:=encode(sha256(convert_to((proof->>'url')||E'\n'||(proof->>'contentSha256')||E'\ngemini-3.5-flash-lite\npublic-youtube-recap-v1','UTF8')),'hex');
  if exists(select 1 from flex_private.attempt where source_key=k) then return jsonb_build_object('status','duplicate'); end if;
  -- Never automatically free an ambiguous request. Requires separately approved reconciliation.
  if exists(select 1 from flex_private.attempt where status in ('reserved','ambiguous')) then return jsonb_build_object('status','busy'); end if;
  today:=(statement_timestamp() at time zone 'UTC')::date;
  reserved:=octet_length(proof->>'content')+2048; -- conservative fixed prompt/overhead+output reserve
  if (select count(*) from flex_private.attempt where utc_day=today)>=lim.daily_jobs
     or (select coalesce(sum(reserved_tokens),0) from flex_private.attempt where utc_day=today)+reserved>lim.daily_tokens then
    return jsonb_build_object('status','budget'); end if;
  insert into flex_private.attempt(review_id,source_key,utc_day,reserved_tokens)
    values(p_review,k,today,reserved) returning id into new_id;
  return jsonb_build_object('status','reserved','attemptId',new_id,'proof',proof);
end $$;

create function flex_private.recheck_attempt(p_attempt uuid) returns boolean
language sql security definer set search_path='' stable as $$
  select coalesce((select a.status='reserved' and a.source_key=encode(sha256(convert_to((q.proof->>'url')||E'\n'||(q.proof->>'contentSha256')||E'\ngemini-3.5-flash-lite\npublic-youtube-recap-v1','UTF8')),'hex')
    from flex_private.attempt a cross join lateral flex_private.resolve_verified(a.review_id) as q(proof) where a.id=p_attempt),false);
$$;

create function flex_private.finalize_attempt(p_attempt uuid,p_status text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  if p_status is null or p_status not in ('ambiguous','review_required','invalid') then return false; end if;
  perform pg_advisory_xact_lock(724319028918::bigint);
  perform 1 from flex_private.review where id=(select review_id from flex_private.attempt where id=p_attempt) for share;
  if p_status='review_required' and not flex_private.recheck_attempt(p_attempt) then
    update flex_private.attempt set status='invalid',finalized_at=clock_timestamp() where id=p_attempt and status='reserved';
    return false;
  end if;
  update flex_private.attempt set status=p_status,finalized_at=clock_timestamp()
    where id=p_attempt and status='reserved';
  return found;
end $$;
revoke all on all functions in schema flex_private from public,anon,authenticated,service_role,flex_reviewer,flex_worker;
grant execute on function flex_private.resolve_verified(uuid),flex_private.claim_verified(uuid),flex_private.recheck_attempt(uuid),flex_private.finalize_attempt(uuid,text) to flex_worker;
reset role;

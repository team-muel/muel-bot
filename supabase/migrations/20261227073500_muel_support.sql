-- General support inbox, isolated from fake AI, archive and AI providers.
-- Service role only. No configuration rows, outbound jobs or delivery on install.
create table public.muel_support_tickets (
  guild_id text not null check (guild_id ~ '^[1-9][0-9]{16,19}$'),
  receipt text not null check (receipt ~ '^[a-f0-9]{32}$'),
  actor_digest text not null check (actor_digest ~ '^[a-f0-9]{64}$'),
  recipient_digest text not null check (recipient_digest ~ '^[a-f0-9]{64}$'),
  kind text not null check (kind in ('report','support')),
  cipher text check (cipher is null or (length(cipher) between 1 and 8192)),
  state text not null default 'open' check (state in ('open','closed','withdrawn')),
  created_at timestamptz not null default clock_timestamp(),
  primary key(guild_id,receipt),
  check ((state='open') = (cipher is not null))
);
create index muel_support_actor_time on public.muel_support_tickets(guild_id,actor_digest,created_at);
create index muel_support_expiry on public.muel_support_tickets(created_at);
alter table public.muel_support_tickets enable row level security;
revoke all on public.muel_support_tickets from public,anon,authenticated;
grant select,insert,update,delete on public.muel_support_tickets to service_role;

create function public.muel_support_purge() returns bigint language sql security invoker
set search_path=pg_catalog,public as $$
  with d as (delete from public.muel_support_tickets where created_at<=clock_timestamp()-interval '7 days' returning 1)
  select count(*) from d;
$$;
revoke all on function public.muel_support_purge() from public,anon,authenticated;
grant execute on function public.muel_support_purge() to service_role;

-- Caller is the trusted gateway; its live Discord membership checks cannot be
-- supplied by untrusted users. Actor digest is keyed, and is not a Discord ID.
create function public.muel_support_action(p_guild text,p_actor text,p_recipient text,p_action text,p_receipt text,p_kind text default null,p_cipher text default null)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare r public.muel_support_tickets%rowtype; n integer;
begin
  if p_guild is null or p_guild !~ '^[1-9][0-9]{16,19}$' or p_actor is null or p_actor !~ '^[a-f0-9]{64}$'
    or p_recipient is null or p_recipient !~ '^[a-f0-9]{64}$' or p_receipt is null or p_receipt !~ '^[a-f0-9]{32}$' or p_action is null or p_action not in ('submit','status','withdraw','read','close') then
    return jsonb_build_object('code','invalid');
  end if;
  -- Serialize writes/admission across actors in the same guild. Hard caps
  -- include closed and withdrawn entries so closing cannot reset the limit.
  perform pg_advisory_xact_lock(hashtextextended('muel-support:'||p_guild,0));
  if p_action='submit' then
    if p_kind is null or p_kind not in ('report','support') or p_cipher is null or length(p_cipher) not between 1 and 8192 then
      return jsonb_build_object('code','invalid');
    end if;
    select * into r from public.muel_support_tickets where guild_id=p_guild and receipt=p_receipt;
    if found then
      return jsonb_build_object('code',case when r.actor_digest=p_actor and r.created_at>clock_timestamp()-interval '7 days' then 'duplicate' else 'unavailable' end);
    end if;
    select count(*) into n from public.muel_support_tickets where guild_id=p_guild and actor_digest=p_actor and created_at>clock_timestamp()-interval '1 hour';
    if n>=3 or (select count(*) from public.muel_support_tickets where guild_id=p_guild and created_at>clock_timestamp()-interval '7 days')>=300 then
      return jsonb_build_object('code','rate_limited');
    end if;
    insert into public.muel_support_tickets(guild_id,receipt,actor_digest,recipient_digest,kind,cipher) values(p_guild,p_receipt,p_actor,p_recipient,p_kind,p_cipher);
    return jsonb_build_object('code','submitted');
  end if;
  select * into r from public.muel_support_tickets where guild_id=p_guild and receipt=p_receipt and created_at>clock_timestamp()-interval '7 days' for update;
  if not found or (p_action in ('status','withdraw') and r.actor_digest<>p_actor) or (p_action in ('read','close') and r.recipient_digest<>p_recipient) then return jsonb_build_object('code','unavailable'); end if;
  if p_action='status' then return jsonb_build_object('code',r.state); end if;
  if p_action='read' then
    if r.state<>'open' then return jsonb_build_object('code',r.state); end if;
    return jsonb_build_object('code','open','kind',r.kind,'cipher',r.cipher);
  end if;
  if r.state='open' then
    update public.muel_support_tickets set cipher=null,state=case when p_action='withdraw' then 'withdrawn' else 'closed' end
      where guild_id=p_guild and receipt=p_receipt returning * into r;
  end if;
  return jsonb_build_object('code',r.state);
end $$;
revoke all on function public.muel_support_action(text,text,text,text,text,text,text) from public,anon,authenticated;
grant execute on function public.muel_support_action(text,text,text,text,text,text,text) to service_role;

-- Use existing pg_cron only; production activation requires verifying this
-- job. Access filtering independently rejects expired rows immediately.
do $$
begin
  if exists(select 1 from pg_extension where extname='pg_cron') then
    execute 'select cron.schedule(''muel-support-retention'', ''17 * * * *'', ''select public.muel_support_purge()'')';
  end if;
end $$;

-- The private query helper can be exercised against synthetic pg_cron tables
-- in isolated CI. The public readiness gate additionally verifies the extension.
create function public.muel_support_retention_state() returns boolean
language plpgsql security invoker set search_path=pg_catalog,public as $$
declare ready boolean;
begin
  if to_regclass('cron.job') is null or to_regclass('cron.job_run_details') is null then return false; end if;
  execute $query$
    select exists (
      select 1 from cron.job j
      cross join lateral (
        select r.status,r.end_time,r.command,r.database
        from cron.job_run_details r where r.jobid=j.jobid order by r.runid desc limit 1
      ) latest
      where j.jobname='muel-support-retention' and j.active
        and j.schedule='17 * * * *' and j.command='select public.muel_support_purge()'
        and j.database=current_database()
        and latest.command=j.command and latest.database=j.database
        and latest.status='succeeded'
        and latest.end_time between clock_timestamp()-interval '90 minutes' and clock_timestamp()
    )
  $query$ into ready;
  return coalesce(ready,false);
exception when undefined_table or undefined_column or insufficient_privilege then
  return false;
end $$;
revoke all on function public.muel_support_retention_state() from public,anon,authenticated,service_role;

-- Service role cannot see another owner's pg_cron rows. Expose only a boolean
-- about the exact local retention job, not job details or arbitrary queries.
-- The first successful scheduled cleanup must precede admission. A later
-- missing, failed, running or stale result stops admission until success.
create function public.muel_support_retention_ready() returns boolean
language plpgsql security definer set search_path=pg_catalog,public as $$
begin
  if not exists(select 1 from pg_extension where extname='pg_cron') then return false; end if;
  return public.muel_support_retention_state();
end $$;
revoke all on function public.muel_support_retention_ready() from public,anon,authenticated;
grant execute on function public.muel_support_retention_ready() to service_role;

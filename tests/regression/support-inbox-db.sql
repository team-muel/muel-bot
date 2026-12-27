\set ON_ERROR_STOP on
do $$
begin
 if has_table_privilege('anon','public.muel_support_tickets','select')
 or has_table_privilege('authenticated','public.muel_support_tickets','insert')
 or has_function_privilege('authenticated','public.muel_support_action(text,text,text,text,text,text,text)','execute')
 or has_function_privilege('anon','public.muel_support_retention_ready()','execute')
 or has_function_privilege('service_role','public.muel_support_retention_state()','execute') then raise exception 'ACL violation'; end if;
end $$;
set role service_role;
do $$
declare g text:='100000000000000001'; a text:=repeat('a',64); b text:=repeat('b',64); r text:=repeat('c',32); recipient text:=repeat('9',64); result jsonb;
begin
 if public.muel_support_retention_ready() then raise exception 'pg_cron absent but marked ready'; end if;
 result:=public.muel_support_action(g,a,recipient,'submit',r,'report','synthetic-cipher');
 if result->>'code'<>'submitted' then raise exception 'submit'; end if;
 if public.muel_support_action(g,a,recipient,'submit',r,'support','other')->>'code'<>'duplicate' then raise exception 'duplicate'; end if;
 if public.muel_support_action(g,b,recipient,'status',r)->>'code'<>'unavailable' then raise exception 'cross actor'; end if;
 if public.muel_support_action('100000000000000009',a,recipient,'read',r)->>'code'<>'unavailable' then raise exception 'cross guild'; end if;
 if public.muel_support_action(g,b,repeat('8',64),'read',r)->>'code'<>'unavailable' then raise exception 'recipient changed'; end if;
 if public.muel_support_action(g,b,recipient,'read',r)->>'cipher'<>'synthetic-cipher' then raise exception 'trusted role read'; end if;
 if public.muel_support_action(g,b,recipient,'withdraw',r)->>'code'<>'unavailable' then raise exception 'other actor withdrawal'; end if;
 if public.muel_support_action(g,a,recipient,'withdraw',r)->>'code'<>'withdrawn' then raise exception 'withdraw'; end if;
 if exists(select 1 from public.muel_support_tickets where receipt=r and cipher is not null) then raise exception 'cipher not removed'; end if;
 if public.muel_support_action(g,a,recipient,'submit',repeat('d',32),'support','synthetic')->>'code'<>'submitted' then raise exception 'submit 2'; end if;
 if public.muel_support_action(g,a,recipient,'submit',repeat('e',32),'support','synthetic')->>'code'<>'submitted' then raise exception 'submit 3'; end if;
 if public.muel_support_action(g,a,recipient,'submit',repeat('f',32),'report','synthetic')->>'code'<>'rate_limited' then raise exception 'rate'; end if;
 if public.muel_support_action(g,b,recipient,'close',repeat('d',32))->>'code'<>'closed' then raise exception 'close'; end if;
 update public.muel_support_tickets set created_at=now()-interval '8 days' where guild_id=g;
 if public.muel_support_action(g,a,recipient,'status',r)->>'code'<>'unavailable' then raise exception 'expired status visible'; end if;
 if public.muel_support_purge()<>3 then raise exception 'purge'; end if;
end $$;

reset role;
-- Synthetic catalog fixture for the private SQL predicate; do not modify the
-- extension catalog or run an actual cron. Wrapper must still fail without pg_cron.
do $$ begin
  if public.muel_support_retention_state() then raise exception 'missing tables accepted'; end if;
end $$;
create schema cron;
create table cron.job(jobid bigint primary key,jobname text,active boolean,schedule text,command text,database text);
create table cron.job_run_details(jobid bigint,runid bigint,status text,end_time timestamptz,command text,database text);
insert into cron.job values(1,'muel-support-retention',true,'17 * * * *','select public.muel_support_purge()',current_database());
do $$
begin
  if public.muel_support_retention_state() then raise exception 'no run accepted'; end if;
  insert into cron.job_run_details values(1,1,'succeeded',now()-interval '91 minutes','select public.muel_support_purge()',current_database());
  if public.muel_support_retention_state() then raise exception 'stale success accepted'; end if;
  insert into cron.job_run_details values(1,2,'succeeded',now()-interval '10 minutes','select public.muel_support_purge()',current_database());
  if not public.muel_support_retention_state() then raise exception 'fresh success rejected'; end if;
  insert into cron.job_run_details values(1,3,'failed',now()-interval '1 minute','select public.muel_support_purge()',current_database());
  if public.muel_support_retention_state() then raise exception 'failure after success accepted'; end if;
  insert into cron.job_run_details values(1,4,'running',null,'select public.muel_support_purge()',current_database());
  if public.muel_support_retention_state() then raise exception 'unfinished cleanup accepted'; end if;
  insert into cron.job_run_details values(1,5,'succeeded',now()-interval '1 second','select public.muel_support_purge()',current_database());
  if not public.muel_support_retention_state() then raise exception 'recovery rejected'; end if;
  if public.muel_support_retention_ready() then raise exception 'synthetic catalog without extension accepted'; end if;
  update cron.job set active=false;
  if public.muel_support_retention_state() then raise exception 'inactive job accepted'; end if;
end $$;
drop schema cron cascade;

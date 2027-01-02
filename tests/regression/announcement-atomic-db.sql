-- Synthetic only; use DB clock to avoid frozen dates and test both orderings.
do $$ begin
  if has_function_privilege('anon','public.muel_edit_announcement(text,bigint,timestamptz,jsonb,text)','execute')
    or has_function_privilege('authenticated','public.muel_claim_announcement(text,bigint,timestamptz,text,text)','execute')
    or has_table_privilege('service_role','public.muel_announcements','update') then
      raise exception 'ACL regression';
  end if;
end $$;
insert into public.muel_announcements(guild_id,channel_id,body,days_mask,post_hour,post_minute,timezone,created_at)
 select '100000000000000001','100000000000000002','old',127,
 extract(hour from clock_timestamp() at time zone 'UTC'),extract(minute from clock_timestamp() at time zone 'UTC'),
 'UTC',clock_timestamp()-interval '2 days';
set role service_role;
do $$
declare
  a public.muel_announcements;
  old_revision timestamptz;
  day_key text;
  rid uuid;
begin
  select * into a from public.muel_announcements;
  old_revision:=a.updated_at;
  day_key:=to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD');
  if public.muel_edit_announcement(a.guild_id,a.id,old_revision,'{"body":"new"}',null)<>'ok' then raise exception 'edit failed'; end if;
  if exists(select 1 from public.muel_claim_announcement(a.guild_id,a.id,old_revision,day_key,a.channel_id)) then raise exception 'stale claim'; end if;
  select * into a from public.muel_announcements;
  if public.muel_edit_announcement(a.guild_id,a.id,old_revision,'{"body":"stale"}',null)<>'conflict' then raise exception 'stale edit'; end if;
  select id into rid from public.muel_claim_announcement(a.guild_id,a.id,a.updated_at,day_key,a.channel_id);
  if rid is null then raise exception 'claim missing'; end if;
  if public.muel_edit_announcement(a.guild_id,a.id,a.updated_at,'{"enabled":false}',null)<>'conflict'
    or public.muel_edit_announcement(a.guild_id,a.id,a.updated_at,null,null)<>'conflict' then raise exception 'pending edit/delete accepted'; end if;
  if not exists(select 1 from public.muel_scheduled_runs where id=rid and status='pending' and attempts=1) then raise exception 'unknown modified'; end if;
  update public.muel_scheduled_runs set status='released' where id=rid;
  if public.muel_edit_announcement(a.guild_id,a.id,a.updated_at,'{"enabled":false}',null)<>'ok' then raise exception 'disable failed'; end if;
  select * into a from public.muel_announcements;
  if public.muel_edit_announcement(a.guild_id,a.id,a.updated_at,'{"enabled":true}',null)<>'ok' then raise exception 'resume failed'; end if;
  if not exists(select 1 from public.muel_scheduled_runs where id=rid and status='failed') then raise exception 'released not closed'; end if;
  select * into a from public.muel_announcements;
  if exists(select 1 from public.muel_claim_announcement(a.guild_id,a.id,a.updated_at,day_key,a.channel_id)) then raise exception 'skipped repeated'; end if;
  if public.muel_edit_announcement(a.guild_id,a.id,a.updated_at,null,null)<>'ok' then raise exception 'delete failed'; end if;
end $$;
reset role;
-- A released legacy claim must not become a new daily run.
insert into public.muel_announcements(guild_id,channel_id,body,days_mask,post_hour,post_minute,timezone,created_at)
 select '100000000000000001','100000000000000002','legacy',127,
 extract(hour from clock_timestamp() at time zone 'UTC'),extract(minute from clock_timestamp() at time zone 'UTC'),
 'UTC',clock_timestamp()-interval '2 days';
insert into public.muel_scheduled_runs(kind,ref_id,guild_id,channel_id,occurrence_key,status)
 select 'announcement',id::text,guild_id,channel_id,to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI'),'released' from public.muel_announcements;
set role service_role;
do $$ declare a public.muel_announcements; begin
 select * into a from public.muel_announcements;
 if exists(select 1 from public.muel_claim_announcement(a.guild_id,a.id,a.updated_at,to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD'),a.channel_id)) then raise exception 'legacy reclaimed'; end if;
 begin
   insert into public.muel_scheduled_runs(kind,ref_id,guild_id,channel_id,occurrence_key,status)
     values('announcement',a.id::text,a.guild_id,a.channel_id,'1999-01-01','failed');
   raise exception 'legacy bypass accepted';
 exception when raise_exception then
   if sqlerrm='legacy bypass accepted' then raise; end if;
 end;
end $$;
reset role;

-- Same SQL helper as the runtime scheduler, before/after midnight and
-- exact 30-minute last chance (not a wall-clock date approximation).
do $$ declare a public.muel_announcements; begin
 select * into a from public.muel_announcements;
 a.timezone:='Asia/Seoul'; a.post_hour:=23; a.post_minute:=50; a.created_at:='2026-01-01';
 if public.muel_announcement_due(a,'2026-12-21T15:20:00Z') is distinct from '2026-12-21T23:50' then raise exception 'midnight boundary'; end if;
 if public.muel_announcement_due(a,'2026-12-21T15:20:00.001Z') is not null then raise exception 'late due'; end if;
end $$;
-- Fault injection after skip insert: an edit error must roll back the new ledger row.
-- First remove the fixture legacy row and schedule, then create a paused row already due.
delete from public.muel_scheduled_runs;
delete from public.muel_announcements;
insert into public.muel_announcements(guild_id,channel_id,body,days_mask,post_hour,post_minute,timezone,created_at,enabled)
 select '100000000000000001','100000000000000002','rollback',127,
 extract(hour from clock_timestamp() at time zone 'UTC'),extract(minute from clock_timestamp() at time zone 'UTC'),
 'UTC',clock_timestamp()-interval '2 days',false;
create function public.fixture_fail_skip() returns trigger language plpgsql as $$
begin raise exception 'fixture skip failure'; end $$;
create trigger fixture_fail_skip before insert on public.muel_scheduled_runs for each row execute function public.fixture_fail_skip();
set role service_role;
do $$ declare a public.muel_announcements; b public.muel_announcements; begin
 select * into a from public.muel_announcements;
 begin
   perform public.muel_edit_announcement(a.guild_id,a.id,a.updated_at,'{"enabled":true,"body":"not saved"}',null);
   raise exception 'expected failure missing';
 exception when raise_exception then if sqlerrm<>'fixture skip failure' then raise; end if; end;
 select * into b from public.muel_announcements;
 if to_jsonb(a)<>to_jsonb(b) or exists(select 1 from public.muel_scheduled_runs) then raise exception 'skip failure changed state'; end if;
end $$;
reset role;
drop trigger fixture_fail_skip on public.muel_scheduled_runs;
create trigger fixture_fail_edit before update on public.muel_announcements for each row execute function public.fixture_fail_skip();
set role service_role;
do $$ declare a public.muel_announcements; b public.muel_announcements; begin
 select * into a from public.muel_announcements;
 begin
   perform public.muel_edit_announcement(a.guild_id,a.id,a.updated_at,'{"enabled":true,"body":"not saved"}',null);
   raise exception 'expected failure missing';
 exception when raise_exception then if sqlerrm<>'fixture skip failure' then raise; end if; end;
 select * into b from public.muel_announcements;
 if to_jsonb(a)<>to_jsonb(b) or exists(select 1 from public.muel_scheduled_runs) then raise exception 'edit failure did not rollback skip'; end if;
end $$;
reset role;
drop trigger fixture_fail_edit on public.muel_announcements;
drop function public.fixture_fail_skip();
-- Direct QOTD claim/settlement unaffected.
set role service_role;
insert into public.muel_scheduled_runs(kind,ref_id,guild_id,channel_id,occurrence_key,status)
 values('qotd','100000000000000001','100000000000000001','100000000000000002','2026-12-21','pending');
update public.muel_scheduled_runs set status='posted' where kind='qotd';
reset role;

-- Simulate inherited table rights surviving an explicit service_role revoke.
create role fixture_inherited;
grant update,delete on public.muel_announcements to fixture_inherited;
grant delete,truncate on public.muel_scheduled_runs to fixture_inherited;
grant fixture_inherited to service_role;
insert into public.muel_scheduled_runs(kind,ref_id,guild_id,channel_id,occurrence_key,status)
 select 'announcement',id::text,guild_id,channel_id,'2000-01-01','released' from public.muel_announcements;
set role service_role;
do $$ begin
 begin
   update public.muel_announcements set body='bypass';
   raise exception 'expected guard missing';
 exception when raise_exception then if sqlerrm<>'announcement edit must use RPC' then raise; end if; end;
 begin
   delete from public.muel_announcements;
   raise exception 'expected guard missing';
 exception when raise_exception then if sqlerrm<>'announcement edit must use RPC' then raise; end if; end;
 begin
   update public.muel_scheduled_runs set kind='qotd' where kind='announcement';
   raise exception 'expected guard missing';
 exception when raise_exception then if sqlerrm<>'announcement mutation must use RPC' then raise; end if; end;
 begin
   delete from public.muel_scheduled_runs where kind='announcement';
   raise exception 'expected guard missing';
 exception when raise_exception then if sqlerrm<>'direct announcement ledger deletion forbidden' then raise; end if; end;
 begin
   truncate public.muel_scheduled_runs;
   raise exception 'expected guard missing';
 exception when raise_exception then if sqlerrm<>'direct ledger truncate forbidden' then raise; end if; end;
end $$;
reset role;
revoke fixture_inherited from service_role;
delete from public.muel_scheduled_runs where kind='announcement';

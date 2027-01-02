-- Atomic schedule edit and worker claim. Apply first; legacy direct writes
-- fail closed until the updated Bot and then Tree are deployed.
begin;
set local lock_timeout = '5s';

-- Match the scheduler's two-pass timezone offset resolution (including DST).
create function public.muel_announcement_due(p_row public.muel_announcements, p_now timestamptz)
returns text language plpgsql stable set search_path = pg_catalog as $$
declare
  d date;
  wall timestamp;
  as_utc timestamptz;
  first_pass timestamptz;
  due_at timestamptz;
  i integer;
begin
  if not p_row.enabled then return null; end if;
  for i in 0..7 loop
    d := (p_now at time zone p_row.timezone)::date - i;
    if (p_row.days_mask & (1 << (extract(isodow from d)::integer-1))) = 0 then continue; end if;
    wall := d::timestamp + make_interval(hours => p_row.post_hour, mins => p_row.post_minute);
    as_utc := wall at time zone 'UTC';
    first_pass := as_utc - ((as_utc at time zone p_row.timezone) - (as_utc at time zone 'UTC'));
    due_at := as_utc - ((first_pass at time zone p_row.timezone) - (first_pass at time zone 'UTC'));
    if due_at > p_now then continue; end if;
    if due_at < p_now - interval '30 minutes' or due_at < p_row.created_at then return null; end if;
    return to_char(wall, 'YYYY-MM-DD"T"HH24:MI');
  end loop;
  return null;
end $$;

create function public.muel_edit_announcement(
  p_guild_id text, p_id bigint, p_expected_updated_at timestamptz,
  p_values jsonb, p_skip_date text default null
) returns text language plpgsql security definer set search_path = pg_catalog as $$
declare
  old_row public.muel_announcements;
  new_row public.muel_announcements;
  now_ts timestamptz;
  due_key text;
  skip_key text;
begin
  select * into old_row from public.muel_announcements
    where id=p_id and guild_id=p_guild_id for update;
  if not found or old_row.updated_at is distinct from p_expected_updated_at then return 'conflict'; end if;
  -- Unknown delivery remains pending and untouched, even on a different day.
  if exists(select 1 from public.muel_scheduled_runs where kind='announcement'
    and ref_id=p_id::text and status='pending') then return 'conflict'; end if;
  if p_values is null or p_values='null'::jsonb then
    if p_skip_date is not null then raise exception 'invalid deletion'; end if;
    delete from public.muel_announcements where id=p_id and guild_id=p_guild_id;
    return 'ok';
  end if;
  if jsonb_typeof(p_values) <> 'object' or (p_values - array[
    'channel_id','title','body','days_mask','post_hour','post_minute','timezone','mention_role_id','enabled'
  ]) <> '{}'::jsonb then raise exception 'invalid announcement edit'; end if;
  if p_skip_date is not null and p_skip_date !~ '^\d{4}-\d{2}-\d{2}$' then raise exception 'invalid skip date'; end if;
  new_row := jsonb_populate_record(old_row,p_values);
  now_ts := clock_timestamp();
  -- The caller's hint is not authoritative: recalculate after taking the lock.
  due_key := public.muel_announcement_due(new_row,now_ts);
  if due_key is not null and due_key is distinct from public.muel_announcement_due(old_row,now_ts) then
    skip_key := left(due_key,10);
    insert into public.muel_scheduled_runs(kind,ref_id,occurrence_key,guild_id,channel_id,status,attempts,last_error)
      values('announcement',p_id::text,skip_key,p_guild_id,new_row.channel_id,'failed',3,
        'skipped: the schedule was changed after this time had passed') on conflict do nothing;
    update public.muel_scheduled_runs set status='failed', attempts=greatest(attempts,3),
      last_error='skipped: the schedule was changed after this time had passed'
      where kind='announcement' and ref_id=p_id::text and left(occurrence_key,10)=skip_key and status='released';
  end if;
  update public.muel_announcements set channel_id=new_row.channel_id,title=new_row.title,body=new_row.body,
    days_mask=new_row.days_mask,post_hour=new_row.post_hour,post_minute=new_row.post_minute,
    timezone=new_row.timezone,mention_role_id=new_row.mention_role_id,enabled=new_row.enabled,
    updated_at=greatest(now_ts,old_row.updated_at+interval '1 microsecond')
    where id=p_id and guild_id=p_guild_id;
  return 'ok';
end $$;

create function public.muel_claim_announcement(
  p_guild_id text, p_id bigint, p_expected_updated_at timestamptz, p_occurrence_key text, p_channel_id text
) returns table(id uuid,claimed_at timestamptz,attempts integer)
language plpgsql security definer set search_path = pg_catalog as $$
declare
  a public.muel_announcements;
  r public.muel_scheduled_runs;
  now_ts timestamptz;
begin
  select * into a from public.muel_announcements where muel_announcements.id=p_id and guild_id=p_guild_id for update;
  if not found or a.updated_at is distinct from p_expected_updated_at or not a.enabled
    or a.channel_id is distinct from p_channel_id then return; end if;
  now_ts := clock_timestamp();
  if p_occurrence_key is null or p_occurrence_key is distinct from left(public.muel_announcement_due(a,now_ts),10) then return; end if;
  -- The date-prefix index covers old YYYY-MM-DDTHH:MM claims as well.
  select * into r from public.muel_scheduled_runs s where s.kind='announcement'
    and s.ref_id=p_id::text and left(s.occurrence_key,10)=p_occurrence_key for update;
  if found then
    if r.occurrence_key<>p_occurrence_key or r.status<>'released' or r.attempts>=3 then return; end if;
    return query update public.muel_scheduled_runs s set status='pending',claimed_at=now_ts,
      attempts=s.attempts+1,channel_id=a.channel_id where s.id=r.id
      returning s.id,s.claimed_at,s.attempts;
  else
    return query insert into public.muel_scheduled_runs as s(kind,ref_id,occurrence_key,guild_id,channel_id,status,attempts,claimed_at)
      values('announcement',p_id::text,p_occurrence_key,p_guild_id,a.channel_id,'pending',1,now_ts)
      on conflict do nothing returning s.id,s.claimed_at,s.attempts;
  end if;
end $$;

-- Existing direct service-role mutations are not safe during mixed deployment.
-- Keep QOTD and settlement (posted/released/failed) paths intact.
create function public.muel_announcement_legacy_write_guard()
returns trigger language plpgsql set search_path = pg_catalog as $$
begin
  if current_user='service_role' and (new.kind='announcement' or (tg_op='UPDATE' and old.kind='announcement')) then
    if tg_op='INSERT' then raise exception 'announcement claim must use RPC'; end if;
    if old.status<>'pending' or new.status='pending'
      or new.claimed_at is distinct from old.claimed_at or new.attempts is distinct from old.attempts
      or new.kind is distinct from old.kind or new.ref_id is distinct from old.ref_id
      or new.guild_id is distinct from old.guild_id or new.channel_id is distinct from old.channel_id
      or new.occurrence_key is distinct from old.occurrence_key then
      raise exception 'announcement mutation must use RPC';
    end if;
  end if;
  return new;
end $$;
create trigger muel_announcement_legacy_write_guard
  before insert or update on public.muel_scheduled_runs
  for each row execute function public.muel_announcement_legacy_write_guard();
-- Belt-and-suspenders even if an inherited role later grants table writes.
create function public.muel_announcement_direct_edit_guard()
returns trigger language plpgsql set search_path = pg_catalog as $$
begin
  if current_user='service_role' then raise exception 'announcement edit must use RPC'; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
create trigger muel_announcement_direct_edit_guard before update or delete on public.muel_announcements
  for each row execute function public.muel_announcement_direct_edit_guard();
revoke all on function public.muel_announcement_direct_edit_guard() from public,anon,authenticated,service_role;
revoke update,delete on public.muel_announcements from service_role;
-- Original ledger grant was SELECT/INSERT/UPDATE only; permissive defaults
-- may nonetheless have provided DELETE/TRUNCATE. Do not let an API client
-- erase announcement history. Keep DBA-managed retention separate.
create function public.muel_announcement_ledger_delete_guard()
returns trigger language plpgsql set search_path = pg_catalog as $$
begin
  if current_user='service_role' then
    if tg_op='TRUNCATE' then raise exception 'direct ledger truncate forbidden'; end if;
    if old.kind='announcement' then raise exception 'direct announcement ledger deletion forbidden'; end if;
  end if;
  if tg_op='DELETE' then return old; end if;
  return null;
end $$;
create trigger muel_announcement_ledger_delete_guard before delete on public.muel_scheduled_runs
  for each row execute function public.muel_announcement_ledger_delete_guard();
create trigger muel_announcement_ledger_truncate_guard before truncate on public.muel_scheduled_runs
  for each statement execute function public.muel_announcement_ledger_delete_guard();
revoke all on function public.muel_announcement_ledger_delete_guard() from public,anon,authenticated,service_role;
revoke truncate on public.muel_scheduled_runs from service_role;
revoke all on function public.muel_announcement_due(public.muel_announcements,timestamptz) from public,anon,authenticated,service_role;
revoke all on function public.muel_announcement_legacy_write_guard() from public,anon,authenticated,service_role;
revoke all on function public.muel_edit_announcement(text,bigint,timestamptz,jsonb,text) from public,anon,authenticated;
revoke all on function public.muel_claim_announcement(text,bigint,timestamptz,text,text) from public,anon,authenticated;
grant execute on function public.muel_edit_announcement(text,bigint,timestamptz,jsonb,text) to service_role;
grant execute on function public.muel_claim_announcement(text,bigint,timestamptz,text,text) to service_role;
commit;

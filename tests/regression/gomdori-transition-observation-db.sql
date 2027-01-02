\set ON_ERROR_STOP on
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create schema mafia;
create table mafia.matches(id uuid primary key,status text not null);
create table mafia.match_phases(id uuid primary key default gen_random_uuid(), match_id uuid references mafia.matches,phase_type text not null,started_at timestamptz not null,expected_ended_at timestamptz not null,ended_at timestamptz);
create table mafia.match_events(id uuid primary key default gen_random_uuid(),match_id uuid references mafia.matches,phase_id uuid references mafia.match_phases,event_type text,visibility text,payload jsonb);
grant usage on schema mafia to service_role,authenticated,anon;
grant select on mafia.matches,mafia.match_phases,mafia.match_events to service_role;
alter default privileges in schema mafia grant execute on functions to anon,authenticated,service_role;
\ir ../../supabase/migrations/20270102110000_gomdori_phase_transition_observation.sql
insert into mafia.matches
select ('10000000-0000-0000-0000-'||lpad(n::text,12,'0'))::uuid, case when n=8 then 'ended' when n=9 then 'role_assign' else 'day' end
from generate_series(1,9) n;
insert into mafia.match_phases(match_id,phase_type,started_at,expected_ended_at,ended_at)
select ('10000000-0000-0000-0000-'||lpad(n::text,12,'0'))::uuid,
  case when n=2 then 'night' when n=9 then 'role_assign' else 'day' end,
  now()-interval '5 minutes',now()-interval '4 minutes',
  case when n=4 then now()-interval '40 seconds' when n=5 then now()-interval '2 seconds' else null end
from generate_series(2,9) n;
insert into mafia.match_phases(match_id,phase_type,started_at,expected_ended_at)
values('10000000-0000-0000-0000-000000000003','vote',now()-interval '1 minute',now()+interval '10 seconds');
insert into mafia.match_events(match_id,phase_id,event_type,visibility,payload)
select match_id,id,case when phase_type='role_assign' then 'match_started' else 'phase_started' end,'public','{"sentinel":"DO_NOT_RETURN"}'
from mafia.match_phases where match_id in ('10000000-0000-0000-0000-000000000007','10000000-0000-0000-0000-000000000009');
-- A private event with the right name is not the public start signal.
insert into mafia.match_events(match_id,phase_id,event_type,visibility,payload)
select match_id,id,'phase_started','private','{"sentinel":"DO_NOT_RETURN"}'
from mafia.match_phases where match_id='10000000-0000-0000-0000-000000000006';
do $$ begin
  if has_function_privilege('anon','mafia.observe_phase_transition_gaps(uuid)','EXECUTE') or has_function_privilege('authenticated','mafia.observe_phase_transition_gaps(uuid)','EXECUTE') or not has_function_privilege('service_role','mafia.observe_phase_transition_gaps(uuid)','EXECUTE') then raise exception 'ACL failed'; end if;
end $$;
begin read only;
set local role service_role;
do $$
declare j jsonb:=mafia.observe_phase_transition_gaps(); expected text[]:=array['NO_PHASE_OBSERVED','OPEN_STATUS_MISMATCH','MULTIPLE_OPEN_PHASES','CLOSED_NO_OPEN_AMBIGUOUS','CLOSED_NO_OPEN_RECENT','START_EVENT_NOT_OBSERVED','ALIGNED_NOT_PROOF','ALIGNED_NOT_PROOF']; actual text[];
begin
  select array_agg(x->>'classification' order by x->>'match_id') into actual from jsonb_array_elements(j->'items') x;
  if actual is distinct from expected then raise exception 'classification mismatch %',actual; end if;
  if j::text like '%DO_NOT_RETURN%' then raise exception 'event payload leaked'; end if;
  if exists(select 1 from jsonb_array_elements(j->'items') x where x->>'recovery' is distinct from 'NOT_AUTHORIZED_BY_OBSERVATION') then raise exception 'recovery authority false positive'; end if;
  if (j->>'scanned_count')::int<>8 or (j->>'has_more')::boolean then raise exception 'active filter'; end if;
end $$;
rollback;
insert into mafia.matches select ('10000000-0000-0000-0000-'||lpad(n::text,12,'0'))::uuid,'day' from generate_series(10,33)n;
begin read only;
set local role service_role;
do $$
declare a jsonb:=mafia.observe_phase_transition_gaps(); b jsonb; c uuid;
begin
  c:=(a->>'next_cursor')::uuid;
  if not (a->>'has_more')::boolean or (a->>'scanned_count')::int<>20 or c is null then raise exception 'page bound or cursor'; end if;
  b:=mafia.observe_phase_transition_gaps(c);
  if (b->>'has_more')::boolean or (b->>'scanned_count')::int<>12 or b->>'next_cursor' is not null then raise exception 'second page'; end if;
  if exists(select 1 from jsonb_array_elements(a->'items') x join jsonb_array_elements(b->'items') y on x->>'match_id'=y->>'match_id') then raise exception 'duplicate page'; end if;
end $$;
rollback;
do $$ begin
  if (select count(*) from mafia.match_phases)<>9 or (select count(*) from mafia.match_events)<>3 then raise exception 'unexpected state write'; end if;
end $$;

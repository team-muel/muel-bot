\set ON_ERROR_STOP on
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;
create schema mafia;
create table mafia.users(id uuid primary key,display_name text not null);
create table mafia.matches(id uuid primary key,status text not null default 'lobby',host_user_id uuid references mafia.users,max_players int not null default 12 check(max_players between 5 and 12));
create table mafia.match_players(match_id uuid not null references mafia.matches,user_id uuid not null references mafia.users,display_name text not null,is_ai boolean not null default false,ai_provider text,ready boolean not null default false,last_seen_at timestamptz, eliminated_cause text check (eliminated_cause in ('night_kill','vote','abort')), primary key(match_id,user_id),check((not is_ai and ai_provider is null) or (is_ai and ai_provider in ('chatgpt','gemini','claude'))));
create table mafia.match_events(id uuid default gen_random_uuid() primary key,match_id uuid references mafia.matches,event_type text,visibility text,payload jsonb);
insert into mafia.users select ('aaaa'||lpad(n::text,4,'0')||'-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,'AI '||n from generate_series(1,3) n;
insert into mafia.users values ('10000000-0000-0000-0000-000000000001','host'),('10000000-0000-0000-0000-000000000002','guest');
alter default privileges in schema mafia grant execute on functions to anon,authenticated,service_role;
\ir ../../supabase/migrations/20270102100000_gomdori_solo_mercenaries.sql
insert into mafia.matches(id,host_user_id) values ('20000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001');
insert into mafia.match_players(match_id,user_id,display_name) values ('20000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001','host');
do $$
declare m uuid:='20000000-0000-0000-0000-000000000001'; h uuid:='10000000-0000-0000-0000-000000000001'; g uuid:='10000000-0000-0000-0000-000000000002'; n integer; reason text;
begin
  if has_function_privilege('anon','mafia.invite_mercenaries(uuid,uuid,integer)','EXECUTE') or has_function_privilege('authenticated','mafia.remove_mercenaries(uuid,uuid,uuid)','EXECUTE') or not has_function_privilege('service_role','mafia.invite_mercenaries(uuid,uuid,integer)','EXECUTE') then raise exception 'ACL'; end if;
  begin perform mafia.invite_mercenaries(m,g,11); raise exception 'nonhost admitted'; exception when check_violation then null; end;
  select count(*) into n from mafia.invite_mercenaries(m,h,11);
  if n<>11 then raise exception 'expected 11, got %',n; end if;
  select count(*) into n from mafia.invite_mercenaries(m,h,11);
  if n<>0 then raise exception 'duplicate retry added'; end if;
  if (select count(*) from mafia.match_events where match_id=m and event_type='player_joined')<>11 then raise exception 'duplicate events'; end if;
  begin insert into mafia.match_players(match_id,user_id,display_name) values(m,g,'guest'); raise exception 'full table allowed'; exception when check_violation then null; end;
  foreach reason in array array['manifest_execution','savage_roar','annihilation','deepsleep'] loop update mafia.match_players set eliminated_cause=reason where match_id=m and user_id=h; end loop;
  if mafia.remove_mercenaries(m,h,h)<>0 then raise exception 'human removed'; end if;
  if mafia.remove_mercenaries(m,h,null)<>11 then raise exception 'bulk remove'; end if;
  insert into mafia.match_players(match_id,user_id,display_name) values(m,g,'guest');
  select count(*) into n from mafia.invite_mercenaries(m,h,11);
  if n<>3 then raise exception 'multi-human expansion'; end if;
  if mafia.remove_mercenaries(m,h,null)<>3 then raise exception 'multi removal'; end if;
  update mafia.matches set status='day' where id=m;
  begin perform mafia.invite_mercenaries(m,h,1); raise exception 'active lobby mutated'; exception when check_violation then null; end;
end $$;
-- Independent sessions race in CI against a new one-human lobby.
insert into mafia.matches(id,host_user_id) values ('20000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000001');
insert into mafia.match_players(match_id,user_id,display_name) values ('20000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000001','host');

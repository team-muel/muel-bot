\set ON_ERROR_STOP 1
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema mafia;
create schema mafia_private;
grant usage on schema mafia,mafia_private to authenticated,service_role;
create function mafia.current_game_user_id() returns uuid language sql stable as $$select nullif(current_setting('fixture.actor',true),'')::uuid$$;
create table mafia.matches(id uuid primary key,status text);
create table mafia.match_players(
 match_id uuid not null,user_id uuid not null, display_name text,avatar_url text,
 alive boolean,ready boolean,is_host boolean,joined_at timestamptz,last_seen_at timestamptz,
 eliminated_at timestamptz,eliminated_phase_number integer,eliminated_cause text,
 role text,faction text,engine_state jsonb,is_ai boolean,ai_provider text,primary key(match_id,user_id)
);
create function mafia_private.is_match_participant(target_match_id uuid) returns boolean language sql stable security definer set search_path='' as $$select exists(select 1 from mafia.match_players p where p.match_id=target_match_id and p.user_id=mafia.current_game_user_id())$$;
create function mafia_private.is_demon_circle_known(target_match_id uuid) returns boolean language sql stable security definer set search_path='' as $$select coalesce((select (p.engine_state->>'circleKnown')::boolean from mafia.match_players p where p.match_id=target_match_id and p.user_id=mafia.current_game_user_id()),false)$$;
alter table mafia.match_players enable row level security;
create policy p on mafia.match_players for select to authenticated using(mafia_private.is_match_participant(match_id));
grant select on mafia.match_players,mafia.matches to authenticated,service_role;
grant select (role,faction,engine_state), update (role) on mafia.match_players to authenticated;
grant select on mafia.match_players to anon;
create publication supabase_realtime for table mafia.match_players,mafia.matches;
-- Create real previous view before migration, with the canonical column types.
\i supabase/migrations/20260627200000_gomdori_luru_day_target_bonus.sql
grant insert, update, delete on mafia.match_players_visible to authenticated;
-- Cutover preflight has zero live games.
\i supabase/migrations/20270102130000_gomdori_player_read_boundary.sql
insert into mafia.matches values ('00000000-0000-0000-0000-000000000001','day'),('00000000-0000-0000-0000-000000000002','ended'),('00000000-0000-0000-0000-000000000003','ended');
insert into mafia.match_players(match_id,user_id,role,faction,engine_state) values
 ('00000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000001','original','angel','{"currentRole":"effective","circleChat":true,"counters":{"dayTargetBonus":2,"roarBonus":3}}'),
 ('00000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000002','hidden','demon','{"circleKnown":true}'),
 ('00000000-0000-0000-0000-000000000001','10000000-0000-0000-0000-000000000004','demonAlly','demon','{"currentRole":"allyEffective"}'),
 ('00000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000001','selfEnded','angel','{}'),
 ('00000000-0000-0000-0000-000000000002','10000000-0000-0000-0000-000000000002','revealed','demon','{}'),
 ('00000000-0000-0000-0000-000000000003','10000000-0000-0000-0000-000000000003','foreign','demon','{}');
do $$begin
 assert not has_any_column_privilege('authenticated','mafia.match_players','select,insert,update,references');
 assert not has_table_privilege('authenticated','mafia.match_players_visible','insert,update,delete');
 assert not has_any_column_privilege('anon','mafia.match_players','select');
 assert not has_table_privilege('anon','mafia.match_players_visible','select');
 assert has_table_privilege('service_role','mafia.match_players','select');
 assert not exists(select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='mafia' and tablename='match_players');
 assert exists(select 1 from pg_publication_tables where pubname='supabase_realtime' and schemaname='mafia' and tablename='matches');
end$$;
set role authenticated;
select set_config('fixture.actor','10000000-0000-0000-0000-000000000001',false);
do $$begin
 assert (select count(*) from mafia.match_players_visible)=5;
 assert (select role='effective' and circle_chat and day_target_bonus=2 and target_bonus=3 from mafia.match_players_visible where match_id='00000000-0000-0000-0000-000000000001' and user_id='10000000-0000-0000-0000-000000000001');
 assert (select role is null and faction is null and day_target_bonus is null and circle_chat is null and target_bonus is null from mafia.match_players_visible where match_id='00000000-0000-0000-0000-000000000001' and user_id='10000000-0000-0000-0000-000000000002');
 assert (select role='revealed' from mafia.match_players_visible where match_id='00000000-0000-0000-0000-000000000002' and user_id='10000000-0000-0000-0000-000000000002');
 begin perform role from mafia.match_players; raise exception 'raw role exposed'; exception when insufficient_privilege then null; end;
 begin perform engine_state from mafia.match_players; raise exception 'raw state exposed'; exception when insufficient_privilege then null; end;
 assert not exists(select 1 from mafia.match_players_visible where role='foreign');
end$$;
select set_config('fixture.actor','10000000-0000-0000-0000-000000000002',false);
do $$ begin
 assert (select role='allyEffective' and faction='demon' from mafia.match_players_visible where match_id='00000000-0000-0000-0000-000000000001' and user_id='10000000-0000-0000-0000-000000000004');
 assert (select role='hidden' from mafia.match_players_visible where match_id='00000000-0000-0000-0000-000000000001' and user_id='10000000-0000-0000-0000-000000000002');
 assert (select role is null from mafia.match_players_visible where match_id='00000000-0000-0000-0000-000000000001' and user_id='10000000-0000-0000-0000-000000000001');
end $$;
select set_config('fixture.actor','',false);
do $$begin assert (select count(*) from mafia.match_players_visible)=0; end$$;
reset role;
set role service_role;
do $$begin assert (select count(*) from mafia.match_players)=6; assert (select count(*) from mafia.match_players_visible)=6; end$$;
reset role;

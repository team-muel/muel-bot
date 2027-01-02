-- MUE-53: Restrict the raw player state, including Realtime publication.
-- Tree compatible polling of match_players_visible must be deployed FIRST.
-- Do not apply while a match is active. Existing edge functions use service_role.
-- The existing view deliberately executes with its owner but has an explicit
-- participant fence plus security_barrier, preserving all existing reveal rules.
-- This does NOT attest secrecy of matches.engine_state, match_events, or action RPCs.
begin;
set local lock_timeout = '3s';
-- Freeze new starts while checking the no-active-match guard.
lock table mafia.matches in share mode;
do $$ begin
 if exists(select 1 from mafia.matches where status not in ('ended','aborted')) then
   raise exception 'MUE-53 role boundary cutover requires no active match';
 end if;
end $$;
create or replace view mafia.match_players_visible
with (security_invoker = false, security_barrier = true)
as
select
  match_id,
  user_id,
  display_name,
  avatar_url,
  alive,
  ready,
  is_host,
  joined_at,
  last_seen_at,
  eliminated_at,
  eliminated_phase_number,
  eliminated_cause,
  case
    when user_id = mafia.current_game_user_id() then coalesce(engine_state ->> 'currentRole', role)
    when (select m.status from mafia.matches m where m.id = mp.match_id) = 'ended' then coalesce(engine_state ->> 'currentRole', role)
    when faction = 'demon' and mafia_private.is_demon_circle_known(match_id) then coalesce(engine_state ->> 'currentRole', role)
    else null
  end as role,
  case
    when user_id = mafia.current_game_user_id() then coalesce(engine_state ->> 'currentFaction', faction)
    when (select m.status from mafia.matches m where m.id = mp.match_id) = 'ended' then coalesce(engine_state ->> 'currentFaction', faction)
    when faction = 'demon' and mafia_private.is_demon_circle_known(match_id) then coalesce(engine_state ->> 'currentFaction', faction)
    else null
  end as faction,
  case
    when user_id = mafia.current_game_user_id() then coalesce((engine_state ->> 'circleChat')::boolean, false)
    else null
  end as circle_chat,
  is_ai,
  ai_provider,
  case
    when user_id = mafia.current_game_user_id() then
      coalesce(((engine_state -> 'counters') ->> 'pendantTargetBonus')::integer, 0)
      + coalesce(((engine_state -> 'counters') ->> 'emberTargets')::integer, 0)
      + coalesce(((engine_state -> 'counters') ->> 'roarBonus')::integer, 0)
      + coalesce(((engine_state -> 'counters') ->> 'resolveBonus')::integer, 0)
    else null
  end as target_bonus,
  case
    when user_id = mafia.current_game_user_id() then coalesce(((engine_state -> 'counters') ->> 'dayTargetBonus')::integer, 0)
    else null
  end as day_target_bonus
from mafia.match_players mp
where current_user = 'service_role' or mafia_private.is_match_participant(mp.match_id);

revoke all on mafia.match_players_visible from public, anon, authenticated, service_role;
-- Owner-executed view must not inherit previous client write grants.
do $$ declare cols text; begin
 select string_agg(quote_ident(attname), ', ' order by attnum) into cols
 from pg_catalog.pg_attribute where attrelid = 'mafia.match_players_visible'::regclass and attnum > 0 and not attisdropped;
 execute format('revoke all (%s) on mafia.match_players_visible from public, anon, authenticated, service_role', cols);
end $$;
grant select on mafia.match_players_visible to authenticated, service_role;

-- The raw table is not a client API. Revoke both table AND explicit column ACLs.
revoke all on mafia.match_players from public, anon, authenticated;
do $$ declare cols text; begin
 select string_agg(quote_ident(attname), ', ' order by attnum) into cols
 from pg_catalog.pg_attribute
 where attrelid = 'mafia.match_players'::regclass and attnum > 0 and not attisdropped;
 execute format('revoke all (%s) on mafia.match_players from public, anon, authenticated', cols);
 if exists (select 1 from pg_catalog.pg_publication_tables where pubname='supabase_realtime' and schemaname='mafia' and tablename='match_players') then
   execute 'alter publication supabase_realtime drop table mafia.match_players';
 end if;
 -- Catch inherited grants (including unexpected role membership).
 if has_table_privilege('authenticated','mafia.match_players','select') or has_any_column_privilege('authenticated','mafia.match_players','select')
 or has_table_privilege('anon','mafia.match_players','select') or has_any_column_privilege('anon','mafia.match_players','select') then
   raise exception 'raw match_players SELECT survives revocation';
 end if;
 if not has_table_privilege('service_role','mafia.match_players','select') then
   raise exception 'service role lost raw match_players SELECT';
 end if;
end $$;
commit;

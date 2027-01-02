-- Gomdori: 혼자서도 12인 (사람 1 + AI 용병 11)
-- 1) 용병 슬롯 4~11. match_players.user_id 가 mafia.users 를 참조하므로 고정 행이 필요하다.
--    (1~3 은 20260615120000 이 시드했다.)
insert into mafia.users (id, display_name)
select
  ('aaaa' || lpad(n::text, 4, '0') || '-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
  'Gomdori AI ' || n
from generate_series(4, 11) as n
on conflict (id) do nothing;

-- 2) 탈락 사유 CHECK 를 코드가 실제로 쓰는 값에 맞춘다(없으면 단계를 닫은 뒤 판이 멈춘다).
alter table mafia.match_players
  drop constraint if exists match_players_eliminated_cause_check;
alter table mafia.match_players
  add constraint match_players_eliminated_cause_check check (
    eliminated_cause in (
      'night_kill', 'vote', 'abort',
      'manifest_execution', 'savage_roar', 'annihilation', 'deepsleep'
    )
  );
-- Serialize lobby admissions (including legacy match-join UPSERT) on the match.
-- Expanded solo tables cannot admit another human until trimmed to three AI.
create or replace function mafia.guard_mercenary_admission()
returns trigger language plpgsql set search_path = pg_catalog, mafia as $$
declare m mafia.matches%rowtype; total integer; bots integer;
begin
  select * into m from mafia.matches where id = new.match_id for update;
  if not found or m.status <> 'lobby' then
    raise exception 'match_not_joinable' using errcode = '23514';
  end if;
  if exists(select 1 from mafia.match_players where match_id=new.match_id and user_id=new.user_id) then
    return new;
  end if;
  select count(*), count(*) filter(where is_ai) into total,bots
    from mafia.match_players where match_id=new.match_id;
  if total >= least(m.max_players,12) then raise exception 'match_full' using errcode='23514'; end if;
  if (new.is_ai and total-bots <> 1 and bots >= 3) or (not new.is_ai and bots > 3) then
    raise exception 'solo_mercenary_limit' using errcode='23514';
  end if;
  return new;
end $$;
revoke all on function mafia.guard_mercenary_admission() from public, anon, authenticated;
drop trigger if exists gomdori_mercenary_admission on mafia.match_players;
create trigger gomdori_mercenary_admission before insert on mafia.match_players
for each row execute function mafia.guard_mercenary_admission();

-- Service-only RPC: ownership, capacity, selected vacant IDs, and join events in one transaction.
create or replace function mafia.invite_mercenaries(p_match_id uuid,p_actor_id uuid,p_count integer)
returns setof mafia.match_players language plpgsql set search_path=pg_catalog,mafia as $$
declare m mafia.matches%rowtype; total integer; bots integer; capacity integer; added mafia.match_players%rowtype;
begin
  select * into m from mafia.matches where id=p_match_id for update;
  if not found or m.status<>'lobby' or m.host_user_id is distinct from p_actor_id then
    raise exception 'invalid_lobby_or_host' using errcode='23514';
  end if;
  if p_count is null or p_count<1 or p_count>11 then raise exception 'invalid_count' using errcode='23514'; end if;
  select count(*),count(*) filter(where is_ai) into total,bots from mafia.match_players where match_id=p_match_id;
  capacity := greatest(0,least(p_count,least(m.max_players,12)-total,case when total-bots=1 then 11 else 3 end-bots));
  for added in
    insert into mafia.match_players(match_id,user_id,display_name,is_ai,ai_provider,ready,last_seen_at)
    select p_match_id, slot.id, '용병 '||slot.n,true,(array['chatgpt','gemini','claude'])[(slot.n-1)%3+1],true,now()
    from (select n, ('aaaa'||lpad(n::text,4,'0')||'-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid id from generate_series(1,11) n) slot
    where not exists(select 1 from mafia.match_players where match_id=p_match_id and user_id=slot.id)
    order by slot.n limit capacity
    on conflict(match_id,user_id) do nothing returning *
  loop
    insert into mafia.match_events(match_id,event_type,visibility,payload)
    values(p_match_id,'player_joined','public',jsonb_build_object('userId',added.user_id,'displayName',added.display_name,'isAi',true));
    return next added;
  end loop;
end $$;
revoke all on function mafia.invite_mercenaries(uuid,uuid,integer) from public,anon,authenticated;
grant execute on function mafia.invite_mercenaries(uuid,uuid,integer) to service_role;

create or replace function mafia.remove_mercenaries(p_match_id uuid,p_actor_id uuid,p_user_id uuid)
returns integer language plpgsql set search_path=pg_catalog,mafia as $$
declare m mafia.matches%rowtype; removed uuid; n integer:=0;
begin
  select * into m from mafia.matches where id=p_match_id for update;
  if not found or m.status<>'lobby' or m.host_user_id is distinct from p_actor_id then
    raise exception 'invalid_lobby_or_host' using errcode='23514';
  end if;
  for removed in delete from mafia.match_players where match_id=p_match_id and is_ai
    and (p_user_id is null or user_id=p_user_id) returning user_id
  loop
    insert into mafia.match_events(match_id,event_type,visibility,payload)
    values(p_match_id,'player_left','public',jsonb_build_object('userId',removed,'isAi',true));
    n:=n+1;
  end loop;
  return n;
end $$;
revoke all on function mafia.remove_mercenaries(uuid,uuid,uuid) from public,anon,authenticated;
grant execute on function mafia.remove_mercenaries(uuid,uuid,uuid) to service_role;

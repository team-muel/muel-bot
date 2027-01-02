-- MUE-53: pacing and day cap revision, existing RPC signature/ACL/atomic writes unchanged.
-- Atomic phase-bound local dialogue: phase lock serializes writers and advance.
-- No secret role or player message is returned. Service-role only.
create or replace function mafia.append_match_ai_dialogue(
  p_match_id uuid, p_phase_id uuid, p_holder uuid, p_actor_id uuid, p_text text
) returns boolean
language plpgsql security definer set search_path = pg_catalog
as $$
declare
  v_phase mafia.match_phases%rowtype;
  v_status text;
  v_settings jsonb;
  v_candidate text;
  v_openers int;
  v_last_human timestamptz;
  v_human_count int;
  v_spoken int;
  v_human_messages bigint;
  v_last timestamptz;
  v_now timestamptz;
begin
  if p_text is null or length(p_text) not between 1 and 280 then return false; end if;
  select * into v_phase from mafia.match_phases
   where id = p_phase_id and match_id = p_match_id for update;
  if not found or v_phase.ended_at is not null or v_phase.phase_type not in ('day','verdict') then return false; end if;
  select status, settings, engine_state #>> '{verdict,candidateUserId}'
    into v_status, v_settings, v_candidate from mafia.matches where id = p_match_id;
  if not found or v_status <> v_phase.phase_type or
     (v_settings ? 'aiDialogue' and v_settings->'aiDialogue' is distinct from 'true'::jsonb) then return false; end if;
  perform 1 from mafia.match_ai_act_leases
    where phase_id=p_phase_id and match_id=p_match_id and holder=p_holder
    and expires_at > clock_timestamp() for update;
  if not found then return false; end if;
  v_now := clock_timestamp();
  if v_phase.expected_ended_at is null or v_phase.expected_ended_at <= v_now then return false; end if;
  if not exists (select 1 from mafia.match_players where match_id=p_match_id and user_id=p_actor_id and alive and is_ai) then return false; end if;
  if v_phase.phase_type = 'verdict' and v_candidate is distinct from p_actor_id::text then return false; end if;
  if v_phase.phase_type = 'day' then
    -- Same limits as DIALOGUE_LIMITS in _shared/ai-dialogue.ts: at most 3 mercenary lines a day.
    select count(*)::int, max(submitted_at) into v_spoken, v_last from mafia.match_actions
      where phase_id=p_phase_id and action_type='ai_day_chat';
    if v_spoken >= 3 or v_last > v_now - interval '8 seconds' then return false; end if;
    select count(*) filter (where not is_ai) into v_human_count
      from mafia.match_players where match_id=p_match_id;
    select count(*), max(c.created_at) into v_human_messages, v_last_human from mafia.match_chats c
      join mafia.match_players p on p.match_id=c.match_id and p.user_id=c.sender_user_id
      where c.match_id=p_match_id and c.channel='town' and c.created_at >= v_phase.started_at
        and not p.is_ai and p.alive;
    v_openers := case when v_human_count > 1 then 1 else 2 end;
    if v_spoken >= v_openers + v_human_messages then return false; end if;
    -- No unanswered human message: speak first only after 25 quiet seconds.
    if (v_last_human is null or v_last_human <= coalesce(v_last, '-infinity'::timestamptz)) and
       (v_spoken >= v_openers or
        greatest(v_phase.started_at, v_last) > v_now - interval '25 seconds') then return false; end if;
    -- Enforce reply gap and no repeated same-day sentence even if Edge cache/query is stale.
    if v_last_human > coalesce(v_last, '-infinity'::timestamptz) and
       v_last_human > v_now - interval '3 seconds' then return false; end if;
    if exists (select 1 from mafia.match_chats where match_id=p_match_id and channel='town' and created_at>=v_phase.started_at and message=p_text) then return false; end if;
  end if;
  insert into mafia.match_actions(phase_id, match_id, actor_user_id, action_type, target_user_id, submitted_at)
    values (p_phase_id,p_match_id,p_actor_id,'ai_day_chat',null,v_now)
    on conflict (phase_id,actor_user_id,action_type) do nothing;
  if not found then return false; end if;
  insert into mafia.match_chats(match_id, phase_id, channel, sender_user_id, message, created_at)
    values (p_match_id,p_phase_id,'town',p_actor_id,p_text,v_now);
  return true;
end;
$$;
revoke all on function mafia.append_match_ai_dialogue(uuid,uuid,uuid,uuid,text) from public,anon,authenticated;
grant execute on function mafia.append_match_ai_dialogue(uuid,uuid,uuid,uuid,text) to service_role;


-- MUE-53: bounded, read-only diagnostics for incomplete phase publication.
-- A closed phase is NOT evidence that its result was computed or persisted.
-- No automatic continuation, replay, abort, scheduler, or event notification.
-- Service role only; sample identifiers are game-internal and must not be posted to public logs.
create or replace function mafia.observe_phase_transition_gaps(p_after uuid default null)
returns jsonb
language sql stable security invoker
set search_path = pg_catalog, mafia
as $$
with candidate as materialized (
  select id,status
  from mafia.matches
  where status in ('role_assign','night_suspect','night_deduce','night','night_resolve','day','vote','verdict')
    and (p_after is null or id > p_after)
  order by id
  limit 21
), page as materialized (
  select id,status from candidate order by id limit 20
), observation as (
  select p.id,p.status, q.total_phases,q.open_count,q.last_closed,
    o.id as open_id,o.phase_type,o.started_at,
    case
      when q.total_phases=0 then 'NO_PHASE_OBSERVED'
      when q.open_count>1 then 'MULTIPLE_OPEN_PHASES'
      when q.open_count=0 and q.last_closed <= now()-interval '30 seconds' then 'CLOSED_NO_OPEN_AMBIGUOUS'
      when q.open_count=0 then 'CLOSED_NO_OPEN_RECENT'
      when o.phase_type<>p.status then 'OPEN_STATUS_MISMATCH'
      when o.started_at <= now()-interval '30 seconds' and not exists (
        select 1 from mafia.match_events e
        where e.match_id=p.id and e.phase_id=o.id and e.visibility='public'
          and e.event_type=case when o.phase_type='role_assign' then 'match_started' else 'phase_started' end
      ) then 'START_EVENT_NOT_OBSERVED'
      else 'ALIGNED_NOT_PROOF'
    end as classification
  from page p
  cross join lateral (
    select count(*) total_phases,count(*) filter(where ended_at is null) open_count,max(ended_at) last_closed
    from mafia.match_phases where match_id=p.id
  ) q
  left join lateral (
    select id,phase_type,started_at
    from mafia.match_phases where match_id=p.id and ended_at is null order by id limit 1
  ) o on true
)
select jsonb_build_object(
  'observed_at',now(),
  'scanned_count',(select count(*) from page),
  'has_more',(select count(*)>20 from candidate),
  'next_cursor',case when (select count(*)>20 from candidate) then (select id from page order by id desc limit 1) else null end,
  'items',coalesce((select jsonb_agg(jsonb_build_object(
    'match_id',id,'status',status,'phase_count',total_phases,'open_count',open_count,
    'last_closed_at',last_closed,'open_phase_id',open_id,'open_phase_type',phase_type,
    'classification',classification,'recovery','NOT_AUTHORIZED_BY_OBSERVATION'
  ) order by id) from observation),'[]'::jsonb)
)
$$;
revoke all on function mafia.observe_phase_transition_gaps(uuid) from public,anon,authenticated;
grant execute on function mafia.observe_phase_transition_gaps(uuid) to service_role;

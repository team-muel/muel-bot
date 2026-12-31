-- Read-only, participant/consent-epoch scoped timing metadata. No content, counterparty,
-- credential, grant to client roles, cleanup mutation, or new persistent record.
begin;
create function public.fake_ai_round_timing(p_actor text,p_epoch text,p_round uuid)
returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  t timestamptz:=pg_catalog.clock_timestamp(); deadline timestamptz; round_state text; participant text;
begin
  if p_actor is null or p_actor !~ '^[1-9][0-9]{16,19}$'
     or p_epoch is null or p_epoch !~ '^[0-9]{1,20}$' or p_round is null then
    return pg_catalog.jsonb_build_object('code','unavailable');
  end if;
  select r.state, case when r.asker_id=p_actor then 'asker' else 'worker' end,
         case when r.state='waiting' then r.match_until else r.answer_until end
    into round_state,participant,deadline
    from public.fake_ai_rounds r
    join public.fake_ai_accounts a on a.user_id=p_actor and a.opted_in and a.mode_revision=p_epoch::numeric
    where r.id=p_round and (
      (r.state='waiting' and r.asker_id=p_actor) or
      (r.state='claimed' and (r.asker_id=p_actor or r.worker_id=p_actor)
        and exists(select 1 from public.fake_ai_accounts x where x.user_id=r.asker_id and x.opted_in)
        and exists(select 1 from public.fake_ai_accounts x where x.user_id=r.worker_id and x.opted_in))
    );
  -- Expired/different/withdrawn rounds are unavailable, not evidence of refund.
  -- The existing locked game transitions/cleanup confirm state and refund.
  if not found or deadline is null or deadline<=t or deadline>t+interval '240 seconds' then
    return pg_catalog.jsonb_build_object('code','unavailable');
  end if;
  return pg_catalog.jsonb_build_object('code','timing','state',round_state,'role',participant,
    'deadline_unix',ceil(extract(epoch from deadline))::bigint,
    'remaining_seconds',ceil(extract(epoch from deadline-t))::integer);
end;
$$;
revoke all on function public.fake_ai_round_timing(text,text,uuid) from public,anon,authenticated,service_role;
grant execute on function public.fake_ai_round_timing(text,text,uuid) to service_role;
commit;

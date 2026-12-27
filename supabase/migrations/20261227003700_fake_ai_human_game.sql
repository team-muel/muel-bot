-- Fake AI: isolated opt-in human game; no provider or notification side effects.
-- Service-role RPC only, no authenticated or anon grants. Apply only after review.
begin;
create table public.fake_ai_accounts (
  user_id text primary key check (user_id ~ '^[0-9]{17,20}$'),
  opted_in boolean not null default false,
  mode_revision numeric(20,0) not null default 0,
  credits integer not null default 1 check (credits >= 0),
  shift_until timestamptz
);
create table public.fake_ai_rounds (
  id uuid primary key,
  asker_id text not null references public.fake_ai_accounts(user_id),
  worker_id text references public.fake_ai_accounts(user_id),
  state text not null check (state in ('waiting','claimed','answered','cancelled','match_timeout','answer_timeout','reported')),
  question_cipher text, answer_cipher text,
  match_until timestamptz not null,
  answer_until timestamptz, result_until timestamptz, groq_started_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  check (worker_id is null or worker_id <> asker_id),
  check (question_cipher is null or length(question_cipher) <= 6000),
  check (answer_cipher is null or length(answer_cipher) <= 6000)
);
create unique index fake_ai_one_pending_asker on public.fake_ai_rounds(asker_id) where state in ('waiting','claimed');
create unique index fake_ai_one_claimed_worker on public.fake_ai_rounds(worker_id) where state = 'claimed';
create index fake_ai_waiting_deadline on public.fake_ai_rounds(match_until) where state='waiting';
create index fake_ai_answer_deadline on public.fake_ai_rounds(answer_until) where state='claimed';
create table public.fake_ai_receipts (
  request_id text primary key, actor_id text not null, action text not null, response jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);
create table public.fake_ai_reports (
  id bigint generated always as identity primary key, round_id uuid not null references public.fake_ai_rounds(id) on delete cascade,
  reporter_id text not null, created_at timestamptz not null default clock_timestamp(),
  unique(round_id, reporter_id)
);
alter table public.fake_ai_accounts enable row level security;
alter table public.fake_ai_rounds enable row level security;
alter table public.fake_ai_receipts enable row level security;
alter table public.fake_ai_reports enable row level security;
revoke all on public.fake_ai_accounts, public.fake_ai_rounds, public.fake_ai_receipts, public.fake_ai_reports from public, anon, authenticated, service_role;
revoke all on sequence public.fake_ai_reports_id_seq from public, anon, authenticated, service_role;

-- Must share the same transaction lock as all game transitions. At this scale a
-- single advisory lock avoids cross-account deadlocks and double-refunds.
create function public.fake_ai_cleanup() returns void
language plpgsql security definer set search_path='' as $$
declare t timestamptz;
begin
  perform pg_catalog.pg_advisory_xact_lock(286240);
  t := pg_catalog.clock_timestamp();
  with expired as (
    update public.fake_ai_rounds
    set state=case when state='waiting' then 'match_timeout' else 'answer_timeout' end,
        question_cipher=null, answer_cipher=null, updated_at=t
    where (state='waiting' and match_until<=t) or (state='claimed' and answer_until<=t)
    returning asker_id
  ), refunds as (select asker_id,count(*)::int n from expired group by asker_id)
  update public.fake_ai_accounts a set credits=a.credits+r.n from refunds r where a.user_id=r.asker_id;
  update public.fake_ai_rounds set answer_cipher=null where state='answered' and result_until<=t and answer_cipher is not null;
  delete from public.fake_ai_receipts where created_at<t-interval '7 days';
  delete from public.fake_ai_rounds where state not in ('waiting','claimed') and updated_at<t-interval '7 days';
end;
$$;
revoke all on function public.fake_ai_cleanup() from public, anon, authenticated, service_role;
grant execute on function public.fake_ai_cleanup() to service_role;

create function public.fake_ai_action(
  p_actor text, p_action text, p_request text,
  p_round uuid default null, p_partner text default null, p_cipher text default null, p_epoch text default null, p_notify_report boolean default false
) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  t timestamptz; a public.fake_ai_accounts%rowtype; r public.fake_ai_rounds%rowtype;
  prev public.fake_ai_receipts%rowtype; res jsonb; mutation boolean; report_id bigint; cancel_round uuid; report_round uuid; answer_round uuid; request_revision numeric; report_queued boolean := false;
begin
  if p_actor is null or p_actor !~ '^[0-9]{17,20}$' or p_request is null or length(p_request)<1 or length(p_request)>100 then
    return jsonb_build_object('code','invalid');
  end if;
  perform public.fake_ai_cleanup();
  t := pg_catalog.clock_timestamp();
  if p_action not in ('off','status') and (p_epoch is null or p_epoch !~ '^[0-9]{1,20}$') then return jsonb_build_object('code','invalid'); end if;
  if p_request ~ '^[1-9][0-9]{16,19}$' then request_revision:=p_request::numeric; end if;
  if p_action in ('on','off') and request_revision is null then return jsonb_build_object('code','invalid'); end if;
  mutation := p_action in ('on','off','shift','unshift','ask','claim','answer','cancel','report','fallback');
  if mutation then
    select * into prev from public.fake_ai_receipts where request_id=p_request;
    if found then
      if prev.actor_id<>p_actor or prev.action<>p_action then return jsonb_build_object('code','invalid'); end if;
      if p_action in ('on','off') and exists(select 1 from public.fake_ai_accounts where user_id=p_actor and mode_revision>request_revision) then return jsonb_build_object('code','state_unchanged'); end if;
      if p_action not in ('on','off') and not exists(select 1 from public.fake_ai_accounts where user_id=p_actor and mode_revision=p_epoch::numeric) then return jsonb_build_object('code','state_unchanged'); end if;
      if p_action='fallback' and prev.response->>'code'='fallback_ready' then return jsonb_build_object('code','fallback_used'); end if;
      return prev.response;
    end if;
  end if;
  select * into a from public.fake_ai_accounts where user_id=p_actor;
  if p_action not in ('off','status') and coalesce(a.mode_revision,0)<>p_epoch::numeric then
    res := jsonb_build_object('code','state_unchanged');
  elsif p_action in ('on','off') and coalesce(a.mode_revision,0)>=request_revision then
    res := jsonb_build_object('code','state_unchanged');
  elsif p_action='on' then
    insert into public.fake_ai_accounts(user_id,opted_in,mode_revision) values(p_actor,true,request_revision)
    on conflict(user_id) do update set opted_in=true,mode_revision=excluded.mode_revision;
    res := jsonb_build_object('code','on');
  elsif p_action='off' or p_action='unshift' then
    if p_action='off' then
      insert into public.fake_ai_accounts(user_id,opted_in,mode_revision) values(p_actor,false,request_revision)
      on conflict(user_id) do update set opted_in=false,shift_until=null,mode_revision=excluded.mode_revision;
    else update public.fake_ai_accounts set shift_until=null where user_id=p_actor; end if;
    with stopped as (
      update public.fake_ai_rounds set state='cancelled',question_cipher=null,answer_cipher=null,updated_at=t
      where state in ('waiting','claimed') and (worker_id=p_actor or (p_action='off' and asker_id=p_actor))
      returning asker_id
    ), refunds as (select asker_id,count(*)::int n from stopped group by asker_id)
    update public.fake_ai_accounts x set credits=x.credits+y.n from refunds y where x.user_id=y.asker_id;
    -- Withdrawal also forgets any own answer waiting to be retrieved.
    if p_action='off' then
      update public.fake_ai_rounds set answer_cipher=null where state='answered' and asker_id=p_actor;
    end if;
    res := jsonb_build_object('code',p_action);
  elsif p_action='status' then
    select id into cancel_round from public.fake_ai_rounds where (asker_id=p_actor or worker_id=p_actor) and state in ('waiting','claimed') order by created_at desc,id desc limit 1;
    select id into answer_round from public.fake_ai_rounds where worker_id=p_actor and state='claimed' and answer_until>t;
    select id into report_round from public.fake_ai_rounds where (asker_id=p_actor or worker_id=p_actor) and state in ('waiting','claimed','answered') order by (state in ('waiting','claimed')) desc,created_at desc,id desc limit 1;
    res := jsonb_build_object('code','status','opted_in',coalesce(a.opted_in,false),'credits',coalesce(a.credits,0),
      'shift',coalesce(a.shift_until>t,false),'epoch',coalesce(a.mode_revision,0)::text,'cancel_round',cancel_round,'report_round',report_round,'answer_round',answer_round);
  elsif not coalesce(a.opted_in,false) then
    res := jsonb_build_object('code','consent_required');
  elsif p_action='shift' then
    update public.fake_ai_accounts set shift_until=t+interval '15 minutes' where user_id=p_actor;
    res := jsonb_build_object('code','shift');
  elsif p_action='ask' then
    if p_round is null or p_cipher is null or length(p_cipher)<32 or length(p_cipher)>6000 then
      res := jsonb_build_object('code','invalid');
    elsif a.credits<1 then res := jsonb_build_object('code','insufficient');
    elsif exists(select 1 from public.fake_ai_rounds where (asker_id=p_actor and state in('waiting','claimed')) or (worker_id=p_actor and state='claimed')) then
      res := jsonb_build_object('code','pending');
    elsif exists(select 1 from public.fake_ai_rounds where id=p_round) then res := jsonb_build_object('code','invalid');
    else
      update public.fake_ai_accounts set credits=credits-1 where user_id=p_actor;
      insert into public.fake_ai_rounds(id,asker_id,state,question_cipher,match_until)
        values(p_round,p_actor,'waiting',p_cipher,t+interval '240 seconds');
      res := jsonb_build_object('code','queued','round',p_round);
    end if;
  elsif p_action='peek' then
    select * into r from public.fake_ai_rounds where worker_id=p_actor and state='claimed' and answer_until>t;
    if not found and coalesce(a.shift_until>t,false) then
      select q.* into r from public.fake_ai_rounds q join public.fake_ai_accounts asker on asker.user_id=q.asker_id
      where q.state='waiting' and q.match_until>t and q.asker_id<>p_actor and asker.opted_in order by q.created_at,q.id limit 1;
    end if;
    if r.id is null then res := jsonb_build_object('code','empty');
    else res := jsonb_build_object('code',r.state,'round',r.id,'partner',r.asker_id); end if;
  elsif p_action='claim' then
    select * into r from public.fake_ai_rounds where id=p_round;
    if r.id is null or r.asker_id<>p_partner or r.asker_id=p_actor or not coalesce(a.shift_until>t,false) then
      res := jsonb_build_object('code','unavailable');
    elsif r.state='claimed' and r.worker_id=p_actor then res := jsonb_build_object('code','claimed');
    elsif r.state<>'waiting' or r.match_until<=t or exists(select 1 from public.fake_ai_rounds where worker_id=p_actor and state='claimed')
       or exists(select 1 from public.fake_ai_rounds where asker_id=p_actor and state in ('waiting','claimed')) or not exists(select 1 from public.fake_ai_accounts where user_id=r.asker_id and opted_in) then res := jsonb_build_object('code','unavailable');
    else
      update public.fake_ai_rounds set state='claimed',worker_id=p_actor,answer_until=t+interval '240 seconds',updated_at=t where id=r.id;
      res := jsonb_build_object('code','claimed');
    end if;
  elsif p_action='question' then
    select * into r from public.fake_ai_rounds where id=p_round and worker_id=p_actor and state='claimed' and answer_until>t and asker_id=p_partner;
    if not found then res := jsonb_build_object('code','unavailable');
    else res := jsonb_build_object('code','question','round',r.id,'cipher',r.question_cipher); end if;
  elsif p_action='confirm_question' then
    -- Final metadata-only authorization check just before a private render.
    select * into r from public.fake_ai_rounds where id=p_round and worker_id=p_actor
      and state='claimed' and answer_until>t and question_cipher is not null;
    if found and exists(select 1 from public.fake_ai_accounts where user_id=r.asker_id and opted_in) then
      res := jsonb_build_object('code','content_allowed');
    else res := jsonb_build_object('code','unavailable'); end if;
  elsif p_action='confirm_result' then
    select * into r from public.fake_ai_rounds where id=p_round and asker_id=p_actor
      and state='answered' and result_until>t and answer_cipher is not null;
    if found then res := jsonb_build_object('code','content_allowed');
    else res := jsonb_build_object('code','unavailable'); end if;
  elsif p_action='answer' then
    select * into r from public.fake_ai_rounds where id=p_round and worker_id=p_actor and asker_id=p_partner;
    if not found or r.state<>'claimed' or r.answer_until<=t or p_cipher is null or length(p_cipher)<32 or length(p_cipher)>6000 then
      res := jsonb_build_object('code','unavailable');
    else
      update public.fake_ai_rounds set state='answered',question_cipher=null,answer_cipher=p_cipher,result_until=t+interval '15 minutes',updated_at=t where id=r.id;
      update public.fake_ai_accounts set credits=credits+1 where user_id=p_actor;
      res := jsonb_build_object('code','answered','round',r.id);
    end if;
  elsif p_action='result' then
    select * into r from public.fake_ai_rounds where asker_id=p_actor order by created_at desc,id desc limit 1;
    if not found then res := jsonb_build_object('code','empty');
    elsif r.state='answered' and r.answer_cipher is not null and r.result_until>t then
      res := jsonb_build_object('code','result','round',r.id,'cipher',r.answer_cipher);
    elsif r.state='answered' then res := jsonb_build_object('code','result_expired');
    else res := jsonb_build_object('code',r.state,'round',r.id); end if;
  elsif p_action='fallback_peek' then
    select * into r from public.fake_ai_rounds where asker_id=p_actor order by created_at desc,id desc limit 1;
    if found and r.state in ('match_timeout','answer_timeout') and r.groq_started_at is null then res := jsonb_build_object('code','fallback_available','round',r.id);
    else res := jsonb_build_object('code','unavailable'); end if;
  elsif p_action='fallback' then
    -- Current question text is never in this RPC. Reserve exactly one explicit
    -- fresh-input Groq attempt after a refunded timeout. A replay never calls it.
    select * into r from public.fake_ai_rounds where asker_id=p_actor order by created_at desc,id desc limit 1;
    if not found or p_round is null or r.id<>p_round or r.state not in ('match_timeout','answer_timeout') then res := jsonb_build_object('code','unavailable');
    elsif r.groq_started_at is not null then res := jsonb_build_object('code','fallback_used');
    else update public.fake_ai_rounds set groq_started_at=t where id=r.id;
      res := jsonb_build_object('code','fallback_ready');
    end if;
  elsif p_action in ('cancel','report') then
    select * into r from public.fake_ai_rounds where id=p_round and (asker_id=p_actor or worker_id=p_actor)
      and (state in ('waiting','claimed') or (p_action='report' and state='answered'));
    if not found then res := jsonb_build_object('code','empty');
    else
      if p_action='report' then
        insert into public.fake_ai_reports(round_id,reporter_id) values(r.id,p_actor) on conflict do nothing returning id into report_id;
        if report_id is null then select id into report_id from public.fake_ai_reports where round_id=r.id and reporter_id=p_actor; end if;
        -- Fixed, owner-only existing outbox envelope. No game payload, identity,
        -- arbitrary target or link. Atomic with the explicit report, deduped.
        if p_notify_report and pg_catalog.to_regclass('public.ops_outbox') is not null then
          insert into public.ops_outbox(kind,title,body,format,dedupe_key)
          values('fake_ai_report','가짜 AI 신고 접수','신고 접수 번호: '||report_id::text,'embed','fake_ai_report:'||report_id::text)
          on conflict(dedupe_key) do nothing;
          report_queued:=true;
        end if;
      end if;
      if r.state in ('waiting','claimed') then
        update public.fake_ai_rounds set state=case when p_action='report' then 'reported' else 'cancelled' end,
          question_cipher=null,answer_cipher=null,updated_at=t where id=r.id;
        update public.fake_ai_accounts set credits=credits+1 where user_id=r.asker_id;
      elsif p_action='report' then
        update public.fake_ai_rounds set answer_cipher=null where id=r.id;
      end if;
      res := jsonb_build_object('code',p_action,'receipt',report_id::text,'report_queued',report_queued);
    end if;
  else res := jsonb_build_object('code','invalid');
  end if;
  if mutation then insert into public.fake_ai_receipts(request_id,actor_id,action,response) values(p_request,p_actor,p_action,res); end if;
  return res;
end;
$$;
revoke all on function public.fake_ai_action(text,text,text,uuid,text,text,text,boolean) from public, anon, authenticated, service_role;
grant execute on function public.fake_ai_action(text,text,text,uuid,text,text,text,boolean) to service_role;
commit;

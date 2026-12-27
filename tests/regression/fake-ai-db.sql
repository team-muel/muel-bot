-- Synthetic identities only; run against isolated PostgreSQL, never production.
-- Fixture helper reads the current epoch solely as local postgres test setup.
create function pg_temp.act(a text,c text,i text,r uuid default null,p text default null,s text default null,notify boolean default false) returns jsonb language sql as $$ select public.fake_ai_action(a,c,i,r,p,s,coalesce((select mode_revision::text from public.fake_ai_accounts where user_id=a),'0'),notify); $$;
do $$
declare a text:='100000000000000001'; b text:='100000000000000002'; c text:='100000000000000003';
  q uuid:='00000000-0000-4000-8000-000000000001'; q2 uuid:='00000000-0000-4000-8000-000000000002';
  q3 uuid:='00000000-0000-4000-8000-000000000003'; q4 uuid:='00000000-0000-4000-8000-000000000004';
  q5 uuid:='00000000-0000-4000-8000-000000000005'; q6 uuid:='00000000-0000-4000-8000-000000000006';
  cipher text:=repeat('encrypted-synthetic-',3); r jsonb; before_count int;
begin
  assert not has_function_privilege('anon','public.fake_ai_action(text,text,text,uuid,text,text,text,boolean)','EXECUTE');
  assert not has_function_privilege('authenticated','public.fake_ai_action(text,text,text,uuid,text,text,text,boolean)','EXECUTE');
  assert not has_table_privilege('anon','public.fake_ai_rounds','SELECT');
  assert not has_table_privilege('authenticated','public.fake_ai_rounds','SELECT');
  assert not has_table_privilege('service_role','public.fake_ai_rounds','SELECT');
  assert not has_sequence_privilege('anon','public.fake_ai_reports_id_seq','USAGE,SELECT,UPDATE');
  assert not has_sequence_privilege('authenticated','public.fake_ai_reports_id_seq','USAGE,SELECT,UPDATE');
  assert not has_sequence_privilege('service_role','public.fake_ai_reports_id_seq','USAGE,SELECT,UPDATE');
  assert has_function_privilege('service_role','public.fake_ai_action(text,text,text,uuid,text,text,text,boolean)','EXECUTE');
  assert not has_function_privilege('anon','public.fake_ai_cleanup()','EXECUTE');
  assert not has_function_privilege('authenticated','public.fake_ai_cleanup()','EXECUTE');
  assert not exists(select 1 from pg_proc p,aclexplode(p.proacl) a where p.oid in('public.fake_ai_action(text,text,text,uuid,text,text,text,boolean)'::regprocedure,'public.fake_ai_cleanup()'::regprocedure) and a.grantee=0);
  assert not exists(select 1 from pg_class c,aclexplode(c.relacl) a where c.relname in ('fake_ai_accounts','fake_ai_rounds','fake_ai_receipts','fake_ai_reports') and a.grantee=0);
  assert pg_temp.act(a,'ask','before',q,null,cipher)->>'code'='consent_required';
  perform pg_temp.act(a,'on','100000000000000100');
  perform pg_temp.act(b,'on','100000000000000101');
  perform pg_temp.act(c,'on','100000000000000102');
  perform pg_temp.act(b,'shift','b2');
  perform pg_temp.act(c,'shift','c2');
  assert pg_temp.act(a,'ask','a2',q,null,cipher)->>'code'='queued';
  assert pg_temp.act(a,'ask','a2',q,null,cipher)->>'code'='queued';
  assert (select credits from public.fake_ai_accounts where user_id=a)=0;
  assert (select extract(epoch from match_until-created_at) between 239 and 241 from public.fake_ai_rounds where id=q);
  assert pg_temp.act(a,'claim','self',q,a)->>'code'='unavailable';
  assert pg_temp.act(c,'question','cross',q,a)->>'code'='unavailable';
  r:=pg_temp.act(b,'peek','b3');
  assert r->>'round'=q::text and r->>'partner'=a and not (r?'cipher');
  assert pg_temp.act(b,'claim','b4',q,a)->>'code'='claimed';
  assert pg_temp.act(c,'claim','c4',q,a)->>'code'='unavailable';
  assert (select extract(epoch from answer_until-updated_at)=240 from public.fake_ai_rounds where id=q);
  assert pg_temp.act(b,'question','b5',q,a)->>'cipher'=cipher;
  assert pg_temp.act(b,'confirm_question','b5-confirm',q)->>'code'='content_allowed';
  assert pg_temp.act(c,'answer','c5',q,a,cipher)->>'code'='unavailable';
  assert pg_temp.act(b,'answer','b6',q,a,cipher)->>'code'='answered';
  assert pg_temp.act(b,'answer','b6',q,a,cipher)->>'code'='answered';
  assert pg_temp.act(b,'answer','b7',q,a,cipher)->>'code'='unavailable';
  assert (select credits from public.fake_ai_accounts where user_id=b)=2;
  assert pg_temp.act(a,'result','a3')->>'cipher'=cipher;
  assert pg_temp.act(a,'confirm_result','a3-confirm',q)->>'code'='content_allowed';
  assert pg_temp.act(c,'result','c6')->>'code'='empty';
  assert (select question_cipher is null from public.fake_ai_rounds where id=q);
  assert pg_temp.act(b,'off','100000000000000103')->>'code'='off';
  assert pg_temp.act(a,'result','a3-again')->>'cipher'=cipher;
  perform pg_temp.act(b,'on','100000000000000104');
  perform pg_temp.act(b,'shift','b-shift-again');
  -- No-match expiry refunds once, retains no question ciphertext.
  assert pg_temp.act(b,'ask','b8',q2,null,cipher)->>'code'='queued';
  update public.fake_ai_rounds set match_until=clock_timestamp()-interval '1 second' where id=q2;
  perform public.fake_ai_cleanup(); perform public.fake_ai_cleanup();
  assert pg_temp.act(b,'result','b9')->>'code'='match_timeout';
  assert pg_temp.act(b,'fallback_peek','fpeek')->>'round'=q2::text;
  assert pg_temp.act(b,'fallback','badround',q)->>'code'='unavailable';
  assert pg_temp.act(b,'fallback','fb1',q2)->>'code'='fallback_ready';
  assert pg_temp.act(b,'fallback','fb1')->>'code'='fallback_used';
  assert pg_temp.act(b,'fallback','fb2',q2)->>'code'='fallback_used';
  assert pg_temp.act(c,'fallback','fb3',q2)->>'code'='unavailable';
  assert (select credits from public.fake_ai_accounts where user_id=b)=2;
  assert (select question_cipher is null from public.fake_ai_rounds where id=q2);
  -- Claimed round uses independent 240s answer deadline; replay cannot settle late.
  assert pg_temp.act(b,'ask','b10',q3,null,cipher)->>'code'='queued';
  assert pg_temp.act(c,'claim','c7',q3,b)->>'code'='claimed';
  update public.fake_ai_rounds set answer_until=clock_timestamp()-interval '1 second' where id=q3;
  assert pg_temp.act(c,'answer','c8',q3,b,cipher)->>'code'='unavailable';
  assert pg_temp.act(b,'result','b11')->>'code'='answer_timeout';
  perform public.fake_ai_cleanup();
  assert (select credits from public.fake_ai_accounts where user_id=b)=2;
  -- Off cancels outstanding human transaction and never reissues starter credits.
  assert pg_temp.act(b,'ask','b12',q4,null,cipher)->>'code'='queued';
  assert pg_temp.act(c,'claim','c9',q4,b)->>'code'='claimed';
  assert pg_temp.act(c,'off','100000000000000105')->>'code'='off';
  assert pg_temp.act(c,'off','100000000000000105')->>'code'='off';
  assert pg_temp.act(b,'result','b13')->>'code'='cancelled';
  assert (select credits from public.fake_ai_accounts where user_id=b)=2;
  perform pg_temp.act(c,'on','100000000000000106');
  assert (select credits from public.fake_ai_accounts where user_id=c)=1;
  assert pg_temp.act(c,'off','100000000000000001')->>'code'='state_unchanged';
  assert public.fake_ai_action(c,'shift','stale-control',null,null,null,'100000000000000102')->>'code'='state_unchanged';
  assert (select opted_in from public.fake_ai_accounts where user_id=c);
  perform pg_temp.act(c,'shift','c12');
  assert pg_temp.act(b,'ask','b14',q5,null,cipher)->>'code'='queued';
  assert pg_temp.act(c,'claim','c13',q5,b)->>'code'='claimed';
  assert pg_temp.act(c,'question','read-q5',q5,b)->>'cipher'=cipher;
  assert pg_temp.act(c,'confirm_question','q5-before-report',q5)->>'code'='content_allowed';
  r:=pg_temp.act(c,'report','c14',q5,null,null,true); assert r->>'code'='report' and r->>'receipt' is not null and r->>'report_queued'='true';
  assert (select count(*) from public.ops_outbox where dedupe_key='fake_ai_report:'||(r->>'receipt') and title='가짜 AI 신고 접수' and body='신고 접수 번호: '||(r->>'receipt') and format='embed' and link is null and render_parts is null)=1;
  assert pg_temp.act(c,'report','c14',q5,null,null,true)->>'code'='report';
  assert (select count(*) from public.fake_ai_reports where round_id=q5 and reporter_id=c)=1;
  assert (select count(*) from public.ops_outbox where kind='fake_ai_report')=1;
  assert not exists(select 1 from public.ops_outbox where kind='fake_ai_report' and (body like '%'||b||'%' or body like '%'||c||'%' or body like '%encrypted-synthetic%'));
  assert (select state='reported' and question_cipher is null and answer_cipher is null from public.fake_ai_rounds where id=q5);
  assert pg_temp.act(c,'confirm_question','q5-after-report',q5)->>'code'='unavailable';
  assert (select credits from public.fake_ai_accounts where user_id=b)=2;
  assert pg_temp.act(b,'ask','b15',q6,null,cipher)->>'code'='queued';
  assert pg_temp.act(b,'cancel','b16',q6)->>'code'='cancel';
  assert pg_temp.act(b,'cancel','b16',q6)->>'code'='cancel';
  assert (select credits from public.fake_ai_accounts where user_id=b)=2;
  update public.fake_ai_rounds set result_until=clock_timestamp()-interval '1 second' where id=q;
  perform public.fake_ai_cleanup();
  assert pg_temp.act(a,'confirm_result','q1-after-expiry',q)->>'code'='unavailable';
  assert pg_temp.act(a,'result','a4')->>'code'='result_expired';
  assert pg_temp.act(a,'report','report-no-owner',q,null,null,false)->>'code'='report';
  assert (select count(*) from public.ops_outbox where kind='fake_ai_report')=1;
  assert (select count(*) from public.fake_ai_rounds where question_cipher is not null or answer_cipher is not null)=0;
  raise notice 'PASS fake AI: consent, two actors, expiry, replay, refund, scope, retention';
end $$;

set role service_role;
select public.fake_ai_action('100000000000000008','on','100000000000002001',null,null,null,'0');
select public.fake_ai_action('100000000000000008','status','check-role');
select public.fake_ai_action('100000000000000008','off','100000000000002002');
select public.fake_ai_cleanup();
reset role;
do $$ begin assert (select not opted_in and credits=1 from public.fake_ai_accounts where user_id='100000000000000008'); end $$;

-- Additional gate lifecycle is metadata-only; apply prior to first game usage.
do $$
declare actor text:='100000000000000018'; never text:='100000000000000019';
begin
  assert not has_function_privilege('anon','public.fake_ai_mode_active(text,text)','EXECUTE');
  assert not has_function_privilege('authenticated','public.fake_ai_mode_active(text,text)','EXECUTE');
  assert has_function_privilege('service_role','public.fake_ai_mode_active(text,text)','EXECUTE');
  assert not has_table_privilege('service_role','public.fake_ai_mode_boundaries','SELECT,INSERT,UPDATE,DELETE');
  assert not has_table_privilege('anon','public.fake_ai_mode_boundaries','SELECT,INSERT,UPDATE,DELETE');
  assert not has_table_privilege('authenticated','public.fake_ai_mode_boundaries','SELECT,INSERT,UPDATE,DELETE');
  assert not exists(select 1 from pg_proc p,aclexplode(p.proacl) a where p.oid='public.fake_ai_mode_active(text,text)'::regprocedure and a.grantee=0);
  assert not exists(select 1 from pg_class c,aclexplode(c.relacl) a where c.relname='fake_ai_mode_boundaries' and a.grantee=0);
  assert not public.fake_ai_mode_active(never,null);
  perform pg_temp.act(actor,'on','100000000003538945');
  assert public.fake_ai_mode_active(actor,null);
  -- Current active also protects pre-On messages conservatively.
  assert public.fake_ai_mode_active(actor,'99999999999344641');
  begin
    perform public.set_ops_mailbox_mode(actor,true,'100000000007733249');
    raise exception 'mailbox should have been blocked';
  exception when raise_exception then
    if sqlerrm<>'disable game before mailbox' then raise; end if;
  end;
  perform pg_temp.act(actor,'off','100000000011927553');
  assert not public.fake_ai_mode_active(actor,null);
  assert not public.fake_ai_mode_active(actor,'99999999999344641');
  assert public.fake_ai_mode_active(actor,'100000000003538945');
  assert public.fake_ai_mode_active(actor,'100000000007733249');
  assert public.fake_ai_mode_active(actor,'100000000011927553');
  assert not public.fake_ai_mode_active(actor,'100000000016121857');
  assert public.set_ops_mailbox_mode(actor,true,'100000000016121857');
  begin
    perform pg_temp.act(actor,'on','100000000020316161');
    raise exception 'game should have been blocked';
  exception when raise_exception then
    if sqlerrm<>'disable mailbox before game' then raise; end if;
  end;
  assert not public.fake_ai_mode_active(actor,null);
  assert public.set_ops_mailbox_mode(actor,false,'100000000024510465');
  perform pg_temp.act(actor,'on','100000000028704769');
  perform pg_temp.act(actor,'off','100000000037093377');
  assert public.fake_ai_mode_active(actor,'100000000032899073');
  assert not public.fake_ai_mode_active(actor,'100000000024510465');
  assert (select count(*)=4 from public.fake_ai_mode_boundaries where actor_id=actor);
  -- Both game on and off occur in a single snowflake millisecond; message
  -- ordering within that millisecond cannot be proved, so suppress it all.
  perform pg_temp.act(actor,'on','100000000090177537');
  perform pg_temp.act(actor,'off','100000000090177538');
  assert public.fake_ai_mode_active(actor,'100000000090177536');
  assert public.fake_ai_mode_active(actor,'100000000090177539');
end $$;
set role service_role;
do $$ begin
  assert public.fake_ai_mode_active('100000000000000018','100000000007733249');
  assert not public.fake_ai_mode_active('100000000000000018',null);
end $$;
reset role;

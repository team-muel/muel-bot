-- Synthetic isolated PostgreSQL fixtures; never production.
do $$
declare g text:='100000000000000001'; other text:='100000000000000002'; c text:='1335712050470453331';
  d text:=repeat('a',64); m1 text:=repeat('b',64); m2 text:=repeat('c',64);
  rev timestamptz; changed timestamptz; id1 text; id2 text;
begin
  assert not has_table_privilege('anon','public.muel_member_left_configs','SELECT');
  assert not has_table_privilege('authenticated','public.muel_member_left_deliveries','SELECT');
  assert not has_table_privilege('authenticated','public.muel_member_left_admin_requests','INSERT');
  assert not has_table_privilege('anon','public.muel_member_left_admin_request_keys','SELECT');
  assert not has_sequence_privilege('anon','public.muel_member_left_deliveries_id_seq','USAGE');
  assert not has_function_privilege('anon','public.muel_member_left_claim_departure(text,text,text,timestamptz)','EXECUTE');
  assert not has_function_privilege('authenticated','public.muel_member_left_claim_request()','EXECUTE');
  assert has_function_privilege('service_role','public.muel_member_left_claim_request()','EXECUTE');
  insert into public.muel_member_left_configs(guild_id,channel_id) values(g,c) returning updated_at into rev;
  assert public.muel_member_left_claim_departure(g,d,m1,rev) is null;
  begin
    update public.muel_member_left_configs set enabled=true where guild_id=g;
    raise exception 'enable without attestation succeeded';
  exception when check_violation then null;end;
  update public.muel_member_left_configs set enabled=true,dyno_disabled_confirmed=true,alrohang_disabled_confirmed=true where guild_id=g returning updated_at into changed;
  assert changed>rev;
  assert public.muel_member_left_claim_departure(g,d,m1,rev) is null;
  id1:=public.muel_member_left_claim_departure(g,d,m1,changed);
  assert id1 is not null;
  assert public.muel_member_left_claim_departure(g,d,m1,changed) is null;
  assert public.muel_member_left_claim_departure(g,d,null,changed) is null;
  id2:=public.muel_member_left_claim_departure(g,d,m2,changed);
  assert id2 is not null and id2<>id1;
  assert public.muel_member_left_claim_departure(other,d,m1,changed) is null;
  update public.muel_member_left_deliveries set status='uncertain' where id=id1::bigint;
  assert public.muel_member_left_claim_departure(g,d,m1,changed) is null;
  assert (select count(*) from public.muel_member_left_deliveries where guild_id=g)=2;
  update public.muel_member_left_configs set enabled=false where guild_id=g returning updated_at into rev;
  assert public.muel_member_left_claim_departure(g,d,repeat('e',64),rev) is null;
end $$;

set role service_role;
insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,expires_at)
  values('00000000-0000-4000-8000-000000000011','100000000000000002','100000000000000004','read','{}',now()+interval '40 seconds');
do $$
declare rq public.muel_member_left_admin_requests%rowtype;
begin
  select * into rq from public.muel_member_left_claim_request();
  assert rq.id='00000000-0000-4000-8000-000000000011' and rq.state='claimed';
  assert not exists(select 1 from public.muel_member_left_claim_request());
  delete from public.muel_member_left_admin_requests where id=rq.id;
  begin
    insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,expires_at)
      values(rq.id,rq.guild_id,rq.actor_id,'test','{}',now()+interval '40 seconds');
    raise exception 'replay key should have prevented reinsertion';
  exception when unique_violation then null;end;
  insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,created_at,expires_at)
    values('00000000-0000-4000-8000-000000000012','100000000000000002','100000000000000004','read','{}',now()-interval '80 seconds',now()-interval '30 seconds');
  assert not exists(select 1 from public.muel_member_left_claim_request());
  assert not exists(select 1 from public.muel_member_left_admin_requests where id='00000000-0000-4000-8000-000000000012');
  assert exists(select 1 from public.muel_member_left_admin_request_keys where id='00000000-0000-4000-8000-000000000012');
end $$;
reset role;

-- Atomic bounds for a real DB admission path; actor/guild requests are
-- metadata-only and independently limited even if they are denied by Discord.
set role service_role;
do $$
declare g text:='100000000000000091'; a text:='100000000000000092'; r uuid;
begin
  for i in 1..4 loop
    r:=gen_random_uuid();
    insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,expires_at)
      values(r,g,a,'read','{}',now()+interval '40 seconds');
  end loop;
  begin
    insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,expires_at)
      values(gen_random_uuid(),g,a,'read','{}',now()+interval '40 seconds');
    raise exception 'rate guard bypassed';
  exception when raise_exception then
    if sqlerrm<>'member_left_rate_limited' then raise; end if;
  end;
  assert (select count(*) from public.muel_member_left_admin_requests where guild_id=g)=4;
  delete from public.muel_member_left_admin_requests where guild_id=g;
  r:=gen_random_uuid();
  insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,expires_at) values(r,g,'100000000000000093','test',jsonb_build_object('channel_id','100000000000000094','test_confirmed',true),now()+interval '40 seconds');
  perform public.muel_member_left_claim_request();
  assert public.muel_member_left_claim_test(r,g,'100000000000000093','100000000000000094',repeat('a',64)) is not null;
  assert public.muel_member_left_claim_test(r,g,'100000000000000093','100000000000000094',repeat('b',64)) is null;
  assert not has_table_privilege('anon','public.muel_member_left_admin_admissions','SELECT');
  assert not has_function_privilege('authenticated','public.muel_member_left_claim_test(uuid,text,text,text,text)','EXECUTE');
end $$;
reset role;

-- Manual cleanup is service-only and removes expired records; active rows
-- and current delivery receipts survive. No production cron is created.
set role service_role;
do $$
declare id1 uuid:=gen_random_uuid(); id2 uuid:=gen_random_uuid(); r jsonb; g text:='100000000000000081'; a text:='100000000000000082';
begin
  assert not has_function_privilege('authenticated','public.muel_member_left_cleanup()','EXECUTE');
  insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,expires_at)
    values(id2,g,a,'read','{}',now()+interval '40 seconds');
  insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,created_at,expires_at)
    values(id1,g,a,'read','{}',now()-interval '120 seconds',now()-interval '90 seconds');
  insert into public.muel_member_left_deliveries(guild_id,dedupe_key,kind,created_at)
    values(g,repeat('d',64),'departure',now()-interval '8 days');
  r:=public.muel_member_left_cleanup();
  assert (r->>'requests')::integer>=1 and (r->>'deliveries')::integer>=1;
  assert not exists(select 1 from public.muel_member_left_admin_requests where id=id1);
  assert exists(select 1 from public.muel_member_left_admin_requests where id=id2);
  assert not exists(select 1 from public.muel_member_left_deliveries where guild_id=g);
  assert exists(select 1 from public.muel_member_left_admin_request_keys where id=id1);
  delete from public.muel_member_left_admin_requests where id=id2;
end $$;
reset role;

-- A stale revision, expired request or wrong actor cannot save.
set role service_role;
do $$
declare g text:='100000000000000001'; a text:='100000000000000071'; stale uuid:=gen_random_uuid(); expired uuid:=gen_random_uuid(); v jsonb; rev text;
begin
  select (to_jsonb(c)-'guild_id'-'updated_at')||jsonb_build_object('message_template','Changed'),updated_at::text into v,rev from public.muel_member_left_configs c where guild_id=g;
  insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,state,expires_at)
    values(stale,g,a,'save',v||jsonb_build_object('expected_updated_at','2000-01-01T00:00:00Z'),'claimed',now()+interval '40 seconds');
  assert not public.muel_member_left_save_config(stale,g,a,v,'2000-01-01T00:00:00Z');
  assert not public.muel_member_left_save_config(stale,g,'100000000000000072',v,'2000-01-01T00:00:00Z');
  insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,state,created_at,expires_at)
    values(expired,g,a,'save',v||jsonb_build_object('expected_updated_at',rev),'claimed',now()-interval '90 seconds',now()-interval '50 seconds');
  assert not public.muel_member_left_save_config(expired,g,a,v,rev);
  assert (select message_template<>'Changed' from public.muel_member_left_configs where guild_id=g);
  delete from public.muel_member_left_admin_requests where id in (stale,expired);
end $$;
reset role;

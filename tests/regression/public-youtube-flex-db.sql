\set ON_ERROR_STOP on
-- Synthetic source/receipt/evidence fixtures. No user/Discord IDs or real contents.
insert into public.sources values
 (1,'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa/community',null,'fixture-guild','fixture-destination',true),
 (2,'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa/community','fixture-private-user',null,'fixture-private-dm',true),
 (3,'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa/community',null,'fixture-guild','fixture-destination',true),
 (4,'https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa/community',null,'fixture-guild','fixture-destination',true);
insert into public.muel_youtube_items select s.id,'community_post','Ug' || repeat(s.id::text,12),'UCaaaaaaaaaaaaaaaaaaaaaa','합성 공지 2026-12-20 18:00','https://www.youtube.com/post/Ug'||repeat(s.id::text,12) from public.sources s;
insert into public.muel_youtube_deliveries select s.id,i.youtube_id,'community_post',s.channel_id,'delivered',now()-interval '2 days','["synthetic-receipt"]'::jsonb from public.sources s join public.muel_youtube_items i on i.source_id=s.id;
-- Without separately reviewed attestation, old delivered/cache rows cannot qualify.
set role flex_worker;
do $$ begin
 if flex_private.resolve_verified('11111111-1111-4111-8111-111111111111') is not null then raise exception 'unreviewed source accepted'; end if;
 if (flex_private.claim_verified('11111111-1111-4111-8111-111111111111')->>'status')<>'disabled' then raise exception 'default enabled'; end if;
end $$;
reset role;
-- Test setup only: independent synthetic review authority. In production,
-- a reviewer must establish the exact delivered revision & destination by actual evidence.
insert into flex_private.review
select ('11111111-1111-4111-8111-11111111111'||s.id)::uuid,s.id,i.youtube_id,i.channel_id,s.url,i.url,
 encode(sha256(convert_to(i.description,'UTF8')),'hex'),encode(sha256(convert_to(i.description,'UTF8')),'hex'),
 encode(sha256(convert_to(d.message_receipts::text,'UTF8')),'hex'),d.channel_id,d.delivered_at,true,true,now(),now()+interval '23 hours',false
from public.sources s join public.muel_youtube_items i on i.source_id=s.id join public.muel_youtube_deliveries d on d.source_id=s.id;
set role flex_reviewer;
insert into flex_private.allowed_channel values ('UCaaaaaaaaaaaaaaaaaaaaaa');
insert into flex_private.policy values(true,true,2,20000);
reset role;
-- Validate grants and RLS even with deliberately broad default grants above.
do $$ begin
  if has_table_privilege('anon','flex_private.review','SELECT') or has_table_privilege('authenticated','flex_private.attempt','SELECT') or has_table_privilege('service_role','flex_private.attempt','SELECT') or has_table_privilege('flex_worker','flex_private.review','UPDATE') then raise exception 'ACL leak'; end if;
  if has_function_privilege('anon','flex_private.claim_verified(uuid)','EXECUTE') or has_function_privilege('service_role','flex_private.resolve_verified(uuid)','EXECUTE') or has_function_privilege('flex_reviewer','flex_private.claim_verified(uuid)','EXECUTE') then raise exception 'RPC grant leak'; end if;
  if not has_function_privilege('flex_worker','flex_private.claim_verified(uuid)','EXECUTE') then raise exception 'worker grant absent'; end if;
  if exists(select 1 from pg_class c join pg_namespace n on c.relnamespace=n.oid where n.nspname='flex_private' and c.relkind='r' and not c.relrowsecurity) then raise exception 'RLS absent'; end if;
end $$;
set role flex_worker;
do $$ declare x jsonb; attempt uuid; begin
  x:=flex_private.resolve_verified('11111111-1111-4111-8111-111111111111');
  if x is null or x ? 'user_id' or x ? 'guild_id' or x ? 'channel_name' or x ? 'recipient_id' or x ? 'message_receipts' then raise exception 'wrong proof'; end if;
  if flex_private.resolve_verified('11111111-1111-4111-8111-111111111112') is not null then raise exception 'private subscription accepted'; end if;
  x:=flex_private.claim_verified('11111111-1111-4111-8111-111111111111');
  if x->>'status'<>'reserved' then raise exception 'first reserve failed %',x->>'status'; end if;
  attempt:=(x->>'attemptId')::uuid;
  if not flex_private.recheck_attempt(attempt) then raise exception 'review recheck unexpectedly denied'; end if;
  if flex_private.claim_verified('11111111-1111-4111-8111-111111111111')->>'status'<>'duplicate' then raise exception 'duplicate reserve'; end if;
  if flex_private.claim_verified('11111111-1111-4111-8111-111111111113')->>'status'<>'busy' then raise exception 'parallel reserve'; end if;
  if not flex_private.finalize_attempt(attempt,'review_required') or flex_private.finalize_attempt(attempt,'invalid') then raise exception 'finalize replay'; end if;
end $$;
reset role;
update public.muel_youtube_items set description='changed revision' where source_id=3;
set role flex_worker;
do $$ begin
 if flex_private.resolve_verified('11111111-1111-4111-8111-111111111113') is not null then raise exception 'changed revision accepted'; end if;
end $$;
reset role;
update public.muel_youtube_items set description='합성 공지 2026-12-20 18:00' where source_id=3;
update public.muel_youtube_deliveries set message_receipts='["replacement"]' where source_id=3;
set role flex_worker;
do $$ begin
 if flex_private.resolve_verified('11111111-1111-4111-8111-111111111113') is not null then raise exception 'changed receipt accepted'; end if;
end $$;
reset role;
update public.muel_youtube_deliveries set message_receipts='["synthetic-receipt"]' where source_id=3;
set role flex_reviewer;
update flex_private.review set revoked=true where source_id=3;
reset role;
set role flex_worker;
do $$ begin
 if flex_private.resolve_verified('11111111-1111-4111-8111-111111111113') is not null then raise exception 'revoked accepted'; end if;
end $$;
reset role;
-- Last two eligible synthetic records race in separate DB sessions.
set role flex_reviewer;
update flex_private.review set revoked=false where source_id=3;
reset role;

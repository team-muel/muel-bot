\set ON_ERROR_STOP on
begin;
create role anon; create role authenticated; create role service_role;
create schema mafia;
grant usage on schema mafia to service_role, anon, authenticated;
create table mafia.matches(id uuid primary key,status text,settings jsonb,engine_state jsonb,host_user_id uuid);
create table mafia.match_phases(id uuid primary key,match_id uuid,phase_type text,started_at timestamptz,expected_ended_at timestamptz,ended_at timestamptz);
create table mafia.match_players(match_id uuid,user_id uuid,alive boolean,is_ai boolean);
create table mafia.match_ai_act_leases(phase_id uuid primary key,match_id uuid,holder uuid,expires_at timestamptz);
create table mafia.match_actions(phase_id uuid,match_id uuid,actor_user_id uuid,action_type text,target_user_id uuid,submitted_at timestamptz,unique(phase_id,actor_user_id,action_type));
create table mafia.match_events(match_id uuid,event_type text,visibility text,payload jsonb);
create table mafia.match_chats(match_id uuid,phase_id uuid,channel text,sender_user_id uuid,message text check(message <> 'fail'),created_at timestamptz);
\ir ../../supabase/migrations/20270102130000_gomdori_ai_dialogue.sql
\ir ../../supabase/migrations/20270102150000_gomdori_dialogue_pacing.sql
do $$
declare
 m uuid := gen_random_uuid(); p uuid := gen_random_uuid(); h uuid := gen_random_uuid();
 a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); c uuid := gen_random_uuid();
begin
 if has_function_privilege('anon','mafia.append_match_ai_dialogue(uuid,uuid,uuid,uuid,text)','execute') or
    has_function_privilege('authenticated','mafia.append_match_ai_dialogue(uuid,uuid,uuid,uuid,text)','execute') or
    not has_function_privilege('service_role','mafia.append_match_ai_dialogue(uuid,uuid,uuid,uuid,text)','execute') then raise exception 'ACL'; end if;
 insert into mafia.matches values(m,'day','{}','{}',c);
 insert into mafia.match_phases values(p,m,'day',clock_timestamp()-interval '35 sec',clock_timestamp()+interval '1 hour',null);
 insert into mafia.match_players values(m,a,true,true),(m,b,true,true),(m,c,true,false);
 insert into mafia.match_ai_act_leases values(p,m,h,clock_timestamp()+interval '1 hour');
 if mafia.append_match_ai_dialogue(m,p,gen_random_uuid(),a,'wrong') then raise exception 'lease'; end if;
 if mafia.append_match_ai_dialogue(m,p,h,c,'human') then raise exception 'human'; end if;
 if not mafia.append_match_ai_dialogue(m,p,h,a,'hello') then raise exception 'spontaneous'; end if;
 if mafia.append_match_ai_dialogue(m,p,h,b,'too soon') then raise exception 'pace'; end if;
 update mafia.match_actions set submitted_at=clock_timestamp()-interval '30 sec';
 if mafia.append_match_ai_dialogue(m,p,h,a,'duplicate') then raise exception 'duplicate'; end if;
 begin
   perform mafia.append_match_ai_dialogue(m,p,h,b,'fail');
   raise exception 'expected constraint failure';
 exception when check_violation then null; end;
 if exists(select 1 from mafia.match_actions where actor_user_id=b) then raise exception 'marker orphan'; end if;
 if not mafia.append_match_ai_dialogue(m,p,h,b,'second') then raise exception 'second speaker'; end if;
 if (select count(*) from mafia.match_chats where phase_id=p and channel='town') <> 2 then raise exception 'phase id'; end if;
 update mafia.matches set settings='{"aiDialogue":false}' where id=m;
 update mafia.match_actions set submitted_at=clock_timestamp()-interval '30 sec';
 delete from mafia.match_actions where actor_user_id=b;
 if mafia.append_match_ai_dialogue(m,p,h,b,'disabled') then raise exception 'disabled'; end if;
 update mafia.matches set settings='{}' where id=m;
 update mafia.match_phases set ended_at=clock_timestamp() where id=p;
 if mafia.append_match_ai_dialogue(m,p,h,b,'closed') then raise exception 'closed'; end if;
 update mafia.match_phases set ended_at=null,expected_ended_at=clock_timestamp()-interval '1 sec' where id=p;
 if mafia.append_match_ai_dialogue(m,p,h,b,'expired') then raise exception 'deadline'; end if;
 if mafia.patch_match_lobby_settings(m,c,'{"aiDialogue":false}') is not null then raise exception 'not lobby patch'; end if;
 update mafia.matches set status='lobby' where id=m;
 if mafia.patch_match_lobby_settings(m,a,'{"aiDialogue":false}') is not null then raise exception 'nonhost patch'; end if;
 if mafia.patch_match_lobby_settings(m,c,'{"aiDialogue":false}') is null then raise exception 'host patch'; end if;
 if mafia.patch_match_lobby_settings(m,c,'{"pace":{"preset":"fast"}}') is null then raise exception 'pace patch'; end if;
 if (select settings from mafia.matches where id=m) <> '{"aiDialogue":false,"pace":{"preset":"fast"}}'::jsonb then raise exception 'settings lost update'; end if;
 raise notice 'dialogue ACL, lease, human exclusion, autonomous, pacing, marker, rollback, phase linkage, off, closure, deadline passed';
end $$;
-- Whole-day cap, human reply gap and text dedupe, independent of Edge planner.
do $$
declare m uuid:=gen_random_uuid(); p uuid:=gen_random_uuid(); h uuid:=gen_random_uuid(); actor uuid; human uuid:=gen_random_uuid(); bot_ids uuid[]:='{}'; i int;
begin
 insert into mafia.matches values(m,'day','{}','{}',human);
 insert into mafia.match_phases values(p,m,'day',clock_timestamp()-interval '24 sec',clock_timestamp()+interval '1 hour',null);
 insert into mafia.match_ai_act_leases values(p,m,h,clock_timestamp()+interval '1 hour');
 insert into mafia.match_players values(m,human,true,false);
 for i in 1..11 loop
   actor:=gen_random_uuid(); bot_ids:=array_append(bot_ids,actor);
   insert into mafia.match_players values(m,actor,true,true);
 end loop;
 if mafia.append_match_ai_dialogue(m,p,h,bot_ids[1],'early opener') then raise exception '25s opening'; end if;
 update mafia.match_phases set started_at=clock_timestamp()-interval '35 sec' where id=p;
 if not mafia.append_match_ai_dialogue(m,p,h,bot_ids[1],'solo opener 1') then raise exception 'first opener'; end if;
 update mafia.match_actions set submitted_at=clock_timestamp()-interval '7 sec' where phase_id=p;
 if mafia.append_match_ai_dialogue(m,p,h,bot_ids[2],'early gap') then raise exception '8s gap'; end if;
 update mafia.match_actions set submitted_at=clock_timestamp()-interval '30 sec' where phase_id=p;
 if mafia.append_match_ai_dialogue(m,p,h,bot_ids[2],'solo opener 1') then raise exception 'repeat text'; end if;
 if not mafia.append_match_ai_dialogue(m,p,h,bot_ids[2],'solo opener 2') then raise exception 'second opener'; end if;
 update mafia.match_actions set submitted_at=clock_timestamp()-interval '30 sec' where phase_id=p;
 if mafia.append_match_ai_dialogue(m,p,h,bot_ids[3],'third opener') then raise exception 'solo cap'; end if;
 insert into mafia.match_chats values(m,p,'town',human,'question',clock_timestamp());
 if mafia.append_match_ai_dialogue(m,p,h,bot_ids[3],'premature reply') then raise exception '3s reply gap'; end if;
 update mafia.match_chats set created_at=clock_timestamp()-interval '4 sec' where phase_id=p and sender_user_id=human;
 if not mafia.append_match_ai_dialogue(m,p,h,bot_ids[3],'reply') then raise exception 'reply'; end if;
 update mafia.match_actions set submitted_at=clock_timestamp()-interval '30 sec' where phase_id=p;
 for i in 1..20 loop insert into mafia.match_chats values(m,p,'town',human,'more '||i,clock_timestamp()-interval '4 sec'); end loop;
 if mafia.append_match_ai_dialogue(m,p,h,bot_ids[4],'fourth') then raise exception 'absolute cap'; end if;
 if (select count(*) from mafia.match_actions where phase_id=p and action_type='ai_day_chat')<>3 then raise exception 'marker count'; end if;
 delete from mafia.match_actions where phase_id=p;
 delete from mafia.match_chats where phase_id=p;
 insert into mafia.match_players values(m,gen_random_uuid(),true,false);
 if not mafia.append_match_ai_dialogue(m,p,h,bot_ids[1],'multi opener') then raise exception 'multi opener'; end if;
 update mafia.match_actions set submitted_at=clock_timestamp()-interval '30 sec' where phase_id=p;
 if mafia.append_match_ai_dialogue(m,p,h,bot_ids[2],'multi cap') then raise exception 'multi cap'; end if;
 insert into mafia.match_chats values(m,p,'town',human,'question',clock_timestamp()-interval '4 sec');
 if not mafia.append_match_ai_dialogue(m,p,h,bot_ids[2],'multi response') then raise exception 'multi response'; end if;
 raise notice '25/3/8 seconds, solo/multi opener cap, whole-day 3, repeat rejection passed';
end $$;
-- Isolated two-connection test seed only.
insert into mafia.matches values('00000000-0000-4000-8000-000000000001','day','{}','{}','00000000-0000-4000-8000-000000000006');
insert into mafia.match_phases values('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','day',clock_timestamp()-interval '35 sec',clock_timestamp()+interval '1 hour',null);
insert into mafia.match_ai_act_leases values('00000000-0000-4000-8000-000000000002','00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000003',clock_timestamp()+interval '1 hour');
insert into mafia.match_players values('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000004',true,true),('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000005',true,true),('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000006',true,false);
commit;

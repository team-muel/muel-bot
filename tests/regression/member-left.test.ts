import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import type {MessageCreateOptions,PartialGuildMember} from 'discord.js';
import {
  allowedSettings,defaultMemberLeftSettings,departureDedupeKey,departureMembershipKey,
  expandMemberLeftTemplate,GODAK_LEFT_CHANNEL,isOwnMemberLeftLog,memberLeftScope,renderMemberLeft,
  validMemberLeftTemplate, type MemberLeftConfig,type MemberLeftSnapshot,
} from '../../src/memberLeft.js';
import {processMemberDeparture,snapshotDepartingMember} from '../../src/memberLeftRuntime.js';
import {processMemberLeftAdminRequest} from '../../src/memberLeftAdmin.js';
import {MUEL_MEMBER_LEFT_COLOR} from '../../src/uiColors.js';

const godak='100000000000000001',home='100000000000000002',homeChannel='100000000000000003',
  actor='100000000000000004',user='100000000000000005',receipt='100000000000000006';
const scope=memberLeftScope(godak,godak,home,homeChannel,godak)!;
const homeScope=memberLeftScope(home,godak,home,homeChannel,godak)!;
const row:MemberLeftConfig={guild_id:godak,...defaultMemberLeftSettings(GODAK_LEFT_CHANNEL),
  enabled:true,dyno_disabled_confirmed:true,alrohang_disabled_confirmed:true,updated_at:'2026-12-27T01:00:00Z'};
const snapshot:MemberLeftSnapshot={id:user,username:'old_name',discriminator:'1234',nickname:'Tester',
  joinedAt:Date.UTC(2025,1,1),createdAt:Date.UTC(2024,1,1),bot:false,
  avatar:'https://cdn.discordapp.com/embed/avatars/0.png',banner:'https://cdn.discordapp.com/banners/100000000000000005/example.png',
  guildName:'Godak',memberCount:143,departedAt:Date.UTC(2026,11,27)};
const rendered=(p:MessageCreateOptions)=>p.embeds!.map(e=>'toJSON' in e?e.toJSON():e);
test('single orange embed, template co-located, native mention syntax but no pings',()=>{
  const p=renderMemberLeft(snapshot,row);const e=rendered(p);
  assert.equal(e.length,1);assert.equal(p.content,undefined);assert.deepEqual(p.allowedMentions,{parse:[],users:[],roles:[],repliedUser:false});
  assert.equal(e[0].color,MUEL_MEMBER_LEFT_COLOR);
  assert.match(e[0].description!,new RegExp(user));
  assert.match(e[0].description!,/old.*name#1234/);
  assert.match(e[0].description!,/143명/);
  assert.equal(e[0].fields?.length,3);
  assert.ok(e[0].thumbnail?.url);assert.ok(e[0].image?.url);
  assert.match(e[0].footer!.text,new RegExp(user));assert.ok(e[0].timestamp);
});
test('modern account, partial values and bot status, optional fields and untrusted image URLs',()=>{
  const partial=snapshotDepartingMember({
    id:user,guild:{id:godak,name:'Server',memberCount:12},
    user:{partial:true,username:null,discriminator:null,bot:false,createdTimestamp:Date.UTC(2024,1,1)},
    nickname:null,joinedTimestamp:null,displayAvatarURL(){throw new Error('not cached');},
  } as unknown as PartialGuildMember, snapshot.departedAt);
  const ep=rendered(renderMemberLeft(partial,row))[0];
  assert.match(ep.title!,/유형 미확인/);assert.match(ep.description!,/알 수 없음/);
  assert.equal(ep.fields?.find(x=>x.name==='서버 입장일')?.value,'알 수 없음');
  assert.equal(ep.image,undefined);assert.equal(ep.thumbnail,undefined);
  const e=rendered(renderMemberLeft({...snapshot,bot:true,discriminator:'0',avatar:'https://example.org/avatar',banner:'https://example.org/banner'},
    {...row,show_nickname:false,show_joined_at:false,show_created_at:false,show_banner:false}))[0];
  assert.equal(e.title,'봇 퇴장');assert.doesNotMatch(e.description!,/#0/);
  assert.equal(e.fields,undefined);assert.equal(e.thumbnail,undefined);assert.equal(e.image,undefined);
});
test('template single pass; only three tokens; required scope and duplicate attestation',()=>{
  assert.equal(expandMemberLeftTemplate('{server} {user} {memberCount}',{server:'{user}',user:'U',memberCount:'8'}),'{user} U 8');
  for(const invalid of ['', '  ','{unknown}','{user','user}', 'x'.repeat(1001)])assert.equal(validMemberLeftTemplate(invalid),false);
  assert.equal(memberLeftScope('100000000000000999',godak,home,homeChannel,godak),null);
  assert.equal(memberLeftScope(godak,'100000000000000999',home,homeChannel,godak),null);
  assert.equal(memberLeftScope('100000000000000999','100000000000000999',home,homeChannel,godak),null);
  assert.equal(memberLeftScope(godak,godak,home,homeChannel,null),null);
  assert.equal(memberLeftScope(godak,null,godak,homeChannel,godak),null);
  assert.equal(memberLeftScope(home,godak,home,GODAK_LEFT_CHANNEL,godak),null);
  assert.equal(allowedSettings(scope,{...row,channel_id:homeChannel}),false);
  assert.equal(allowedSettings(scope,{...row,alrohang_disabled_confirmed:false}),false);
  assert.equal(allowedSettings(homeScope,{...row,channel_id:homeChannel}),false);
  assert.equal(allowedSettings(homeScope,defaultMemberLeftSettings(homeChannel)),true);
});
test('archive exclusion is own bot + marker only; HMAC not raw identity',()=>{
  const e=rendered(renderMemberLeft(snapshot,row));
  const m={client:{user:{id:actor}},author:{id:actor},embeds:e};
  assert.equal(isOwnMemberLeftLog(m),true);assert.equal(isOwnMemberLeftLog({...m,author:{id:user}}),false);
  assert.equal(isOwnMemberLeftLog({...m,embeds:[{}]}),false);
  const digest=departureDedupeKey('synthetic',godak,user);
  assert.match(digest,/^[a-f0-9]{64}$/);
  assert.notEqual(digest,departureDedupeKey('different-key',godak,user));
  assert.notEqual(digest,departureDedupeKey('synthetic',home,user));
  assert.equal(departureMembershipKey('synthetic',godak,user,null),null);
  assert.notEqual(departureMembershipKey('synthetic',godak,user,123),departureMembershipKey('synthetic',godak,user,124));
  const source=readFileSync('src/archivist/store.ts','utf8');
  assert.match(source,/ingestMessage\(.*[\s\S]{0,200}isOwnMemberLeftLog/);
  assert.match(source,/ingestBackfillPage\(.*[\s\S]{0,300}isOwnMemberLeftLog/);
  assert.match(source,/replaceRichPayloads\(messages: Message[\s\S]{0,300}isOwnMemberLeftLog/);
  assert.match(source,/captureMessageUpdate\(.*[\s\S]{0,200}isOwnMemberLeftLog/);
  const event=readFileSync('src/muelMessageEvents.ts','utf8');
  assert.match(event,/Events.GuildMemberRemove[\s\S]{0,250}postMemberLeftIfConfigured/);
  assert.doesNotMatch(event.slice(event.indexOf('Events.GuildMemberAdd'),event.indexOf('Events.GuildMemberRemove')),/postMemberLeftIfConfigured/);
});
test('departure runtime durable claim, duplicate, disabled/foreign/Home and ambiguous failure',async()=>{
  let sends=0,claimed=false,status='';
  const d={load:async()=>row,channel:async()=>({send:async()=>{sends++;return {id:receipt};}}),
    claim:async()=>{if(claimed)return null;claimed=true;return '1';},settle:async(_:string,s:string)=>{status=s;return true;}};
  assert.equal(await processMemberDeparture(homeScope,snapshot,d),'disabled');assert.equal(sends,0);
  assert.equal(await processMemberDeparture(scope,snapshot,{...d,load:async()=>({...row,enabled:false})}),'disabled');
  assert.equal(await processMemberDeparture(scope,snapshot,{...d,load:async()=>({...row,dyno_disabled_confirmed:false})}),'disabled');
  assert.equal(await processMemberDeparture(scope,snapshot,d),'sent');assert.equal(status,'sent');
  assert.equal(await processMemberDeparture(scope,snapshot,d),'duplicate');assert.equal(sends,1);
  assert.equal(await processMemberDeparture(scope,snapshot,{...d,claim:async()=>{throw Error('DB failure');}}),'unavailable');
  assert.equal(sends,1);
  assert.equal(await processMemberDeparture(scope,snapshot,{...d,claim:async()=> '2',
    channel:async()=>({send:async()=>{sends++;throw Error('network unknown');}})}),'uncertain');
  assert.equal(status,'uncertain');assert.equal(sends,2);
  let reads=0;
  assert.equal(await processMemberDeparture(scope,snapshot,{...d,claim:async()=> '3',
    load:async()=>++reads===1?row:{...row,enabled:false,updated_at:'2026-12-27T01:00:01Z'}}),'failed');
  assert.equal(sends,2);
});
const req=(operation:'read'|'save'|'test',payload:unknown,guild_id=home)=>{
  const now=Date.UTC(2026,11,27);return {id:'00000000-0000-4000-8000-000000000001',guild_id,actor_id:actor,operation,payload,state:'claimed',
    created_at:new Date(now-1000).toISOString(),expires_at:new Date(now+20000).toISOString(),result:null,completed_at:null};
};
test('Home-equivalent synthetic bridge: fresh actor guard, fixed channel, read/safe save/test, no replay or real departure',async()=>{
  let checked=0,saves=0,sends=0,claims=0,settled='', last:MessageCreateOptions|undefined;
  const deps={
    scope:(guildId:string)=>memberLeftScope(guildId,godak,home,homeChannel,godak),
    authorize:async(s:{channelId:string})=>{checked++;return {id:s.channelId,name:'Home fixture',send:async(payload:MessageCreateOptions)=>{last=payload;sends++;return {id:receipt};}};},
    load:async()=>null,recent:async()=>[],save:async()=>{saves++;return true;},
    claimTest:async()=>++claims===1?'1':null,settle:async(_g:string,_id:string,status:string)=>{settled=status;return true;},
    runtimeEnabled:false,now:()=>Date.UTC(2026,11,27),
  };
  const read=await processMemberLeftAdminRequest(req('read',{}),deps);
  assert.equal(read.state,'done');assert.equal(checked,2);
  assert.equal(read.result?.test_allowed,true);assert.equal(read.result?.scope,'home');
  assert.equal(read.result?.runtime_enabled,false);
  const save=await processMemberLeftAdminRequest(req('save',{...defaultMemberLeftSettings(homeChannel),expected_updated_at:null}),deps);
  assert.equal(save.state,'done');assert.equal(saves,1);
  assert.equal((await processMemberLeftAdminRequest(req('save',{...defaultMemberLeftSettings(homeChannel),expected_updated_at:null,enabled:true}),deps)).state,'denied');
  assert.equal(saves,1);
  const testRequest=req('test',{channel_id:homeChannel,test_confirmed:true});
  assert.equal((await processMemberLeftAdminRequest(testRequest,deps)).state,'done');
  assert.equal(sends,1);assert.equal(settled,'sent');
  assert.match(rendered(last!)[0].description!,/Muel Test#0000/);
  assert.match(rendered(last!)[0].title!,/\[테스트\]/);assert.doesNotMatch(JSON.stringify(last),new RegExp(user+'|'+actor));
  assert.equal((await processMemberLeftAdminRequest(testRequest,deps)).state,'failed');assert.equal(sends,1);
  assert.equal((await processMemberLeftAdminRequest(req('test',{channel_id:GODAK_LEFT_CHANNEL,test_confirmed:true},godak),deps)).state,'denied');
  assert.equal((await processMemberLeftAdminRequest({...testRequest,expires_at:new Date(deps.now()-1).toISOString()},deps)).state,'denied');
  assert.equal((await processMemberLeftAdminRequest(testRequest,{...deps,authorize:async()=>null})).state,'denied');assert.equal(sends,1);
  let authorizations=0;
  assert.equal((await processMemberLeftAdminRequest(testRequest,{...deps,claimTest:async()=>'2',
    authorize:async s=>++authorizations<3?deps.authorize(s):null})).state,'denied');
  assert.equal(sends,1);assert.equal(settled,'failed');
});

test('excluded departure-only history page advances raw cursor without claiming repairs',async()=>{
 const {reconcileForwardSlice}=await import('../../src/archivist/channelHistoryReconcile.js');
 let repaired=0;const checkpoints:Array<{cursor:string;caughtUp:boolean}>=[];
 const row={id:'101',author:{id:actor},client:{user:{id:actor}},embeds:rendered(renderMemberLeft(snapshot,{...defaultMemberLeftSettings(GODAK_LEFT_CHANNEL)}))};
 const result=await reconcileForwardSlice({cursor:'100',fetchPage:async after=>after==='100'?[row]:[],
   persist:async rows=>{repaired+=rows.filter(r=>!isOwnMemberLeftLog(r)).length;},
   checkpoint:async(cursor,caughtUp)=>{checkpoints.push({cursor,caughtUp});}});
 assert.equal(repaired,0);assert.equal(result.cursor,'101');assert.equal(result.checked,1);assert.equal(result.caughtUp,true);
 assert.deepEqual(checkpoints,[{cursor:'101',caughtUp:false},{cursor:'101',caughtUp:true}]);
 assert.match(readFileSync('src/archivist/channelHistoryReconcile.ts','utf8'),/eligibleRows = rows\.filter[\s\S]*const missing = eligibleRows\.filter[\s\S]*const incomplete = eligibleRows\.filter/);
});

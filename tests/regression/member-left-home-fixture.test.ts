import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomUUID,createHmac} from 'node:crypto';
import {test} from 'node:test';
import type {MessageCreateOptions} from 'discord.js';
import {processMemberLeftAdminRequest} from '../../src/memberLeftAdmin.js';
import {defaultMemberLeftSettings,memberLeftScope, type MemberLeftConfig,type MemberLeftSettings} from '../../src/memberLeft.js';

// Real isolated PostgreSQL bridge plus the actual worker's request processor
// and card builder. Discord send is deliberately a synthetic in-memory sink.
assert.equal(process.env.PGHOST,'127.0.0.1');assert.equal(process.env.PGDATABASE,'member_left_test');
assert.equal(process.env.PGUSER,'postgres');
const sql=(q:string)=>execFileSync('psql',['-X','-A','-t','-q','-v','ON_ERROR_STOP=1','-c',q],{encoding:'utf8'}).trim();
const lit=(v:string)=>"'"+v.replaceAll("'","''")+"'";
const toJson=(v:unknown)=>lit(JSON.stringify(v))+'::jsonb';
const home='100000000000000102',channel='100000000000000103',actor='100000000000000104',receipt='100000000000000106';
const godak='100000000000000101';
let sends=0, calls=0, last:MessageCreateOptions|undefined;
const deps={
  scope:(id:string)=>memberLeftScope(id,godak,home,channel),
  authorize:async(s:{channelId:string},id:string)=>{
    calls++;if(id!==actor || s.channelId!==channel)return null;
    return {id:channel,name:'Home synthetic',send:async(p:MessageCreateOptions)=>{sends++;last=p;return {id:receipt};}};
  },
  load:async(g:string):Promise<MemberLeftConfig|null>=>{
    const data=sql('select row_to_json(c) from public.muel_member_left_configs c where guild_id='+lit(g));
    return data?JSON.parse(data):null;
  },
  recent:async()=>JSON.parse(sql("select coalesce(json_agg(x),'[]') from (select kind,status,created_at,sent_at from public.muel_member_left_deliveries where guild_id="+lit(home)+" order by created_at desc limit 20)x")),
  save:async(g:string,settings:MemberLeftSettings,expected:string|null)=>{
    if(expected!==null)return false; // Fixture creates once; CAS separately verified in SQL.
    return sql("insert into public.muel_member_left_configs select (jsonb_populate_record(null::public.muel_member_left_configs,"+toJson({...settings,guild_id:g,updated_at:new Date().toISOString()})+")).* returning guild_id")===g;
  },
  claimTest:async(g:string,id:string)=>{
    const digest=createHmac('sha256','synthetic-key').update('synthetic fixtured request:'+id).digest('hex');
    return sql('select public.muel_member_left_claim_test('+lit(g)+','+lit(digest)+')')||null;
  },
  settle:async(g:string,id:string,status:string,messageId?:string)=>{
    assert.equal(status,'sent');
    return sql("update public.muel_member_left_deliveries set status='sent',sent_at=now(),message_id="+lit(messageId!)+" where guild_id="+lit(g)+" and id="+lit(id)+"::bigint and status='claimed' returning id::text")===id;
  },
  runtimeEnabled:false,now:Date.now,
};
const run=async(operation:string,payload:unknown,actorId=actor)=>{
  const id=randomUUID();
  sql("insert into public.muel_member_left_admin_requests(id,guild_id,actor_id,operation,payload,expires_at) values("+[lit(id),lit(home),lit(actorId),lit(operation),toJson(payload),"now()+interval '45 seconds'"].join(',')+")");
  const claim=JSON.parse(sql("select row_to_json(q) from public.muel_member_left_claim_request() q"));
  assert.equal(claim.id,id);assert.equal(claim.actor_id,actorId);assert.equal(claim.state,'claimed');
  const outcome=await processMemberLeftAdminRequest(claim,deps);
  sql("update public.muel_member_left_admin_requests set state="+lit(outcome.state)+",result="+(outcome.result?toJson(outcome.result):"null")+",completed_at=now() where id="+lit(id)+"::uuid and state='claimed'");
  const receipt=JSON.parse(sql("select row_to_json(q) from public.muel_member_left_admin_requests q where id="+lit(id)+"::uuid"));
  assert.equal(receipt.state,outcome.state);assert.deepEqual(receipt.result,outcome.result);
  assert.equal(sql("select count(*) from public.muel_member_left_claim_request()"),"0");
  return outcome;
};
test('Home-equivalent: real SQL claim/save/read/test receipts, actual renderer, synthetic Discord sink',async()=>{
  assert.equal((await run('read',{})).state,'done');assert.equal(calls,2);
  assert.equal((await run('save',{...defaultMemberLeftSettings(channel),expected_updated_at:null})).state,'done');
  const denied=await run('read',{},'100000000000000999');assert.equal(denied.state,'denied');assert.equal(denied.result,null);
  const send=await run('test',{channel_id:channel,test_confirmed:true});
  assert.equal(send.state,'done');assert.equal(sends,1);
  assert.equal(last?.content,undefined);assert.equal(last?.embeds?.length,1);
  const embed=last!.embeds![0];const card='toJSON' in embed?embed.toJSON():embed;
  assert.match(card.title!,/\[테스트\]/);assert.match(card.description!,/Muel Test#0000/);
  assert.deepEqual(last?.allowedMentions,{parse:[],users:[],roles:[],repliedUser:false});
  const read=await run('read',{});assert.equal(read.state,'done');
  assert.equal(read.result?.runtime_enabled,false);assert.equal(read.result?.scope,'home');
  assert.equal((read.result?.recent as unknown[]).length,1);
  assert.doesNotMatch(JSON.stringify(read.result?.recent),new RegExp(actor+'|'+receipt+'|dedupe_key|message_id'));
  assert.equal(sql("select count(*) from public.muel_member_left_deliveries where guild_id="+lit(home)+" and kind='test' and status='sent'"),"1");
});

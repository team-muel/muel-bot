import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildOpsPayloads } from '../../src/opsOutboxRendering.js';
import { encryptFakeAi,decryptFakeAi,validateFakeAiText,isFakeAiCard,requestFakeAiGroq,bindFakeAiControl,readFakeAiControl,probeFakeAiCleanup,fakeAiCohort,fakeAiKey,fakeAiOpenBeta,fakeAiEligibleActor,formatFakeAiTiming,explicitGameBotDm,bindDisplayedGameRound,guardedFakeAiText } from '../../src/fakeAiSecurity.js';
const key=Buffer.alloc(32,1), id='00000000-0000-4000-8000-000000000001';
test('text-only: reject obvious personal identifiers, mentions and URLs',()=>{
  for(const raw of ['<@123456789012345678>','call me 010-1234-5678','x@example.com','https://example.com','www.example.com','[link](abc)','foo\u200bbar','a'.repeat(801)]) assert.equal(validateFakeAiText(raw),null,raw);
  assert.equal(validateFakeAiText('  우주선에서 왜 별이 보여?  '),'우주선에서 왜 별이 보여?');
});
test('AES-GCM envelope is non-deterministic and authenticated for round and purpose',()=>{
  const a=encryptFakeAi('synthetic question',key,id,'question');
  assert.notEqual(a,encryptFakeAi('synthetic question',key,id,'question'));
  assert.equal(decryptFakeAi(a,key,id,'question'),'synthetic question');
  assert.throws(()=>decryptFakeAi(a,key,id,'answer'));
  assert.throws(()=>decryptFakeAi(a,key,id+'x','question'));
  assert.throws(()=>decryptFakeAi(a,Buffer.alloc(32,2),id,'question'));
  const b=Buffer.from(a,'base64');b[b.length-1]^=1;
  assert.throws(()=>decryptFakeAi(b.toString('base64'),key,id,'question'));
});
test('game cards only match exact private prefix, not operator mailbox',()=>{
  assert.equal(isFakeAiCard({embeds:[{title:'가짜AI · 비공개 놀이',footer:{text:'가짜AI · private-game/v1'}}]}),true);
  assert.equal(isFakeAiCard({embeds:[{data:{title:'가짜AI · 비공개 놀이',footer:{text:'가짜AI · private-game/v1'}}}]}),true);
  assert.equal(isFakeAiCard({embeds:[{title:'Muel to Me'}]}),false);
  assert.equal(isFakeAiCard({embeds:[{title:'가짜AI · 비공개 놀이'}]}),false);
});
test('gateway route isolated from AI/general DM/outbox and uses ephemeral controls',()=>{
  const source=readFileSync('src/fakeAiGame.ts','utf8');
  assert.match(source,/contexts: \[1\]/);
  assert.match(source,/gatewayMailboxScope\(/);
  const gateway=readFileSync('src/muelInteractionEvents.ts','utf8');
  assert.ok(gateway.indexOf('if (isFakeAiOffInteraction(interaction))') < gateway.indexOf('if (await handleMailboxGatewayInteraction(interaction)) return;'));
  assert.ok(gateway.indexOf('if (await handleMailboxGatewayInteraction(interaction)) return;') < gateway.indexOf('if (isFakeAiControl(interaction.customId))'));
  assert.match(source,/MessageFlags\.Ephemeral/);
  assert.match(source,/guild\.members\.fetch\(\{user:id,force:true\}\)/);
  assert.doesNotMatch(source,/providerRegistry|groqRouting|handleMuelMention|ops_outbox|\.send\(/);
  assert.match(readFileSync('src/opsDmLog.ts','utf8'),/direction === 'out' && isFakeAiCard\(message\)/);
});

test('Groq manual fresh-input path is single-provider, no identity/history/tools and no retries',async()=>{
  let calls=0;
  const mock=async (o:any)=>{calls++;assert.equal(o.prompt,'새 질문');assert.equal(o.maxRetries,0);assert.equal(o.model,'bare');assert.equal(o.timeout.totalMs,20000);assert.deepEqual(Object.keys(o).sort(),['instructions','maxOutputTokens','maxRetries','model','prompt','timeout'].sort());return{text:'명시된 답변'};};
  assert.equal(await requestFakeAiGroq('새 질문',{provider:'groq',model:'bare'},mock),'명시된 답변');
  await assert.rejects(requestFakeAiGroq('새 질문',{provider:'gemini',model:'no'},mock));
  await assert.rejects(requestFakeAiGroq('a@example.com',{provider:'groq',model:'bare'},mock));
  assert.equal(calls,1);
});


test('controls are signed to exact actor, consent epoch, action and round',()=>{
  const actor='100000000000000001',epoch='100000000000000100';
  const token=bindFakeAiControl(key,actor,'sa',epoch,id);
  assert.deepEqual(readFakeAiControl(key,actor,token),{action:'sa',epoch,round:id});
  assert.equal(readFakeAiControl(key,'100000000000000002',token),null);
  assert.equal(readFakeAiControl(key,actor,token.replace(':sa:',':sg:')),null);
  assert.equal(readFakeAiControl(key,actor,token.replace(epoch,'100000000000000101')),null);
  assert.equal(readFakeAiControl(key,actor,token.replace('000000000001','000000000002')),null);
  assert.ok(token.length<=100);
});
test('cleanup independent of game flag, key or guild; absent schema stops gracefully',async()=>{
  assert.equal(await probeFakeAiCleanup(async()=>({error:null})),'installed');
  assert.equal(await probeFakeAiCleanup(async()=>({error:{code:'PGRST202'}})),'absent');
  assert.equal(await probeFakeAiCleanup(async()=>({error:{code:'57014'}})),'retry');
  assert.equal(await probeFakeAiCleanup(async()=>{throw Error('down')}),'retry');
});

test('closed beta cohort rejects empty/wildcard/malformed IDs',()=>{
  assert.equal(fakeAiCohort(undefined).size,0);
  assert.equal(fakeAiCohort('*').size,0);
  assert.equal(fakeAiCohort('100000000000000001, invalid').size,0);
  assert.deepEqual([...fakeAiCohort('100000000000000001,100000000000000002')],['100000000000000001','100000000000000002']);
});

test('explicit BOT_DM proof rejects absent or foreign context despite cached recipient',()=>{
  const actor='100000000000000001';
  assert.equal(explicitGameBotDm(undefined,null,1,actor,actor),false);
  assert.equal(explicitGameBotDm(2,null,1,actor,actor),false);
  assert.equal(explicitGameBotDm(1,'guild',1,actor,actor),false);
  assert.equal(explicitGameBotDm(1,null,3,actor,actor),false);
  assert.equal(explicitGameBotDm(1,null,1,'100000000000000002',actor),false);
  assert.equal(explicitGameBotDm(1,null,1,actor,actor),true);
});
test('displayed Q1 card never rebinds answer/cancel/report to new Q2 from a status reread',()=>{
  const q2='00000000-0000-4000-8000-000000000002';
  const state={answer_round:q2,cancel_round:q2,report_round:q2};
  const shown=bindDisplayedGameRound(state,{round:id,kind:'question'});
  assert.equal(shown.answer_round,null);
  assert.equal(shown.cancel_round,id);
  assert.equal(shown.report_round,id);
  const actor='100000000000000001',epoch='100000000000000100';
  assert.equal(readFakeAiControl(key,actor,bindFakeAiControl(key,actor,'cancel',epoch,shown.cancel_round!))?.round,id);
  assert.equal(bindDisplayedGameRound(state,{round:id,kind:'result'}).cancel_round,null);
  assert.equal(bindDisplayedGameRound(state,{round:id,kind:'timeout'}).report_round,null);
});

test('Q1 body read must be suppressed after final authorization fails',()=>{
  const body='private synthetic Q1';
  assert.equal(guardedFakeAiText(body,true),body);
  assert.doesNotMatch(guardedFakeAiText(body,false),/private synthetic Q1/);
  const adapter=readFileSync('src/fakeAiGame.ts','utf8');
  assert.match(adapter,/shown\.kind==='question'\?'confirm_question':'confirm_result'/);
  assert.ok(adapter.indexOf('text=guardedFakeAiText(text,allowed)')<adapter.indexOf('await respondCard(interaction,commandCard(FAKE_AI_CARD_PREFIX'));
});

test('opaque report receipt uses existing owner embed renderer without identity, links, or mentions',()=>{
  const parts=buildOpsPayloads({kind:'fake_ai_report',title:'가짜 AI 신고 접수',body:'신고 접수 번호: 123',format:'embed',link:null},'unused');
  assert.equal(parts.length,1);
  assert.equal(parts[0]?.embeds?.length,1);
  assert.deepEqual(parts[0]?.allowedMentions,{parse:[],repliedUser:false});
  const raw=JSON.stringify(parts);
  assert.match(raw,/가짜 AI 신고 접수/);assert.match(raw,/신고 접수 번호: 123/);
  assert.doesNotMatch(raw,/https?:|<@|10000000000000000/);
});

import { gameModeGate, gameTranscriptGate,gameGateInstalled,createGameModeStore } from '../../src/fakeAiModeGate.js';
import { canCaptureOperatorInput,editSnowflakeBounds } from '../../src/opsDmLog.js';
test('durable mode lookup covers private actors, not guild/group; healthy never-player passes',async()=>{
  const actor='100000000000000001',other='100000000000000002';
  let calls=0;
  const read=async(id:string)=>{calls++;return id===actor?'active' as const:'inactive' as const;};
  assert.equal(await gameModeGate({userId:actor,botDm:true},read),'block');
  assert.equal(await gameModeGate({userId:actor,botDm:false,uncertainDm:true},read),'block');
  assert.equal(await gameModeGate({userId:actor,botDm:false},read),'pass');
  assert.equal(await gameModeGate({userId:other,botDm:true},read),'pass');
  assert.equal(calls,3);
  assert.equal(await gameModeGate({userId:'bad',botDm:true},read),'unavailable');
  assert.equal(calls,3);
  assert.equal(await gameModeGate({userId:actor,botDm:true},async()=> 'inactive'),'pass');
  for(const who of [actor,other]) {
    for(const state of ['absent','unknown'] as const)assert.equal(await gameModeGate({userId:who,botDm:true},async()=>state),'unavailable');
    assert.equal(await gameModeGate({userId:who,botDm:true},async()=>{throw Error('network')}),'unavailable');
  }
  assert.equal(await gameGateInstalled(actor,async()=> 'absent'),false);
  assert.equal(await gameGateInstalled(actor,async()=> 'inactive'),true);
});
test('operator transcript checks game history including edits after Off and key/flag loss',async()=>{
  const actor='100000000000000001',msg='100000000000000010';
  assert.equal(await gameTranscriptGate(actor,msg,async()=> 'active'),'block');
  assert.equal(await gameTranscriptGate(actor,msg,async()=> 'unknown'),'unavailable');
  assert.equal(await gameTranscriptGate(actor,msg,async()=> 'absent'),'unavailable');
  assert.equal(await gameTranscriptGate(actor,msg,async()=> 'inactive'),'pass');
  const age=Date.UTC(2026,11,27), bounds=editSnowflakeBounds(age);
  assert.equal(bounds.length,2);assert.equal(BigInt(bounds[1]!)-BigInt(bounds[0]!),4194303n);
  assert.equal(await canCaptureOperatorInput({id:msg,editedTimestamp:age},actor,async(_a,event)=>event===bounds[0]?'active':'inactive'),false);
  assert.equal(await canCaptureOperatorInput({id:msg,editedTimestamp:age},actor,async()=> 'inactive'),true);
  assert.equal(await canCaptureOperatorInput({id:msg,editedTimestamp:0},actor,async()=> 'inactive'),false);
});
test('mode gate before all independent ingress routes, not just game panel',()=>{
  const message=readFileSync('src/muelMessageEvents.ts','utf8'),gateway=readFileSync('src/muelInteractionEvents.ts','utf8'),http=readFileSync('src/discordInteractions.ts','utf8'),ops=readFileSync('src/opsDmLog.ts','utf8');
  assert.ok(message.indexOf('const game = await gameModeGate')<message.indexOf('void archiveMessageCreate(message)'));
  assert.ok(message.indexOf('const game = await gameModeGate')<message.indexOf('mentionPathHandled = await shouldMuelRespond'));
  assert.ok(gateway.indexOf('const gate = await gameModeGate')<gateway.indexOf('if (await handleMailboxGatewayInteraction(interaction)) return;'));
  assert.ok(http.indexOf('const gate=await gameModeGate')<http.indexOf('commandName === MAILBOX_COMMAND'));
  assert.ok(ops.indexOf('await canCaptureOperatorInput(message,ids.operatorId,gameStore)')<ops.indexOf("const entry = toDmLogEntry(message, ids, 'backfill', channel)"));
  assert.match(ops,/await canCaptureOperatorInput\(full,operatorId,gameStore\)/);
  assert.match(ops,/await gameTranscriptGate\(operatorId,message.id,gameStore\)/);
});

test('open beta is explicit and never used as privacy bypass; former disabled participant still gated by history',async()=>{
  const actor='100000000000000001',other='100000000000000002';
  assert.equal(fakeAiOpenBeta('true'),true);assert.equal(fakeAiOpenBeta('TRUE'),false);assert.equal(fakeAiOpenBeta('false'),false);
  assert.equal(fakeAiEligibleActor(actor,false,actor),true);assert.equal(fakeAiEligibleActor(other,false,actor),false);
  assert.equal(fakeAiEligibleActor(other,true,''),true);assert.equal(fakeAiEligibleActor('invalid',true,''),false);
  const old=process.env.FAKE_AI_ENABLED,oldOpen=process.env.FAKE_AI_OPEN_BETA,oldIds=process.env.FAKE_AI_TEST_USER_IDS;
  try{
    process.env.FAKE_AI_ENABLED='false';process.env.FAKE_AI_OPEN_BETA='false';delete process.env.FAKE_AI_TEST_USER_IDS;
    assert.equal(await gameModeGate({userId:actor,botDm:true},async()=> 'active'),'block');
    assert.equal(await gameModeGate({userId:actor,botDm:true},async()=> 'unknown'),'unavailable');
    assert.equal(await gameModeGate({userId:actor,botDm:true},async()=> 'inactive'),'pass');
    assert.equal(await gameModeGate({userId:other,botDm:true},async()=> 'inactive'),'pass');
  }finally{
    for(const [name,value] of [['FAKE_AI_ENABLED',old],['FAKE_AI_OPEN_BETA',oldOpen],['FAKE_AI_TEST_USER_IDS',oldIds]] as const){
      if(value===undefined)delete process.env[name];else process.env[name]=value;
    }
  }
});
test('delayed ordinary interaction replay is classified by authenticated event snowflake, not just current mode',async()=>{
  const actor='100000000000000001',event='100000000000000123';let seen:string|undefined;
  const lookup=async(_actor:string,eventId?:string)=>{seen=eventId;return eventId===event?'active' as const:'inactive' as const;};
  assert.equal(await gameModeGate({userId:actor,botDm:true},lookup,event),'block');
  assert.equal(seen,event);
  const gateway=readFileSync('src/muelInteractionEvents.ts','utf8'),http=readFileSync('src/discordInteractions.ts','utf8');
  assert.match(gateway,/gameModeGate\(scope,[^\n]+,interaction\.id\)/);
  assert.match(http,/signer === 'muel' \|\| signer === 'ambiguous'/);
  assert.match(http,/gameModeGate\(scope,gameStore,typeof interaction\.id==='string'\?interaction\.id:'invalid'/);
});

test('key accepts canonical 32-byte hex and Render standard base64, not malformed or alias input',()=>{
  const bytes=Buffer.alloc(32,3), base64=bytes.toString('base64');
  assert.deepEqual(fakeAiKey(bytes.toString('hex')),bytes);
  assert.deepEqual(fakeAiKey(base64),bytes);
  for(const value of ['', ' '+base64,base64+'\n',base64.slice(0,-1),base64.slice(0,-2)+'B=',Buffer.alloc(31).toString('base64'),Buffer.alloc(33).toString('base64'),'x'.repeat(64)])assert.equal(fakeAiKey(value),null,value);
});
test('fresh live membership is still mandatory in public beta; no cache, pending/bot/mismatch/failed lookup denied',async()=>{
  const {verifyFakeAiMember}=await import('../../src/fakeAiGame.js');
  const actor='100000000000000001',guild='100000000000000002';
  let calls=0;
  const mock=(patch:Record<string,unknown>={},guildId=guild,fail=false)=>({guilds:{fetch:async(id:string)=>{
    calls++;assert.equal(id,guild);
    if(fail)throw Error('unavailable');
    return {id:guildId,members:{fetch:async(o:unknown)=>{
      assert.deepEqual(o,{user:actor,force:true});
      return {id:actor,user:{bot:false},guild:{id:guild},pending:false,...patch};
    }}};
  }}}) as any;
  assert.equal(await verifyFakeAiMember(mock(),actor,guild,()=>false),false);assert.equal(calls,0);
  assert.equal(await verifyFakeAiMember(mock(),actor,guild,()=>true),true);
  assert.equal(await verifyFakeAiMember(mock({pending:true}),actor,guild,()=>true),false);
  assert.equal(await verifyFakeAiMember(mock({user:{bot:true}}),actor,guild,()=>true),false);
  assert.equal(await verifyFakeAiMember(mock({id:'100000000000000003'}),actor,guild,()=>true),false);
  assert.equal(await verifyFakeAiMember(mock({guild:{id:'other'}}),actor,guild,()=>true),false);
  assert.equal(await verifyFakeAiMember(mock({},'other'),actor,guild,()=>true),false);
  assert.equal(await verifyFakeAiMember(mock({},guild,true),actor,guild,()=>true),false);
  const source=readFileSync('src/fakeAiGame.ts','utf8');
  assert.match(source,/enabled\(\) && !fakeAiOpenBeta\(\) && process\.env\.FAKE_AI_GROQ_ENABLED/);
});
test('server clock timer renders validated relative deadline plus refresh, never guesses or automatically sends',()=>{
  const valid={code:'timing',state:'waiting',role:'asker',deadline_unix:1798715400,remaining_seconds:240};
  assert.match(formatFakeAiTiming(valid)!,/매칭 대기/);
  assert.match(formatFakeAiTiming(valid)!,/<t:1798715400:R>/);
  assert.match(formatFakeAiTiming(valid)!,/조회 시 약 240초/);
  assert.match(formatFakeAiTiming({...valid,state:'claimed',role:'worker',remaining_seconds:1})!,/답변 제한시간/);
  assert.match(formatFakeAiTiming({...valid,state:'claimed',role:'asker'})!,/상대 답변 대기/);
  for(const v of [null,{}, {...valid,code:'unavailable'}, {...valid,state:'waiting',role:'worker'},
    {...valid,remaining_seconds:0},{...valid,remaining_seconds:241},{...valid,deadline_unix:'<@123>'}, {...valid,deadline_unix:1.5}])assert.equal(formatFakeAiTiming(v),null);
  const src=readFileSync('src/fakeAiGame.ts','utf8');
  assert.match(src,/withDeadline\(Promise\.resolve\(getSupabaseClient\(\)\.rpc\('fake_ai_round_timing'/);assert.match(src,/결과·새로고침/);
  assert.match(src,/shown\.kind==='queued'\|\|shown\.kind==='question'/);
  assert.doesNotMatch(src,/\.send\(|setInterval\(/);
  assert.match(src,/Promise\.all\(\[installed\(\),withDeadline\(verifyFakeAiMember/);
});

test('mode RPC reads only exact actor/event metadata and aborts, malformed/absent states are not inactivity',async()=>{
  const actor='100000000000000001',event='100000000000000010';
  let calls=0;
  const adapter=(data:unknown,error:unknown=null)=>createGameModeStore({rpc(name:string,params:unknown){
    calls++;assert.equal(name,'fake_ai_mode_active');assert.deepEqual(params,{p_actor:actor,p_event:event});
    return {abortSignal(signal:AbortSignal){assert.ok(signal instanceof AbortSignal);return Promise.resolve({data,error});}};
  }} as any);
  assert.equal(await adapter(false)(actor,event),'inactive');
  assert.equal(await adapter(true)(actor,event),'active');
  assert.equal(await adapter('false')(actor,event),'unknown');
  assert.equal(await adapter(null,{code:'PGRST202'})(actor,event),'absent');
  assert.equal(await adapter(null,{code:'57014'})(actor,event),'unknown');
  assert.equal(await adapter(false)('bad',event),'unknown');assert.equal(calls,5);
});
test('actual command embed serializes the isolated server deadline field and disables mentions',async()=>{
  const {commandCard,commandCardJson}=await import('../../src/commandReply.js');
  const value=formatFakeAiTiming({code:'timing',state:'claimed',role:'worker',deadline_unix:1798715400,remaining_seconds:239})!;
  const payload=commandCardJson(commandCard('가짜AI · 비공개 놀이','질문 내용은 별도 필드가 아님',{fields:[{name:'서버 확인 마감',value}],footer:'가짜AI · private-game/v1'}));
  assert.equal(payload.embeds[0]?.fields?.[0]?.name,'서버 확인 마감');
  assert.match(payload.embeds[0]?.fields?.[0]?.value??'',/<t:1798715400:R>/);
  assert.deepEqual(payload.allowed_mentions,{parse:[]});
});

test('every inactive-consent card can carry complete notice once, including stale screen text',async()=>{
  const {withFakeAiConsentNotice}=await import('../../src/fakeAiGame.js');
  const {commandCard}=await import('../../src/commandReply.js');
  const neutral='이전 화면에서 현재 상태를 확인해 줘.';
  const full=withFakeAiConsentNotice(neutral);
  assert.ok(full.startsWith(neutral));
  assert.match(full,/실제 사람이 질문과 답을 읽는/);
  assert.match(full,/권한 있는 DB 관리자/);
  assert.match(full,/15분 열람 가능/);
  assert.equal(withFakeAiConsentNotice(full),full);
  assert.equal(commandCard('가짜AI · 비공개 놀이',full).embeds[0]?.toJSON().description,full);
  const src=readFileSync('src/fakeAiGame.ts','utf8');
  assert.match(src,/if\(allow&&state\?\.epoch&&!state\.opted_in&&fakeAiKey\(\)\)text=withFakeAiConsentNotice\(text\)/);
});

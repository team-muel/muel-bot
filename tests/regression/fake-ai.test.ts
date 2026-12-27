import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildOpsPayloads } from '../../src/opsOutboxRendering.js';
import { encryptFakeAi,decryptFakeAi,validateFakeAiText,isFakeAiCard,requestFakeAiGroq,bindFakeAiControl,readFakeAiControl,probeFakeAiCleanup,fakeAiCohort,explicitGameBotDm,bindDisplayedGameRound,guardedFakeAiText } from '../../src/fakeAiSecurity.js';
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

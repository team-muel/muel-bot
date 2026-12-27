import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BATCH_MODEL, syntheticPromptForFixture, type BatchIdentity } from '../../src/geminiBatch.js';
import { createGeminiBatchRestFixtureProvider, createGeminiBatchRestProvider, syntheticBatchFingerprint } from '../../src/geminiBatchRest.js';

const displayName='muel-synthetic-11111111-1111-4111-8111-111111111111';
const name='batches/fixture';
const expected:BatchIdentity={displayName,keys:['arithmetic','alphabet']};
const input={model:BATCH_MODEL,displayName,items:expected.keys.map(key=>({key,prompt:syntheticPromptForFixture(key)!}))};
const signal=()=>new AbortController().signal;
const op=(state='BATCH_STATE_PENDING',extra:Record<string,unknown>={})=>({name,metadata:{name,displayName,model:'models/'+BATCH_MODEL,inputConfig:{requests:{requests:expected.keys.map(key=>({metadata:{key,fingerprint:syntheticBatchFingerprint(displayName,key)}}))}},state},...extra});
const json=(v:unknown)=>Response.json(v);
const harness=(responses:Array<Response|Error>,allow=true)=>{
  const calls:Array<{url:string;init:RequestInit|undefined}>=[];
  const fetcher:typeof fetch=async (url,init)=>{calls.push({url:String(url),init});const response=responses.shift();if(response instanceof Error)throw response;if(!response)throw new Error('unexpected request');return response;};
  return {calls,provider:createGeminiBatchRestFixtureProvider({fetch:fetcher,authorize:async()=>allow}),fetcher};
};

test('live REST provider stays hard off even when consumer supplies true flags',async()=>{
  const h=harness([]);
  const live=createGeminiBatchRestProvider({enabled:true,isolatedSyntheticProject:true,apiKey:'dummy',fetch:h.fetcher,authorize:async()=>true});
  await assert.rejects(live.submit(input,signal()),/disabled by privacy\/activation gate/);
  assert.equal(h.calls.length,0);
});
test('fixture transport requires scope, no raw prompts or alternate model',async()=>{
  const denied=harness([],false);
  await assert.rejects(denied.provider.submit(input,signal()),/not authorized/);
  assert.equal(denied.calls.length,0);
  const h=harness([]);
  await assert.rejects(h.provider.submit({...input,items:[{key:'arithmetic',prompt:'private'}]},signal()),/invalid or incomplete/);
  await assert.rejects(h.provider.submit({...input,model:'gemini-other'} as never,signal()),/invalid or incomplete/);
  await assert.rejects(createGeminiBatchRestFixtureProvider({fetch:globalThis.fetch,authorize:async()=>true}).submit(input,signal()),/Mock transport required/);
  assert.equal(h.calls.length,0);
});
test('wire create sends exact fixed model and keyed synthetic inline requests once',async()=>{
  const h=harness([json(op())]);const result=await h.provider.submit(input,signal());
  assert.equal(result.name,name);assert.deepEqual(result.keys,expected.keys);
  const c=h.calls[0]!;
  assert.equal(c.url,'https://generativelanguage.googleapis.com/v1beta/models/'+BATCH_MODEL+':batchGenerateContent');
  assert.equal(c.init?.method,'POST');assert.equal(c.init?.redirect,'error');
  assert.deepEqual(new Headers(c.init?.headers).get('x-goog-api-key'),'synthetic-fixture-only');
  assert.deepEqual(JSON.parse(String(c.init?.body)),{batch:{model:'models/'+BATCH_MODEL,displayName,inputConfig:{requests:{requests:input.items.map(item=>({metadata:{key:item.key,fingerprint:syntheticBatchFingerprint(displayName,item.key)},request:{contents:[{role:'user',parts:[{text:item.prompt}]}],generationConfig:{candidateCount:1,maxOutputTokens:32,thinkingConfig:{thinkingLevel:'MINIMAL'}}}}))}}}});
  assert.equal(h.calls.length,1);
});
test('wire create never retries HTTP or network failure and never echoes response body',async()=>{
  for(const error of [new Response('private-provider-body',{status:429}),new Error('credential-containing-error')]){
    const h=harness([error]);
    await assert.rejects(h.provider.submit(input,signal()),err=>err instanceof Error && !/private-provider-body|credential-containing-error/.test(err.message));
    assert.equal(h.calls.length,1);
  }
  const h=harness([json({name})]);await assert.rejects(h.provider.submit(input,signal()),/invalid or incomplete/);assert.equal(h.calls.length,1);
});
test('reconciliation exhausts all pages and never accepts partial or wrong model evidence',async()=>{
  const other={...op(),metadata:{...op().metadata,displayName:'not-this-job'}};
  const h=harness([json({operations:[other],nextPageToken:'p2'}),json({operations:[op()]})]);
  assert.equal((await h.provider.reconcile(displayName,signal())).length,1);
  assert.equal(h.calls.length,2);assert.equal(new URL(h.calls[1]!.url).searchParams.get('pageToken'),'p2');
  assert.equal(new URL(h.calls[0]!.url).searchParams.has('filter'),false);
  const looping=harness([json({operations:[op()],nextPageToken:'x'}),json({operations:[],nextPageToken:'x'})]);
  await assert.rejects(looping.provider.reconcile(displayName,signal()),/invalid or incomplete/);
  const wrong=harness([json({operations:[{...op(),metadata:{...op().metadata,model:'models/wrong'}}]})]);
  await assert.rejects(wrong.provider.reconcile(displayName,signal()),/invalid or incomplete/);
});
test('poll checks name, model, expected keys, done status and keyed partial result',async()=>{
  const payload=op('JOB_STATE_SUCCEEDED',{done:true,response:{output:{inlinedResponses:{inlinedResponses:[
    {metadata:{key:'arithmetic',fingerprint:syntheticBatchFingerprint(displayName,'arithmetic')},response:{modelVersion:BATCH_MODEL,candidates:[{finishReason:'STOP',content:{parts:[{text:'4'}]}}]}},
    {metadata:{key:'alphabet',fingerprint:syntheticBatchFingerprint(displayName,'alphabet')},error:{message:'private error'}},
  ]}}}});
  const h=harness([json(payload)]);
  assert.deepEqual(await h.provider.poll(name,expected,signal()),{phase:'success',items:[{key:'arithmetic',text:'4'},{key:'alphabet',failed:true}]});
  assert.equal(h.calls[0]!.url,'https://generativelanguage.googleapis.com/v1beta/'+name);
  const bad=harness([json({...payload,done:false})]);await assert.rejects(bad.provider.poll(name,expected,signal()),/invalid or incomplete/);
  const wrong=harness([json(payload)]);await assert.rejects(wrong.provider.poll(name,{...expected,keys:['arithmetic']},signal()),/invalid or incomplete/);
});
test('unknown result metadata is redacted and must be rejected by worker',async()=>{
  const h=harness([json(op('BATCH_STATE_SUCCEEDED',{done:true,response:{inlinedResponses:{inlinedResponses:[{metadata:{key:'private-sentinel'},error:{message:'private'}}]}}}))]);
  assert.deepEqual(await h.provider.poll(name,expected,signal()),{phase:'success',items:[{key:'__unexpected__',failed:true}]});
});
test('cancel requires exact verified pending operation and uses POST without retry',async()=>{
  const h=harness([json(op()),json({})]);await h.provider.cancel(name,expected,signal());
  assert.deepEqual(h.calls.map(c=>[new URL(c.url).pathname,c.init?.method]),[['/v1beta/'+name,'GET'],['/v1beta/'+name+':cancel','POST']]);
  const wrong=harness([json(op('BATCH_STATE_CANCELLED',{done:true}))]);
  await assert.rejects(wrong.provider.cancel(name,expected,signal()),/invalid or incomplete/);assert.equal(wrong.calls.length,1);
});
test('oversized wire metadata fails closed without parsing or retry',async()=>{
  const h=harness([new Response('x'.repeat(256*1024+1))]);
  await assert.rejects(h.provider.submit(input,signal()),/invalid or incomplete/);
  assert.equal(h.calls.length,1);
});

test('reconciliation rejects keyed metadata with altered job/fixture fingerprint',async()=>{
  const item=op();item.metadata.inputConfig.requests.requests[0]!.metadata.fingerprint='0'.repeat(64);
  const h=harness([json({operations:[item]})]);
  await assert.rejects(h.provider.reconcile(displayName,signal()),/invalid or incomplete/);
  assert.equal(h.calls.length,1);
});

test('result with wrong fingerprint does not expose or grade text',async()=>{
  const h=harness([json(op('BATCH_STATE_SUCCEEDED',{done:true,response:{inlinedResponses:{inlinedResponses:[{metadata:{key:'arithmetic',fingerprint:'bad'},response:{modelVersion:BATCH_MODEL,candidates:[{finishReason:'STOP',content:{parts:[{text:'4'}]}}]}}]}}}))]);
  assert.deepEqual(await h.provider.poll(name,expected,signal()),{phase:'success',items:[{key:'arithmetic',failed:true}]});
});

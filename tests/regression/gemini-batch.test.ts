import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BATCH_MODEL, processGeminiBatchJob, reserveSyntheticBatch, type BatchProvider, type BatchState, type BatchStore, type BatchType } from '../../src/geminiBatch.js';

const ID = '11111111-1111-4111-8111-111111111111';
const makeFixture = () => {
  let row: BatchState | null = null;
  let clock = 1_800_000_000_000;
  let allowed = true;
  let posts = 0, lists = 0, cancels = 0, polls = 0;
  const scheduled = new Map<string, { type: BatchType; at: string }>();
  const store: BatchStore = {
    reserve: async input => { row ??= structuredClone(input); return structuredClone(row); },
    read: async () => structuredClone(row),
    cas: async (prev,next) => { if (row?.revision !== prev.revision) return false; row = structuredClone(next); return true; },
    enqueue: async (type,_id,_revision,key,at) => { scheduled.set(type+key,{type,at}); },
  };
  const match = { name: 'batches/fixture', displayName: 'muel-synthetic-'+ID, model: 'models/'+BATCH_MODEL, keys: ['arithmetic','alphabet'] };
  const provider: BatchProvider = {
    submit: async input => { posts++; assert.equal(input.model,BATCH_MODEL); assert.equal(input.displayName,match.displayName); assert.deepEqual(input.items.map(x=>x.key),match.keys); return match; },
    reconcile: async () => { lists++; return [match]; },
    poll: async () => { polls++; return { phase:'success', items:[{key:'arithmetic',text:'4'},{key:'alphabet',failed:true}] }; },
    cancel: async () => { cancels++; },
  };
  const deps = { enabled:true, provider, store, authorize:async () => allowed, now:()=>clock };
  const run = (type:BatchType) => processGeminiBatchJob(deps,type,{batchId:ID,revision:row?.revision ?? 0});
  return { deps, provider, store, scheduled, run, match, counts:()=>({posts,lists,polls,cancels}), current:()=>row!, advance:(ms:number)=>{clock+=ms;}, deny:()=>{allowed=false;} };
};
test('Batch synthetic reserve/submit/poll/apply is durable and replay-safe', async () => {
  const f=makeFixture();
  await Promise.all([reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']),reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet'])]);
  assert.equal(f.scheduled.size,1);
  await Promise.all([f.run('gemini_batch_submit'),f.run('gemini_batch_submit')]);
  assert.equal(f.counts().posts,1);
  assert.equal(f.current().providerName,'batches/fixture');
  assert.equal(f.current().phase,'submitted');
  await f.run('gemini_batch_poll');
  assert.equal(f.current().phase,'ready');
  await Promise.all([f.run('gemini_batch_apply'),f.run('gemini_batch_apply')]);
  assert.equal(f.current().phase,'applied');
  assert.deepEqual(f.current().outcomes,[{key:'arithmetic',status:'success',passed:true},{key:'alphabet',status:'failed',reason:'provider_error'}]);
  await f.run('gemini_batch_submit');
  assert.equal(f.counts().posts,1);
});
test('ambiguous submit never blindly retries; exact reconciliation recovers job', async () => {
  const f=makeFixture(); let submits=0;
  f.provider.submit=async()=>{submits++; throw Error('connection lost');};
  f.provider.reconcile=async()=>[];
  await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);
  await f.run('gemini_batch_submit');
  await f.run('gemini_batch_submit');
  await f.run('gemini_batch_poll');
  assert.equal(f.current().phase,'submitting');
  assert.equal(submits,1);
  f.provider.reconcile=async()=>[f.match];
  await f.run('gemini_batch_poll');
  assert.equal(f.current().phase,'submitted');
  assert.equal(f.current().providerName,f.match.name);
  assert.equal(submits,1);
});
test('duplicate or mismatched provider results quarantine without POST retry', async () => {
  const f=makeFixture(); f.provider.submit=async()=>{throw Error('ambiguous');};
  f.provider.reconcile=async()=>[f.match,{...f.match,name:'batches/another'}];
  await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);
  await f.run('gemini_batch_submit'); await f.run('gemini_batch_poll');
  assert.equal(f.current().phase,'quarantined');
  assert.equal(f.current().reason,'ambiguous_match');
});
test('provider failure, missing and duplicate item evidence remain distinct', async () => {
  const f=makeFixture();
  f.provider.poll=async()=>({phase:'success',items:[{key:'arithmetic',text:'4'},{key:'arithmetic',text:'4'}]});
  await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);
  await f.run('gemini_batch_submit'); await f.run('gemini_batch_poll'); await f.run('gemini_batch_apply');
  assert.deepEqual(f.current().outcomes,[{key:'arithmetic',status:'failed',reason:'invalid_result'},{key:'alphabet',status:'failed',reason:'missing_result'}]);
});
test('bounded poll backoff and cancellation request never repeat provider submission', async () => {
  const f=makeFixture();
  f.provider.poll=async()=>({phase:'pending'});
  await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);
  await f.run('gemini_batch_submit'); await f.run('gemini_batch_poll');
  const followup=[...f.scheduled.values()].filter(x=>x.type==='gemini_batch_poll').map(x=>x.at);
  assert.ok(followup[1]! > followup[0]!);
  f.advance(24*60*60_000);
  await f.run('gemini_batch_poll'); await f.run('gemini_batch_poll');
  assert.equal(f.current().phase,'cancel_requested');
  assert.equal(f.counts().cancels,1); assert.equal(f.counts().posts,1);
});
test('unresolved submit expires to quarantine; no blind creation or cancellation', async () => {
  const f=makeFixture();let posts=0;
  f.provider.submit=async()=>{posts++;throw Error('unknown');};
  await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']); await f.run('gemini_batch_submit');
  f.advance(24*60*60_000); await f.run('gemini_batch_poll');
  assert.equal(f.current().phase,'quarantined');assert.equal(posts,1);assert.equal(f.counts().cancels,0);
});
test('scope denial blocks apply and arbitrary/private queue input', async () => {
  const f=makeFixture();
  await assert.rejects(reserveSyntheticBatch(f.deps,ID,['DM/private']),/Invalid synthetic/);
  await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);
  await assert.rejects(processGeminiBatchJob(f.deps,'gemini_batch_submit',{batchId:ID,revision:0,prompt:'private'}),/Invalid batch job payload/);
  await f.run('gemini_batch_submit');await f.run('gemini_batch_poll');f.deny();await f.run('gemini_batch_apply');
  assert.equal(f.current().phase,'quarantined');
  assert.equal(f.counts().posts,1);
});

test('provider acceptance plus failed receipt write only reconciles, never creates twice', async () => {
  const f=makeFixture();
  const cas=f.store.cas; let failed=false;
  f.store.cas=async (prev,next)=>{ if(next.phase==='submitted' && !failed){failed=true;throw Error('ledger temporarily unavailable');}return cas(prev,next);};
  await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);
  await f.run('gemini_batch_submit');
  assert.equal(f.current().phase,'submitting');assert.equal(f.counts().posts,1);
  await f.run('gemini_batch_submit');await f.run('gemini_batch_poll');
  assert.equal(f.current().phase,'submitted');assert.equal(f.counts().posts,1);
});
test('terminal failed provider job reports per-item failure, never applies', async () => {
  const f=makeFixture();f.provider.poll=async()=>({phase:'failed'});
  await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);await f.run('gemini_batch_submit');await f.run('gemini_batch_poll');
  await f.run('gemini_batch_apply');assert.equal(f.current().phase,'failed');
  assert.deepEqual(f.current().outcomes,[{key:'arithmetic',status:'failed',reason:'provider_error'},{key:'alphabet',status:'failed',reason:'provider_error'}]);
});
test('production ledger CAS delegates atomic transition with expected revision', async () => {
  const { createGeminiBatchStore }=await import('../../src/geminiBatchStore.js');
  const calls:unknown[]=[];
  const db={rpc:async (name:string,args:unknown)=>{calls.push([name,args]);return {data:false,error:null};}} as never;
  const prev:BatchState={id:ID,revision:5,phase:'reserved',model:BATCH_MODEL,fixtures:['arithmetic'],deadline:1_800_000_000_000,tries:0};
  const next:BatchState={...prev,revision:6,phase:'submitting'};
  assert.equal(await createGeminiBatchStore(db).cas(prev,next),false);
  assert.deepEqual(calls,[['muel_batch_transition',{p_id:ID,p_revision:5,p_state:next}]]);
});
test('unexpected extra provider key quarantines instead of applying known subset', async () => {
  const f=makeFixture();f.provider.poll=async()=>({phase:'success',items:[{key:'arithmetic',text:'4'},{key:'unexpected',text:'untrusted'}]});
  await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);await f.run('gemini_batch_submit');await f.run('gemini_batch_poll');
  assert.equal(f.current().phase,'quarantined');assert.equal(f.current().reason,'unexpected_result_key');
  assert.deepEqual(f.current().outcomes,[]);
});
test('corrupt stored state extra fields fail closed before provider use', async () => {
  const f=makeFixture();await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);
  const read=f.store.read;f.store.read=async id=>({...await read(id),raw:'private'}) as BatchState;
  await assert.rejects(f.run('gemini_batch_submit'),/Invalid stored synthetic batch scope/);
  assert.equal(f.counts().posts,0);
});
test('dead followup is explicit recovery blocker, never revived', async () => {
  const { createGeminiBatchStore }=await import('../../src/geminiBatchStore.js');
  const calls:unknown[]=[];
  const db={rpc:async (name:string,args:unknown)=>{calls.push([name,args]);return {data:'dead',error:null};}} as never;
  await assert.rejects(createGeminiBatchStore(db).enqueue('gemini_batch_poll',ID,1,ID+':1',new Date(0).toISOString()),/requires recovery/);
  assert.deepEqual(calls,[['muel_batch_schedule',{p_id:ID,p_revision:1}]]);
});

test('preclaimed reserved state cannot create a second provider job', async () => {
  const f=makeFixture();await reserveSyntheticBatch(f.deps,ID,['arithmetic','alphabet']);
  const read=f.store.read;f.store.read=async id=>({...await read(id),providerName:'batches/old'}) as BatchState;
  await assert.rejects(f.run('gemini_batch_submit'),/Invalid stored synthetic batch scope/);
  assert.equal(f.counts().posts,0);
});

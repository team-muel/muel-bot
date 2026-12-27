import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PUBLIC_FLEX_MODEL, publicContentHash, isEligiblePublicSource, createDormantPublicFlexScheduler, type PublicSourceProof, type FlexPolicy } from '../../src/publicYoutubeFlex.js';
const NOW = Date.parse('2026-12-27T00:00:00Z');
const channel = 'UC'+'a'.repeat(22);
const policy: FlexPolicy = {enabled:true,approvedChannels:[channel],dailyJobs:2,dailyTokens:20_000,timeoutMs:50};
const fixture = (suffix='a'): PublicSourceProof => {
  const postId='Ug'+suffix.repeat(12), content='공식 공지: 2026-12-20 18:00에 공개 일정이 있습니다.';
  const hash=publicContentHash(content);
  return {channelId:channel,postId,url:`https://www.youtube.com/post/${postId}`,content,contentSha256:hash,approvedReviewSha256:hash,provenance:'verified-official-public-channel-post',deliveryStatus:'delivered',deliveryProof:'verified-public-delivery',deliveredAt:NOW-2*86400000,nonpersonalReview:'approved'};
};
const ok = {model:PUBLIC_FLEX_MODEL,serviceTier:'flex',summary:'2026-12-20 18:00 공개 일정 공지.'};
test('public reviewed source proof must be exact, bound to content, old delivered, allowlisted and nonpersonal',()=>{
  assert.equal(isEligiblePublicSource(fixture(),policy,NOW),true);
  for(const override of [
    {channelId:'UC'+'b'.repeat(22)}, {url:'https://www.youtube.com/post/Ugother'}, {content:'changed'},
    {approvedReviewSha256:'0'.repeat(64)}, {deliveryStatus:'pending'}, {deliveryProof:'unknown'}, {deliveredAt:NOW},
    {provenance:'private-subscription'}, {nonpersonalReview:'unknown'}, {userId:'private'}, {guildId:'private'},
    {comment:'private'}, {recipient:'private'}, {source:'dm'}, {content:'a@b.com',contentSha256:publicContentHash('a@b.com'),approvedReviewSha256:publicContentHash('a@b.com')},
  ]) assert.equal(isEligiblePublicSource({...fixture(),...override},policy,NOW),false,JSON.stringify(Object.keys(override)));
  assert.equal(isEligiblePublicSource(fixture(),{...policy,approvedChannels:[]},NOW),false);
});
test('no adapter or opt-in, invalid bounds and unverified source make no call; exact request and caps',async()=>{
  let calls=0;
  const adapter=async (req:any)=>{ calls++; assert.equal(req.model,PUBLIC_FLEX_MODEL); assert.equal(req.serviceTier,'flex');
    assert.equal(req.maxOutputTokens,512); assert.ok(req.signal instanceof AbortSignal);
    assert.deepEqual(Object.keys(req).sort(),['maxOutputTokens','model','prompt','serviceTier','signal']); return ok; };
  assert.equal((await createDormantPublicFlexScheduler(policy).run(fixture())).status,'disabled');
  assert.equal((await createDormantPublicFlexScheduler({...policy,enabled:false},adapter,()=>NOW,()=>true).run(fixture())).status,'disabled');
  assert.equal((await createDormantPublicFlexScheduler({...policy,dailyJobs:0},adapter,()=>NOW,()=>true).run(fixture())).status,'disabled');
  assert.equal((await createDormantPublicFlexScheduler({...policy,dailyTokens:1},adapter,()=>NOW,()=>true).run(fixture())).status,'budget');
  const scheduler=createDormantPublicFlexScheduler(policy,adapter,()=>NOW,()=>true);
  assert.equal((await scheduler.run({...fixture(),userId:'x'})).status,'unverified-source');
  assert.equal(calls,0);
  assert.equal((await scheduler.run(fixture())).status,'review-required');
  assert.equal((await scheduler.run(fixture())).status,'duplicate');
  assert.equal((await scheduler.run(fixture('b'))).status,'review-required');
  assert.equal((await scheduler.run(fixture('c'))).status,'budget');
  assert.equal(calls,2);
});
test('unsupported tier, model, schema or omitted literals is invalid, never standard fallback/retry',async()=>{
  for(const response of [{...ok,serviceTier:'standard'},{...ok,model:'wrong'},{...ok,summary:'날짜 생략'},{...ok,extra:'unknown'}]){
    let calls=0;
    const scheduler=createDormantPublicFlexScheduler(policy,async()=>{calls++;return response;},()=>NOW,()=>true);
    assert.equal((await scheduler.run(fixture())).status,'invalid-result');
    assert.equal((await scheduler.run(fixture())).status,'duplicate');
    assert.equal(calls,1);
  }
});
test('timeout aborts, never retries, and holds lock until even an abort-ignoring adapter settles',async()=>{
  let calls=0, signal:AbortSignal|undefined, finish:((v:typeof ok)=>void)|undefined;
  const scheduler=createDormantPublicFlexScheduler({...policy,timeoutMs:5},req=>{calls++;signal=req.signal;return new Promise(resolve=>{finish=resolve;});},()=>NOW,()=>true);
  assert.equal((await scheduler.run(fixture())).status,'ambiguous');
  assert.equal(signal?.aborted,true);
  assert.equal((await scheduler.run(fixture('b'))).status,'busy');
  finish?.(ok);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal((await scheduler.run(fixture())).status,'duplicate');
  assert.equal(calls,1);
});
test('adapter rejection is ambiguous and does not retry or fallback',async()=>{
  let calls=0;
  const scheduler=createDormantPublicFlexScheduler(policy,async()=>{calls++;throw Error('simulated 429');},()=>NOW,()=>true);
  assert.equal((await scheduler.run(fixture())).status,'ambiguous');
  assert.equal((await scheduler.run(fixture())).status,'duplicate');
  assert.equal(calls,1);
});

test('server resolver only reads an opaque reviewed record; absent reader/invalid input/invalid proof fails closed',async()=>{
  const { createReviewedPublicSourceResolver } = await import('../../src/publicYoutubeFlexResolver.js');
  const id='11111111-1111-4111-8111-111111111111';
  let reads=0;
  const fn=createReviewedPublicSourceResolver(policy,async reviewId=>{reads++;assert.equal(reviewId,id);return fixture();},()=>NOW);
  assert.equal(await fn({proof:fixture()}),null);
  assert.equal(await fn('arbitrary-post-url'),null);
  assert.equal(reads,0);
  assert.equal(await createReviewedPublicSourceResolver(policy)(id),null);
  assert.deepEqual(await fn(id),fixture());
  assert.equal(reads,1);
  assert.equal(await createReviewedPublicSourceResolver(policy,async()=>({...fixture(),deliveryProof:'unknown'}),()=>NOW)(id),null);
  assert.equal(await createReviewedPublicSourceResolver(policy,async()=>{throw Error('RPC unavailable');},()=>NOW)(id),null);
});

test('an explicitly renewed review is mandatory and revoked result is not exposed',async()=>{
  let calls=0, approved=true;
  const adapter=async()=>{calls++;approved=false;return ok;};
  assert.equal((await createDormantPublicFlexScheduler(policy,adapter,()=>NOW).run(fixture())).status,'disabled');
  assert.equal(calls,0);
  const denied=createDormantPublicFlexScheduler(policy,adapter,()=>NOW,()=>false);
  assert.equal((await denied.run(fixture())).status,'unverified-source');
  assert.equal(calls,0);
  const scheduler=createDormantPublicFlexScheduler(policy,adapter,()=>NOW,()=>approved);
  assert.deepEqual(await scheduler.run(fixture()),{status:'invalid-result'});
  assert.equal(calls,1);
});

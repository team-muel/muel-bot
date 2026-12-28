import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { deliveryAlertReferenceId, explainDeliveryAlert, operatorDeliveryAlertResponse, DELIVERY_ALERT_NOT_FOUND } from '../../src/youtubeAlertReference.js';

const ID = '123456789012345678';
const intent = { owner: true, channelId: 'dm', referenceChannelId: 'dm', referenceMessageId: ID, text: '이 알림 왜 정지된 거야?' };

test('only an explicit operator same-channel reply with a status question can open the lookup', () => {
  assert.equal(deliveryAlertReferenceId(intent), ID);
  for (const patch of [{ owner: false }, { referenceChannelId: 'other' },
    { referenceMessageId: null }, { referenceMessageId: 'forged' }, { text: '안녕' },
    { text: '상태 '.repeat(100) }]) {
    assert.equal(deliveryAlertReferenceId({ ...intent, ...patch }), null);
  }
});

function store(alerts: any[], status: string | null, fail = '') {
  const calls: any[] = [];
  const client = {
    from(table: string) {
      const call: any = { table, filters: {} };
      calls.push(call);
      const builder = {
        select(columns: string) { call.columns = columns; return builder; },
        eq(column: string, value: unknown) { call.filters[column] = value; return builder; },
        contains(column: string, value: string) { call.filters[column] = value; return builder; },
        not(column: string, op: string, value: unknown) { call.filters[column] = [op, value]; return builder; },
        async limit(n: number) { call.limit = n; return { data: alerts, error: fail === table ? {} : null }; },
        async maybeSingle() { return { data: status === null ? null : { status }, error: fail === table ? {} : null }; },
      };
      return builder;
    },
  };
  return { client, calls };
}
const row = { kind: 'youtube_stale_delivery', dedupe_key: 'youtube-stale:4:ABCde_12345' };

test('reads only delivered outbox receipt metadata and the exact source/item ledger, not the alert or transcript content', async () => {
  const db = store([row], 'pending');
  const result = await explainDeliveryAlert(db.client as any, ID);
  assert.match(result!, /소스 4 · ABCde_12345/);
  assert.match(result!, /중복을 막으려고/);
  assert.match(result!, /AI에 전달하지 않았어/);
  assert.deepEqual(db.calls, [
    { table: 'ops_outbox', columns: 'kind,dedupe_key', limit: 2, filters: {
      kind: 'youtube_stale_delivery', message_ids: JSON.stringify([ID]), delivered_at: ['is', null],
    } },
    { table: 'muel_youtube_deliveries', columns: 'status', filters: { source_id: 4, youtube_id: 'ABCde_12345' } },
  ]);
});
test('unknown, ambiguous or malformed outbox evidence never selects an unrelated ledger', async () => {
  for (const alerts of [[], [row, row], [{ ...row, dedupe_key: 'youtube-stale:4:../../wrong' }]]) {
    const db = store(alerts, 'pending');
    await explainDeliveryAlert(db.client as any, ID);
    assert.equal(db.calls.length, 1);
  }
  const db = store([row], 'PRIVATE_STATUS_FOR_TEST');
  assert.doesNotMatch((await explainDeliveryAlert(db.client as any, ID))!, /PRIVATE_STATUS_FOR_TEST/);
  await assert.rejects(explainDeliveryAlert(store([row], 'pending', 'ops_outbox').client as any, ID), /unavailable/);
});
test('completed ledger is not presented as live UI proof, uncertainty does not imply retry', async () => {
  assert.match((await explainDeliveryAlert(store([row], 'delivered').client as any, ID))!, /실제 화면 표시까지 다시 확인한 건 아니야/);
  assert.match((await explainDeliveryAlert(store([row], 'uncertain').client as any, ID))!, /자동 재발송하지 않아/);
});
test('video payload is constructed before ledger reservation; only a proven refusal releases the claim', () => {
  const source = readFileSync(new URL('../../src/youtubeMonitor.ts', import.meta.url), 'utf8');
  const video = source.slice(source.indexOf('const processVideoRow'), source.indexOf('const processCommunityRow'));
  assert.ok(video.indexOf('const payload = renderDiscordMessage(intent)') < video.indexOf('const claimed = await claimYouTubeDelivery'));
  assert.match(video, /sendOrDefer\(\(\) => destination\.send\(payload\)\)/);
  assert.match(video, /if \(error instanceof DiscordSendDeferredError\) await delivery\.release\(error\);\s+else await delivery\.uncertain\(error\)/);
});

test('eligible alert questions fail locally on missing or mismatched reference and do not open storage', async () => {
  const forbidden = async () => { throw Error('unexpected lookup'); };
  for (const patch of [{ referenceMessageId: null }, { referenceMessageId: 'invalid' },
    { referenceChannelId: 'another-channel' }]) {
    assert.equal(await operatorDeliveryAlertResponse({ ...intent, ...patch }, forbidden), DELIVERY_ALERT_NOT_FOUND);
  }
  for (const text of ['왜?', '오늘 상태 어때?', '알림 설정은 왜 바뀌었어?', '나랑 이야기해줘']) {
    assert.equal(await operatorDeliveryAlertResponse({ ...intent, text }, forbidden), null);
  }
  assert.equal(await operatorDeliveryAlertResponse({ ...intent, owner: false }, forbidden), null);
});
test('eligible unresolved or ambiguous lookup cannot fall through to AI; success returns exact local text', async () => {
  for (const alerts of [[], [row, row]]) {
    const db = store(alerts, 'pending');
    assert.equal(await operatorDeliveryAlertResponse(intent, id => explainDeliveryAlert(db.client as any, id)), DELIVERY_ALERT_NOT_FOUND);
    assert.equal(db.calls.length, 1);
  }
  assert.match((await operatorDeliveryAlertResponse(intent, async () => { throw new Error('offline'); }))!, /확인할 수 없어/);
  assert.equal(await operatorDeliveryAlertResponse(intent, async id => { assert.equal(id, ID); return '정확한 상태'; }), '정확한 상태');
});
test('privacy reply exits before model when exact alert handler gives a deterministic response', () => {
  const source = readFileSync(new URL('../../src/mentionHandler.ts', import.meta.url), 'utf8');
  const limited = source.slice(source.indexOf('const handlePrivacyLimitedMention'), source.indexOf('export const handleMuelMention'));
  assert.match(limited, /await operatorDeliveryAlertResponse\([\s\S]*?if \(explanation !== null\) \{[\s\S]*?return;\s*\}[\s\S]*?generateMuelReply/);
});

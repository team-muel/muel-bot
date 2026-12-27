import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { deliveryAlertReferenceId, explainDeliveryAlert } from '../../src/youtubeAlertReference.js';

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
test('video payload is constructed before ledger reservation; all remote sends still fail closed', () => {
  const source = readFileSync(new URL('../../src/youtubeMonitor.ts', import.meta.url), 'utf8');
  const video = source.slice(source.indexOf('const processVideoRow'), source.indexOf('const processCommunityRow'));
  assert.ok(video.indexOf('const payload = renderDiscordMessage(intent)') < video.indexOf('const claimed = await claimYouTubeDelivery'));
  assert.match(video, /channel\.send\(payload\)/);
  assert.match(video, /await delivery\.uncertain\(error\)/);
});

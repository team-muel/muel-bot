import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimYouTubeDelivery, createYouTubeDeliveryRecorder, peekYouTubeDeliveryState } from '../../src/youtubeItemStore.js';
import { postOverflowToThread, postOverflowInline } from '../../src/rendering/discordDelivery.js';

const item = { sourceId: 1, youtubeId: 'post', kind: 'community_post', channelId: 'channel' };
function ledger() {
  let row: any = null;
  let fail = false;
  const client = { from: () => ({
    upsert: (value: any) => ({ select: async () => {
      if (fail) return { data: null, error: { message: 'database unavailable' } };
      if (row) return { data: [], error: null };
      row = { ...value }; return { data: [{ youtube_id: row.youtube_id }], error: null };
    } }),
    select: () => ({ eq: () => ({ eq: () => ({ single: async () => ({ data: row, error: null }), maybeSingle: async () => (fail ? { data: null, error: { message: 'database unavailable' } } : { data: row, error: null }) }) }) }),
    update: (patch: any) => ({ eq: () => ({ eq: () => ({ eq: (_field: string, expected: string) => ({ select: async () => {
      if (fail) return { data: null, error: { message: 'database unavailable' } };
      if (!row || row.status !== expected) return { data: [], error: null };
      row = { ...row, ...patch }; return { data: [{ youtube_id: row.youtube_id }], error: null };
    } }) }) }) }),
  }) };
  return { client: client as never, row: () => row, set: (v: any) => { row = v; }, fail: () => { fail = true; } };
}

test('reserving a delivery is pending and never records delivered_at', async () => {
  const db = ledger();
  assert.equal(await claimYouTubeDelivery(db.client, item), true);
  assert.equal(db.row().status, 'pending');
  assert.equal(db.row().delivered_at, null);
  await assert.rejects(claimYouTubeDelivery(db.client, item), /needs reconciliation.*pending/);
});

test('database errors fail closed without granting permission to send', async () => {
  const db = ledger(); db.fail();
  await assert.rejects(claimYouTubeDelivery(db.client, item), /database unavailable/);
  assert.equal(db.row(), null);
});

test('pending and uncertain claims cannot masquerade as completed deliveries', async () => {
  const db = ledger();
  for (const status of ['pending', 'uncertain']) {
    db.set({ status });
    await assert.rejects(claimYouTubeDelivery(db.client, item), /needs reconciliation/);
  }
  db.set({ status: 'delivered' });
  assert.equal(await claimYouTubeDelivery(db.client, item), false);
  db.set({ status: 'skipped' });
  assert.equal(await claimYouTubeDelivery(db.client, item), false);
});

test('a legacy claim is settled as skipped: never re-sent and no longer blocks its source', async () => {
  const db = ledger();
  db.set({ status: 'legacy_claimed', delivered_at: null });
  assert.equal(await claimYouTubeDelivery(db.client, item), false, 'must not grant a send');
  assert.equal(db.row().status, 'skipped');
  assert.equal(db.row().delivered_at, null, 'a skip is not a delivery');
  assert.match(db.row().last_error, /legacy claim/);
  assert.equal(await claimYouTubeDelivery(db.client, item), false);
  db.set({ status: 'legacy_claimed' });
  assert.equal(await peekYouTubeDeliveryState(db.client, item), 'delivered');
  assert.equal(db.row().status, 'skipped');
});

test('all root and overflow receipts are checkpointed before complete delivery', async () => {
  const db = ledger(); await claimYouTubeDelivery(db.client, item);
  const delivery = createYouTubeDeliveryRecorder(db.client, item);
  await assert.rejects(delivery.complete(), /without a Discord receipt/);
  await delivery.record({ id: 'root', channelId: 'channel' });
  assert.equal(db.row().status, 'pending');
  await delivery.record({ id: 'tail', channelId: 'thread' });
  assert.equal(db.row().delivered_at, null);
  await delivery.complete();
  assert.equal(db.row().status, 'delivered');
  assert.ok(db.row().delivered_at);
  assert.deepEqual(db.row().message_receipts, [{ message_id: 'root', channel_id: 'channel' }, { message_id: 'tail', channel_id: 'thread' }]);
});

test('partial or ambiguous sends preserve receipts, remain incomplete, and cannot automatically replay', async () => {
  const db = ledger(); await claimYouTubeDelivery(db.client, item);
  const delivery = createYouTubeDeliveryRecorder(db.client, item);
  await delivery.record({ id: 'root', channelId: 'channel' });
  await delivery.uncertain(new Error('second chunk timeout'));
  assert.equal(db.row().status, 'uncertain');
  assert.equal(db.row().delivered_at, null);
  assert.equal(db.row().message_receipts[0].message_id, 'root');
  await assert.rejects(claimYouTubeDelivery(db.client, item), /needs reconciliation/);
});

test('a receipt checkpoint failure cannot record completion or silently reopen a claim', async () => {
  const db = ledger(); await claimYouTubeDelivery(db.client, item);
  const delivery = createYouTubeDeliveryRecorder(db.client, item);
  db.fail();
  await assert.rejects(delivery.record({ id: 'root' }), /checkpoint failed/);
  assert.equal(db.row().status, 'pending');
  assert.equal(db.row().delivered_at, null);
});

test('overflow thread partial failure propagates without inline fallback or fake success', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let sends = 0;
  const receipts: unknown[] = [];
  const message = { startThread: async () => ({ send: async () => {
    sends++;
    if (sends === 2) throw new Error('second chunk failed');
    return { id: `chunk-${sends}` };
  } }) };
  await assert.rejects(postOverflowToThread(message, 'thread', 'long text '.repeat(1000), {
    onSent: async (receipt) => { receipts.push(receipt); },
  }), /second chunk failed/);
  assert.equal(sends, 2);
  assert.deepEqual(receipts, [{ id: 'chunk-1' }]);
});

test('thread creation denial allows fallback, while inline chunk failures remain failures', async (t) => {
  t.mock.method(console, 'warn', () => {});
  assert.equal(await postOverflowToThread({ startThread: async () => { throw new Error('forbidden'); } }, 'thread', 'text'), false);
  await assert.rejects(postOverflowInline({ send: async () => { throw new Error('forbidden'); } }, 'text'), /forbidden/);
  await assert.rejects(postOverflowInline({}, 'text'), /cannot send/);
});

test('peeking the ledger never claims and blocks stuck items before any expensive work', async () => {
  const db = ledger();
  assert.equal(await peekYouTubeDeliveryState(db.client, item), 'new');
  assert.equal(db.row(), null, 'a peek must not create a claim');
  for (const status of ['pending', 'uncertain']) {
    db.set({ status });
    await assert.rejects(peekYouTubeDeliveryState(db.client, item), /needs reconciliation/);
  }
  db.set({ status: 'delivered' });
  assert.equal(await peekYouTubeDeliveryState(db.client, item), 'delivered');
  db.fail();
  await assert.rejects(peekYouTubeDeliveryState(db.client, item), /database unavailable/);
});

test('a released claim (proven absent after a restart) can be claimed again exactly once', async () => {
  const db = ledger();
  db.set({ status: 'released', last_error: 'auto-released', message_receipts: [] });
  assert.equal(await peekYouTubeDeliveryState(db.client, item), 'new', 'peek lets the item through to the edit');
  assert.equal(await claimYouTubeDelivery(db.client, item), true);
  assert.equal(db.row().status, 'pending');
  assert.equal(db.row().delivered_at, null);
  assert.equal(db.row().last_error, null);
  await assert.rejects(claimYouTubeDelivery(db.client, item), /needs reconciliation.*pending/, 'second caller is refused');
});

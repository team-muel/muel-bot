import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  chunkForDiscord,
  deliverOpsOutboxRow,
  formatOpsMessage,
  isValidOperatorId,
  runOpsOutboxTick,
  type OpsOutboxRow,
  type OpsOutboxStore,
} from '../../src/opsOutbox.js';

const row = (patch: Partial<OpsOutboxRow> = {}): OpsOutboxRow => ({
  id: 'r1', kind: 'note', title: 'Title', body: 'Body', link: null, attempts: 1, ...patch,
});

const memoryStore = (rows: OpsOutboxRow[] = []) => {
  const log: string[] = [];
  const store: OpsOutboxStore = {
    async claim() { const out = rows.splice(0); return out; },
    async markDelivered(id, ids) { log.push(`delivered:${id}:${ids.join(',')}`); },
    async release(id) { log.push(`released:${id}`); },
    async markFailedAfterPartialSend(id, ids) { log.push(`partial:${id}:${ids.join(',')}`); },
  };
  return { store, log };
};

test('operator id must be a Discord snowflake', () => {
  assert.equal(isValidOperatorId('723525198732853329'), true);
  assert.equal(isValidOperatorId('123'), false);
  assert.equal(isValidOperatorId('<@723525198732853329>'), false);
  assert.equal(isValidOperatorId(null), false);
});

test('chunks stay under the Discord limit and keep all text', () => {
  const text = Array.from({ length: 40 }, (_, i) => `paragraph ${i} `.repeat(12)).join('\n\n');
  const chunks = chunkForDiscord(text, 500);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 500, `chunk ${chunk.length}`);
  assert.equal(chunks.join(' ').replace(/\s+/g, ' '), text.trim().replace(/\s+/g, ' '));
  const unbroken = chunkForDiscord('x'.repeat(1200), 500);
  assert.deepEqual(unbroken.map((c) => c.length), [500, 500, 200]);
});

test('only https links are rendered, wrapped to suppress embeds', () => {
  assert.match(formatOpsMessage(row({ link: 'https://claude.ai/x' })), /<https:\/\/claude\.ai\/x>$/);
  assert.doesNotMatch(formatOpsMessage(row({ link: 'javascript:alert(1)' })), /javascript/);
  assert.equal(formatOpsMessage(row({ body: '' })), '**Title**');
});

test('a full send marks the row delivered with every message id', async () => {
  const { store, log } = memoryStore();
  let n = 0;
  const outcome = await deliverOpsOutboxRow(store, async () => `m${++n}`, row({ body: 'y'.repeat(4000) }));
  assert.equal(outcome, 'delivered');
  assert.equal(log[0], 'delivered:r1:m1,m2,m3');
});

test('a failure before any send releases the claim for retry', async () => {
  const { store, log } = memoryStore();
  const outcome = await deliverOpsOutboxRow(store, async () => { throw new Error('dm closed'); }, row());
  assert.equal(outcome, 'released');
  assert.deepEqual(log, ['released:r1']);
});

test('a failure after a partial send is not retried, so the DM is never duplicated', async () => {
  const { store, log } = memoryStore();
  let n = 0;
  const send = async () => { if (n++ === 1) throw new Error('rate limited'); return `m${n}`; };
  const outcome = await deliverOpsOutboxRow(store, send, row({ body: 'z'.repeat(4000) }));
  assert.equal(outcome, 'partial');
  assert.deepEqual(log, ['partial:r1:m1']);
});

test('a tick delivers each claimed row once', async () => {
  const { store, log } = memoryStore([row({ id: 'a' }), row({ id: 'b' })]);
  const result = await runOpsOutboxTick(store, async () => 'm');
  assert.deepEqual(result, { delivered: 2, released: 0, partial: 0 });
  assert.deepEqual(await runOpsOutboxTick(store, async () => 'm'), { delivered: 0, released: 0, partial: 0 });
  assert.equal(log.length, 2);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MessageFlags } from 'discord.js';
import { buildOpsPayloads } from '../../src/opsOutboxRendering.js';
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
    async reject(id) { log.push(`rejected:${id}`); },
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
  assert.deepEqual(result, { delivered: 2, released: 0, partial: 0, rejected: 0 });
  assert.deepEqual(await runOpsOutboxTick(store, async () => 'm'), { delivered: 0, released: 0, partial: 0, rejected: 0 });
  assert.equal(log.length, 2);
});


test('legacy rows remain text and auto can select a rich card', () => {
  const legacy = buildOpsPayloads(row(), '**Title**\n\nBody');
  assert.equal(legacy[0]?.content, '**Title**\n\nBody');
  const auto = buildOpsPayloads(row({ format: 'auto', link: 'https://example.com' }), 'text');
  assert.equal(auto[0]?.flags, MessageFlags.IsComponentsV2);
  assert.deepEqual(auto[0]?.allowedMentions?.parse, []);
});

test('structured community card uses the same V2 renderer and supports an embed alternative', () => {
  const parts = [{
    type: 'youtube-community-post-card', title: 'Update', authorName: 'Publisher',
    body: 'Body', sourceUrl: 'https://example.com/post', imageUrls: ['https://example.com/image.png'],
    highlights: ['Highlight'],
  }];
  const card = buildOpsPayloads(row({ format: 'card', render_parts: parts }), 'fallback')[0]!;
  assert.equal(card.flags, MessageFlags.IsComponentsV2);
  const components = JSON.stringify(card.components);
  assert.match(components, /Update/);
  assert.match(components, /image.png/);
  const embed = buildOpsPayloads(row({ format: 'embed', render_parts: parts }), 'fallback')[0]!;
  assert.equal(embed.embeds?.length, 1);
  assert.match(JSON.stringify(embed.embeds), /Update/);
});

test('mixed plans send in order; file mode generates a local markdown attachment', async () => {
  const { store, log } = memoryStore();
  const seen: unknown[] = [];
  const outcome = await deliverOpsOutboxRow(store, async payload => {
    seen.push(payload); return 'm' + seen.length;
  }, row({ format: 'card', render_parts: [
    { type: 'text', text: 'intro' }, { type: 'info-card', title: 'card', body: 'detail' },
  ] }));
  assert.equal(outcome, 'delivered');
  assert.equal(seen.length, 2);
  assert.deepEqual(log, ['delivered:r1:m1,m2']);
  const file = buildOpsPayloads(row({ format: 'file' }), 'full report')[0]!;
  assert.equal(file.files?.length, 1);
  assert.equal((file.files?.[0] as { name: string }).name, 'muel-report.md');
});

test('long generic card is split before rendering, not silently truncated', () => {
  const chunks = buildOpsPayloads(row({ format: 'card', body: 'x'.repeat(12000) }), 'fallback');
  assert.equal(chunks.length, 5);
  assert.equal(JSON.stringify(chunks).includes('[일부 생략됨]'), false);
});

test('strict render intent rejects recipient, custom actions, bad URLs and oversize fields before any DM', async () => {
  for (const part of [
    { type: 'info-card', title: 'test', recipient: 'other' },
    { type: 'info-card', title: 'test', actionButtons: [{ label: 'run', customId: 'admin:run' }] },
    { type: 'info-card', title: 'test', sourceUrl: 'http://example.com' },
    { type: 'info-card', title: 'test', body: 'x'.repeat(2601) },
  ]) {
    const { store, log } = memoryStore();
    let sends = 0;
    const outcome = await deliverOpsOutboxRow(store, async () => { sends++; return 'm'; },
      row({ format: 'card', render_parts: [{ type: 'text', text: 'valid first' }, part] }));
    assert.equal(outcome, 'rejected');
    assert.equal(sends, 0);
    assert.deepEqual(log, ['rejected:r1']);
  }
});

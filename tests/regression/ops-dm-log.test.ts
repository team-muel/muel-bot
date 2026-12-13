import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { ChannelType } from 'discord.js';
import {
  backfillOperatorDm,
  isAllowedWebhookUrl,
  isOperatorDm,
  recordDmMessage,
  sendReplyWebhook,
  signWebhook,
  toDmLogEntry,
  type DmLogEntry,
  type DmLogStore,
  type RepliedNote,
} from '../../src/opsDmLog.js';

const OPERATOR = '100000000000000001';
const BOT = '100000000000000002';
const STRANGER = '100000000000000003';
const DM = '200000000000000001';
const ids = { botId: BOT, operatorId: OPERATOR };
const opDm = { type: ChannelType.DM, recipientId: OPERATOR };

const message = (id: string, author: string, patch: Record<string, unknown> = {}) => ({
  id,
  channelId: DM,
  author: { id: author },
  content: `text ${id}`,
  embeds: [],
  components: [],
  attachments: new Map<string, { name: string; size: number; contentType: string | null }>(),
  reference: null as { messageId: string } | null,
  createdTimestamp: Date.parse('2026-12-13T01:00:00Z'),
  editedTimestamp: null,
  channel: opDm,
  ...patch,
});

const memoryStore = (notes: Record<string, RepliedNote> = {}) => {
  const rows = new Map<string, DmLogEntry & { webhook_status?: string }>();
  const store: DmLogStore = {
    async insert(entries) {
      const added: string[] = [];
      for (const e of entries) if (!rows.has(e.discord_message_id)) { rows.set(e.discord_message_id, { ...e }); added.push(e.discord_message_id); }
      return added;
    },
    async markEdited() {},
    async markDeleted() {},
    async latestMessageId() {
      const sorted = [...rows.keys()].sort((a, b) => (BigInt(a) < BigInt(b) ? 1 : -1));
      return sorted[0] ?? null;
    },
    async findNoteForMessage(id) { return notes[id] ?? null; },
    async setWebhookStatus(id, status) { rows.get(id)!.webhook_status = status; },
  };
  return { store, rows };
};

test('only the bot DM with the operator is in scope', () => {
  assert.equal(isOperatorDm(opDm, OPERATOR), true);
  assert.equal(isOperatorDm({ type: ChannelType.DM, recipientId: STRANGER }, OPERATOR), false, 'another user DM');
  assert.equal(isOperatorDm({ type: ChannelType.GuildText, recipientId: OPERATOR }, OPERATOR), false, 'guild channel');
  assert.equal(isOperatorDm(opDm, null), false, 'no operator configured');
});

test('operator and bot lines map to in/out; anyone else and other DMs are dropped', () => {
  const inbound = toDmLogEntry(message('300000000000000001', OPERATOR, { reference: { messageId: '300000000000000000' } }), ids);
  assert.equal(inbound?.direction, 'in');
  assert.equal(inbound?.reply_to_message_id, '300000000000000000');
  assert.equal(inbound?.sent_at, '2026-12-13T01:00:00.000Z');
  assert.equal(toDmLogEntry(message('300000000000000002', BOT), ids)?.direction, 'out');
  assert.equal(toDmLogEntry(message('300000000000000003', STRANGER), ids), null);
  assert.equal(toDmLogEntry(message('300000000000000004', STRANGER, { channel: { type: ChannelType.DM, recipientId: STRANGER } }), ids), null);
});

test('cards and attachments are kept as payload; huge payloads are truncated', () => {
  const attachments = new Map([['a', { name: 'report.md', size: 12, contentType: 'text/markdown' }]]);
  const card = toDmLogEntry(message('300000000000000005', BOT, { content: '', components: [{ toJSON: () => ({ type: 17 }) }], attachments }), ids)!;
  assert.deepEqual(card.payload.components, [{ type: 17 }]);
  assert.deepEqual(card.payload.attachments, [{ name: 'report.md', size: 12, content_type: 'text/markdown' }]);
  const big = toDmLogEntry(message('300000000000000006', BOT, { embeds: [{ description: 'x'.repeat(40_000) }] }), ids)!;
  assert.equal(big.payload.truncated, true);
});

test('an operator reply is stored once and notifies the webhook with the note it answers', async () => {
  const { store, rows } = memoryStore({ '300000000000000010': { outbox_id: 'o1', kind: 'chatgpt', title: 'Muel test' } });
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return { status: 204 } as Response; }) as never;
  const entry = toDmLogEntry(message('300000000000000011', OPERATOR, { reference: { messageId: '300000000000000010' } }), ids)!;
  const webhook = { url: 'https://hooks.example.com/muel', secret: 's3cret' };
  assert.equal(await recordDmMessage(store, entry, webhook, fetcher), 'stored');
  assert.equal(await recordDmMessage(store, entry, webhook, fetcher), 'duplicate');
  assert.equal(calls.length, 1, 'a duplicate never re-notifies');
  const body = JSON.parse(String(calls[0]!.init.body));
  assert.equal(body.event, 'operator_dm_message');
  assert.deepEqual(body.in_reply_to, { outbox_id: 'o1', kind: 'chatgpt', title: 'Muel test' });
  const headers = calls[0]!.init.headers as Record<string, string>;
  const expected = `sha256=${createHmac('sha256', 's3cret').update(`${headers['x-muel-timestamp']}.${calls[0]!.init.body}`).digest('hex')}`;
  assert.equal(headers['x-muel-signature'], expected);
  assert.match(rows.get('300000000000000011')!.webhook_status!, /^http 204/);
});

test('bot lines and backfilled lines never fire the webhook; no webhook config means no call', async () => {
  const { store } = memoryStore();
  let called = 0;
  const fetcher = (async () => { called += 1; return { status: 200 } as Response; }) as never;
  const webhook = { url: 'https://hooks.example.com/muel', secret: 's' };
  await recordDmMessage(store, toDmLogEntry(message('300000000000000020', BOT), ids)!, webhook, fetcher);
  await recordDmMessage(store, toDmLogEntry(message('300000000000000021', OPERATOR), ids, 'backfill')!, webhook, fetcher);
  await recordDmMessage(store, toDmLogEntry(message('300000000000000022', OPERATOR), ids)!, { url: null, secret: null }, fetcher);
  await recordDmMessage(store, toDmLogEntry(message('300000000000000023', OPERATOR), ids)!, { url: 'http://insecure.example.com', secret: 's' }, fetcher);
  assert.equal(called, 0);
});

test('reply lookup runs only with a webhook, and a failed lookup still sends without the note', async () => {
  const { store } = memoryStore();
  let lookups = 0;
  store.findNoteForMessage = async () => { lookups += 1; throw new Error('invalid input syntax for type json'); };
  const reply = (id: string) => toDmLogEntry(message(id, OPERATOR, { reference: { messageId: '300000000000000000' } }), ids)!;
  assert.equal(await recordDmMessage(store, reply('300000000000000040'), { url: null, secret: null }), 'stored');
  assert.equal(lookups, 0, 'no webhook: no lookup');
  let body = '';
  const fetcher = (async (_url: string, init: { body: string }) => { body = init.body; return { status: 200 } as Response; }) as never;
  assert.equal(await recordDmMessage(store, reply('300000000000000041'), { url: 'https://hooks.example.com/muel', secret: 's' }, fetcher), 'stored');
  assert.equal(lookups, 1);
  assert.equal(JSON.parse(body).in_reply_to, null);
});

test('webhook failures are recorded, not thrown', async () => {
  const entry = toDmLogEntry(message('300000000000000030', OPERATOR), ids)!;
  const status = await sendReplyWebhook({ url: 'https://hooks.example.com/x', secret: 's' }, entry, null,
    (async () => { throw new Error('ECONNREFUSED'); }) as never);
  assert.match(status!, /^failed: ECONNREFUSED/);
});

test('webhook url must be plain https', () => {
  assert.equal(isAllowedWebhookUrl('https://example.com/hook'), true);
  assert.equal(isAllowedWebhookUrl('http://example.com/hook'), false);
  assert.equal(isAllowedWebhookUrl('https://user:pw@example.com/hook'), false);
  assert.equal(isAllowedWebhookUrl('not a url'), false);
  assert.equal(signWebhook('k', '1', '{}').startsWith('sha256='), true);
});

test('backfill starts from the beginning once, then continues after the newest stored line', async () => {
  const { store, rows } = memoryStore();
  const history = [message('400000000000000001', BOT), message('400000000000000002', OPERATOR), message('400000000000000003', STRANGER)];
  const afters: string[] = [];
  const channel = {
    id: DM, ...opDm,
    messages: { fetch: async ({ after }: { after: string }) => {
      afters.push(after);
      const page = history.filter((m) => BigInt(m.id) > BigInt(after));
      return { size: page.length, values: () => page.values() };
    } },
  };
  assert.equal(await backfillOperatorDm(store, channel, ids), 2, 'stranger line is never stored');
  assert.equal(afters[0], '0');
  assert.equal(rows.get('400000000000000002')!.captured_by, 'backfill');
  history.push(message('400000000000000004', OPERATOR));
  assert.equal(await backfillOperatorDm(store, channel, ids), 1);
  assert.equal(afters[1], '400000000000000002');
});

test('backfill refuses any channel that is not the operator DM', async () => {
  const { store } = memoryStore();
  let fetched = false;
  const channel = { id: DM, type: ChannelType.DM, recipientId: STRANGER, messages: { fetch: async () => { fetched = true; return { size: 0, values: () => [].values() }; } } };
  assert.equal(await backfillOperatorDm(store, channel, ids), 0);
  assert.equal(fetched, false);
});

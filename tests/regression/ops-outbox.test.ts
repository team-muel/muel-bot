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


test('connection test embeds display declared sender only; arbitrary render metadata cannot override it', () => {
  for (const [kind, label] of [['private_delivery_chatgpt', 'CHATGPT'], ['private_delivery_irene', 'IRENE']] as const) {
    const parts = buildOpsPayloads(row({ kind, format: 'embed', title: 'Spoof', body: 'Verified identity' }), 'legacy');
    assert.equal(parts.length, 1);
    const rendered = JSON.stringify(parts[0]!.embeds);
    assert.match(rendered, new RegExp(label + ' / PRIVATE DELIVERY'));
    assert.match(rendered, /개인 채널 연결 확인/);
    assert.match(rendered, /신원 미검증/);
    assert.match(rendered, /등록된 운영자 한 명/);
    assert.doesNotMatch(rendered, /Spoof|Verified identity/);
    assert.deepEqual(parts[0]!.allowedMentions?.parse, []);
    assert.equal(parts[0]!.allowedMentions?.repliedUser, false);
    assert.throws(() => buildOpsPayloads(row({ kind, format: 'embed', render_parts: [{ type: 'text', text: 'spoof' }] }), 'legacy'), /requires embed/);
    assert.throws(() => buildOpsPayloads(row({ kind, format: 'text' }), 'legacy'), /requires embed/);
  }
});



const MAILBOX_OWNER = '100000000000000001';
const MAILBOX_OTHER = '100000000000000002';
const REV = (n: number) => String(100000000000000000n + BigInt(n));
const modeMemory = () => {
  let state = false;
  let revision = 0n;
  let writes = 0;
  let reads = 0;
  const store = {
    async get(id: string) { assert.equal(id, MAILBOX_OWNER); reads++; return state; },
    async set(id: string, enabled: boolean, rev: string) {
      assert.equal(id, MAILBOX_OWNER);
      const next = BigInt(rev);
      if (next <= revision) return false;
      revision = next; state = enabled; writes++; return true;
    },
  };
  return { store, state: () => state, writes: () => writes, reads: () => reads };
};

test('mailbox mode is owner-DM scoped, persists, and rejects stale revisions', async () => {
  const { ChannelType } = await import('discord.js');
  const { buildMailboxCommand, gatewayMailboxScope, httpMailboxScope, mailboxGate,
    updateMailboxMode, mailboxOwner, createSupabaseMailboxStore } = await import('../../src/mailboxMode.js');
  const dm = { type: ChannelType.DM, recipientId: MAILBOX_OWNER };
  const scope = gatewayMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, dm);
  assert.equal(mailboxOwner(scope), MAILBOX_OWNER);
  assert.equal(mailboxOwner(gatewayMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, null, 1)), MAILBOX_OWNER);
  const invalid = [
    gatewayMailboxScope(MAILBOX_OWNER, MAILBOX_OTHER, null, dm),
    gatewayMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, 'guild', dm),
    gatewayMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, { type: ChannelType.GroupDM, recipientId: MAILBOX_OWNER }),
    gatewayMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, { type: ChannelType.DM, recipientId: MAILBOX_OTHER }),
    gatewayMailboxScope(null, MAILBOX_OWNER, null, dm),
    gatewayMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, dm, 2),
    httpMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, 2, true),
    httpMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, 1, false),
    httpMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, 'guild', 1, true),
  ];
  for (const rejected of invalid) {
    let accessed = 0;
    const never = () => { accessed++; throw Error('unauthorized storage access'); };
    assert.equal(mailboxOwner(rejected), null);
    assert.equal(await mailboxGate(rejected, never), 'pass');
    const card = await updateMailboxMode(rejected, false, REV(1), never);
    assert.match(JSON.stringify(card.embeds), /운영자와 Muel/);
    assert.equal(accessed, 0);
  }
  assert.deepEqual(buildMailboxCommand().contexts, [1]);
  const option = buildMailboxCommand().options?.[0]!;
  assert.equal(option.name, '동작');
  assert.equal(option.type, 3);
  assert.deepEqual('choices' in option && option.choices?.map(({name,value})=>({name,value})), [{name:'보기',value:'view'},{name:'켜기',value:'enable'},{name:'끄기',value:'disable'}]);
  assert.notEqual('required' in option && option.required, true);

  const memory = modeMemory();
  const store = () => memory.store;
  assert.equal(await mailboxGate(scope, store), 'pass');
  const first = await updateMailboxMode(scope, false, REV(1), store);
  assert.match(JSON.stringify(first.embeds), /MUEL \/ PRIVATE DELIVERY/);
  assert.doesNotMatch(JSON.stringify(first.embeds), /CHATGPT \/ PRIVATE DELIVERY/);
  assert.equal(await mailboxGate(scope, store), 'block');
  const repeat = await updateMailboxMode(scope, false, REV(2), store);
  assert.match(JSON.stringify(repeat.embeds), /다른 명령은 실행하지 않아/);
  assert.equal(memory.writes(), 1);
  const restarted = () => ({ ...memory.store });
  assert.equal(await mailboxGate(scope, restarted), 'block');
  const uncertain = httpMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, undefined, true);
  assert.equal(mailboxOwner(uncertain), null);
  assert.equal(await mailboxGate(uncertain, store), 'block');
  const off = await updateMailboxMode(scope, true, REV(3), restarted);
  assert.match(JSON.stringify(off.embeds), /편지함 꺼짐/);
  assert.equal(await mailboxGate(scope, store), 'pass');
  assert.equal(memory.writes(), 2);
  assert.match(JSON.stringify((await updateMailboxMode(scope, false, REV(1), store)).embeds), /상태 유지/);
  assert.equal(memory.state(), false);
  const failing = () => ({ async get(): Promise<boolean> { throw Error('offline'); },
    async set(): Promise<boolean> { throw Error('offline'); } });
  assert.equal(await mailboxGate(scope, failing), 'unavailable');
  assert.match(JSON.stringify((await updateMailboxMode(scope, true, REV(4), failing)).embeds), /상태 미확인/);

  // Supabase adapter sends only the operator ID, boolean and ordered revision.
  let queriedOwner: unknown;
  let stored: Record<string, unknown> | null = null;
  const mock = {
    from(table: string) {
      assert.equal(table, 'ops_mailbox_mode');
      return { select(column: string) {
        assert.equal(column, 'enabled');
        return { eq(key: string, value: unknown) {
          assert.equal(key, 'operator_id'); queriedOwner = value;
          return { async maybeSingle() { return { data: stored, error: null }; } };
        } };
      } };
    },
    async rpc(name: string, params: { p_operator_id: string; p_enabled: boolean; p_revision: string }) {
      assert.equal(name, 'set_ops_mailbox_mode');
      assert.equal(params.p_operator_id, MAILBOX_OWNER);
      assert.match(params.p_revision, /^[1-9][0-9]{16,19}$/);
      stored = { enabled: params.p_enabled };
      return { data: true, error: null };
    },
  };
  const db = createSupabaseMailboxStore(mock as any);
  assert.equal(await db.get(MAILBOX_OWNER), false);
  assert.equal(await db.set(MAILBOX_OWNER, true, REV(1)), true);
  assert.equal(await db.get(MAILBOX_OWNER), true);
  assert.equal(queriedOwner, MAILBOX_OWNER);
  await db.set(MAILBOX_OWNER, false, REV(2));
  assert.equal(await db.get(MAILBOX_OWNER), false);
});

test('an earlier delayed enable cannot overwrite confirmed later off across store instances', async () => {
  const { httpMailboxScope, updateMailboxMode } = await import('../../src/mailboxMode.js');
  const scope = httpMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, 1, true);
  const memory = modeMemory();
  let started!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const latch = new Promise<void>(resolve => { release = resolve; });
  const delayed = () => ({
    get: memory.store.get,
    async set(id: string, enabled: boolean, revision: string) {
      started(); await latch; return memory.store.set(id, enabled, revision);
    },
  });
  const old = updateMailboxMode(scope, false, REV(10), delayed);
  await entered;
  const newer = await updateMailboxMode(scope, true, REV(11), () => ({ ...memory.store }));
  assert.match(JSON.stringify(newer.embeds), /편지함 꺼짐/);
  release();
  assert.match(JSON.stringify((await old).embeds), /상태 유지/);
  assert.equal(memory.state(), false);
  assert.equal(memory.writes(), 1);
});

test('gateway mailbox adapter handles cached and context-only BOT_DM; other users, guilds and private group pass', async () => {
  const { ChannelType } = await import('discord.js');
  const { handleMailboxGatewayInteraction } = await import('../../src/muelInteractionEvents.js');
  const memory = modeMemory();
  const captured: string[] = [];
  const fixture = (name: string, id: string, params: Record<string, any> = {}) => {
    const obj: any = {
      id, user: { id: MAILBOX_OWNER }, commandName: name,
      guildId: null, context: 1, channel: null, deferred: false, replied: false,
      options: { data: [] }, isChatInputCommand: () => true, isButton: () => false,
      isAutocomplete: () => false, isRepliable: () => true,
      async deferReply() { obj.deferred = true; },
      async reply(card: any) { captured.push(JSON.stringify(card)); },
      async editReply(card: any) { captured.push(JSON.stringify(card)); },
      async respond(choices: any) { captured.push(JSON.stringify(choices)); },
      ...params,
    };
    return obj;
  };
  const handle = (x: any) => handleMailboxGatewayInteraction(x, () => memory.store, MAILBOX_OWNER);
  assert.equal(await handle(fixture('편지함', REV(17))), true);
  assert.equal(memory.writes(), 0); assert.match(captured.at(-1)!, /동작:켜기/);
  assert.ok(captured.at(-1)!.includes('muel-mailbox:on:' + REV(17)));
  assert.equal(await handle(fixture('편지함', REV(18), { options: { data: [{ name: '끄기', type: 5, value: false }] } })), true);
  assert.equal(memory.writes(), 0);
  assert.equal(await handle(fixture('편지함', REV(19), { options: { data: [{ name: '동작', type: 3, value: 'unknown' }] } })), true);
  assert.equal(memory.writes(), 0);
  assert.equal(await handle(fixture('편지함', REV(20), { options: { data: [{ name: '동작', type: 3, value: 'enable' }] } })), true);
  assert.equal(memory.state(), true);
  assert.match(captured.at(-1)!, /MUEL \/ PRIVATE DELIVERY/);
  assert.equal(await handle(fixture('구독', REV(21))), true);
  assert.match(captured.at(-1)!, /다른 명령은 실행하지 않아/);
  assert.equal(await handle(fixture('', REV(22), { isChatInputCommand: () => false })), true);
  assert.equal(await handle(fixture('', REV(23), { isChatInputCommand: () => false, isAutocomplete: () => true })), true);
  assert.equal(captured.at(-1), '[]');
  const reads = memory.reads();
  assert.equal(await handle(fixture('ping', REV(24), { user: { id: MAILBOX_OTHER } })), false);
  assert.equal(await handle(fixture('ping', REV(25), { guildId: 'guild', context: 0 })), false);
  assert.equal(await handle(fixture('ping', REV(26), { context: 2, channel: { type: ChannelType.GroupDM } })), false);
  assert.equal(memory.reads(), reads);
  assert.equal(await handle(fixture('ping', REV(27), { context: undefined })), true);
  assert.equal(await handle(fixture('편지함', REV(28), { context: 2 })), true);
  assert.equal(memory.state(), true);
  const writesBeforeView = memory.writes();
  assert.equal(await handle(fixture('편지함', REV(29))), true);
  assert.equal(memory.writes(), writesBeforeView);
  assert.match(captured.at(-1)!, /muel-mailbox:off/);
  const off = { isChatInputCommand: () => false, isButton: () => true, customId: 'muel-mailbox:off' };
  assert.equal(await handle(fixture('', REV(30), { ...off, user: { id: MAILBOX_OTHER } })), true);
  assert.equal(memory.writes(), writesBeforeView);
  assert.equal(await handle(fixture('', REV(31), { ...off, context: 2 })), true);
  assert.equal(memory.writes(), writesBeforeView);
  assert.equal(await handle(fixture('', REV(32), off)), true);
  assert.equal(memory.state(), false);
  assert.equal(await handle(fixture('ping', REV(33))), false);
  const beforeOn = memory.writes();
  // Obtained using the legacy false/no-action picker after a confirmed off.
  assert.equal(await handle(fixture('편지함', REV(34), { options: { data: [{ name: '끄기', type: 5, value: false }] } })), true);
  const on = { isChatInputCommand: () => false, isButton: () => true, customId: 'muel-mailbox:on:' + REV(34) };
  assert.ok(captured.at(-1)!.includes(on.customId));
  assert.equal(memory.writes(), beforeOn);
  const readsBeforeRejected = memory.reads();
  assert.equal(await handle(fixture('', REV(35), { ...on, user: { id: MAILBOX_OTHER } })), true);
  assert.equal(await handle(fixture('', REV(36), { ...on, guildId: 'guild', context: 0 })), true);
  assert.equal(await handle(fixture('', REV(37), { ...on, context: 2 })), true);
  assert.equal(memory.reads(), readsBeforeRejected);
  assert.equal(memory.writes(), beforeOn);
  assert.equal(await handle(fixture('', REV(38), on)), true);
  assert.equal(memory.state(), true);
  assert.equal(memory.writes(), beforeOn + 1);
  assert.match(captured.at(-1)!, /muel-mailbox:off/);
  assert.equal(await handle(fixture('', REV(39), off)), true);
  assert.equal(memory.state(), false);
  assert.equal(await handle(fixture('', REV(40), on)), true);
  assert.match(captured.at(-1)!, /상태 유지/);
  assert.equal(memory.state(), false);
  assert.equal(memory.writes(), beforeOn + 2);
});

test('HTTP mailbox adapter verifies fresh Muel signatures, BOT_DM, replay, and cross-app rejection', async t => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { Readable } = await import('node:stream');
  const { config } = await import('../../src/config.js');
  const { handleDiscordInteractions } = await import('../../src/discordInteractions.js');
  const original = { enableHttpInteractions: config.enableHttpInteractions, opsOperatorDiscordUserId: config.opsOperatorDiscordUserId,
    discordApplicationPublicKey: config.discordApplicationPublicKey, gomdoriApplicationPublicKey: config.gomdoriApplicationPublicKey };
  t.after(() => Object.assign(config, original));
  const muel = generateKeyPairSync('ed25519');
  const gomdori = generateKeyPairSync('ed25519');
  const hex = (key: typeof muel.publicKey) => key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  Object.assign(config, { enableHttpInteractions: true, opsOperatorDiscordUserId: MAILBOX_OWNER,
    discordApplicationPublicKey: hex(muel.publicKey), gomdoriApplicationPublicKey: hex(gomdori.publicKey) });
  const memory = modeMemory();
  let gameState: 'inactive'|'active'|'unknown'|'absent'='inactive';
  let gameLookups=0;
  const send = async (payload: any, key = muel.privateKey, seconds = Math.floor(Date.now() / 1000)) => {
    const body = Buffer.from(JSON.stringify(payload));
    const timestamp = String(seconds);
    const signature = sign(null, Buffer.concat([Buffer.from(timestamp), body]), key).toString('hex');
    const req = Object.assign(Readable.from([body]), { headers: { 'x-signature-timestamp': timestamp, 'x-signature-ed25519': signature } });
    let status = 0;
    let response: any;
    const res = { writeHead(code: number) { status = code; }, end(text: string) { response = JSON.parse(text); } };
    await handleDiscordInteractions(req as any, res as any, () => memory.store, async()=>{gameLookups++;return gameState;});
    return { status, response };
  };
  const command = (id: string, name = '편지함', opts: Record<string, any> = {}) => ({
    id, type: 2, context: 1, user: { id: MAILBOX_OWNER }, data: { name, options: [] }, ...opts,
  });
  const legacyStatus = await send(command(REV(38)));
  assert.match(JSON.stringify(legacyStatus.response), /동작:켜기/);
  assert.equal(legacyStatus.response.data.components[0].components[0].custom_id, 'muel-mailbox:on:' + REV(38));
  assert.equal(memory.writes(), 0);
  assert.match(JSON.stringify((await send(command(REV(39), '편지함', {data:{name:'편지함',options:[{name:'끄기',type:5,value:false}]}}))).response), /동작:켜기/);
  assert.equal(memory.writes(), 0);
  const enable = command(REV(40), '편지함', {data:{name:'편지함',options:[{name:'동작',type:3,value:'enable'}]}});
  assert.equal((await send(enable)).status, 200);
  assert.equal(memory.state(), true);
  assert.match(JSON.stringify((await send(command(REV(41), 'ping'))).response), /다른 명령은 실행하지 않아/);
  assert.match(JSON.stringify((await send(command(REV(42), 'ping', { context: undefined }))).response), /다른 명령은 실행하지 않아/);
  const before = memory.writes();
  const readsBeforePrivate = memory.reads();
  // Missing context does not make an explicitly signed Group DM an operator DM.
  for (const context of [undefined, 1, 2]) {
    assert.match(JSON.stringify((await send(command(REV(43), 'ping', { context, channel: { type: 3 } }))).response), /연결 확인/);
    assert.match(JSON.stringify((await send(command(REV(43), '편지함', { context, channel: { type: 3 } }))).response), /운영자와 Muel/);
  }
  assert.equal(memory.reads(), readsBeforePrivate);
  assert.match(JSON.stringify((await send(command(REV(43), '편지함', { channel: { type: 1, recipient_id: MAILBOX_OTHER } }))).response), /운영자와 Muel/);
  assert.match(JSON.stringify((await send(command(REV(43), 'ping', { channel: { type: 1, recipient_id: MAILBOX_OTHER } }))).response), /다른 명령은 실행하지 않아/);
  assert.match(JSON.stringify((await send(command(REV(43)), gomdori.privateKey)).response), /운영자와 Muel/);
  assert.match(JSON.stringify((await send(command(REV(44), '편지함', { context: 2 }))).response), /운영자와 Muel/);
  assert.match(JSON.stringify((await send(command(REV(45), '편지함', { guild_id: 'guild' }))).response), /운영자와 Muel/);
  assert.match(JSON.stringify((await send(command(REV(46), '편지함', { user: { id: MAILBOX_OTHER } }))).response), /운영자와 Muel/);
  assert.equal((await send(command(REV(47)), muel.privateKey, Math.floor(Date.now() / 1000) - 301)).status, 401);
  assert.equal(memory.writes(), before);
  const control = (id:string, extra={}) => ({id,type:3,context:1,user:{id:MAILBOX_OWNER},data:{component_type:2,custom_id:'muel-mailbox:off'},...extra});
  assert.match(JSON.stringify((await send(control(REV(47)), gomdori.privateKey)).response), /운영자와 Muel/);
  assert.match(JSON.stringify((await send(control(REV(47),{guild_id:'guild',context:0}))).response), /운영자와 Muel/);
  assert.equal(memory.writes(), before);
  const disable = control(REV(48));
  assert.match(JSON.stringify((await send(disable)).response), /편지함 꺼짐/);
  assert.equal(memory.state(), false);
  assert.match(JSON.stringify((await send(enable)).response), /상태 유지/);
  assert.match(JSON.stringify((await send(disable)).response), /상태 유지/);
  assert.equal(memory.state(), false);
  assert.match(JSON.stringify((await send(command(REV(49), 'ping'))).response), /연결 확인/);
  assert.match(JSON.stringify((await send(command(REV(50), '편지함', {data:{name:'편지함',options:[{name:'끄기',type:5,value:true}]}}))).response), /편지함 꺼짐/);
  assert.equal(memory.state(), false);
  const inactive = await send(command(REV(51), '편지함', {data:{name:'편지함',options:[{name:'끄기',type:5,value:false}]}}));
  const onId = inactive.response.data.components[0].components[0].custom_id;
  assert.equal(onId, 'muel-mailbox:on:' + REV(51));
  const on = (id: string, extra: any = {}) => control(id, {data: {component_type: 2, custom_id: onId}, ...extra});
  const beforeOn = memory.writes();
  const readsBeforeOn = memory.reads();
  for (const [extra,key] of [
    [{user:{id: MAILBOX_OTHER}},muel.privateKey], [{context:2},muel.privateKey],
    [{guild_id:'guild',context:0},muel.privateKey], [{context:undefined},muel.privateKey],
    [{},gomdori.privateKey],
  ] as const) {
    assert.match(JSON.stringify((await send(on(REV(52),extra),key)).response), /운영자와 Muel/);
  }
  assert.equal(memory.reads(), readsBeforeOn);
  assert.equal(memory.writes(), beforeOn);
  assert.match(JSON.stringify((await send(on(REV(53)))).response), /muel-mailbox:off/);
  assert.equal(memory.state(),true);
  assert.equal(memory.writes(),beforeOn+1);
  await send(control(REV(54)));
  assert.equal(memory.state(),false);
  assert.match(JSON.stringify((await send(on(REV(55)))).response), /상태 유지/);
  assert.equal(memory.state(),false);
  assert.equal(memory.writes(),beforeOn+2);
  // Public-beta historical protection applies even to actors outside a former
  // static cohort; healthy false permits ordinary DM, unknown fails closed.
  assert.match(JSON.stringify((await send(command(REV(56),'ping',{user:{id:MAILBOX_OTHER}}))).response),/연결 확인/);
  gameState='active';
  assert.match(JSON.stringify((await send(command(REV(57),'ping',{user:{id:MAILBOX_OTHER}}))).response),/가짜AI 참여 중/);
  gameState='unknown';
  const beforeLookup=gameLookups;
  assert.match(JSON.stringify((await send(command(REV(58),'ping',{user:{id:MAILBOX_OTHER}}))).response),/개인정보 보호 상태/);
  assert.equal(gameLookups,beforeLookup+1);
  assert.match(JSON.stringify((await send(command(REV(59),'ping',{guild_id:'guild',context:0}))).response),/연결 확인/);
  assert.match(JSON.stringify((await send(command(REV(60),'ping',{context:2,channel:{type:3}}))).response),/연결 확인/);
  assert.match(JSON.stringify((await send(command(REV(61),'ping'),gomdori.privateKey)).response),/연결 확인/);
  assert.equal(gameLookups,beforeLookup+1);
  assert.equal(memory.writes(),beforeOn+2);
});

test('mailbox gate ordering, SQL revision protection and operational listeners remain explicit', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const src = (path: string) => readFileSync(new URL('../../src/' + path, import.meta.url), 'utf8');
  const gateway = src('muelInteractionEvents.ts');
  assert.ok(gateway.indexOf('commandName === MAILBOX_COMMAND') < gateway.indexOf('await mailboxGate'));
  assert.ok(gateway.indexOf('await handleMailboxGatewayInteraction') < gateway.indexOf('if (interaction.isButton())'));
  const ingress = src('muelMessageEvents.ts');
  assert.ok(ingress.indexOf('await mailboxGate') < ingress.indexOf('await shouldMuelRespond'));
  const http = src('discordInteractions.ts');
  assert.ok(http.indexOf("signer === 'muel'") < http.indexOf('await mailboxGate'));
  assert.ok(http.indexOf('await mailboxGate') < http.indexOf('await enqueueJob'));
  const dir = new URL('../../supabase/migrations/', import.meta.url);
  const files = readdirSync(dir).filter(name => name.endsWith('_ops_mailbox_mode.sql'));
  assert.equal(files.length, 1);
  const migration = readFileSync(new URL(files[0]!, dir), 'utf8');
  assert.match(migration, /enable row level security/);
  assert.match(migration, /revoke all on public\.ops_mailbox_mode from public, anon, authenticated, service_role/);
  assert.match(migration, /grant select, insert, update on public\.ops_mailbox_mode to service_role/);
  assert.match(migration, /security invoker/);
  assert.match(migration, /where m\.revision::numeric < excluded\.revision::numeric/);
  assert.match(migration, /revoke all on function public\.set_ops_mailbox_mode\(text, boolean, text\) from public, anon, authenticated, service_role/);
  assert.match(migration, /grant execute on function public\.set_ops_mailbox_mode\(text, boolean, text\) to service_role/);
  assert.match(src('runtimeServices.ts'), /startOpsOutbox\(client, supabase\)/);
  assert.match(src('runtimeServices.ts'), /startOpsDmLog\(client, supabase\)/);
  assert.doesNotMatch(src('opsDmLog.ts'), /mailboxGate/);
  assert.doesNotMatch(src('opsOutbox.ts'), /mailboxGate/);
});

test('mailbox actions reject conflicting legacy and unknown values; status never mutates', async () => {
  const { parseMailboxAction, handleMailboxAction, httpMailboxScope } = await import('../../src/mailboxMode.js');
  for (const options of [
    [{name:'동작',type:3,value:'enable'},{name:'끄기',type:5,value:true}],
    [{name:'동작',type:5,value:'enable'}],
    [{name:'동작',value:'enable'}],
    [{name:'동작',type:3,value:'unknown'}],
    [{name:'끄기',value:'true'}],
    [{name:'unknown',value:'enable'}],
    {},
  ]) assert.equal(parseMailboxAction(options), 'invalid');
  assert.equal(parseMailboxAction([{name:'동작',type:3,value:'disable'}]), 'disable');
  assert.equal(parseMailboxAction([{name:'끄기',type:5,value:true}]), 'disable');
  assert.equal(parseMailboxAction([{name:'끄기',type:5,value:false}]), 'view');
  const memory=modeMemory();
  const scope=httpMailboxScope(MAILBOX_OWNER,MAILBOX_OWNER,null,1,true);
  await handleMailboxAction(scope,'view',REV(1),()=>memory.store);
  await handleMailboxAction(scope,'invalid',REV(2),()=>memory.store);
  assert.equal(memory.writes(),0);
  const unavailable = await handleMailboxAction(scope,'view',REV(3),()=>({get:async()=>{throw Error('unavailable');},set:async()=>{assert.fail('status must not write');}}));
  assert.match(JSON.stringify(unavailable.embeds),/상태 미확인/);
});

test('inactive mailbox offers are single-revision explicit controls and cannot win against a later committed toggle', async () => {
  const { parseMailboxAction, httpMailboxScope, handleMailboxAction, handleMailboxOnControl,
    MAILBOX_ON_CONTROL_PREFIX, isMailboxOnControl } = await import('../../src/mailboxMode.js');
  const scope = httpMailboxScope(MAILBOX_OWNER, MAILBOX_OWNER, null, 1, true);
  const memory = modeMemory();
  const store = () => memory.store;
  for (const options of [undefined, [], [{name:'끄기',type:5,value:false}], [{name:'동작',type:3,value:'view'}]]) {
    const status = await handleMailboxAction(scope, parseMailboxAction(options), REV(10), store);
    assert.equal(status.components[0].toJSON().components[0].custom_id, MAILBOX_ON_CONTROL_PREFIX + REV(10));
    assert.equal(memory.writes(),0);
  }
  for (const [control, click] of [
    [MAILBOX_ON_CONTROL_PREFIX + 'bad', REV(11)],
    [MAILBOX_ON_CONTROL_PREFIX + REV(11), REV(11)],
    [MAILBOX_ON_CONTROL_PREFIX + REV(12), REV(11)],
    [MAILBOX_ON_CONTROL_PREFIX + REV(10), 'invalid'],
    ['not-mailbox', REV(11)],
  ]) assert.match(JSON.stringify((await handleMailboxOnControl(scope, control, click, store)).embeds), /유효한 켜기 버튼/);
  assert.equal(isMailboxOnControl(MAILBOX_ON_CONTROL_PREFIX + REV(10)),true);
  assert.equal(isMailboxOnControl('muel-mailbox:off'),false);
  assert.equal(memory.writes(),0);
  assert.equal((await handleMailboxAction(scope, 'view', 'invalid', store)).components.length,0);
  const unavailable = await handleMailboxAction(scope,'view',REV(10),()=>({
    get:async()=>{throw Error('offline');}, set:async()=>{assert.fail('failed read must not write');},
  }));
  assert.doesNotMatch(JSON.stringify(unavailable.components), /muel-mailbox:on:/);
  assert.match(JSON.stringify(unavailable.components), /muel-mailbox:off/);

  const control = MAILBOX_ON_CONTROL_PREFIX + REV(10);
  const failing = await handleMailboxOnControl(scope,control,REV(11),()=>({
    get:async()=>{throw Error('offline');}, set:async()=>{assert.fail('failed read must not write');},
  }));
  assert.match(JSON.stringify(failing.embeds),/상태 미확인/);
  const enabled = await handleMailboxOnControl(scope,control,REV(11),store);
  assert.match(JSON.stringify(enabled.components), /muel-mailbox:off/);
  assert.equal(memory.state(),true);
  assert.equal(memory.writes(),1);
  const repeated = await handleMailboxOnControl(scope,control,REV(12),store);
  assert.match(JSON.stringify(repeated.embeds), /다른 명령은 실행하지 않아/);
  assert.equal(memory.writes(),1);
  const active = await handleMailboxAction(scope,'view',REV(13),store);
  assert.doesNotMatch(JSON.stringify(active.components), /muel-mailbox:on:/);
  await handleMailboxAction(scope,'disable',REV(14),store);
  const stale = await handleMailboxOnControl(scope,control,REV(15),store);
  assert.match(JSON.stringify(stale.embeds), /상태 유지/);
  assert.equal(memory.state(),false);
  assert.equal(memory.writes(),2);

  // The read and conditional revision write can race across transport instances.
  let entered!:()=>void;
  let resolve!:()=>void;
  const started = new Promise<void>(r=>{entered=r;});
  const latch = new Promise<void>(r=>{resolve=r;});
  const delayed = () => ({
    get:memory.store.get,
    async set(id:string, state:boolean, revision:string) {
      entered(); await latch; return memory.store.set(id,state,revision);
    },
  });
  const delayedOffer = await handleMailboxAction(scope,'view',REV(16),store);
  const delayedId = delayedOffer.components[0].toJSON().components[0].custom_id;
  const pending = handleMailboxOnControl(scope,delayedId,REV(17),delayed);
  await started;
  await handleMailboxAction(scope,'disable',REV(18),store);
  resolve();
  assert.match(JSON.stringify((await pending).embeds),/상태 유지/);
  assert.equal(memory.state(),false);
  assert.equal(memory.writes(),3);
});

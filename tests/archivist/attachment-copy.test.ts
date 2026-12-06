import assert from 'node:assert/strict';
import { test } from 'node:test';
process.env.DISCORD_BOT_TOKEN ||= 'test-token';
const { fetchAttachmentBody, copyAttachmentBatch } = await import('../../src/archivist/workers.js');
const { ArchiveStore } = await import('../../src/archivist/store.js');

const row = { id: 1, message_id: 'message', discord_url: 'https://cdn.discordapp.com/attachments/channel/attachment/file.png?ex=old', filename: 'file.png', content_type: null, size_bytes: null, copy_attempts: 0 };
const scope = { guildId: 'guild', channelId: 'channel' };

test('expired URLs bypass the Discord message cache before downloading the same attachment', async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(String(url));
    return urls.length === 1 ? new Response(null, { status: 404 }) : new Response('image');
  });
  let fetchOptions: unknown;
  const client = { channels: { fetch: async () => ({ guildId: 'guild', isTextBased: () => true,
    messages: { fetch: async (options: unknown) => {
      fetchOptions = options;
      return { attachments: new Map([['attachment', { name: 'file.png', url: row.discord_url.replace('old', 'fresh') }]]) };
    } },
  }) } };
  assert.equal(await (await fetchAttachmentBody(client as never, scope, row)).text(), 'image');
  assert.deepEqual(fetchOptions, { message: 'message', force: true, cache: false });
  assert.equal(urls[1], row.discord_url.replace('old', 'fresh'));
});

test('a missing attachment ID cannot be silently replaced by a different file with the same name', async (t) => {
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => { downloads++; return new Response(null, { status: 403 }); });
  const client = { channels: { fetch: async () => ({ guildId: 'guild', isTextBased: () => true,
    messages: { fetch: async () => ({ attachments: new Map([['different-id', { name: 'file.png', url: row.discord_url }]]) }) },
  }) } };
  await assert.rejects(fetchAttachmentBody(client as never, scope, row), /no longer exists/);
  assert.equal(downloads, 1);
});

test('a refreshed source outside the archived guild is rejected before reading its messages', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
  const client = { channels: { fetch: async () => ({ guildId: 'other-guild', isTextBased: () => true,
    messages: { fetch: async () => assert.fail('cross-guild fetch') },
  }) } };
  await assert.rejects(fetchAttachmentBody(client as never, scope, row), /outside the archived guild/);
});

test('25 failed attachments are checkpointed and do not starve the 26th on the next batch', async (t) => {
  const rows = Array.from({ length: 26 }, (_, i) => ({ ...row, id: i + 1, discord_url: `https://cdn.discordapp.com/attachments/channel/a${i + 1}/file.png` }));
  const delayed = new Set<number>();
  const copied: number[] = [];
  t.mock.method(globalThis, 'fetch', async (url) => String(url).includes('/a26/') ? new Response('ok') : new Response(null, { status: 500 }));
  t.mock.method(console, 'warn', () => {});
  const store = {
    guildId: 'guild',
    listUncopiedAttachments: async () => rows.filter(r => !delayed.has(r.id) && !copied.includes(r.id)).slice(0, 25),
    getAttachmentMessageScope: async () => scope,
    markAttachmentCopyFailed: async (id: number, attempts: number, error: string) => { assert.equal(attempts, 0); assert.match(error, /HTTP 500/); delayed.add(id); },
    markAttachmentCopied: async (id: number) => { copied.push(id); },
  };
  const uploaded: unknown[] = [];
  const objectClient = { send: async (command: unknown) => { uploaded.push(command); } };
  assert.deepEqual(await copyAttachmentBatch({} as never, store as never, objectClient as never), { attempted: 25, copied: 0, failed: 25 });
  assert.deepEqual(await copyAttachmentBatch({} as never, store as never, objectClient as never), { attempted: 1, copied: 1, failed: 0 });
  assert.deepEqual(copied, [26]);
  assert.equal(uploaded.length, 1);
});

test('retry metadata survives in the store with bounded backoff and no false stored-object key', async () => {
  let patch: any;
  const store = Object.create(ArchiveStore.prototype);
  store.db = { from: () => ({ update: (value: unknown) => { patch = value; return { eq: () => ({ is: async () => ({ error: null }) }) }; } }) };
  const before = Date.now();
  await store.markAttachmentCopyFailed(1, 0, 'HTTP 404');
  assert.equal(patch.copy_attempts, 1);
  assert.equal(patch.copy_last_error, 'HTTP 404');
  assert.ok(Date.parse(patch.copy_next_attempt_at) >= before + 60_000);
  assert.equal(patch.stored_object_key, undefined);
  await store.markAttachmentCopyFailed(1, 99, 'HTTP 404');
  assert.ok(Date.parse(patch.copy_next_attempt_at) <= Date.now() + 24 * 60 * 60_000);
});

test('failed retry checkpoint aborts the batch instead of hiding its inability to make progress', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 500 }));
  const store = { guildId: 'guild', listUncopiedAttachments: async () => [row], getAttachmentMessageScope: async () => scope,
    markAttachmentCopyFailed: async () => { throw new Error('checkpoint failed'); } };
  await assert.rejects(copyAttachmentBatch({} as never, store as never, {} as never), /checkpoint failed/);
});

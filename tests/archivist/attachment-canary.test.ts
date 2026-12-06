import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { S3Client } from '@aws-sdk/client-s3';
process.env.DISCORD_BOT_TOKEN ||= 'test-token';
const { config } = await import('../../src/config.js');
const { parseAttachmentCopyControl } = await import('../../src/archivist/attachmentCopyControl.js');
const { runAttachmentCanary, startAttachmentCopyWorker, attachmentCopyStatus } = await import('../../src/archivist/workers.js');
const { ArchiveStore } = await import('../../src/archivist/store.js');

const plan = (overrides = {}) => ({ mode: 'canary' as const, runId: 'approved-test-1', attachmentIds: [1], maxFiles: 3, maxBytes: 10, ...overrides });
const row = (id: number, size: number | null = 2) => ({ id, message_id: `message-${id}`,
  discord_url: `https://cdn.discordapp.com/attachments/channel/attachment-${id}/file.png`,
  filename: 'file.png', content_type: null, size_bytes: size, copy_attempts: 0 });

// Native fetch uses a byte stream. Use the same BYOB contract in offline tests,
// including an oversized underlying chunk that must not escape the read view.
const bytesResponse = (body: string, init: ResponseInit = {}, onCancel = () => {}) => new Response(new ReadableStream({
  type: 'bytes',
  start(controller) {
    if (body.length) controller.enqueue(new TextEncoder().encode(body));
    controller.close();
  },
  cancel: onCancel,
}), init);

const fixture = (rows: ReturnType<typeof row>[]) => {
  const claims = new Set<string>();
  const completed: any[] = [];
  const copied: Array<{ id: number; key: string }> = [];
  const failed: Array<{ id: number; error: string }> = [];
  const selected: number[][] = [];
  const uploaded: any[] = [];
  const store = {
    guildId: 'guild',
    claimAttachmentCanary: async (request: ReturnType<typeof plan>) => {
      if (claims.has(request.runId)) return false;
      claims.add(request.runId); return true;
    },
    listCanaryAttachments: async (ids: number[]) => { selected.push(ids); return rows; },
    listUncopiedAttachments: async () => assert.fail('canary must never select the continuous backlog'),
    getAttachmentMessageScope: async () => ({ guildId: 'guild', channelId: 'channel' }),
    markAttachmentCopied: async (id: number, key: string) => { copied.push({ id, key }); },
    markAttachmentCopyFailed: async (id: number, _attempts: number, error: string) => { failed.push({ id, error }); },
    completeAttachmentCanary: async (_id: string, result: unknown) => { completed.push(result); },
  };
  return { store, claims, completed, copied, failed, selected, uploaded,
    objectClient: { send: async (command: unknown) => { uploaded.push(command); } } };
};

const workerConfig = (t: TestContext, overrides = {}) => {
  const saved = { ...config };
  const savedStatus = { ...attachmentCopyStatus };
  Object.assign(config, {
    archiveAttachmentCopyMode: 'canary', archiveAttachmentCanaryRunId: 'approved-test-1',
    archiveAttachmentCanaryIds: '1,2,3', archiveAttachmentCanaryMaxFiles: 3, archiveAttachmentCanaryMaxBytes: 10,
    archiveObjectAccessKey: 'dummy', archiveObjectSecretKey: 'dummy', ...overrides,
  });
  Object.assign(attachmentCopyStatus, { running: false, lastError: null, lastCanary: null, lastBatch: null });
  t.after(() => { Object.assign(config, saved); Object.assign(attachmentCopyStatus, savedStatus); });
};

test('copying defaults to disabled and malformed canary authority never becomes continuous', () => {
  assert.equal(config.archiveAttachmentCopyMode, 'disabled');
  assert.deepEqual(parseAttachmentCopyControl(config), { mode: 'disabled' });
  for (const patch of [
    { archiveAttachmentCopyMode: 'canri' },
    { archiveAttachmentCopyMode: 'canary', archiveAttachmentCanaryRunId: null },
    { archiveAttachmentCopyMode: 'canary', archiveAttachmentCanaryRunId: 'run', archiveAttachmentCanaryIds: '1,1' },
    { archiveAttachmentCopyMode: 'canary', archiveAttachmentCanaryRunId: 'run', archiveAttachmentCanaryIds: '1,2,3,4' },
    { archiveAttachmentCopyMode: 'canary', archiveAttachmentCanaryRunId: 'run', archiveAttachmentCanaryIds: '1e2' },
    { archiveAttachmentCopyMode: 'canary', archiveAttachmentCanaryRunId: 'run', archiveAttachmentCanaryIds: '9007199254740992' },
    { archiveAttachmentCopyMode: 'canary', archiveAttachmentCanaryRunId: 'run', archiveAttachmentCanaryIds: '1', archiveAttachmentCanaryMaxFiles: 0 },
    { archiveAttachmentCopyMode: 'canary', archiveAttachmentCanaryRunId: 'run', archiveAttachmentCanaryIds: '1', archiveAttachmentCanaryMaxBytes: 10485761 },
    { archiveAttachmentCopyMode: 'canary', archiveAttachmentCanaryRunId: 'run', archiveAttachmentCanaryIds: '1', archiveAttachmentCanaryMaxBytes: NaN },
  ]) assert.throws(() => parseAttachmentCopyControl({ ...config, ...patch }));
});

test('disabled and invalid modes do not query, download, upload, or schedule a worker', async (t) => {
  workerConfig(t, { archiveAttachmentCopyMode: 'disabled' });
  t.mock.method(globalThis, 'fetch', async () => assert.fail('download while disabled'));
  t.mock.method(globalThis, 'setTimeout', () => assert.fail('timer while disabled'));
  t.mock.method(console, 'warn', () => {});
  const store = new Proxy({}, { get: () => assert.fail('store access while disabled') });
  await startAttachmentCopyWorker({} as never, store as never);
  assert.equal(attachmentCopyStatus.running, false);
  config.archiveAttachmentCopyMode = 'canri';
  await startAttachmentCopyWorker({} as never, store as never);
  assert.equal(attachmentCopyStatus.mode, 'disabled');
  assert.match(attachmentCopyStatus.lastError!, /Invalid/);
});

test('one-shot canary copies only selected IDs, stops without a timer, and cannot rerun after restart', async (t) => {
  workerConfig(t);
  const f = fixture([row(1), row(2), row(3), row(999)]);
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => { downloads++; return bytesResponse('ok'); });
  t.mock.method(globalThis, 'setTimeout', () => assert.fail('canary must not reschedule'));
  t.mock.method(console, 'warn', () => {});
  t.mock.method(S3Client.prototype, 'send', async function (command: unknown) {
    assert.equal(await this.config.maxAttempts(), 1);
    f.uploaded.push(command);
  });
  await startAttachmentCopyWorker({} as never, f.store as never);
  assert.equal(attachmentCopyStatus.running, false);
  assert.equal(attachmentCopyStatus.mode, 'canary');
  assert.equal(attachmentCopyStatus.lastCanary?.bytesRead, 6);
  assert.equal(attachmentCopyStatus.lastCanary?.bytesUploaded, 6);
  assert.deepEqual(f.selected, [[1, 2, 3]]);
  assert.deepEqual(f.copied.map(x => x.id), [1, 2, 3]);
  assert.equal(f.copied[0].key, 'guild/channel/message-1/1-file.png');
  assert.equal(f.uploaded.length, 3);
  // The second startup has a fresh in-memory running=false state, but shares
  // the persistent run claim. No metadata query or external request repeats.
  await startAttachmentCopyWorker({} as never, f.store as never);
  assert.match(attachmentCopyStatus.lastError!, /already claimed/);
  assert.equal(downloads, 3);
  assert.equal(f.selected.length, 1);
});

test('unknown, oversized, and missing selected rows are reported without downloading or changing their metadata', async (t) => {
  const f = fixture([row(1, null), row(2, 11), row(3, 2)]);
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => { downloads++; return bytesResponse('ok'); });
  const result = await runAttachmentCanary({} as never, f.store as never, f.objectClient as never,
    plan({ attachmentIds: [1, 2, 3, 4], maxFiles: 4 }));
  assert.equal(downloads, 1);
  assert.deepEqual(result.skipped.map(x => [x.attachmentId, x.reason]), [
    [1, 'size is unknown or invalid'], [2, 'size exceeds remaining byte budget'], [4, 'missing or already copied'],
  ]);
  assert.deepEqual(f.copied.map(x => x.id), [3]);
  assert.equal(f.failed.length, 0);
});

test('an oversized actual body is read only up to the shared budget, aborted, and never uploaded', async (t) => {
  const f = fixture([row(1, 2), row(2, 2)]);
  let signal: AbortSignal | undefined;
  let downloads = 0;
  let cancelled = false;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    downloads++; signal = init?.signal as AbortSignal;
    return bytesResponse('x'.repeat(100_000), {}, () => { cancelled = true; });
  });
  const result = await runAttachmentCanary({} as never, f.store as never, f.objectClient as never,
    plan({ attachmentIds: [1, 2], maxBytes: 4 }));
  assert.equal(result.bytesRead, 4);
  assert.equal(result.failed, 1);
  assert.equal(downloads, 1);
  assert.equal(signal?.aborted, true);
  assert.equal(cancelled, true);
  assert.equal(f.uploaded.length, 0);
  assert.deepEqual(result.skipped, [{ attachmentId: 2, reason: 'size exceeds remaining byte budget' }]);
  assert.match(f.failed[0].error, /budget exhausted/);
});

test('out-of-scope selected IDs cannot download or mutate another guild attachment, even its failure metadata', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => assert.fail('out-of-scope download'));
  for (const scope of [null, { guildId: 'another-guild', channelId: 'channel' }]) {
    const f = fixture([row(1)]);
    f.store.getAttachmentMessageScope = async () => scope as never;
    const result = await runAttachmentCanary({} as never, f.store as never, f.objectClient as never, plan());
    assert.equal(result.attempted, 0);
    assert.equal(result.failed, 0);
    assert.equal(result.bytesRead, 0);
    assert.deepEqual(result.skipped, [{ attachmentId: 1, reason: 'message scope is unavailable or outside the archived guild' }]);
    assert.equal(f.uploaded.length, 0);
    assert.equal(f.copied.length, 0);
    assert.equal(f.failed.length, 0);
  }
});

test('a failed error response consumes the budget before the next selected file', async (t) => {
  const f = fixture([row(1, 1), row(2, 3)]);
  let downloads = 0;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async () => { downloads++; return bytesResponse('err', { status: 500 }); });
  const result = await runAttachmentCanary({} as never, f.store as never, f.objectClient as never,
    plan({ attachmentIds: [1, 2], maxBytes: 5 }));
  assert.equal(downloads, 1);
  assert.equal(result.bytesRead, 3);
  assert.equal(result.failed, 1);
  assert.equal(result.skipped[0].attachmentId, 2);
});

test('expired and refreshed URL responses use one cumulative byte allowance', async (t) => {
  const f = fixture([row(1, 3)]);
  let downloads = 0;
  let options: unknown;
  t.mock.method(globalThis, 'fetch', async () => ++downloads === 1
    ? bytesResponse('no', { status: 404 }) : bytesResponse('yes'));
  const client = { channels: { fetch: async () => ({ guildId: 'guild', isTextBased: () => true,
    messages: { fetch: async (value: unknown) => {
      options = value;
      return { attachments: new Map([['attachment-1', { name: 'file.png', url: row(1).discord_url + '?fresh=1' }]]) };
    } },
  }) } };
  const result = await runAttachmentCanary(client as never, f.store as never, f.objectClient as never, plan({ maxBytes: 6 }));
  assert.equal(result.bytesRead, 5);
  assert.equal(result.bytesUploaded, 3);
  assert.equal(result.copied, 1);
  assert.deepEqual(options, { message: 'message-1', force: true, cache: false });
});

test('oversized Content-Length cancels before body consumption', async (t) => {
  const f = fixture([row(1)]);
  let cancelled = false;
  let signal: AbortSignal | undefined;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    signal = init?.signal as AbortSignal;
    return bytesResponse('ok', { headers: { 'content-length': '1000' } }, () => { cancelled = true; });
  });
  const result = await runAttachmentCanary({} as never, f.store as never, f.objectClient as never, plan());
  assert.equal(result.bytesRead, 0);
  assert.equal(result.failed, 1);
  assert.equal(cancelled, true);
  assert.equal(signal?.aborted, true);
  assert.equal(f.uploaded.length, 0);
});

test('metadata mismatch consumes bytes but cannot publish a false successful object key', async (t) => {
  const f = fixture([row(1, 2), row(2, 2)]);
  let downloads = 0;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async () => bytesResponse(++downloads === 1 ? 'bad' : 'ok'));
  const result = await runAttachmentCanary({} as never, f.store as never, f.objectClient as never, plan({ attachmentIds: [1, 2], maxBytes: 6 }));
  assert.equal(result.bytesRead, 5);
  assert.equal(result.bytesUploaded, 2);
  assert.equal(result.failed, 1);
  assert.deepEqual(f.copied.map(x => x.id), [2]);
  assert.match(f.failed[0].error, /size differs/);
});

test('lack of BYOB support fails closed instead of falling back to an unbounded arrayBuffer', async (t) => {
  const f = fixture([row(1)]);
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('ok')); controller.close(); },
  })));
  const result = await runAttachmentCanary({} as never, f.store as never, f.objectClient as never, plan());
  assert.equal(result.bytesRead, 0);
  assert.equal(result.failed, 1);
  assert.equal(f.uploaded.length, 0);
  assert.match(f.failed[0].error, /bounded byte reads/);
});

test('exact allowance exhaustion does not probe one extra byte to discover EOF', async (t) => {
  const f = fixture([row(1, 4)]);
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async () => bytesResponse('four'));
  const result = await runAttachmentCanary({} as never, f.store as never, f.objectClient as never, plan({ maxBytes: 4 }));
  assert.equal(result.bytesRead, 4);
  assert.equal(result.failed, 1);
  assert.equal(f.uploaded.length, 0);
});

test('claim errors block even the target query and do not release the approval for automatic retries', async (t) => {
  const f = fixture([row(1)]);
  t.mock.method(globalThis, 'fetch', async () => assert.fail('download before successful claim'));
  f.store.claimAttachmentCanary = async () => { throw new Error('claim DB unavailable'); };
  await assert.rejects(runAttachmentCanary({} as never, f.store as never, f.objectClient as never, plan()), /claim DB unavailable/);
  assert.equal(f.selected.length, 0);
  assert.equal(f.completed.length, 0);
});

test('failed object and retry checkpoints stop subsequent files and retain the claimed run', async (t) => {
  const f = fixture([row(1), row(2)]);
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => { downloads++; return bytesResponse('ok'); });
  f.store.markAttachmentCopied = async () => { throw new Error('object receipt unavailable'); };
  f.store.markAttachmentCopyFailed = async () => { throw new Error('retry checkpoint unavailable'); };
  const result = await runAttachmentCanary({} as never, f.store as never, f.objectClient as never, plan({ attachmentIds: [1, 2] }));
  assert.equal(downloads, 1);
  assert.equal(result.bytesUploaded, 2);
  assert.equal(result.copied, 0);
  assert.match(result.error!, /retry checkpoint unavailable/);
  assert.equal(f.claims.size, 1);
  assert.equal(f.completed.length, 1);
});

test('uncertain completion cannot replay the same run on another startup', async (t) => {
  const f = fixture([row(1)]);
  let downloads = 0;
  t.mock.method(globalThis, 'fetch', async () => { downloads++; return bytesResponse('ok'); });
  f.store.completeAttachmentCanary = async () => { throw new Error('completion unavailable'); };
  await assert.rejects(runAttachmentCanary({} as never, f.store as never, f.objectClient as never, plan()), /completion unavailable/);
  await assert.rejects(runAttachmentCanary({} as never, f.store as never, f.objectClient as never, plan()), /already claimed/);
  assert.equal(downloads, 1);
});

test('continuous copying schedules the next batch only when explicitly selected', async (t) => {
  workerConfig(t, { archiveAttachmentCopyMode: 'continuous' });
  let scheduled = 0;
  t.mock.method(globalThis, 'setTimeout', () => { scheduled++; return { unref() {} } as NodeJS.Timeout; });
  await startAttachmentCopyWorker({} as never, { listUncopiedAttachments: async () => [] } as never);
  assert.equal(attachmentCopyStatus.mode, 'continuous');
  assert.equal(attachmentCopyStatus.running, true);
  assert.equal(scheduled, 1);
});

test('store treats only a unique run conflict as already claimed; other DB failures propagate', async () => {
  const store = Object.create(ArchiveStore.prototype);
  store.guildId = 'guild';
  let error: any = { code: '23505', message: 'duplicate' };
  store.db = { from: () => ({ insert: async () => ({ error }) }) };
  assert.equal(await store.claimAttachmentCanary(plan()), false);
  error = { code: '42501', message: 'permission denied' };
  await assert.rejects(store.claimAttachmentCanary(plan()), /permission denied/);
  error = null;
  assert.equal(await store.claimAttachmentCanary(plan()), true);
});

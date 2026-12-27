/**
 * 2026-12-11 23:17 UTC incident: one sync_youtube_sources job awaited a
 * Discord send / receipt write that never settled and held the job queue for
 * 8+ hours. These tests pin the guards added afterwards:
 * - withDeadline / createTimeoutFetch bound awaits that have no timeout;
 * - a YouTube row that hangs is recorded as failed and the tick finishes;
 * - a failing RSS feed falls back to the Data API uploads playlist;
 * - a 402 from the primary model opens a payment circuit (no repeat calls).
 * No real network: every fetch is mocked.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.YOUTUBE_COMMUNITY_ENABLED = 'false';
process.env.YOUTUBE_DATA_API_KEY = 'test-data-api-key';
process.env.YOUTUBE_ROW_TIMEOUT_MS = '50';
process.env.YOUTUBE_FETCH_TIMEOUT_MS = '300';

const { withDeadline, createTimeoutFetch, DeadlineExceededError } = await import('../../src/utils/deadline.js');
const { runYouTubeMonitorTick, getYouTubeMonitorStatus } = await import('../../src/youtubeMonitor.js');
const {
  withFallback,
  isPaymentRequiredError,
  primaryProviderKey,
  isPrimaryPaymentBlocked,
  resetPaymentCircuitForTests,
} = await import('../../src/aiMiddleware.js');
const { getJobDeadlineMs } = await import('../../src/jobDeadlines.js');

const CHANNEL = 'UC6dN6Rilzh9KmzymxnZGslg';

const hangUntilAborted = (init?: RequestInit): Promise<Response> => new Promise((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
});

test('withDeadline rejects a promise that never settles and passes through values', async () => {
  await assert.rejects(
    withDeadline(new Promise(() => {}), 20, 'never'),
    (error: unknown) => error instanceof DeadlineExceededError && /never exceeded 20ms/.test(error.message),
  );
  assert.equal(await withDeadline(Promise.resolve(7), 20, 'value'), 7);
});

test('createTimeoutFetch aborts a stalled request and still honours a caller signal', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_input: RequestInfo | URL, init?: RequestInit) => hangUntilAborted(init));
  const timedFetch = createTimeoutFetch(30);
  await assert.rejects(timedFetch('https://example.supabase.co/rest/v1/x'));

  const caller = new AbortController();
  const pending = createTimeoutFetch(60_000)('https://example.supabase.co/rest/v1/x', { signal: caller.signal });
  caller.abort(new Error('caller aborted'));
  await assert.rejects(pending, /caller aborted/);
});

test('a YouTube row that hangs is recorded as failed and the tick still finishes', async (t) => {
  const patches: any[] = [];
  const rows = [{
    id: 41,
    url: `https://www.youtube.com/channel/${CHANNEL}#videos`,
    name: 'youtube-videos',
    channel_id: 'discord-channel',
    is_active: true,
    last_post_id: 'known',
  }];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://www.youtube.com/feeds/videos.xml')) return hangUntilAborted(init);
    assert.ok(url.startsWith('https://example.supabase.co/rest/v1/sources'), `unexpected network request: ${url}`);
    if (init?.method === 'PATCH') {
      patches.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json' } });
  });

  const started = Date.now();
  await runYouTubeMonitorTick({} as never);
  const status = getYouTubeMonitorStatus();
  assert.ok(Date.now() - started < 250, 'tick must not wait for the hung row');
  assert.equal(status.lastTickStatus, 'error');
  assert.equal(status.lastTickFailed, 1);
  assert.equal(patches.length, 1);
  assert.equal(patches[0].last_check_status, 'error');
  assert.match(patches[0].last_check_error, /youtube row 41 exceeded 50ms/);
});

test('a 403 from the RSS feed falls back to the Data API uploads playlist', async (t) => {
  const requested: string[] = [];
  const rows = [{
    id: 42,
    url: `https://www.youtube.com/channel/${CHANNEL}#videos`,
    name: 'youtube-videos',
    channel_id: 'discord-channel',
    is_active: true,
    last_post_id: 'newest-video',
  }];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(Math, 'random', () => 1);
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requested.push(url.split('?')[0]!);
    if (url.startsWith('https://www.youtube.com/feeds/videos.xml')) return new Response('forbidden', { status: 403 });
    if (url.startsWith('https://www.googleapis.com/youtube/v3/channels')) {
      return Response.json({ items: [{ id: CHANNEL, contentDetails: { relatedPlaylists: { uploads: 'UU-uploads' } } }] });
    }
    if (url.startsWith('https://www.googleapis.com/youtube/v3/playlistItems')) {
      return Response.json({ items: [{
        snippet: { title: 'Newest', channelTitle: 'Channel', publishedAt: '2026-12-11T00:00:00Z' },
        contentDetails: { videoId: 'newest-video', videoPublishedAt: '2026-12-11T00:00:00Z' },
      }] });
    }
    assert.ok(url.startsWith('https://example.supabase.co/rest/v1/sources'), `unexpected network request: ${url}`);
    if (init?.method === 'PATCH') return new Response(null, { status: 204 });
    return new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json' } });
  });

  await runYouTubeMonitorTick({} as never);
  const status = getYouTubeMonitorStatus();
  assert.equal(status.lastTickStatus, 'success');
  assert.equal(status.lastTickFailed, 0);
  assert.ok(requested.includes('https://www.googleapis.com/youtube/v3/playlistItems'));
});

test('research jobs keep the AI-Q budget; other jobs get the generic ceiling', () => {
  assert.equal(getJobDeadlineMs('sync_youtube_sources'), 15 * 60_000);
  assert.ok(getJobDeadlineMs('research_user_dm_poll') > 45 * 60_000);
});

test('a 402 from the primary opens the payment circuit and skips the primary', async (t) => {
  t.mock.method(console, 'warn', () => {});
  resetPaymentCircuitForTests();
  assert.equal(primaryProviderKey('gemini-3.5-flash-lite'), 'gemini');
  assert.equal(primaryProviderKey('nvidia:fixture'), 'nvidia');
  assert.ok(isPaymentRequiredError(Object.assign(new Error('x'), { statusCode: 402 })));
  assert.ok(isPaymentRequiredError(new Error('Your prepayment credits are depleted.')));
  assert.ok(!isPaymentRequiredError(Object.assign(new Error('rate'), { statusCode: 429 })));

  const { createGoogle } = await import('@ai-sdk/google');
  const specificationVersion = (createGoogle({ apiKey: 'unused' })('gemini-test') as any).specificationVersion;
  let primaryCalls = 0;
  let fallbackCalls = 0;
  const result = {
    content: [{ type: 'text', text: 'ok' }],
    finishReason: 'stop',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    warnings: [],
  };
  const primary = {
    specificationVersion, provider: 'google', modelId: 'gemini-test', supportedUrls: {},
    doGenerate: async () => {
      primaryCalls += 1;
      throw Object.assign(new Error('Your prepayment credits are depleted.'), { statusCode: 402 });
    },
    doStream: async () => { throw new Error('unused'); },
  };
  const fallback = {
    specificationVersion, provider: 'nvidia', modelId: 'nvidia-test', supportedUrls: {},
    doGenerate: async () => { fallbackCalls += 1; return result; },
    doStream: async () => { throw new Error('unused'); },
  };
  const wrapped = withFallback(primary, fallback, { fromModelId: 'gemini-test', toModelId: 'nvidia:test', paymentCooldownMs: 60_000 });

  const first = await wrapped.doGenerate({ prompt: [] });
  const second = await wrapped.doGenerate({ prompt: [] });
  assert.equal(primaryCalls, 1, 'primary must not be retried while the circuit is open');
  assert.equal(fallbackCalls, 2);
  assert.equal(first.providerMetadata?.muel?.fallback_used, true);
  assert.equal(second.providerMetadata?.muel?.fallback_used, true);
  assert.ok(isPrimaryPaymentBlocked('gemini'));
  resetPaymentCircuitForTests();
});

import './gemini-batch.test.js';

test('Gemini Batch scaffold is disabled before touching storage or network', async () => {
  const { processGeminiBatchWorkerJob } = await import('../../src/geminiBatchStore.js');
  const db = { from: () => { throw new Error('unexpected DB access'); } } as never;
  await assert.rejects(processGeminiBatchWorkerJob(db, 'gemini_batch_submit', { batchId: 'bad' }), /Batch disabled/);
});

import './gemini-batch-rest.test.js';

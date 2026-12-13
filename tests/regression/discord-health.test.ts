import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Routes, type Client } from 'discord.js';

process.env.DISCORD_BOT_TOKEN ||= 'test-token';
const { createRuntimeHttpServer } = await import('../../src/runtimeHttpServer.js');
const {
  recordDiscordRetryAfter,
  getDiscordRetryAt,
  usePublicDiscordGateway,
} = await import('../../src/discordConnection.js');

const originalRoutes: string[] = [];
const gatewayClient = {
  rest: {
    get: async (route: string) => {
      originalRoutes.push(route);
      return { original: true };
    },
  },
} as unknown as Client;
usePublicDiscordGateway(gatewayClient, 'test', async () => new Response(
  JSON.stringify({ url: 'wss://gateway.discord.gg/' }),
  { status: 200, headers: { 'content-type': 'application/json' } },
));
const gatewayInfo = await gatewayClient.rest.get(Routes.gatewayBot()) as {
  url: string;
  shards: number;
  session_start_limit: { remaining: number; max_concurrency: number };
};
assert.equal(gatewayInfo.url, 'wss://gateway.discord.gg/');
assert.equal(gatewayInfo.shards, 1);
assert.equal(gatewayInfo.session_start_limit.remaining, 1);
assert.equal(gatewayInfo.session_start_limit.max_concurrency, 1);
assert.deepEqual(originalRoutes, [Routes.gatewayBot()], 'authenticated Gateway Bot must be attempted first');
await gatewayClient.rest.get('/users/@me');
assert.deepEqual(originalRoutes, [Routes.gatewayBot(), '/users/@me'], 'other REST routes must remain unchanged');

// MUE-58: a real session budget must be passed through untouched — discord.js
// uses it to decide whether an Identify is affordable, and Discord resets the
// bot token when the daily budget is exceeded.
const realBudget = {
  url: 'wss://gateway.discord.gg',
  shards: 1,
  session_start_limit: { total: 1000, remaining: 3, reset_after: 12_345, max_concurrency: 1 },
};
let publicFetches = 0;
const budgetClient = { rest: { get: async () => realBudget } } as unknown as Client;
usePublicDiscordGateway(budgetClient, 'budget-test', async () => {
  publicFetches += 1;
  return new Response(JSON.stringify({ url: 'wss://gateway.discord.gg/' }), { status: 200 });
});
assert.deepEqual(await budgetClient.rest.get(Routes.gatewayBot()), realBudget, 'real session_start_limit must not be fabricated');
assert.equal(publicFetches, 0, 'public gateway must not be consulted when the real budget is available');

// A hung authenticated call (shared-IP rate limit) must not block startup.
let slowSignal: AbortSignal | undefined;
const slowClient = {
  rest: { get: (_route: string, options?: { signal?: AbortSignal }) => { slowSignal = options?.signal; return new Promise(() => {}); } },
} as unknown as Client;
usePublicDiscordGateway(slowClient, 'slow-test', async () => new Response(
  JSON.stringify({ url: 'wss://gateway.discord.gg/' }),
  { status: 200 },
), 20);
const slowInfo = await slowClient.rest.get(Routes.gatewayBot()) as { url: string; session_start_limit: { remaining: number } };
assert.equal(slowInfo.url, 'wss://gateway.discord.gg/');
assert.equal(slowInfo.session_start_limit.remaining, 1, 'timeout falls back to the synthetic single-shard budget');
assert.equal(slowSignal?.aborted, true, 'the timed-out authenticated request must be aborted, not left in flight');

// A pending Retry-After skips the authenticated attempt entirely.
const pendingRoutes: string[] = [];
const pendingClient = {
  rest: { get: async (route: string) => { pendingRoutes.push(route); return realBudget; } },
} as unknown as Client;
recordDiscordRetryAfter('pending-test', '600');
usePublicDiscordGateway(pendingClient, 'pending-test', async () => new Response(
  JSON.stringify({ url: 'wss://gateway.discord.gg/' }),
  { status: 200 },
));
const pendingInfo = await pendingClient.rest.get(Routes.gatewayBot()) as { shards: number; session_start_limit: { remaining: number } };
assert.deepEqual(pendingRoutes, [], 'a pending Retry-After must not spend another authenticated call');
assert.equal(pendingInfo.shards, 1);
assert.equal(pendingInfo.session_start_limit.remaining, 1, 'skipped discovery must still yield the synthetic single-shard budget');
recordDiscordRetryAfter('pending-test', '0');

const fallbackClient = {
  rest: { get: async () => ({ original: true }) },
} as unknown as Client;
usePublicDiscordGateway(fallbackClient, 'fallback-test', async () => new Response(
  JSON.stringify({ url: 'https://attacker.invalid/' }),
  { status: 200, headers: { 'content-type': 'application/json' } },
));
const fallbackInfo = await fallbackClient.rest.get(Routes.gatewayBot()) as { url: string };
assert.equal(fallbackInfo.url, 'wss://gateway.discord.gg');

recordDiscordRetryAfter('probe', '60', 0);
assert.equal(getDiscordRetryAt('probe', 1), new Date(60_000).toISOString());
assert.equal(getDiscordRetryAt('probe', 60_000), null, 'an expired deadline must not mask a stuck login');
recordDiscordRetryAfter('date-probe', new Date(90_000).toUTCString(), 0);
assert.equal(getDiscordRetryAt('date-probe', 1), new Date(90_000).toISOString());
recordDiscordRetryAfter('invalid-probe', 'invalid', 0);
assert.equal(getDiscordRetryAt('invalid-probe', 1), null);

let muelReady = false;
let gomdoriReady = false;
const client = { isReady: () => muelReady } as Client;
const gomdoriClient = { isReady: () => gomdoriReady } as Client;
const dependencies = {
  client,
  gomdoriClient,
  getRuntimeStatus: () => ({
    ok: false,
    degradedReasons: ['supabase_test_failure'],
    youtubeMonitor: { lastTickMessage: 'hidden-detail' },
    jobWorker: { lastProcessedJobId: 'hidden-job', lastError: 'hidden-detail' },
    archivist: { channelHistoryReconcile: { channelIds: ['hidden-channel'] }, lastError: 'hidden-error' },
    commands: { registered: ['hidden-command'] },
    supabaseRestriction: { reason: 'hidden-reason' },
  }),
};

const server = createRuntimeHttpServer(dependencies);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
try {
  for (const path of ['/', '/ready', '/ready?probe=1', '/unknown']) {
    const response = await fetch(baseUrl + path);
    assert.equal(response.status, path === '/' ? 200 : path === '/unknown' ? 404 : 503);
    assert.match(response.headers.get('cache-control') ?? '', /no-store/);
    const body = await response.json();
    assert.doesNotMatch(JSON.stringify(body), /hidden-|loginError|channelIds|lastProcessedJobId|registered/);
    if (path !== '/unknown') assert.deepEqual(body.degradedReasons, ['supabase_test_failure']);
  }
  const saved = process.env.MUEL_ADMIN_TOKEN;
  try {
    process.env.MUEL_ADMIN_TOKEN = 'test-fixture';
    const admin = baseUrl + '/admin/reregister-commands';
    assert.equal((await fetch(admin + '?token=test-fixture', { method: 'POST' })).status, 404);
    assert.equal((await fetch(admin, { method: 'POST', headers: { authorization: 'Bearer test-invalid' } })).status, 403);
    // Gateway is deliberately offline. This checks authentication without publishing anything.
    assert.equal((await fetch(admin, { method: 'POST', headers: { authorization: 'Bearer test-fixture' } })).status, 503);
  } finally {
    if (saved === undefined) delete process.env.MUEL_ADMIN_TOKEN;
    else process.env.MUEL_ADMIN_TOKEN = saved;
  }
  assert.equal((await fetch(`${baseUrl}/live`)).status, 200);
  assert.equal((await fetch(`${baseUrl}/health`)).status, 503, 'pending login must fail deployment health');
  recordDiscordRetryAfter('muel', '60');
  assert.equal((await fetch(`${baseUrl}/health`)).status, 503, 'one rate limit must not hide another unexplained pending login');
  recordDiscordRetryAfter('gomdori', '60');
  const waiting = await fetch(`${baseUrl}/health`);
  assert.equal(waiting.status, 200, 'the platform must let a rate-limited process wait instead of restarting it');
  assert.equal((await waiting.json()).waitingForDiscord, true);
  assert.equal((await fetch(`${baseUrl}/ready`)).status, 503, 'rate-limit waiting is not command readiness');
  recordDiscordRetryAfter('muel', '0');
  recordDiscordRetryAfter('gomdori', '0');
  assert.equal((await fetch(`${baseUrl}/health`)).status, 503);
  muelReady = true;
  assert.equal((await fetch(`${baseUrl}/health`)).status, 503, 'configured Gomdori must also connect');
  gomdoriReady = true;
  const healthy = await fetch(`${baseUrl}/health`);
  assert.equal(healthy.status, 200);
  assert.equal(await healthy.text(), 'OK');
  assert.equal((await fetch(`${baseUrl}/ready`)).status, 503, 'DB degradation stays separate from gateway health');
  muelReady = false;
  assert.equal((await fetch(`${baseUrl}/health`)).status, 503, 'a disconnected gateway must fail health again');
} finally {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

dependencies.gomdoriClient = null as unknown as Client;
muelReady = true;
const muelOnlyServer = createRuntimeHttpServer(dependencies);
muelOnlyServer.listen(0, '127.0.0.1');
await once(muelOnlyServer, 'listening');
try {
  const response = await fetch(`http://127.0.0.1:${(muelOnlyServer.address() as AddressInfo).port}/health`);
  assert.equal(response.status, 200, 'an unconfigured optional bot must not fail health');
} finally {
  await new Promise<void>((resolve, reject) => muelOnlyServer.close((error) => error ? reject(error) : resolve()));
}
console.log('Discord gateway health HTTP regressions passed.');

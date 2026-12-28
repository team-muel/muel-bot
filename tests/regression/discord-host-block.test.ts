import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Client, RateLimitError } from 'discord.js';
process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.ENABLE_JOB_WORKER = 'false';
const block = await import('../../src/discordHostBlock.js');
const { runYouTubeMonitorTick, getYouTubeMonitorStatus } = await import('../../src/youtubeMonitor.js');
const { deliverCommunityMessages } = await import('../../src/youtubeCommunityCard.js');

// Shape observed in production on 2026-12-27 11:43:37 UTC: no rate-limit headers.
const hostBlock = (seconds = 3544) => new Response('blocked', { status: 429, headers: { 'retry-after': String(seconds) } });
const ok = (body: unknown = { id: 'message', channel_id: 'channel' }) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

const guardedClient = (respond: () => Response | Promise<Response>) => {
  const client = new Client({ intents: [] });
  client.rest.setToken('test-token');
  client.rest.options.makeRequest = (async () => respond()) as never;
  block.installDiscordHostBlockGuard(client);
  return client;
};
const post = (client: Client) => client.rest.post('/channels/123456789012345678/messages', { body: { content: 'x' } });

beforeEach(() => block.resetDiscordHostBlockForTests());

test('a host-level 429 is remembered until Retry-After, then expires', (t) => {
  t.mock.method(console, 'warn', () => {});
  const now = Date.parse('2026-12-27T11:43:37Z');
  block.observeDiscordResponse(hostBlock(), now);
  assert.equal(block.getDiscordBlockedUntil(now), now + 3_544_000);
  assert.equal(block.getDiscordBlockedUntil(now + 3_544_000), null);
  block.observeDiscordResponse(ok(), now + 1000);
  assert.equal(block.getDiscordBlockedUntil(now + 1000), null, 'an accepted request proves the block ended');
});

test('ordinary Discord rate limits and short waits are not host-level blocks', () => {
  block.observeDiscordResponse(new Response(null, { status: 429, headers: { 'retry-after': '900', 'x-ratelimit-scope': 'shared' } }));
  block.observeDiscordResponse(hostBlock(5));
  block.observeDiscordResponse(new Response(null, { status: 403 }));
  assert.equal(block.getDiscordBlockedUntil(), null);
});

test('a refused send returns immediately with the retry time instead of sleeping', async (t) => {
  t.mock.method(console, 'warn', () => {});
  let requests = 0;
  const client = guardedClient(() => { requests += 1; return hostBlock(); });
  const before = Date.now();
  await assert.rejects(block.sendOrDefer(() => post(client)), (error: any) => {
    assert.ok(error instanceof block.DiscordSendDeferredError);
    assert.ok(error.retryAtMs >= before + 3_544_000);
    return true;
  });
  assert.equal(requests, 1);
});

test('an attempt that may have been accepted before the 429 is never reported as refused', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const responses = [new Response(null, { status: 502 }), hostBlock()];
  const client = guardedClient(() => responses.shift()!);
  await assert.rejects(block.sendOrDefer(() => post(client)), (error: unknown) =>
    error instanceof RateLimitError && !(error instanceof block.DiscordSendDeferredError));
});

test('other REST calls keep waiting inside discord.js', async () => {
  const client = guardedClient(() => ok());
  const reject = client.rest.options.rejectOnRateLimit as (data: { retryAfter: number }) => boolean;
  assert.equal(reject({ retryAfter: 3_544_000 }), false);
  await block.sendOrDefer(async () => {
    assert.equal(reject({ retryAfter: 3_544_000 }), true);
    assert.equal(reject({ retryAfter: 5_000 }), false, 'short waits are still handled by discord.js');
  });
});

test('community delivery releases a refused primary, but never one with a receipt', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const refusal = new block.DiscordSendDeferredError(Date.now() + 1000);
  const run = async (failAt: 'send' | 'overflow') => {
    const calls: string[] = [];
    const outcomes: any[] = [];
    await assert.rejects(deliverCommunityMessages([{ payload: {}, overflow: 'rest', layout: 'v1' } as never], {
      send: async () => { if (failAt === 'send') throw refusal; return 'message'; },
      record: async () => { calls.push('record'); },
      overflow: async () => { throw refusal; },
      complete: async () => { calls.push('complete'); },
      uncertain: async () => { calls.push('uncertain'); },
      release: async () => { calls.push('release'); },
      persist: async (outcome) => { outcomes.push(outcome); },
    }), refusal);
    return { calls, last: outcomes.at(-1).status };
  };
  assert.deepEqual(await run('send'), { calls: ['release'], last: 'deferred' });
  assert.deepEqual(await run('overflow'), { calls: ['record', 'uncertain'], last: 'uncertain' });
});

test('a blocked video is released, left alone during the block, and sent once when it ends', async (t) => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-27T12:03:17Z') });
  const source: any = { id: 4, url: 'https://youtube.com/channel/UCabcdefghijklmnopqrstuv', name: 'youtube-videos',
    channel_id: 'channel', guild_id: 'guild', user_id: null, is_active: true, last_post_id: 'old' };
  let ledger: any = null;
  t.mock.method(globalThis, 'fetch', async (input: any, init: any) => {
    const url = new URL(String(input));
    if (url.pathname === '/feeds/videos.xml') return new Response(['old', 'new'].map((id, i) =>
      `<entry><yt:videoId>${id}</yt:videoId><title>${id}</title><published>2026-12-0${i + 1}T00:00:00Z</published></entry>`).join(''));
    if (url.pathname === '/watch') return new Response('ordinary video');
    assert.equal(url.origin, 'https://example.supabase.co');
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (url.pathname.endsWith('/sources')) {
      if (init?.method === 'PATCH') { Object.assign(source, body); return new Response(null, { status: 204 }); }
      return json([source]);
    }
    if (url.pathname.endsWith('/muel_youtube_deliveries')) {
      if (!body) {
        if (url.searchParams.get('status')) return json([]); // orphan scan
        const single = new Headers(init?.headers).get('accept')?.includes('pgrst.object');
        return json(single ? { status: ledger.status } : ledger ? [{ status: ledger.status }] : []);
      }
      if (init.method === 'POST') {
        if (ledger) return json([]);
        ledger = body;
        return json([{ youtube_id: 'new' }]);
      }
      if (url.searchParams.get('status') !== `eq.${ledger.status}`) return json([]);
      ledger = { ...ledger, ...body };
      return json([{ youtube_id: 'new' }]);
    }
    return new Response(null, { status: 204 });
  });
  let blocked = true;
  let requests = 0;
  const client = guardedClient(() => { requests += 1; return blocked ? hostBlock(2364) : ok(); });
  const channel = { id: 'channel', type: 0, guildId: 'guild', send: async () => {
    const message: any = await post(client);
    return { id: message.id, channelId: 'channel' };
  } };
  const fake = { rest: client.rest, channels: { fetch: async () => channel } } as never;

  await runYouTubeMonitorTick(fake);
  assert.equal(ledger.status, 'released');
  assert.equal(source.last_post_id, 'old');
  assert.equal(source.last_check_status, 'deferred_discord_block');
  assert.equal(getYouTubeMonitorStatus().lastTickFailed, 0);
  assert.match(getYouTubeMonitorStatus().lastTickMessage!, /deferred=1/);

  t.mock.timers.setTime(Date.parse('2026-12-27T12:08:17Z'));
  await runYouTubeMonitorTick(fake);
  assert.equal(requests, 1, 'no message is attempted during the block');
  assert.equal(ledger.status, 'released');

  blocked = false;
  // The resume timer fires at the end of the block without another tick.
  t.mock.timers.tick(2364_000 - 300_000 + 3_000);
  for (let i = 0; i < 200 && ledger.status !== 'delivered'; i += 1) await new Promise(setImmediate);
  assert.equal(ledger.status, 'delivered');
  for (let i = 0; i < 50; i += 1) await new Promise(setImmediate);
  assert.equal(source.last_post_id, 'new');
  assert.equal(requests, 2);
  await runYouTubeMonitorTick(fake);
  assert.equal(requests, 2, 'the delivered video is never sent again');
});

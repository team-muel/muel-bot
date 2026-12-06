import assert from 'node:assert/strict';
import { test } from 'node:test';
process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.YOUTUBE_COMMUNITY_ENABLED = 'false';
const { recordSupabaseDataApiSuccess } = await import('../../src/serviceRestriction.js');
const { runYouTubeMonitorTick, getYouTubeMonitorStatus } = await import('../../src/youtubeMonitor.js');

test('row failures produce an error tick and disabled community is distinct from an empty result', async (t) => {
  const patches: any[] = [];
  const rows = [
    { id: 1, url: 'not-a-channel', name: 'youtube-videos', channel_id: 'channel', is_active: true },
    { id: 2, url: 'not-a-channel#posts', name: 'youtube-posts', channel_id: 'channel', is_active: true },
  ];
  t.mock.method(console, 'warn', () => {});
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    assert.ok(url.startsWith('https://example.supabase.co/rest/v1/sources'), `unexpected network request: ${url}`);
    if (init?.method === 'PATCH') {
      patches.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json' } });
  });
  await runYouTubeMonitorTick({} as never);
  const status = getYouTubeMonitorStatus();
  assert.equal(status.lastTickStatus, 'error');
  assert.equal(status.lastTickChecked, 2);
  assert.equal(status.lastTickSent, 0);
  assert.equal(status.lastTickFailed, 1);
  assert.match(status.lastTickMessage!, /failed=1/);
  assert.ok(patches.some(p => p.last_check_status === 'disabled_community'));
  assert.ok(patches.some(p => p.last_check_status === 'error'));
  assert.ok(!patches.some(p => 'last_post_id' in p || 'last_post_signature' in p), 'no failed source cursor may advance');
});

for (const failureMode of ['send', 'quota']) test(`an earlier delivered video remains counted after a later ${failureMode} failure`, async (t) => {
  t.after(() => recordSupabaseDataApiSuccess());
  const deliveries = new Map<string, any>();
  const sourcePatches: any[] = [];
  let sends = 0;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  const source = { id: 3, url: 'https://youtube.com/channel/UCabcdefghijklmnopqrstuv', name: 'youtube-videos', channel_id: 'channel', guild_id: 'guild', user_id: null, is_active: true, last_post_id: 'old' };
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/feeds/videos.xml') {
      return new Response(['old', 'first', 'second'].map((id, i) => `<entry><yt:videoId>${id}</yt:videoId><title>${id}</title><published>2026-12-0${i + 1}T00:00:00Z</published></entry>`).join(''));
    }
    if (url.pathname === '/watch') return new Response('ordinary video');
    assert.equal(url.origin, 'https://example.supabase.co', `unexpected network request: ${url}`);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (url.pathname.endsWith('/sources')) {
      if (init?.method === 'PATCH') { sourcePatches.push(body); return new Response(null, { status: 204 }); }
      return json([source]);
    }
    if (url.pathname.endsWith('/muel_youtube_items')) return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/muel_youtube_deliveries')) {
      if (body.youtube_id === 'second' && failureMode === 'quota') return new Response(JSON.stringify({ message: 'Payment Required' }), { status: 402, headers: { 'content-type': 'application/json' } });
      const id = body.youtube_id ?? url.searchParams.get('youtube_id')!.slice(3);
      deliveries.set(id, { ...deliveries.get(id), ...body });
      return json([{ youtube_id: id }]);
    }
    if (url.pathname.endsWith('/rpc/insert_weave_node')) return json(null);
    assert.fail(`unexpected database request: ${url}`);
  });
  const channel = { id: 'channel', type: 0, guildId: 'guild', send: async () => {
    sends += 1;
    if (sends === 2 && failureMode === 'send') throw new Error('second send failed');
    return { id: 'first-discord-message', channelId: 'channel' };
  } };
  await runYouTubeMonitorTick({ channels: { fetch: async () => channel } } as never);
  await new Promise(setImmediate);
  const status = getYouTubeMonitorStatus();
  assert.equal(status.lastTickStatus, failureMode === 'quota' ? 'restricted' : 'error');
  assert.equal(status.lastTickSent, 1);
  assert.equal(status.lastTickFailed, 1);
  assert.equal(deliveries.get('first').status, 'delivered');
  if (failureMode === 'send') {
    assert.equal(deliveries.get('second').status, 'uncertain');
    assert.equal(deliveries.get('second').delivered_at, null);
  } else assert.equal(deliveries.has('second'), false);
  assert.ok(sourcePatches.some(p => p.last_post_id === 'first'));
  assert.ok(!sourcePatches.some(p => p.last_post_id === 'second'));
});

for (const statusWriteFails of [false, true]) test(`upstream errors remain visible when status write is ${statusWriteFails ? 'restricted' : 'healthy'}`, async (t) => {
  t.after(() => recordSupabaseDataApiSuccess());
  t.mock.method(console, 'warn', () => {});
  const patches: any[] = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    if (url.includes('/feeds/videos.xml')) return new Response(null, { status: 503 });
    assert.ok(url.startsWith('https://example.supabase.co/rest/v1/sources'));
    if (init?.method === 'PATCH') { patches.push(JSON.parse(String(init.body))); return statusWriteFails ? new Response(JSON.stringify({ message: 'Payment Required' }), { status: 402, headers: { 'content-type': 'application/json' } }) : new Response(null, { status: 204 }); }
    return new Response(JSON.stringify([{ id: 4, channel_id: 'channel', name: 'youtube-videos', is_active: true, url: 'https://youtube.com/channel/UCabcdefghijklmnopqrstuv' }]), { headers: { 'content-type': 'application/json' } });
  });
  await runYouTubeMonitorTick({} as never);
  assert.equal(getYouTubeMonitorStatus().lastTickStatus, statusWriteFails ? 'restricted' : 'error');
  assert.equal(getYouTubeMonitorStatus().lastTickFailed, 1);
  assert.match(patches[0].last_check_error, /HTTP 503/);
});

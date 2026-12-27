import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PermissionFlagsBits } from 'discord.js';
process.env.DISCORD_BOT_TOKEN = 'test-token';
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-key';
process.env.YOUTUBE_COMMUNITY_ENABLED = 'false';
const { recordSupabaseDataApiSuccess } = await import('../../src/serviceRestriction.js');
const { runYouTubeMonitorTick, getYouTubeMonitorStatus, resolveOrphanClaimChannel, isExactVideoDeliveryMessage } = await import('../../src/youtubeMonitor.js');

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
      if (!body) {
        const id = url.searchParams.get('youtube_id')!.slice(3);
        return json(deliveries.has(id) ? [{ status: deliveries.get(id).status }] : []);
      }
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


test('source 4 pending claim blocks only its own ambiguous item, then resumes at the next video without resending the confirmed one', async (t) => {
  t.after(() => recordSupabaseDataApiSuccess());
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
  const rows = [4, 5].map(id => ({
    id, url: 'https://youtube.com/channel/UCabcdefghijklmnopqrstuv', name: 'youtube-videos',
    channel_id: `ch${id}`, guild_id: 'guild', user_id: null, is_active: true, last_post_id: 'old',
  }));
  const deliveries = new Map<string, any>([['4:blocked', { status: 'pending', youtube_id: 'blocked', source_id: 4 }]]);
  const sends: number[] = [];
  let watchRequests = 0;
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/feeds/videos.xml') return new Response(['old', 'blocked', 'next'].map((id, i) =>
      `<entry><yt:videoId>${id}</yt:videoId><title>${id}</title><published>2026-12-0${i + 1}T00:00:00Z</published></entry>`).join(''));
    if (url.pathname === '/watch') { watchRequests++; return new Response('ordinary video'); }
    assert.equal(url.origin, 'https://example.supabase.co');
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const sourceId = Number(url.searchParams.get('source_id')?.slice(3) ?? body?.source_id);
    if (url.pathname.endsWith('/sources')) {
      if (init?.method === 'PATCH') {
        const row = rows.find(item => String(item.id) === url.searchParams.get('id')?.slice(3));
        assert.ok(row); Object.assign(row, body);
        return new Response(null, { status: 204 });
      }
      return json(rows);
    }
    if (url.pathname.endsWith('/muel_youtube_items')) return new Response(null, { status: 204 });
    if (url.pathname.endsWith('/muel_youtube_deliveries')) {
      const id = body?.youtube_id ?? url.searchParams.get('youtube_id')!.slice(3);
      const key = `${sourceId}:${id}`;
      if (!body) return json(deliveries.has(key) ? [{ status: deliveries.get(key).status }] : []);
      deliveries.set(key, { ...deliveries.get(key), ...body });
      return json([{ youtube_id: id }]);
    }
    if (url.pathname.endsWith('/rpc/insert_weave_node')) return json(null);
    assert.fail(`unexpected DB request: ${url}`);
  });
  const client = { channels: { fetch: async (id: string) => ({ id, type: 0, guildId: 'guild', send: async () => {
    const sourceId = Number(id.slice(2)); sends.push(sourceId); return { id: `receipt-${sends.length}`, channelId: id };
  } }) } } as never;
  await runYouTubeMonitorTick(client);
  assert.equal(rows[0]!.last_post_id, 'old');
  assert.equal(rows[1]!.last_post_id, 'next');
  assert.deepEqual(sends, [5, 5]);
  assert.equal(watchRequests, 2, 'pending source does not re-probe videos');
  assert.equal(getYouTubeMonitorStatus().lastTickFailed, 1);
  // A previously pending send completed with a receipt outside this test's
  // monitor tick, as in the observed delayed source-4 delivery.
  deliveries.get('4:blocked').status = 'delivered';
  await runYouTubeMonitorTick(client);
  assert.deepEqual(sends, [5, 5, 4]);
  assert.equal(rows[0]!.last_post_id, 'next');
  assert.equal(deliveries.get('4:next').status, 'delivered');
  assert.equal(watchRequests, 3, 'only the new item needs another probe');
  assert.equal(getYouTubeMonitorStatus().lastTickFailed, 0);
});


test('orphan history cannot be searched in a changed or unproven destination', async () => {
  let fetches = 0;
  const source = { id: 4, channel_id: 'A', guild_id: 'guild', user_id: null };
  const channel = { id: 'A', guildId: 'guild', type: 0, send: async () => {},
    permissionsFor: (id: string) => ({ has: (bits: bigint) => id === 'bot' && bits === (PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory) }) };
  const client = { channels: { fetch: async () => { fetches++; return channel; } } } as never;
  await assert.rejects(resolveOrphanClaimChannel(client, { ...source, channel_id: 'B' }, 'A', 'bot'), /differs/);
  await assert.rejects(resolveOrphanClaimChannel(client, source, null, 'bot'), /absent/);
  assert.equal(fetches, 0, 'do not inspect a changed or unrecorded channel');
  assert.equal(await resolveOrphanClaimChannel(client, source, 'A', 'bot'), channel);
  await assert.rejects(resolveOrphanClaimChannel(client, { ...source, guild_id: 'other' }, 'A', 'bot'), /scope changed/);
  await assert.rejects(resolveOrphanClaimChannel(client, source, 'A', 'no-history'), /ReadMessageHistory/);
  const privateSource = { id: 5, guild_id: null, channel_id: 'D', user_id: 'owner' };
  const before = fetches;
  await assert.rejects(resolveOrphanClaimChannel(client, privateSource, 'D', 'bot'), /private orphan requires/);
  assert.equal(fetches, before);
});


test('only a matching bot video-card in the immutable guild channel proves delivery', () => {
  const youtubeId = '7vaBpFLywTA';
  const url = `https://www.youtube.com/watch?v=${youtubeId}`;
  const message = { id: '123', channelId: 'A', author: { id: 'bot' },
    embeds: [{ url, footer: { text: 'YouTube · 영상 · Channel' } }],
    components: [{ components: [{ style: 5, label: '영상 보기', url }] }] };
  assert.equal(isExactVideoDeliveryMessage(message, youtubeId, 'video', 'bot', 'A'), true);
  assert.equal(isExactVideoDeliveryMessage({ ...message, embeds: [], components: [], content: url }, youtubeId, 'video', 'bot', 'A'), false);
  assert.equal(isExactVideoDeliveryMessage({ ...message, embeds: [{ url, footer: { text: 'YouTube 전달 확인 필요' } }] }, youtubeId, 'video', 'bot', 'A'), false);
  assert.equal(isExactVideoDeliveryMessage({ ...message, channelId: 'B' }, youtubeId, 'video', 'bot', 'A'), false);
  assert.equal(isExactVideoDeliveryMessage({ ...message, author: { id: 'other' } }, youtubeId, 'video', 'bot', 'A'), false);
  assert.equal(isExactVideoDeliveryMessage(message, youtubeId, 'community_post', 'bot', 'A'), false);
});

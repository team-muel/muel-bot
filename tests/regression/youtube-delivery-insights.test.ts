import assert from 'node:assert/strict';
import { test } from 'node:test';
process.env.DISCORD_BOT_TOKEN ??= 'smoke-test-dummy';
process.env.OPS_OPERATOR_DISCORD_USER_ID ??= '100000000000000001';
const {
  detectSourceLanguage,
  shouldUseAiEdit,
  insightColumns,
  formatStaleDeliveryAlert,
  summarizeReactions,
  parseBlockedSourceError,
  alertStaleYouTubeDeliveries,
  STALE_ALERTS_PER_RUN,
} = await import('../../src/youtubeDeliveryInsights.js');
const { enqueueOpsAlert } = await import('../../src/opsOutbox.js');

test('source language is detected from script, ignoring links and tags', () => {
  assert.equal(detectSourceLanguage('오늘 방송은 저녁 8시에 시작합니다! 많이 와주세요 https://youtu.be/abcdefghijk'), 'ko');
  assert.equal(detectSourceLanguage('本日20時から配信します！ぜひ来てください'), 'ja');
  assert.equal(detectSourceLanguage('New merch drops this Friday at 8 PM. Stay tuned!'), 'en');
  assert.equal(detectSourceLanguage('오늘 방송 来てね see you'), 'mixed');
  assert.equal(detectSourceLanguage('🎉🎉 https://example.com #event'), 'unknown');
});

test('AI edit runs only for translation or long posts', () => {
  assert.equal(shouldUseAiEdit('ko', '짧은 한국어 공지'), false);
  assert.equal(shouldUseAiEdit('unknown', '🎉'), false);
  assert.equal(shouldUseAiEdit('ja', '短い'), true);
  assert.equal(shouldUseAiEdit('mixed', '오늘 来てね'), true);
  assert.equal(shouldUseAiEdit('ko', '가'.repeat(1501)), true);
});

test('ledger insight columns are bounded and dates normalized', () => {
  const cols = insightColumns({
    editMode: 'ai', editModel: 'internal-model', editReason: 'x'.repeat(200),
    sourceLanguage: 'ja', sourcePublishedAt: '2026-12-12T01:02:03Z',
  });
  assert.equal((cols.edit_reason as string).length, 80);
  assert.equal(cols.source_published_at, '2026-12-12T01:02:03.000Z');
  assert.equal(insightColumns({ editMode: 'none', editModel: null, editReason: 'video_card', sourceLanguage: null, sourcePublishedAt: '3 days ago' }).source_published_at, null);
});

test('stale delivery alert is deduplicated per claim and never offers a re-send', () => {
  const alert = formatStaleDeliveryAlert({ source_id: 4, youtube_id: 'MOORqKK0f50', kind: 'video', status: 'legacy_claimed', channel_id: '1', claimed_at: '2026-12-05T08:21:47Z' }, 3);
  assert.equal(alert.dedupeKey, 'youtube-stale:4:MOORqKK0f50');
  assert.match(alert.body, /자동 재발송은 하지 않아요/);
});

test('reaction snapshot counts unicode and custom emoji separately', () => {
  const message = { reactions: { cache: { values: () => [
    { emoji: { name: '👍', id: null }, count: 3 },
    { emoji: { name: 'muel', id: '123' }, count: 2 },
  ] } } };
  assert.deepEqual(summarizeReactions(message), { total: 5, by_emoji: { '👍': 3, 'custom:123': 2 } });
});

test('a source blocked by a legacy claim is recognized from its error text', () => {
  assert.deepEqual(
    parseBlockedSourceError('YouTube delivery MOORqKK0f50 needs reconciliation (state=legacy_claimed); source cursor preserved'),
    { youtubeId: 'MOORqKK0f50', status: 'legacy_claimed' },
  );
  assert.equal(parseBlockedSourceError('YouTube video feed returned HTTP 503'), null);
  assert.equal(parseBlockedSourceError(null), null);
});

// Minimal chainable Supabase stand-in: each table answers from a function of
// the recorded filters; ops_outbox writes honour dedupe_key like the real index.
const fakeSupabase = (tables: { deliveries: any[]; sources?: any[]; outbox?: any[]; failOutboxLookup?: boolean }) => {
  const outbox = tables.outbox ?? [];
  const from = (table: string) => {
    const filters: Array<[string, string, unknown]> = [];
    let limit = Infinity;
    let write: null | { kind: 'insert' | 'upsert'; row: any } = null;
    const run = async () => {
      if (table === 'ops_outbox' && write) {
        if (write.row.dedupe_key && outbox.some((r) => r.dedupe_key === write!.row.dedupe_key)) {
          return { data: write.kind === 'upsert' ? [] : null, error: write.kind === 'upsert' ? null : { message: 'duplicate key' } };
        }
        const stored = { id: `o${outbox.length + 1}`, ...write.row };
        outbox.push(stored);
        return { data: [{ id: stored.id }], error: null };
      }
      if (table === 'ops_outbox' && tables.failOutboxLookup) return { data: null, error: { message: 'lookup unavailable' } };
      const source = table === 'ops_outbox' ? outbox : table === 'sources' ? (tables.sources ?? []) : tables.deliveries;
      let rows = source.filter((r) => filters.every(([op, col, v]) =>
        op === 'in' ? (v as unknown[]).includes(r[col]) : op === 'lt' ? r[col] < (v as string) : op === 'eq' ? r[col] === v : true));
      rows = rows.slice(0, limit);
      return { data: rows, error: null };
    };
    const builder: any = {
      select: () => builder,
      in: (c: string, v: unknown[]) => { filters.push(['in', c, v]); return builder; },
      lt: (c: string, v: string) => { filters.push(['lt', c, v]); return builder; },
      eq: (c: string, v: unknown) => { filters.push(['eq', c, v]); return builder; },
      ilike: () => builder,
      order: () => builder,
      limit: (n: number) => { limit = n; return builder; },
      maybeSingle: async () => { const result = await run(); return { data: result.data?.[0] ?? null, error: result.error }; },
      insert: (row: any) => { write = { kind: 'insert', row }; return builder; },
      upsert: (row: any) => { write = { kind: 'upsert', row }; return builder; },
      then: (resolve: any, reject: any) => run().then(resolve, reject),
    };
    return builder;
  };
  return { client: { from } as never, outbox };
};

test('an alert whose dedupe key already exists is not counted as queued', async () => {
  const db = fakeSupabase({ deliveries: [] });
  const alert = { kind: 'test', title: 't', dedupeKey: 'k1' };
  assert.equal(await enqueueOpsAlert(db.client, alert), true);
  assert.equal(await enqueueOpsAlert(db.client, alert), false, 'duplicate must report false');
  assert.equal(db.outbox.length, 1);
});

test('old unresolved claims that were already alerted cannot starve newer stale claims', async () => {
  const old = Array.from({ length: 30 }, (_, i) => ({
    source_id: 16, youtube_id: `old${i}`, kind: 'community_post', status: 'pending', channel_id: '1',
    claimed_at: `2026-12-0${1 + (i % 5)}T00:00:${String(i).padStart(2, '0')}Z`,
  }));
  const newer = { source_id: 22, youtube_id: 'newer', kind: 'community_post', status: 'uncertain', channel_id: '2', claimed_at: '2026-12-11T00:00:00Z' };
  const outbox = old.map((row, i) => ({ id: `x${i}`, dedupe_key: `youtube-stale:${row.source_id}:${row.youtube_id}` }));
  const db = fakeSupabase({ deliveries: [...old, newer], outbox });
  const queued = await alertStaleYouTubeDeliveries(db.client, Date.parse('2026-12-12T12:00:00Z'));
  assert.equal(queued, 1);
  assert.equal(db.outbox.at(-1).dedupe_key, 'youtube-stale:22:newer');
  assert.equal(await alertStaleYouTubeDeliveries(db.client, Date.parse('2026-12-12T13:00:00Z')), 0, 'a second run queues nothing new');
});

test('one run queues at most the per-run cap, and the next run continues with the rest', async () => {
  const rows = Array.from({ length: STALE_ALERTS_PER_RUN + 5 }, (_, i) => ({
    source_id: 16, youtube_id: `p${i}`, kind: 'community_post', status: 'pending', channel_id: '1',
    claimed_at: `2026-12-10T00:${String(i).padStart(2, '0')}:00Z`,
  }));
  const db = fakeSupabase({ deliveries: rows });
  const now = Date.parse('2026-12-12T12:00:00Z');
  assert.equal(await alertStaleYouTubeDeliveries(db.client, now), STALE_ALERTS_PER_RUN);
  assert.equal(await alertStaleYouTubeDeliveries(db.client, now), 5);
});

const staleRows = (n: number, prefix = 'p') => Array.from({ length: n }, (_, i) => ({
  source_id: 16, youtube_id: `${prefix}${i}`, kind: 'community_post', status: 'pending', channel_id: '1',
  claimed_at: new Date(Date.parse('2026-12-10T00:00:00Z') + i * 60_000).toISOString(),
}));
const NOW = Date.parse('2026-12-12T12:00:00Z');

test('no stale claims and an empty outbox queue nothing', async () => {
  const db = fakeSupabase({ deliveries: [] });
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), 0);
  assert.equal(db.outbox.length, 0);
});

test('exactly the cap queues all of them in one run, and nothing on the next', async () => {
  const db = fakeSupabase({ deliveries: staleRows(STALE_ALERTS_PER_RUN) });
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), STALE_ALERTS_PER_RUN);
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), 0);
  assert.equal(db.outbox.length, STALE_ALERTS_PER_RUN);
});

test('one over the cap spills exactly one alert into the next run', async () => {
  const db = fakeSupabase({ deliveries: staleRows(STALE_ALERTS_PER_RUN + 1) });
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), STALE_ALERTS_PER_RUN);
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), 1);
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), 0);
  assert.equal(new Set(db.outbox.map((r) => r.dedupe_key)).size, STALE_ALERTS_PER_RUN + 1);
});

test('when the dedupe lookup fails, already-alerted claims are still not counted or sent twice', async () => {
  const rows = staleRows(3);
  const outbox = rows.slice(0, 2).map((row, i) => ({ id: `x${i}`, dedupe_key: `youtube-stale:${row.source_id}:${row.youtube_id}` }));
  const db = fakeSupabase({ deliveries: rows, outbox, failOutboxLookup: true });
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), 1);
  assert.equal(db.outbox.length, 3);
});

test('a source blocked by a claim that is also a stale row is alerted once', async () => {
  const row = { source_id: 4, youtube_id: 'QLoJA4VZoZk', kind: 'video', status: 'pending', channel_id: '9', claimed_at: '2026-12-12T00:22:01Z' };
  const sources = [{ id: 4, channel_id: '9', last_check_status: 'error', last_check_error: 'YouTube delivery QLoJA4VZoZk needs reconciliation (state=pending); source cursor preserved' }];
  const db = fakeSupabase({ deliveries: [row], sources });
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), 1);
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), 0);
  assert.deepEqual(db.outbox.map((r) => r.dedupe_key), ['youtube-stale:4:QLoJA4VZoZk']);
});


test('source 4 pending for 25 minutes does not create an unknown-kind three-hour alert, even with a reconciliation error', async () => {
  const row = { source_id: 4, youtube_id: '7vaBpFLywTA', kind: 'video', status: 'pending', channel_id: '9', claimed_at: '2026-12-26T10:01:37.538Z' };
  const sources = [{ id: 4, channel_id: '9', last_check_status: 'error', last_check_error: 'YouTube delivery 7vaBpFLywTA needs reconciliation (state=pending); source cursor preserved' }];
  const db = fakeSupabase({ deliveries: [row], sources });
  assert.equal(await alertStaleYouTubeDeliveries(db.client, Date.parse('2026-12-26T10:26:28.596Z')), 0);
  assert.equal(db.outbox.length, 0);
  const staleTime = Date.parse('2026-12-26T13:02:00Z');
  assert.equal(await alertStaleYouTubeDeliveries(db.client, staleTime), 1);
  assert.match(db.outbox[0].body, /종류: video/);
  assert.match(db.outbox[0].body, /2026-12-26T10:01:37.538Z/);
  assert.equal(await alertStaleYouTubeDeliveries(db.client, staleTime + 60_000), 0);
});

test('a stale source error does not imply an unresolved ledger claim', async () => {
  const row = { source_id: 4, youtube_id: 'old', kind: 'video', status: 'delivered', channel_id: '9', claimed_at: '2026-12-10T00:00:00Z' };
  const sources = [{ id: 4, last_check_status: 'error', last_check_error: 'YouTube delivery old needs reconciliation (state=legacy_claimed); source cursor preserved' }];
  const db = fakeSupabase({ deliveries: [row], sources });
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), 0);
  assert.equal(db.outbox.length, 0);
  row.status = 'legacy_claimed';
  assert.equal(await alertStaleYouTubeDeliveries(db.client, NOW), 1);
  assert.match(db.outbox[0].body, /종류: video/);
  assert.match(db.outbox[0].body, /2026-12-10T00:00:00Z/);
});

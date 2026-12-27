import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ORPHAN_MIN_UPTIME_MS,
  ORPHAN_PER_TICK,
  RECOVERED_NOTE,
  reconcileOrphanedYouTubeDeliveries,
  serializedMessageMentions,
  type OrphanRow,
} from '../../src/youtubeOrphanReconcile.js';

const START = Date.parse('2026-12-12T08:02:00Z');
const NOW = START + ORPHAN_MIN_UPTIME_MS + 1_000;

type Row = OrphanRow & { status: string; delivered_at?: string | null; last_error?: string | null };

function store(initial: Row[]) {
  const rows = initial.map((row) => ({ ...row }));
  const queries: Array<Record<string, unknown>> = [];
  const client = {
    from: () => ({
      select: () => {
        const filter: Record<string, unknown> = {};
        const chain = {
          eq: (field: string, value: unknown) => { filter[`eq:${field}`] = value; return chain; },
          lt: (field: string, value: unknown) => { filter[`lt:${field}`] = value; return chain; },
          order: () => chain,
          gt: (field: string, value: unknown) => { filter[`gt:${field}`] = value; return chain; },
          limit: async (n: number) => {
            queries.push(filter);
            const data = rows
              .filter((row) => Object.entries(filter).every(([key, value]) => {
                const [op, field] = key.split(':');
                const actual = (row as unknown as Record<string, any>)[field!];
                return op === 'eq' ? actual === value : op === 'lt' ? actual < value! : actual > value!;
              }))
              .sort((a, b) => a.claimed_at.localeCompare(b.claimed_at) || a.source_id - b.source_id || a.youtube_id.localeCompare(b.youtube_id))
              .slice(0, n).map((row) => ({ ...row }));
            return { data, error: null };
          },
        };
        return chain;
      },
      update: (patch: Record<string, unknown>) => {
        const match: Record<string, unknown> = {};
        const chain = {
          eq: (field: string, value: unknown) => { match[field] = value; return chain; },
          select: async () => {
            const hit = rows.filter((row) => Object.entries(match).every(([k, v]) => k === 'message_receipts' ? JSON.stringify(row.message_receipts) === v : (row as Record<string, unknown>)[k] === v));
            for (const row of hit) Object.assign(row, patch);
            return { data: hit.map((row) => ({ youtube_id: row.youtube_id })), error: null };
          },
        };
        return chain;
      },
    }),
  };
  return { client: client as never, rows, queries };
}

const orphan = (over: Partial<Row> = {}): Row => ({
  source_id: 16,
  youtube_id: 'UgkxOrphanedPost123',
  kind: 'community_post',
  channel_id: '9',
  claimed_at: '2026-12-11T23:17:39.000Z',
  message_receipts: [],
  status: 'pending',
  ...over,
});

test('nothing is touched until the previous instance must be gone', async () => {
  const db = store([orphan()]);
  let looked = false;
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async () => { looked = true; return []; }, {
    now: START + ORPHAN_MIN_UPTIME_MS - 1, startedAtMs: START,
  });
  assert.deepEqual(out, { delivered: 0, released: 0, untouched: 0 });
  assert.equal(looked, false);
  assert.equal(db.queries.length, 0, 'no ledger scan before the uptime gate');
  assert.equal(db.rows[0]!.status, 'pending');
});

test('only pending claims made before this process started are scanned', async () => {
  const db = store([orphan()]);
  await reconcileOrphanedYouTubeDeliveries(db.client, async () => [], { now: NOW, startedAtMs: START });
  assert.equal(db.queries[0]!['eq:status'], 'pending');
  assert.equal(db.queries[0]!['lt:claimed_at'], new Date(START).toISOString());
});

test('absence from the channel cannot prove non-delivery or justify a resend', async () => {
  const db = store([orphan({ kind: 'video' })]);
  let since = '';
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async (_row, s) => { since = s; return []; }, { now: NOW, startedAtMs: START });
  assert.deepEqual(out, { delivered: 0, released: 0, untouched: 1 });
  assert.equal(db.rows[0]!.status, 'pending');
  assert.equal(db.rows[0]!.last_error, undefined);
  assert.ok(Date.parse(since) < Date.parse(orphan().claimed_at), 'search starts before the claim');
});

test('a video message found in the channel is recorded as delivered and never resent', async () => {
  const db = store([orphan({ kind: 'video' })]);
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async () => [{ message_id: '111', channel_id: '9' }], { now: NOW, startedAtMs: START });
  assert.deepEqual(out, { delivered: 1, released: 0, untouched: 0 });
  assert.equal(db.rows[0]!.status, 'delivered');
  assert.deepEqual(db.rows[0]!.message_receipts, [{ message_id: '111', channel_id: '9' }]);
  assert.equal(db.rows[0]!.last_error, RECOVERED_NOTE);
});

test('an inconclusive channel lookup leaves the claim exactly as it was', async () => {
  const db = store([orphan({ kind: 'video' })]);
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async () => { throw new Error('Missing Access'); }, { now: NOW, startedAtMs: START });
  assert.deepEqual(out, { delivered: 0, released: 0, untouched: 1 });
  assert.equal(db.rows[0]!.status, 'pending');
  assert.equal(db.rows[0]!.last_error, undefined);
});

test('claims with saved receipts, current claims and other states are never auto-settled', async () => {
  const db = store([
    orphan({ youtube_id: 'partialSend123', message_receipts: [{ message_id: '1', channel_id: '2' }] }),
    orphan({ youtube_id: 'currentClaim12', claimed_at: new Date(START + 1_000).toISOString() }),
    orphan({ youtube_id: 'uncertainOne12', status: 'uncertain' }),
  ]);
  const looked: string[] = [];
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async (row) => { looked.push(row.youtube_id); return []; }, { now: NOW, startedAtMs: START });
  assert.deepEqual(looked, []);
  assert.deepEqual(out, { delivered: 0, released: 0, untouched: 0 });
  assert.deepEqual(db.rows.map((row) => row.status), ['pending', 'pending', 'uncertain']);
});

test('a claim re-taken between scan and update is not overwritten', async () => {
  const db = store([orphan({ kind: 'video' })]);
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async () => {
    db.rows[0]!.claimed_at = new Date(NOW).toISOString();
    return [{ message_id: 'proof', channel_id: '9' }];
  }, { now: NOW, startedAtMs: START });
  assert.deepEqual(out, { delivered: 0, released: 0, untouched: 1 });
  assert.equal(db.rows[0]!.status, 'pending');
});

test('at most a handful of claims are settled per tick', async () => {
  const db = store(Array.from({ length: ORPHAN_PER_TICK + 3 }, (_, i) => orphan({ kind: 'video', youtube_id: `UgkxPost${i}abcdef` })));
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async () => [{ message_id: 'proof', channel_id: '9' }], { now: NOW, startedAtMs: START });
  assert.equal(out.delivered, ORPHAN_PER_TICK);
  assert.equal(db.rows.filter((row) => row.status === 'pending').length, 3);
});

test('message matching needs the item id itself', () => {
  assert.equal(serializedMessageMentions('{"url":"https://www.youtube.com/post/UgkxAbc123"}', 'UgkxAbc123'), true);
  assert.equal(serializedMessageMentions('{"url":"https://www.youtube.com/post/UgkxOther"}', 'UgkxAbc123'), false);
  assert.equal(serializedMessageMentions('anything', 'ab'), false, 'too-short ids never match');
});


test('bounded rotation reaches a later source even when the oldest rows have receipts or inconclusive reads', async () => {
  const first = Array.from({ length: ORPHAN_PER_TICK * 2 }, (_, i) =>
    orphan({ kind: 'video', youtube_id: `old${i}`, message_receipts: i < ORPHAN_PER_TICK ? [{ message_id: '1' }] : [] }));
  const later = orphan({ source_id: 4, kind: 'video', youtube_id: 'source4', claimed_at: '2026-12-12T00:00:00Z' });
  const db = store([...first, later]);
  const scanCursor = { after: null };
  const seen: string[] = [];
  const finder = async (row: OrphanRow) => { seen.push(row.youtube_id); if (row.source_id !== 4) throw new Error('inconclusive'); return [{ message_id: 'proof', channel_id: '9' }]; };
  assert.deepEqual(await reconcileOrphanedYouTubeDeliveries(db.client, finder, { now: NOW, startedAtMs: START, scanCursor }), { delivered: 0, released: 0, untouched: 0 });
  assert.equal((scanCursor.after as { youtube_id: string } | null)?.youtube_id, 'old4');
  assert.equal((await reconcileOrphanedYouTubeDeliveries(db.client, finder, { now: NOW, startedAtMs: START, scanCursor })).untouched, ORPHAN_PER_TICK);
  assert.equal((await reconcileOrphanedYouTubeDeliveries(db.client, finder, { now: NOW, startedAtMs: START, scanCursor })).delivered, 1);
  assert.equal(scanCursor.after, null);
  assert.equal(db.rows.at(-1)?.status, 'delivered');
  assert.ok(db.rows.slice(0, -1).every(row => row.status === 'pending'));
  assert.equal(seen.filter(id => id === 'source4').length, 1);
});


test('a newly checkpointed receipt wins over a concurrent orphan recovery', async () => {
  const db = store([orphan({ kind: 'video' })]);
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async () => {
    db.rows[0]!.message_receipts = [{ message_id: 'late-receipt', channel_id: '9' }];
    return [{ message_id: 'history-proof', channel_id: '9' }];
  }, { now: NOW, startedAtMs: START });
  assert.equal(out.released, 0);
  assert.equal(out.untouched, 1);
  assert.equal(db.rows[0]!.status, 'pending');
  assert.deepEqual(db.rows[0]!.message_receipts, [{ message_id: 'late-receipt', channel_id: '9' }]);
});

test('missing immutable delivery destination leaves the claim untouched', async () => {
  const db = store([orphan({ kind: 'video', channel_id: null })]);
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async () => { assert.fail('must not look in an unprovable channel'); }, { now: NOW, startedAtMs: START });
  assert.deepEqual(out, { delivered: 0, released: 0, untouched: 1 });
  assert.equal(db.rows[0]!.status, 'pending');
});

test('keyset rotation does not skip successors when the first page settles, including equal timestamps', async () => {
  const rows = Array.from({ length: ORPHAN_PER_TICK * 2 }, (_, i) =>
    orphan({ source_id: i < ORPHAN_PER_TICK + 2 ? 4 : 5, kind: 'video', youtube_id: `item${String(i).padStart(2, '0')}` }));
  const db = store(rows);
  const scanCursor = { after: null };
  const seen: string[] = [];
  const finder = async (row: OrphanRow) => { seen.push(row.youtube_id); return [{ message_id: 'proof', channel_id: '9' }]; };
  assert.equal((await reconcileOrphanedYouTubeDeliveries(db.client, finder, { now: NOW, startedAtMs: START, scanCursor })).delivered, ORPHAN_PER_TICK);
  // The first page is no longer in the pending result. The next page must
  // begin after its key, not jump forward by the old positional offset.
  assert.equal((await reconcileOrphanedYouTubeDeliveries(db.client, finder, { now: NOW, startedAtMs: START, scanCursor })).delivered, ORPHAN_PER_TICK);
  assert.deepEqual(seen, rows.map(r => r.youtube_id));
  assert.equal(db.rows.filter(r => r.status === 'pending').length, 0);
});


test('a found community root with unproven overflow is neither delivered nor released for replay', async () => {
  const db = store([orphan({ kind: 'community_post' })]);
  const out = await reconcileOrphanedYouTubeDeliveries(db.client, async () => { assert.fail('community root never proves complete delivery'); }, { now: NOW, startedAtMs: START });
  assert.deepEqual(out, { delivered: 0, released: 0, untouched: 1 });
  assert.equal(db.rows[0]!.status, 'pending');
  assert.deepEqual(db.rows[0]!.message_receipts, []);
});

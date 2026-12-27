import type { SupabaseClient } from '@supabase/supabase-js';
import { enqueueOpsAlert } from './opsOutbox.js';
import { RELEASED_STATE } from './youtubeItemStore.js';

/**
 * Settle YouTube delivery claims orphaned by a restart.
 *
 * 2026-12-07..12: five claims stayed `pending` for days. Each send was waiting
 * inside discord.js for a Discord rate limit (delivered posts show 1–7h between
 * claim and delivery), the per-row deadline let the tick move on without
 * cancelling it, and then a deploy restarted the process before the send
 * fired. The claim was left with no receipt and nobody to finish it.
 *
 * A claim is orphaned when it is `pending`, has no receipt, was made before
 * this process started, and this process has run long enough that the old
 * instance (and anything it had queued) is gone. For each one the bot looks in
 * the actual delivery channel for its own message carrying the item:
 *   - found     → recorded as delivered with those receipts (no resend);
 *   - not found → `released`, so the next tick may claim and send it again;
 *   - unknown   → left untouched (fail closed): channel unreadable, too many
 *                 messages to scan, or any lookup error.
 * Every outcome that changes a row queues one operator DM.
 */

/** The previous instance must be gone; Render's shutdown grace is far shorter. */
export const ORPHAN_MIN_UPTIME_MS = 5 * 60_000;
/** Rows settled per tick; the rest wait for the next tick. */
export const ORPHAN_PER_TICK = 5;
/** Messages are searched from slightly before the claim, for clock skew. */
export const ORPHAN_SEARCH_SKEW_MS = 60_000;

export type OrphanRow = {
  source_id: number;
  youtube_id: string;
  kind: string;
  channel_id: string | null;
  claimed_at: string;
  message_receipts: unknown;
};

export type FoundReceipt = { message_id: string; channel_id: string | null };

/**
 * Returns the bot's own messages in the source's delivery channel, sent at or
 * after `sinceIso`, that carry `youtubeId`. An empty array means the whole
 * window was read and nothing matched. Throw when that can't be established.
 */
export type FindDeliveredMessages = (row: OrphanRow, sinceIso: string) => Promise<FoundReceipt[]>;

export type ReconcileOutcome = { delivered: number; released: number; untouched: number };

const hasNoReceipts = (value: unknown): boolean => Array.isArray(value) && value.length === 0;

export type OrphanScanCursor = { after: Pick<OrphanRow, 'claimed_at' | 'source_id' | 'youtube_id'> | null };

export const processStartedAtMs = (now = Date.now(), uptimeSeconds = process.uptime()): number =>
  now - uptimeSeconds * 1000;

/** True when `text` (a serialized message) names this item. */
export const serializedMessageMentions = (text: string, youtubeId: string): boolean =>
  youtubeId.length >= 6 && text.includes(youtubeId);

export const RELEASE_NOTE = 'auto-released: claim orphaned by a restart before the send; not found in the delivery channel';
export const RECOVERED_NOTE = 'auto-reconciled: claim orphaned by a restart; the message was found in the delivery channel';

export const reconcileOrphanedYouTubeDeliveries = async (
  supabase: SupabaseClient,
  findDeliveredMessages: FindDeliveredMessages,
  options: { now?: number; startedAtMs?: number; scanCursor?: OrphanScanCursor } = {},
): Promise<ReconcileOutcome> => {
  const now = options.now ?? Date.now();
  const startedAtMs = options.startedAtMs ?? processStartedAtMs(now);
  const outcome: ReconcileOutcome = { delivered: 0, released: 0, untouched: 0 };
  if (now - startedAtMs < ORPHAN_MIN_UPTIME_MS) return outcome;

  const baseQuery = () => supabase.from('muel_youtube_deliveries')
    .select('source_id,youtube_id,kind,channel_id,claimed_at,message_receipts')
    .eq('status', 'pending')
    .lt('claimed_at', new Date(startedAtMs).toISOString())
    .order('claimed_at', { ascending: true })
    .order('source_id', { ascending: true })
    .order('youtube_id', { ascending: true });
  const after = options.scanCursor?.after;
  // Read the lexicographic successor in three bounded, parameterized queries
  // rather than an offset that moves when earlier claims settle or disappear.
  const builders = after ? [
    () => baseQuery().eq('claimed_at', after.claimed_at).eq('source_id', after.source_id).gt('youtube_id', after.youtube_id),
    () => baseQuery().eq('claimed_at', after.claimed_at).gt('source_id', after.source_id),
    () => baseQuery().gt('claimed_at', after.claimed_at),
  ] : [baseQuery];
  const page: OrphanRow[] = [];
  for (const build of builders) {
    const { data, error } = await build().limit(ORPHAN_PER_TICK - page.length);
    if (error) {
      console.warn('[youtube] orphan claim scan failed', error.message);
      return outcome;
    }
    page.push(...((data ?? []) as OrphanRow[]));
    if (page.length === ORPHAN_PER_TICK) break;
  }
  // Advance before external reads so an inconclusive claim does not monopolize
  // the next tick. Once the end of the ordered scan is reached, wrap to the start.
  if (options.scanCursor) {
    const last = page.at(-1);
    options.scanCursor.after = page.length === ORPHAN_PER_TICK && last
      ? { claimed_at: last.claimed_at, source_id: last.source_id, youtube_id: last.youtube_id }
      : null;
  }
  const rows = page.filter((row) => hasNoReceipts(row.message_receipts));

  for (const row of rows) {
    // A historical claim without a recorded destination cannot safely be
    // matched to Discord or proved absent.
    if (!row.channel_id) { outcome.untouched += 1; continue; }
    let found: FoundReceipt[];
    try {
      const since = new Date(Date.parse(row.claimed_at) - ORPHAN_SEARCH_SKEW_MS).toISOString();
      found = await findDeliveredMessages(row, since);
    } catch (lookupError) {
      outcome.untouched += 1;
      console.warn('[youtube] orphan claim left for the operator; channel lookup inconclusive', {
        sourceId: row.source_id,
        youtubeId: row.youtube_id,
        error: lookupError instanceof Error ? lookupError.message : String(lookupError),
      });
      continue;
    }

    const recovered = found.length > 0;
    // Video/Shorts delivery is a single message. A community root can have
    // required overflow messages in a thread or inline, so finding it is
    // neither proof of complete delivery nor permission to replay.
    if (recovered && row.kind !== 'video' && row.kind !== 'shorts') {
      outcome.untouched += 1;
      console.warn('[youtube] orphan claim has an ambiguous multi-message delivery; left for reconciliation', {
        sourceId: row.source_id, youtubeId: row.youtube_id,
      });
      continue;
    }
    const patch = recovered
      ? { status: 'delivered', delivered_at: new Date(now).toISOString(), message_receipts: found, last_error: RECOVERED_NOTE }
      : { status: RELEASED_STATE, last_error: RELEASE_NOTE };
    // Guard on the exact claim we read so a concurrent re-claim is never overwritten.
    const { data: updated, error: updateError } = await supabase
      .from('muel_youtube_deliveries')
      .update(patch)
      .eq('source_id', row.source_id)
      .eq('youtube_id', row.youtube_id)
      .eq('status', 'pending')
      .eq('claimed_at', row.claimed_at)
      .eq('channel_id', row.channel_id)
      .eq('message_receipts', '[]')
      .select('youtube_id');
    if (updateError || !Array.isArray(updated) || updated.length !== 1) {
      outcome.untouched += 1;
      if (updateError) console.warn('[youtube] orphan claim update failed', updateError.message);
      continue;
    }
    if (recovered) outcome.delivered += 1;
    else outcome.released += 1;

    await enqueueOpsAlert(supabase, {
      kind: recovered ? 'youtube_orphan_recovered' : 'youtube_orphan_released',
      title: recovered
        ? `YouTube 발송 기록 복구: 소스 ${row.source_id} · ${row.youtube_id}`
        : `YouTube 미발송 건 다시 보냄 대기: 소스 ${row.source_id} · ${row.youtube_id}`,
      body: [
        `재시작 전에 예약만 되고 끝나지 않은 건이에요 (예약 ${row.claimed_at}, 종류 ${row.kind}).`,
        recovered
          ? '전달 채널에서 실제로 올라간 메시지를 찾아 전달됨으로 기록했어요. 다시 보내지 않아요.'
          : '전달 채널에서 찾지 못해 예약을 풀었어요. 아직 최신 항목이면 다음 확인 때 한 번 보내요.',
      ].join('\n'),
      link: /^[A-Za-z0-9_-]{11}$/.test(row.youtube_id) ? `https://www.youtube.com/watch?v=${row.youtube_id}` : null,
      dedupeKey: `youtube-orphan:${row.source_id}:${row.youtube_id}:${row.claimed_at}`,
    });
  }
  return outcome;
};

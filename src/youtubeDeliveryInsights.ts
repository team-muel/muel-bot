import type { Client } from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { config } from './config.js';
import { enqueueOpsAlert } from './opsOutbox.js';
import { isSupabaseDataApiRestricted } from './serviceRestriction.js';

/**
 * Internal-only bookkeeping for YouTube deliveries: which edit path a post
 * took, its source language, reaction counts, and an operator alert when a
 * delivery claim stays unresolved. Nothing here is rendered to Discord users;
 * model ids are written to the ledger row only.
 */

export type SourceLanguage = 'ko' | 'ja' | 'en' | 'mixed' | 'other' | 'unknown';

const URL_RE = /https?:\/\/\S+/g;
const count = (text: string, re: RegExp): number => text.match(re)?.length ?? 0;

/** Script-based guess; good enough to decide whether a post needs translation. */
export const detectSourceLanguage = (raw: string): SourceLanguage => {
  const text = raw.replace(URL_RE, ' ').replace(/[#@][\p{L}\p{N}_]+/gu, ' ');
  const hangul = count(text, /[가-힣ㄱ-ㆎ]/g);
  const kana = count(text, /[぀-ヿ]/g);
  const han = count(text, /[一-鿿]/g);
  const latin = count(text, /[A-Za-z]/g);
  const letters = hangul + kana + han + latin;
  if (letters < 5) return 'unknown';
  const ko = hangul / letters;
  if (ko >= 0.5) return 'ko';
  if (ko >= 0.15) return 'mixed';
  if (kana > 0 && (kana + han) / letters >= 0.3) return 'ja';
  if (latin / letters >= 0.6) return 'en';
  return 'other';
};

/**
 * The AI edit is for posts a Korean reader can't take as-is: anything not
 * plainly Korean, or a post long enough to need condensing. Short Korean
 * posts go out with the deterministic layout.
 */
export const shouldUseAiEdit = (language: SourceLanguage, content: string): boolean =>
  (language !== 'ko' && language !== 'unknown') || content.trim().length > config.youtubeAiEditLongChars;

export type CommunityEditMode = 'ai' | 'heuristic';

export type DeliveryInsight = {
  editMode: CommunityEditMode | 'none';
  editModel: string | null;
  editReason: string;
  sourceLanguage: SourceLanguage | null;
  sourcePublishedAt: string | null;
};

const toIsoOrNull = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

/** Ledger columns added by 20261212091000_youtube_delivery_insights.sql. */
export const insightColumns = (insight: DeliveryInsight): Record<string, unknown> => ({
  edit_mode: insight.editMode,
  edit_model: insight.editModel,
  edit_reason: insight.editReason.slice(0, 80),
  source_language: insight.sourceLanguage,
  source_published_at: toIsoOrNull(insight.sourcePublishedAt),
});

// --- Stale claim alert ------------------------------------------------------

// legacy_claimed has ~1,000 historical rows; only the ones that actually block
// a source (found via the source's own error) are alerted, below.
const STALE_STATES = ['pending', 'uncertain'];
const BLOCKED_RE = /YouTube delivery (\S+) needs reconciliation \(state=([a-z_]+)\)/;

export const parseBlockedSourceError = (error: string | null | undefined): { youtubeId: string; status: string } | null => {
  const match = error ? BLOCKED_RE.exec(error) : null;
  return match ? { youtubeId: match[1]!, status: match[2]! } : null;
};

export type StaleRow = {
  source_id: number;
  youtube_id: string;
  kind: string;
  status: string;
  channel_id: string | null;
  claimed_at: string | null;
};

export const formatStaleDeliveryAlert = (row: StaleRow, staleHours: number) => ({
  kind: 'youtube_stale_delivery',
  title: `YouTube 전달 확인 필요: 소스 ${row.source_id} · ${row.youtube_id}`,
  body: [
    `상태 ${row.status}, ${staleHours}시간 넘게 해결되지 않았어요. 이 소스의 다음 글도 이 건이 정리될 때까지 멈춰 있어요.`,
    `종류: ${row.kind} · 채널: ${row.channel_id ?? '없음'} · 예약 시각: ${row.claimed_at ?? '알 수 없음'}`,
    '자동 재발송은 하지 않아요. Discord에 실제로 올라갔는지 확인한 뒤 docs/delivery-recovery.md 절차대로 처리해 주세요.',
  ].join('\n'),
  dedupeKey: staleAlertKey(row),
});

/** Most alerts queued per run; the rest wait for the next hourly run. */
export const STALE_ALERTS_PER_RUN = 20;
/** Rows scanned per run. Large enough that old unresolved claims can't hide newer ones. */
const STALE_SCAN_LIMIT = 500;
const DEDUPE_LOOKUP_CHUNK = 100;

export const staleAlertKey = (row: Pick<StaleRow, 'source_id' | 'youtube_id'>): string =>
  `youtube-stale:${row.source_id}:${row.youtube_id}`;

/**
 * Drop rows whose alert is already in ops_outbox. Without this, the same
 * oldest unresolved claims filled every run's quota and newer stale claims
 * were never alerted. On a lookup error, keep every row: enqueue's dedupe
 * still stops a second DM.
 */
export const dropAlreadyAlerted = async <T extends Pick<StaleRow, 'source_id' | 'youtube_id'>>(supabase: SupabaseClient, rows: T[]): Promise<T[]> => {
  const keys = [...new Set(rows.map(staleAlertKey))];
  const existing = new Set<string>();
  for (let i = 0; i < keys.length; i += DEDUPE_LOOKUP_CHUNK) {
    const { data, error } = await supabase
      .from('ops_outbox')
      .select('dedupe_key')
      .in('dedupe_key', keys.slice(i, i + DEDUPE_LOOKUP_CHUNK));
    if (error) {
      console.warn('[youtube] stale alert dedupe lookup failed', error.message);
      return rows;
    }
    for (const entry of (data ?? []) as Array<{ dedupe_key: string | null }>) {
      if (entry.dedupe_key) existing.add(entry.dedupe_key);
    }
  }
  return rows.filter((row) => !existing.has(staleAlertKey(row)));
};

export const alertStaleYouTubeDeliveries = async (
  supabase: SupabaseClient,
  now = Date.now(),
): Promise<number> => {
  if (isSupabaseDataApiRestricted()) return 0;
  const staleHours = config.youtubeStaleDeliveryAlertHours;
  const cutoff = new Date(now - staleHours * 3_600_000).toISOString();
  const { data, error } = await supabase
    .from('muel_youtube_deliveries')
    .select('source_id,youtube_id,kind,status,channel_id,claimed_at')
    .in('status', STALE_STATES)
    .lt('claimed_at', cutoff)
    .order('claimed_at', { ascending: true })
    .limit(STALE_SCAN_LIMIT);
  if (error) {
    console.warn('[youtube] stale delivery scan failed', error.message);
    return 0;
  }
  const rows = [...((data ?? []) as StaleRow[])];

  const blocked = await supabase
    .from('sources')
    .select('id,last_check_error')
    .eq('last_check_status', 'error')
    .ilike('last_check_error', '%state=legacy_claimed%')
    .limit(STALE_SCAN_LIMIT);
  if (blocked.error) {
    console.warn('[youtube] blocked source scan failed', blocked.error.message);
  } else {
    const candidates = ((blocked.data ?? []) as Array<{ id: number; last_check_error: string | null }>).flatMap((source) => {
      const parsed = parseBlockedSourceError(source.last_check_error);
      // Pending/uncertain rows already have an age-filtered ledger scan.
      return parsed?.status === 'legacy_claimed' ? [{ source_id: source.id, youtube_id: parsed.youtubeId }] : [];
    });
    const unresolved = await dropAlreadyAlerted(supabase, candidates);
    // Exact pairs are matched locally after a bounded cross-product query.
    // 20 unique source IDs x 20 item IDs <= 400 rows (below the API row limit).
    const BATCH = 20;
    for (let i = 0; i < unresolved.length; i += BATCH) {
      const batch = unresolved.slice(i, i + BATCH);
      const keys = new Set(batch.map(staleAlertKey));
      const { data: claims, error: lookupError } = await supabase
        .from('muel_youtube_deliveries')
        .select('source_id,youtube_id,kind,status,channel_id,claimed_at')
        .in('source_id', batch.map((claim) => claim.source_id))
        .in('youtube_id', batch.map((claim) => claim.youtube_id))
        .eq('status', 'legacy_claimed')
        .lt('claimed_at', cutoff);
      if (lookupError) {
        console.warn('[youtube] blocked legacy claim lookup failed', lookupError.message);
        continue;
      }
      rows.push(...((claims ?? []) as StaleRow[]).filter((claim) => keys.has(staleAlertKey(claim))));
    }
  }

  const fresh = (await dropAlreadyAlerted(supabase, rows)).slice(0, STALE_ALERTS_PER_RUN);
  let queued = 0;
  for (const row of fresh) {
    if (await enqueueOpsAlert(supabase, formatStaleDeliveryAlert(row, staleHours))) queued += 1;
  }
  return queued;
};

// --- Reaction snapshot --------------------------------------------------------

type ReceiptRow = {
  source_id: number;
  youtube_id: string;
  message_receipts: Array<{ message_id: string; channel_id: string | null }> | null;
  channel_id: string | null;
};

type FetchableMessage = {
  reactions: { cache: { values(): Iterable<{ emoji: { name: string | null; id: string | null }; count: number | null }> } };
};

export const summarizeReactions = (message: FetchableMessage): { total: number; by_emoji: Record<string, number> } => {
  const byEmoji: Record<string, number> = {};
  let total = 0;
  for (const reaction of message.reactions.cache.values()) {
    const key = reaction.emoji.id ? `custom:${reaction.emoji.id}` : reaction.emoji.name ?? 'unknown';
    const n = reaction.count ?? 0;
    byEmoji[key] = (byEmoji[key] ?? 0) + n;
    total += n;
  }
  return { total, by_emoji: byEmoji };
};

/**
 * One reaction snapshot per delivered post, taken once it is 24h old (within
 * a 7-day window). Read-only on Discord: it fetches the root message only.
 */
export const collectYouTubeDeliveryReactions = async (
  client: Client,
  supabase: SupabaseClient,
  now = Date.now(),
): Promise<number> => {
  if (isSupabaseDataApiRestricted()) return 0;
  const { data, error } = await supabase
    .from('muel_youtube_deliveries')
    .select('source_id,youtube_id,message_receipts,channel_id')
    .eq('status', 'delivered')
    .is('reactions_observed_at', null)
    .lt('delivered_at', new Date(now - 24 * 3_600_000).toISOString())
    .gt('delivered_at', new Date(now - 7 * 24 * 3_600_000).toISOString())
    .limit(10);
  if (error) {
    console.warn('[youtube] reaction scan failed', error.message);
    return 0;
  }
  let observed = 0;
  for (const row of (data ?? []) as ReceiptRow[]) {
    const root = row.message_receipts?.[0];
    const channelId = root?.channel_id ?? row.channel_id;
    let reactions: { total: number; by_emoji: Record<string, number> } | null = null;
    if (root && channelId) {
      try {
        const channel: any = await client.channels.fetch(channelId);
        const message = await channel?.messages?.fetch?.(root.message_id);
        if (message) reactions = summarizeReactions(message);
      } catch {
        // Deleted message or lost access: record the attempt so it isn't retried forever.
      }
    }
    const { error: updateError } = await supabase
      .from('muel_youtube_deliveries')
      .update({ reactions: reactions ?? { unavailable: true }, reactions_observed_at: new Date(now).toISOString() })
      .eq('source_id', row.source_id)
      .eq('youtube_id', row.youtube_id);
    if (updateError) {
      console.warn('[youtube] reaction snapshot write failed', updateError.message);
      break;
    }
    observed += 1;
  }
  return observed;
};

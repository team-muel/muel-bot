import type { SupabaseClient } from '@supabase/supabase-js';
import type { YouTubeChannelMetadata, YouTubeVideoMetadata } from './youtubeMetadataClient.js';
import { enqueueOpsAlert } from './opsOutbox.js';

export type YouTubeItemKind = 'video' | 'shorts' | 'community_post';

export const YOUTUBE_PUBLIC_VIEW_COUNT_EFFECTIVE_AT = '2026-08-24T00:00:00.000Z';
export const YOUTUBE_PUBLIC_VIEW_COUNT_SEMANTICS = 'public_play_starts_v2';

export type YouTubeItemUpsert = {
  sourceId?: number | null;
  kind: YouTubeItemKind;
  youtubeId: string;
  channelId?: string | null;
  channelTitle?: string | null;
  title?: string | null;
  description?: string | null;
  url: string;
  publishedAt?: string | null;
  isShorts?: boolean | null;
  tags?: string[];
  categoryId?: string | null;
  duration?: string | null;
  statistics?: Record<string, string | null>;
  topicCategories?: string[];
  raw?: Record<string, unknown>;
  apiRefreshedAt?: string | null;
  statsRefreshedAt?: string | null;
};

export type StoredYouTubeItem = {
  id: string;
  kind: YouTubeItemKind;
  youtube_id: string;
  channel_id: string | null;
  channel_title: string | null;
  title: string | null;
  description: string | null;
  url: string;
  published_at: string | null;
  is_shorts: boolean | null;
  tags: string[] | null;
  category_id: string | null;
  duration: string | null;
  statistics: Record<string, string | null> | null;
  topic_categories: string[] | null;
  metadata: Record<string, unknown> | null;
  api_refreshed_at: string | null;
  stats_refreshed_at: string | null;
  created_at: string;
};

const truncate = (value: string | null | undefined, max: number): string | null => {
  if (!value) return null;
  return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
};

const formatPublicViewCount = (
  statistics: Record<string, string | null> | null,
  metadata: Record<string, unknown> | null,
): string => {
  if (!statistics?.viewCount) return '';
  const semantics = metadata?.viewCountSemantics;
  return semantics === YOUTUBE_PUBLIC_VIEW_COUNT_SEMANTICS
    ? ` · 공개 조회수 ${statistics.viewCount} (2026-08-24 이후 재생 시작 기준)`
    : ` · 공개 조회수 ${statistics.viewCount} (집계 기준 미표기·시계열 비교 금지)`;
};

const toIsoDateOrNull = (value: string | null | undefined): string | null => {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

export async function upsertYouTubeItem(
  supabase: SupabaseClient,
  input: YouTubeItemUpsert,
): Promise<void> {
  const { error } = await supabase
    .from('muel_youtube_items')
    .upsert(
      {
        source_id: input.sourceId ?? null,
        kind: input.kind,
        youtube_id: input.youtubeId,
        channel_id: input.channelId ?? null,
        channel_title: input.channelTitle ?? null,
        title: input.title ?? null,
        description: input.description ?? null,
        url: input.url,
        published_at: toIsoDateOrNull(input.publishedAt),
        is_shorts: input.isShorts ?? null,
        tags: input.tags ?? [],
        category_id: input.categoryId ?? null,
        duration: input.duration ?? null,
        statistics: input.statistics ?? {},
        topic_categories: input.topicCategories ?? [],
        metadata: input.raw ?? {},
        api_refreshed_at: input.apiRefreshedAt ?? null,
        stats_refreshed_at: input.statsRefreshedAt ?? input.apiRefreshedAt ?? null,
        last_seen_at: new Date().toISOString(),
      },
      { onConflict: 'kind,youtube_id' },
    );

  if (error) {
    console.warn('[youtube] failed to upsert item cache', error);
  }
}

/** Replace an item's latest layout observation. Bookkeeping only: never throws. */
export async function updateYouTubeItemMetadata(
  supabase: SupabaseClient,
  input: { kind: string; youtubeId: string; metadata: Record<string, unknown> },
): Promise<void> {
  try {
    const { data, error } = await supabase
      .from('muel_youtube_items')
      .update({ metadata: input.metadata })
      .eq('kind', input.kind)
      .eq('youtube_id', input.youtubeId)
      .select('youtube_id');
    if (error || !Array.isArray(data) || data.length !== 1) {
      console.warn('[youtube] failed to update item metadata');
    }
  } catch {
    console.warn('[youtube] failed to update item metadata');
  }
}

/**
 * Atomically claim a YouTube/community item for delivery, keyed per source.
 *
 * Returns true for the new claim, false when the item must not be sent: a
 * confirmed delivery, an operator skip, or an old-code legacy claim (settled
 * as skipped, never re-sent). A pending or partial claim is not delivery
 * evidence: fail closed and leave the source cursor unchanged for operator
 * reconciliation. Discord and
 * Postgres are separate systems, so an ambiguous send must not be blindly retried.
 */
export async function claimYouTubeDelivery(
  supabase: SupabaseClient,
  input: {
    sourceId: number;
    youtubeId: string;
    kind: string;
    channelId?: string | null;
    /** Internal-only bookkeeping columns written with the new claim. */
    insight?: Record<string, unknown>;
  },
): Promise<boolean> {
  const { data, error } = await supabase
    .from('muel_youtube_deliveries')
    .upsert(
      {
        ...(input.insight ?? {}),
        source_id: input.sourceId,
        youtube_id: input.youtubeId,
        kind: input.kind,
        channel_id: input.channelId ?? null,
        status: 'pending',
        claimed_at: new Date().toISOString(),
        delivered_at: null,
      },
      { onConflict: 'source_id,youtube_id', ignoreDuplicates: true },
    )
    .select('youtube_id');

  if (error) {
    throw new Error(`YouTube delivery claim failed: ${error.message}`, { cause: error });
  }
  // ignoreDuplicates => conflicting rows are NOT returned. A non-empty result
  // means THIS caller inserted the row (first delivery); empty means it existed.
  if (Array.isArray(data) && data.length > 0) return true;
  const existing = await supabase.from('muel_youtube_deliveries')
    .select('status').eq('source_id', input.sourceId).eq('youtube_id', input.youtubeId).single();
  if (existing.error) throw new Error(`YouTube delivery state lookup failed: ${existing.error.message}`, { cause: existing.error });
  if (existing.data?.status === RELEASED_STATE) {
    // A released claim was proven absent from Discord after a restart
    // (youtubeOrphanReconcile.ts). Re-take it with a guarded update so only one
    // caller wins; a lost race falls through to the normal settle path.
    const reopened = await supabase.from('muel_youtube_deliveries')
      .update({
        ...(input.insight ?? {}),
        kind: input.kind,
        channel_id: input.channelId ?? null,
        status: 'pending',
        claimed_at: new Date().toISOString(),
        delivered_at: null,
        message_receipts: [],
        last_error: null,
      })
      .eq('source_id', input.sourceId).eq('youtube_id', input.youtubeId).eq('status', RELEASED_STATE)
      .select('youtube_id');
    if (reopened.error) throw new Error(`YouTube delivery re-claim failed: ${reopened.error.message}`, { cause: reopened.error });
    if (Array.isArray(reopened.data) && reopened.data.length === 1) return true;
    const again = await supabase.from('muel_youtube_deliveries')
      .select('status').eq('source_id', input.sourceId).eq('youtube_id', input.youtubeId).maybeSingle();
    if (again.error) throw new Error(`YouTube delivery state lookup failed: ${again.error.message}`, { cause: again.error });
    await settleExistingDelivery(supabase, input, again.data?.status);
    return false;
  }
  await settleExistingDelivery(supabase, input, existing.data?.status);
  return false;
}

/**
 * A claim whose message is proven never to have been accepted by Discord: every
 * attempt was refused with HTTP 429 (or, historically, the reconciler proved it
 * absent). It may be claimed again; it never advances a cursor.
 */
export const RELEASED_STATE = 'released';

/** Ledger states that mean "do not send; the source cursor may move on". */
const SETTLED_STATES = new Set(['delivered', 'skipped']);

export const LEGACY_SKIP_NOTE = 'auto-skipped: legacy claim with unknown completion; not re-sent';

/**
 * Resolve an existing ledger row. Returns normally when the item must not be
 * sent and the cursor may advance; throws when an operator has to decide.
 *
 * `legacy_claimed` rows were written by the old reserve-then-send code, whose
 * contract was at-most-once: an existing claim meant "already handled". A new
 * upload sitting behind one of them used to block its source forever. Such a
 * row is now settled as `skipped` (never re-sent, so no duplicate is possible)
 * and the operator gets one DM. pending/uncertain rows come from the current
 * code and still fail closed, because their Discord outcome is genuinely open.
 */
async function settleExistingDelivery(
  supabase: SupabaseClient,
  input: { sourceId: number; youtubeId: string },
  status: string | null | undefined,
): Promise<void> {
  if (status && SETTLED_STATES.has(status)) return;
  if (status === 'legacy_claimed') {
    const { data, error } = await supabase.from('muel_youtube_deliveries')
      .update({ status: 'skipped', last_error: LEGACY_SKIP_NOTE })
      .eq('source_id', input.sourceId).eq('youtube_id', input.youtubeId).eq('status', 'legacy_claimed')
      .select('youtube_id');
    if (error) throw new Error(`YouTube delivery legacy settle failed: ${error.message}`, { cause: error });
    if (Array.isArray(data) && data.length === 1) {
      await enqueueOpsAlert(supabase, {
        kind: 'youtube_legacy_skip',
        title: 'YouTube 예전 예약 건을 건너뛰었어요',
        body: [
          `소스 ${input.sourceId} · 항목 ${input.youtubeId}`,
          '예전 코드가 보내기 전에 예약만 남긴 건이라 실제로 올라갔는지 알 수 없어요.',
          '중복을 막으려고 다시 보내지 않고 건너뛰었고, 이 소스의 다음 항목부터는 정상 발송돼요.',
        ].join('\n'),
        link: /^[A-Za-z0-9_-]{11}$/.test(input.youtubeId) ? `https://www.youtube.com/watch?v=${input.youtubeId}` : null,
        dedupeKey: `youtube-legacy-skip:${input.sourceId}:${input.youtubeId}`,
      });
      return;
    }
    // Someone changed the row between our read and the update: re-read once.
    const again = await supabase.from('muel_youtube_deliveries')
      .select('status').eq('source_id', input.sourceId).eq('youtube_id', input.youtubeId).maybeSingle();
    if (again.error) throw new Error(`YouTube delivery state lookup failed: ${again.error.message}`, { cause: again.error });
    if (again.data?.status && SETTLED_STATES.has(again.data.status)) return;
    status = again.data?.status ?? 'unknown';
  }
  throw new Error(`YouTube delivery ${input.youtubeId} needs reconciliation (state=${status ?? 'unknown'}); source cursor preserved`);
}

/**
 * Read-only look at an item's delivery ledger state, without claiming it.
 *
 * Returns 'new' when no row exists, 'delivered' when the item must not be sent
 * (confirmed delivery, or a skipped/legacy claim, settled as in
 * claimYouTubeDelivery), and throws the same reconciliation error for pending
 * or uncertain claims. Callers use this before expensive work (the AI
 * edit) so an item stuck awaiting reconciliation is not re-edited every tick.
 */
export async function peekYouTubeDeliveryState(
  supabase: SupabaseClient,
  input: { sourceId: number; youtubeId: string },
): Promise<'new' | 'delivered'> {
  const { data, error } = await supabase.from('muel_youtube_deliveries')
    .select('status').eq('source_id', input.sourceId).eq('youtube_id', input.youtubeId).maybeSingle();
  if (error) throw new Error(`YouTube delivery state lookup failed: ${error.message}`, { cause: error });
  if (!data || data.status === RELEASED_STATE) return 'new';
  await settleExistingDelivery(supabase, input, data.status);
  return 'delivered';
}

/** Checkpoint actual Discord receipts before recording complete delivery. */
export function createYouTubeDeliveryRecorder(
  supabase: SupabaseClient,
  input: { sourceId: number; youtubeId: string },
) {
  const receipts: Array<{ message_id: string; channel_id: string | null }> = [];
  const update = async (patch: Record<string, unknown>) => {
    const { data, error } = await supabase.from('muel_youtube_deliveries').update(patch)
      .eq('source_id', input.sourceId).eq('youtube_id', input.youtubeId).eq('status', 'pending')
      .select('youtube_id');
    if (error) throw new Error(`YouTube delivery checkpoint failed: ${error.message}`, { cause: error });
    if (!Array.isArray(data) || data.length !== 1) throw new Error('YouTube delivery claim changed before checkpoint');
  };
  return {
    async record(message: unknown) {
      const receipt = message as { id?: unknown; channelId?: unknown } | null;
      if (typeof receipt?.id !== 'string' || !receipt.id) throw new Error('Discord send returned no message receipt');
      receipts.push({ message_id: receipt.id, channel_id: typeof receipt.channelId === 'string' ? receipt.channelId : null });
      await update({ message_receipts: [...receipts] });
    },
    async complete() {
      if (receipts.length === 0) throw new Error('Cannot complete delivery without a Discord receipt');
      await update({ status: 'delivered', delivered_at: new Date().toISOString(), message_receipts: [...receipts], last_error: null });
    },
    /** Give the claim back after Discord refused every attempt. */
    async release(error: unknown) {
      if (receipts.length > 0) throw new Error('Cannot release a delivery with a Discord receipt');
      await update({ status: RELEASED_STATE,
        last_error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) });
    },
    async uncertain(error: unknown) {
      await update({ status: 'uncertain', message_receipts: [...receipts],
        last_error: (error instanceof Error ? error.message : String(error)).slice(0, 1000) });
    },
  };
}

export async function getYouTubeItemByOrigin(
  supabase: SupabaseClient,
  originTable: string,
  originId: string,
): Promise<StoredYouTubeItem | null> {
  const kind = originTable === 'youtube_video' ? ['video', 'shorts'] : ['community_post'];
  const { data, error } = await supabase
    .from('muel_youtube_items')
    .select('*')
    .eq('youtube_id', originId)
    .in('kind', kind)
    .order('last_seen_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    console.warn('[youtube] failed to load item cache', error);
    return null;
  }
  return (data ?? null) as StoredYouTubeItem | null;
}

export async function formatRecentYouTubeItemsForContext(
  supabase: SupabaseClient,
  limit = 5,
): Promise<string> {
  const { data, error } = await supabase
    .from('muel_youtube_items')
    .select('kind,youtube_id,channel_title,title,description,url,published_at,statistics,tags,metadata')
    .order('published_at', { ascending: false, nullsFirst: false })
    .order('last_seen_at', { ascending: false })
    .limit(limit);

  if (error || !data || data.length === 0) return '';

  const lines = ['--- Recent YouTube Items ---'];
  for (const row of data as Array<StoredYouTubeItem>) {
    const label = row.kind === 'community_post' ? '게시글' : row.kind === 'shorts' ? '쇼츠' : '영상';
    const stats = formatPublicViewCount(row.statistics, row.metadata);
    const tags = row.tags?.length ? ` · tags: ${row.tags.slice(0, 5).join(', ')}` : '';
    lines.push(`[${label}] ${row.channel_title ?? 'YouTube'} - ${row.title ?? row.youtube_id}${stats}${tags}`);
    const description = truncate(row.description, 280);
    if (description) lines.push(description);
    lines.push(row.url);
    lines.push('');
  }
  lines.push('--- End YouTube Items ---');
  return lines.join('\n');
}

export function buildResearchTopicFromItem(originTable: string, item: StoredYouTubeItem): string {
  const label = originTable === 'youtube_video'
    ? item.kind === 'shorts' ? 'YouTube 쇼츠' : 'YouTube 영상'
    : 'YouTube 커뮤니티 게시글';
  const stats = item.statistics ?? {};
  const youtubeMetadata = item.metadata?.youtube as Record<string, unknown> | undefined;
  const fields = [
    `조사 대상: ${label}`,
    item.channel_title ? `채널: ${item.channel_title}` : '',
    item.title ? `제목: ${item.title}` : '',
    item.published_at ? `게시일: ${item.published_at}` : '',
    `URL: ${item.url}`,
    item.description ? `설명/본문: ${truncate(item.description, 700)}` : '',
    item.tags?.length ? `태그: ${item.tags.slice(0, 12).join(', ')}` : '',
    item.category_id ? `카테고리 ID: ${item.category_id}` : '',
    item.duration ? `길이: ${item.duration}` : '',
    [stats.viewCount ? formatPublicViewCount(stats, item.metadata).replace(/^ · /, '') : '', stats.likeCount ? `좋아요 ${stats.likeCount}` : '', stats.commentCount ? `댓글 ${stats.commentCount}` : ''].filter(Boolean).join(', '),
    item.topic_categories?.length ? `YouTube topic categories: ${item.topic_categories.join(', ')}` : '',
    youtubeMetadata?.liveBroadcastContent && youtubeMetadata.liveBroadcastContent !== 'none'
      ? `라이브 상태: ${String(youtubeMetadata.liveBroadcastContent)}`
      : '',
    youtubeMetadata?.containsSyntheticMedia === true ? 'YouTube 표시: 합성·변형 미디어 포함' : '',
    youtubeMetadata?.hasPaidProductPlacement === true ? 'YouTube 표시: 유료 프로모션 포함' : '',
    youtubeMetadata?.brandPartnerChannelId
      ? `브랜드 파트너 채널: ${String(youtubeMetadata.brandPartnerChannelId)}`
      : '',
  ].filter(Boolean);

  return `${fields.join('\n')}\n\n위 사전 정보를 기준으로 배경, 최근 동향, 공식 발표, 관련 맥락, 사용자 반응을 한국어로 정리하고 출처를 인용해줘. 사전 정보와 충돌하는 내용은 검증해서 알려줘.`;
}

export function buildVideoItemInput(args: {
  sourceId: number;
  latest: {
    id: string;
    title: string;
    content: string;
    link: string;
    author: string;
    published: string;
    isShorts?: boolean;
  };
  metadata: YouTubeVideoMetadata | null;
  channel: YouTubeChannelMetadata | null;
}): YouTubeItemUpsert {
  const metadata = args.metadata;
  const refreshedAt = metadata ? new Date().toISOString() : null;
  return {
    sourceId: args.sourceId,
    kind: args.latest.isShorts ? 'shorts' : 'video',
    youtubeId: args.latest.id,
    channelId: metadata?.channelId ?? args.channel?.channelId ?? null,
    channelTitle: metadata?.channelTitle ?? args.channel?.title ?? args.latest.author,
    title: metadata?.title ?? args.latest.title,
    description: metadata?.description ?? args.latest.content,
    url: args.latest.link,
    publishedAt: metadata?.publishedAt ?? args.latest.published,
    isShorts: Boolean(args.latest.isShorts),
    tags: metadata?.tags ?? [],
    categoryId: metadata?.categoryId ?? null,
    duration: metadata?.duration ?? null,
    statistics: {
      viewCount: metadata?.viewCount ?? null,
      likeCount: metadata?.likeCount ?? null,
      commentCount: metadata?.commentCount ?? null,
    },
    topicCategories: metadata?.topicCategories ?? [],
    raw: {
      source: 'videos.xml+youtube_data_api',
      viewCountSemantics: YOUTUBE_PUBLIC_VIEW_COUNT_SEMANTICS,
      viewCountEffectiveAt: YOUTUBE_PUBLIC_VIEW_COUNT_EFFECTIVE_AT,
      channel: args.channel,
      youtube: metadata,
    },
    apiRefreshedAt: refreshedAt,
    statsRefreshedAt: refreshedAt,
  };
}

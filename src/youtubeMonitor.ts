import { ChannelType, Client, PermissionFlagsBits, SnowflakeUtil } from 'discord.js';
import { config } from './config.js';
import { getSupabaseClient } from './supabase.js';
import {
  scrapeLatestCommunityPostByChannelId,
  scrapeLatestCommunityPostByInnerTube,
  type ScrapedCommunityPost,
} from './youtubeCommunityScraper.js';
import { parseYouTubeChannelId } from './youtubeSubscriptionStore.js';
import { fetchWithTimeout } from './utils/network.js';
import { isPrivacyHoldActive } from './privacyHold.js';
import { cachePost } from './youtubePostCache.js';
import { renderDiscordMessage } from './rendering/discordRenderer.js';
import { homeLayoutMode } from './rendering/homeLayout.js';
import type { CommunityPostCard } from './rendering/adaptiveLayout.js';
import { buildCommunityLayoutRecord, composeCommunityMessages, deliverCommunityMessages, readCommunityPost, type CommunityDeliveryOutcome } from './youtubeCommunityCard.js';
import { insertWeaveNode } from './weaveNodes.js';
import type { MuelRenderablePart, RenderTone } from './rendering/types.js';
import { enqueueJob } from './muelJobs.js';
import {
  fetchYouTubeChannelMetadata,
  fetchYouTubeUploadsPlaylistItems,
  fetchYouTubeVideoMetadata,
  type YouTubeVideoMetadata,
} from './youtubeMetadataClient.js';
import { buildVideoItemInput, claimYouTubeDelivery, createYouTubeDeliveryRecorder, peekYouTubeDeliveryState, updateYouTubeItemMetadata, upsertYouTubeItem } from './youtubeItemStore.js';
import { postOverflowInline, postOverflowToThread } from './rendering/discordDelivery.js';
import { shortTitle, DISCORD_SAFE } from './rendering/discordLimits.js';
import { editCommunityPost, originalPostCard, splitCommunityBody } from './youtubeCommunityEditor.js';
import { type LatestEntry, parseYouTubeVideoFeed, selectUnseenVideoEntries, mergeVideoEntries, uploadsPlaylistIdFor } from './youtubeFeed.js';
export { editCommunityPost, clampEditedPost, type EditedCommunityPost } from './youtubeCommunityEditor.js';
export { parseYouTubeVideoFeed, selectUnseenVideoEntries, mergeVideoEntries } from './youtubeFeed.js';
import { renewYouTubeWebSubSubscriptions } from './youtubeWebSub.js';
import { runYouTubeApiDataLifecycle } from './youtubeLifecycle.js';
import { mapWithConcurrency } from './utils/concurrency.js';
import { withDeadline } from './utils/deadline.js';
import { assertDiscordNotBlocked, DiscordSendDeferredError, getDiscordBlockedUntil, sendOrDefer } from './discordHostBlock.js';
import {
  reconcileOrphanedYouTubeDeliveries,
  type FindDeliveredMessages,
  type FoundReceipt,
  type OrphanScanCursor,
} from './youtubeOrphanReconcile.js';
import {
  alertStaleYouTubeDeliveries,
  collectYouTubeDeliveryReactions,
  detectSourceLanguage,
  insightColumns,
  shouldUseAiEdit,
} from './youtubeDeliveryInsights.js';
import {
  isSupabaseDataApiProbeDue,
  isSupabaseDataApiRestricted,
  observeSupabaseDataApiError,
  recordSupabaseDataApiSuccess,
} from './serviceRestriction.js';

type SourceRow = {
  id: number;
  user_id: string | null;
  guild_id: string | null;
  channel_id: string | null;
  name: string | null;
  url: string;
  is_active: boolean;
  last_post_id: string | null;
  last_post_signature: string | null;
  last_check_at: string | null;
};

let timer: NodeJS.Timeout | null = null;
let webSubTimer: NodeJS.Timeout | null = null;
let lifecycleTimer: NodeJS.Timeout | null = null;
let lifecycleRunning = false;
let insightsTimer: NodeJS.Timeout | null = null;
let insightsRunning = false;
let running = false;
let resumeTimer: NodeJS.Timeout | null = null;
const orphanScanCursor: OrphanScanCursor = { after: null };
let lastTickStartedAt: string | null = null;
let lastTickFinishedAt: string | null = null;
let lastTickStatus: 'idle' | 'success' | 'error' | 'restricted' = 'idle';
let lastTickMessage: string | null = null;
let lastTickChecked = 0;
let lastTickSent = 0;
let lastTickFailed = 0;

const formatUnknownError = (error: unknown): string => {
  if (error instanceof Error) {
    return error.message;
  }

  if (error && typeof error === 'object') {
    try {
      return JSON.stringify(error);
    } catch {
      return String(error);
    }
  }

  return String(error);
};

const getDiscordErrorCode = (error: unknown): number | null => {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as { code?: unknown; rawError?: { code?: unknown } };
  const code = candidate.code ?? candidate.rawError?.code;
  return typeof code === 'number' ? code : null;
};

const isOrphanedDiscordDestination = (error: unknown): boolean => {
  const code = getDiscordErrorCode(error);
  return code === 50001 || code === 50013 || code === 10003 || code === 10004;
};

const detectShortsVideo = async (videoId: string): Promise<boolean> => {
  try {
    const response = await fetchWithTimeout(
      `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`,
      {
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; MuelBot/1.0)',
          accept: 'text/html,application/xhtml+xml',
        },
      },
      Math.min(config.youtubeFetchTimeoutMs, 8000),
    );

    if (!response.ok) return false;
    const html = await response.text();
    return html.includes('"isShortsEligible":true') || html.includes('"shortsLockupViewModel"') || html.includes('"reelWatchEndpoint"');
  } catch {
    return false;
  }
};

const getMode = (row: SourceRow): 'posts' | 'videos' => {
  const name = String(row.name ?? '').toLowerCase();
  if (row.url.endsWith('#posts') || name.includes('posts')) {
    return 'posts';
  }
  return 'videos';
};

/**
 * A subscription created from a Muel DM has no guild. Its provenance is the
 * subscribing user, so deliveries stay owner-scoped: Weave nodes are private to
 * that user and the Discord destination must be that user's own bot DM.
 */
const isPrivateRow = (row: SourceRow): boolean => row.guild_id === null && Boolean(row.user_id);

type SendableChannel = {
  id: string;
  type: ChannelType;
  send: (payload: unknown) => Promise<Parameters<typeof postOverflowToThread>[0]>;
};

const isSendable = (channel: unknown): channel is SendableChannel =>
  Boolean(channel) && typeof channel === 'object'
  && 'send' in (channel as object) && typeof (channel as { send?: unknown }).send === 'function';

/**
 * Resolve where a source row delivers. Guild rows use their stored channel.
 * Private (DM) rows are allowed only into the owner's own DM: a stored id that
 * points anywhere else (another user's DM, a group DM, a guild channel with no
 * guild scope) is normalized to the owner's bot DM instead of being trusted.
 */
export const resolveDeliveryDestination = async (
  client: Pick<Client, 'channels' | 'users'>,
  row: Pick<SourceRow, 'id' | 'user_id' | 'guild_id' | 'channel_id'>,
): Promise<SendableChannel> => {
  // Fail closed: a row with neither guild nor owner scope has no legitimate
  // destination, so it must never fall through to the guild (community) path.
  if (row.guild_id === null && !row.user_id) {
    throw new Error(`source ${row.id} has neither guild nor owner scope; refusing to deliver`);
  }
  const stored = await client.channels.fetch(row.channel_id!).catch(() => null);
  if (!isPrivateRow(row as SourceRow)) {
    if (!isSendable(stored)) throw new Error(`Discord channel is not sendable: ${row.channel_id}`);
    const storedGuildId = 'guildId' in stored ? (stored as { guildId?: unknown }).guildId : null;
    if (storedGuildId !== row.guild_id) {
      throw new Error(`source ${row.id} guild scope ${row.guild_id} does not match stored channel ${row.channel_id}`);
    }
    return stored;
  }
  const recipientId = stored && typeof stored === 'object' && 'recipientId' in stored
    ? (stored as { recipientId?: unknown }).recipientId
    : null;
  if (isSendable(stored) && stored.type === ChannelType.DM && recipientId === row.user_id) {
    return stored;
  }
  console.warn('[youtube] private subscription destination is not the owner DM; normalizing', {
    sourceId: row.id,
    storedChannelId: row.channel_id,
  });
  const owner = await client.users.fetch(row.user_id!);
  const dm = await owner.createDM();
  if (!isSendable(dm)) throw new Error(`Discord DM is not sendable for user ${row.user_id}`);
  return dm;
};

const isYouTubeRow = (row: SourceRow): boolean => {
  const name = String(row.name ?? '').toLowerCase();
  const url = String(row.url ?? '').toLowerCase();
  return row.is_active && Boolean(row.channel_id) && (name.startsWith('youtube-') || url.includes('youtube.com/') || url.includes('youtu.be/'));
};

const loadRows = async (): Promise<SourceRow[]> => {
  const { data, error } = await getSupabaseClient()
    .from('sources')
    .select('id,user_id,guild_id,channel_id,name,url,is_active,last_post_id,last_post_signature,last_check_at')
    .eq('is_active', true);

  if (error) {
    throw error;
  }

  return ((data ?? []) as SourceRow[]).filter(isYouTubeRow);
};

const fetchRecentVideos = async (channelId: string): Promise<LatestEntry[]> => {
  const response = await fetchWithTimeout(
    `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`,
    {
      headers: {
        'user-agent': 'MuelBot/1.0',
        accept: 'application/atom+xml,application/xml,text/xml',
      },
    },
    config.youtubeFetchTimeoutMs,
  );

  if (!response.ok) {
    throw new Error(`YouTube video feed returned HTTP ${response.status}`);
  }

  return parseYouTubeVideoFeed(await response.text());
};

const uploadsToEntries = (
  uploads: Awaited<ReturnType<typeof fetchYouTubeUploadsPlaylistItems>>,
): LatestEntry[] => uploads.map((item): LatestEntry => ({
  id: item.videoId,
  title: item.title,
  content: item.description || item.title,
  link: `https://www.youtube.com/watch?v=${item.videoId}`,
  author: item.channelTitle ?? 'YouTube Channel',
  published: item.publishedAt ?? '',
}));

/**
 * The public RSS endpoint intermittently answers 403/503 to Render's egress
 * (2026-12-09 503 bursts, 2026-12-11 21:12-23:17 UTC 403 every tick for the
 * only video source). When the feed fails and a Data API key is configured,
 * read the same recent uploads from the channel's uploads playlist instead
 * (channels.list + playlistItems.list = 2 quota units, only on feed failure).
 * Returns null when no fallback is possible so the caller keeps the feed error.
 */
const fetchRecentVideosViaDataApi = async (
  channelId: string,
  feedError: unknown,
  sourceId: number,
): Promise<LatestEntry[] | null> => {
  if (!config.youtubeDataApiKey) return null;
  try {
    const channel = await fetchYouTubeChannelMetadata(channelId);
    if (!channel?.uploadsPlaylistId) return null;
    const entries = uploadsToEntries(await fetchYouTubeUploadsPlaylistItems(channel.uploadsPlaylistId, 15));
    console.warn('[youtube] video feed failed; used Data API uploads playlist', {
      sourceId,
      channelId,
      feedError: formatUnknownError(feedError),
      entries: entries.length,
    });
    return entries;
  } catch (fallbackError) {
    console.warn('[youtube] video feed failed and Data API fallback failed', {
      sourceId,
      channelId,
      feedError: formatUnknownError(feedError),
      fallbackError: formatUnknownError(fallbackError),
    });
    return null;
  }
};

const fetchUploadsAlongsideFeed = async (channelId: string, sourceId: number): Promise<LatestEntry[]> => {
  if (!config.youtubeDataApiKey) return [];
  const playlistId = uploadsPlaylistIdFor(channelId);
  if (!playlistId) return [];
  try {
    return uploadsToEntries(await fetchYouTubeUploadsPlaylistItems(playlistId, 10));
  } catch (error) {
    console.warn('[youtube] uploads playlist poll failed; using feed only', {
      sourceId,
      channelId,
      error: formatUnknownError(error),
    });
    return [];
  }
};

const recoverVideoEntries = async (
  channelId: string,
  row: SourceRow,
  feedEntries: LatestEntry[],
): Promise<LatestEntry[]> => {
  if (!config.youtubeDataApiKey) {
    return feedEntries.slice(0, 1);
  }

  try {
    const channel = await fetchYouTubeChannelMetadata(channelId);
    if (!channel?.uploadsPlaylistId) return feedEntries.slice(0, 1);
    const entries = uploadsToEntries(await fetchYouTubeUploadsPlaylistItems(channel.uploadsPlaylistId, 50));
    const fromPrevious = selectUnseenVideoEntries(entries, row.last_post_id);
    if (fromPrevious.length > 0) return fromPrevious;

    const cutoff = row.last_check_at ? Date.parse(row.last_check_at) : Number.NaN;
    if (Number.isFinite(cutoff)) {
      return entries
        .filter((entry) => {
          const published = Date.parse(entry.published);
          return Number.isFinite(published) && published > cutoff;
        })
        .sort((left, right) => Date.parse(left.published) - Date.parse(right.published));
    }
    const newest = [...entries].sort(
      (left, right) => Date.parse(left.published) - Date.parse(right.published),
    ).at(-1);
    return newest ? [newest] : feedEntries.slice(0, 1);
  } catch (error) {
    console.warn('[youtube] uploads playlist reconciliation failed', {
      channelId,
      sourceId: row.id,
      error,
    });
    return feedEntries.slice(0, 1);
  }
};

const toLatestEntry = (post: ScrapedCommunityPost): LatestEntry => ({
  id: post.id,
  title: post.title,
  content: post.content,
  link: post.link,
  author: post.author,
  published: post.published,
  images: post.images,
});

const isShortsEntry = (latest: LatestEntry): boolean => {
  const markerText = `${latest.title}\n${latest.content}\n${latest.link}`;
  return Boolean(latest.isShorts) || /(^|\W)(#shorts|shorts|쇼츠)(\W|$)/i.test(markerText) || latest.link.includes('/shorts/');
};

const displayLink = (latest: LatestEntry): string => {
  if (isShortsEntry(latest)) {
    return `https://www.youtube.com/shorts/${latest.id}`;
  }
  return latest.link;
};

const threadTitle = (prefix: string, latest: LatestEntry): string =>
  shortTitle(`${prefix} ${latest.title || latest.author}`, 90);

const fetchLatestCommunityPost = async (
  row: SourceRow,
): Promise<{ latest: LatestEntry; channelId: string } | null> => {
  const channelId = await parseYouTubeChannelId(row.url);
  if (!channelId) throw new Error('YouTube community URL did not resolve to a channel');
  const post = await scrapeLatestCommunityPostByInnerTube(
    channelId,
    config.youtubeFetchTimeoutMs,
  ) ?? await scrapeLatestCommunityPostByChannelId(
    channelId,
    config.youtubeFetchTimeoutMs,
  );
  return post ? { latest: toLatestEntry(post), channelId } : null;
};

const updateRow = async (row: SourceRow, latest: LatestEntry): Promise<void> => {
  const common = {
    last_check_status: 'success',
    last_check_error: null,
    last_check_at: new Date().toISOString(),
  };
  const patch = getMode(row) === 'posts'
    ? { ...common, last_post_signature: latest.id }
    : { ...common, last_post_id: latest.id };

  const { error } = await getSupabaseClient().from('sources').update(patch).eq('id', row.id);
  if (error) {
    throw error;
  }
};

const updateRowNoLatest = async (row: SourceRow, reason = 'no_item_observed'): Promise<void> => {
  const { error } = await getSupabaseClient()
    .from('sources')
    .update({
      last_check_status: reason,
      last_check_error: null,
      last_check_at: new Date().toISOString(),
    })
    .eq('id', row.id);
  if (error) {
    throw error;
  }
};

const updateRowError = async (row: SourceRow, error: unknown): Promise<void> => {
  const message = formatUnknownError(error);
  const orphanedDestination = isOrphanedDiscordDestination(error);
  const { error: writeError } = await getSupabaseClient()
    .from('sources')
    .update({
      is_active: orphanedDestination ? false : row.is_active,
      last_check_status: orphanedDestination ? 'disabled_orphaned_discord_destination' : 'error',
      last_check_error: orphanedDestination
        ? `Disabled source because Discord destination is inaccessible: ${message}`.slice(0, 1000)
        : message.slice(0, 1000),
      last_check_at: new Date().toISOString(),
    })
    .eq('id', row.id);
  if (writeError) throw writeError;
};

const processVideoRow = async (client: Client, row: SourceRow, onDelivered: () => void): Promise<number> => {
  const channelId = await parseYouTubeChannelId(row.url);
  if (!channelId) throw new Error('YouTube source URL did not resolve to a channel');

  let entries: LatestEntry[];
  try {
    entries = await fetchRecentVideos(channelId);
    const uploads = await fetchUploadsAlongsideFeed(channelId, row.id);
    const merged = mergeVideoEntries(entries, uploads);
    if (merged.length > entries.length) {
      console.log('[youtube] uploads playlist found entries missing from feed', {
        sourceId: row.id,
        ids: merged.slice(entries.length).map((entry) => entry.id),
      });
    }
    entries = merged;
  } catch (feedError) {
    const fallback = await fetchRecentVideosViaDataApi(channelId, feedError, row.id);
    if (!fallback) throw feedError;
    entries = fallback;
  }
  if (entries.length === 0) {
    await updateRowNoLatest(row);
    return 0;
  }

  let candidates = selectUnseenVideoEntries(entries, row.last_post_id);
  if (
    candidates.length === 0
    && row.last_post_id
    && !entries.some((entry) => entry.id === row.last_post_id)
  ) {
    candidates = await recoverVideoEntries(channelId, row, entries);
  }
  if (candidates.length === 0) {
    // This is the critical quota fast path: unchanged sources make no further
    // Data API calls (only the 1-unit uploads poll above), no video watch
    // HTML request, and no YouTube item write.
    if (entries.some((entry) => entry.id === row.last_post_id) && Math.random() < 0.05) {
      await updateRow(row, entries.find((entry) => entry.id === row.last_post_id)!);
    }
    return 0;
  }

  let channel: SendableChannel | null = null;
  const privateRow = isPrivateRow(row);

  let sent = 0;
  for (const candidate of candidates) {
    // An earlier tick may still own a send after its deadline. Check the
    // ledger before another watch request or enrichment, preserving the
    // cursor until the existing claim has a verified terminal disposition.
    const ledgerState = await peekYouTubeDeliveryState(getSupabaseClient(), { sourceId: row.id, youtubeId: candidate.id });
    if (ledgerState === 'delivered') {
      await updateRow(row, candidate);
      continue;
    }
    // Nothing can be sent during a host-level block. Leave the item unclaimed.
    assertDiscordNotBlocked();
    // Shorts remain a discovery by-product. Probe only a genuinely new upload,
    // then advance the source cursor without caching or delivering it.
    const isShorts = await detectShortsVideo(candidate.id);
    const latest: LatestEntry = { ...candidate, isShorts };
    if (config.youtubeSuppressShorts && isShorts) {
      await updateRow(row, latest);
      continue;
    }

    channel ??= await resolveDeliveryDestination(client, row);
    let videoMetadata: YouTubeVideoMetadata | null = null;
    if (config.youtubeDataApiKey) {
      try {
        videoMetadata = await fetchYouTubeVideoMetadata(latest.id);
      } catch (error) {
        console.warn('[youtube] video metadata fetch failed', error);
      }
    }

    await upsertYouTubeItem(
      getSupabaseClient(),
      buildVideoItemInput({
        sourceId: row.id,
        latest: {
          ...latest,
          link: displayLink(latest),
          isShorts,
        },
        metadata: videoMetadata,
        channel: null,
      }),
    );

    const intent: MuelRenderablePart[] = [{
      type: 'video-card',
      title: videoMetadata?.title ?? latest.title,
      author: videoMetadata?.channelTitle ?? latest.author,
      url: displayLink(latest),
      isShorts,
      videoId: latest.id,
      publishedAt: videoMetadata?.publishedAt ?? latest.published,
      actionButtons: config.aiqEnabled
        ? [{
            label: '이 소식 더 알아보기',
            customId: `research:enrich:youtube_video:${latest.id}`,
            style: 'secondary' as const,
          }]
        : undefined,
    }];
    // Rendering is entirely local. Finish it before reserving the delivery.
    // If it throws, no send was invoked, no claim is created, and the next tick may retry.
    const payload = renderDiscordMessage(intent);
    const claimed = await claimYouTubeDelivery(getSupabaseClient(), {
      sourceId: row.id,
      youtubeId: latest.id,
      kind: isShorts ? 'shorts' : 'video',
      channelId: channel.id,
      insight: insightColumns({
        editMode: 'none',
        editModel: null,
        editReason: 'video_card',
        sourceLanguage: null,
        sourcePublishedAt: videoMetadata?.publishedAt ?? latest.published,
      }),
    });
    if (!claimed) {
      await updateRow(row, latest);
      continue;
    }

    const delivery = createYouTubeDeliveryRecorder(getSupabaseClient(), { sourceId: row.id, youtubeId: latest.id });
    let sentMessage: { id?: string };
    try {
      const destination = channel;
      sentMessage = await sendOrDefer(() => destination.send(payload));
      await delivery.record(sentMessage);
      await delivery.complete();
      onDelivered();
    } catch (error) {
      try {
        if (error instanceof DiscordSendDeferredError) await delivery.release(error);
        else await delivery.uncertain(error);
      } catch (checkpointError) {
        console.warn('[youtube] delivery needs reconciliation; checkpoint failed', checkpointError);
      }
      throw error;
    }

    void insertWeaveNode({
      sourceKind: 'community_video',
      visibility: privateRow ? 'private' : 'community',
      ownerUserId: privateRow ? row.user_id : null,
      title: videoMetadata?.title ?? latest.title,
      body: videoMetadata?.description || latest.title,
      tags: [videoMetadata?.channelTitle ?? latest.author].filter(Boolean),
      sourceRef: {
        discord_message_id: sentMessage.id,
        youtube_id: latest.id,
        channel_id: channelId,
        url: displayLink(latest),
        is_shorts: isShorts,
      },
    });

    if (!privateRow && !isPrivacyHoldActive() && latest.content) {
      cachePost({
        id: latest.id,
        title: latest.title,
        content: latest.content,
        author: latest.author,
        link: latest.link,
        published: latest.published,
        cachedAt: Date.now(),
      });
    }
    await updateRow(row, latest);
    sent += 1;
  }
  return sent;
};

const processCommunityRow = async (client: Client, row: SourceRow, onDelivered: () => void): Promise<number> => {
  if (!config.youtubeCommunityEnabled) {
    await updateRowNoLatest(row, 'disabled_community');
    return 0;
  }
  const fetched = await fetchLatestCommunityPost(row);
  if (!fetched) {
    await updateRowNoLatest(row);
    return 0;
  }
  const { latest, channelId } = fetched;

  if (row.last_post_signature === latest.id) {
    if (Math.random() < 0.05) {
      await updateRow(row, latest);
    }
    return 0;
  }

  // Check the ledger before the AI edit. Without this, a post whose claim is
  // pending/uncertain was re-edited by the model every tick (every 5 minutes)
  // only for the delivery claim to throw "needs reconciliation" afterwards.
  const ledgerState = await peekYouTubeDeliveryState(getSupabaseClient(), { sourceId: row.id, youtubeId: latest.id });
  if (ledgerState === 'delivered') {
    await updateRow(row, latest);
    return 0;
  }
  // Checked before the AI edit so a blocked post is not re-edited every tick.
  assertDiscordNotBlocked();

  const channel = await resolveDeliveryDestination(client, row);
  const privateRow = isPrivateRow(row);

  const pilot = privateRow ? 'off' : homeLayoutMode({ guildId: row.guild_id, channelId: channel.id });
  const layoutMode = config.discordComponentsV2Mode === 'off' ? 'off' :
    pilot === 'on' ? 'on' : config.discordAdaptiveLayoutMode;
  const { signals, record: layoutRecord } = readCommunityPost({
    content: latest.content, imageCount: latest.images?.length ?? 0, sourceUrl: displayLink(latest),
  }, layoutMode);
  const itemMetadata = (layout: Record<string, unknown> | null) => ({
    source: 'youtube_community_experimental',
    images: latest.images ?? [],
    ...(layout ? { layout } : {}),
  });

  await upsertYouTubeItem(getSupabaseClient(), {
    sourceId: row.id,
    kind: 'community_post',
    youtubeId: latest.id,
    channelId,
    channelTitle: latest.author,
    title: latest.title,
    description: latest.content,
    url: displayLink(latest),
    publishedAt: latest.published || null,
    isShorts: false,
    raw: itemMetadata(layoutRecord),
  });

  const { preview, overflow } = splitCommunityBody(
    latest.content, latest.images?.length ? DISCORD_SAFE.communityBodyWithImage : 1950,
  );

  let intentBase: CommunityPostCard = {
    type: 'youtube-community-post-card',
    id: latest.id,
    tone: 'neutral',
    authorName: latest.author,
    body: preview,
    sourceUrl: displayLink(latest),
    publishedAt: latest.published,
    imageUrls: latest.images,
    metadata: {
      editor: 'heuristic',
      editedAt: new Date().toISOString(),
    },
  };

  // The AI edit is reserved for posts that need translation or condensing.
  // Which path ran, and with which model, is recorded on the ledger row only;
  // nothing about it is rendered to Discord users.
  const sourceLanguage = detectSourceLanguage(latest.content);
  const wantsAiEdit = shouldUseAiEdit(sourceLanguage, latest.content);
  const aiResult = wantsAiEdit ? await editCommunityPost(latest.author, latest.content) : null;
  const editInsight = insightColumns({
    editMode: aiResult ? 'ai' : 'heuristic',
    editModel: aiResult?.modelId ?? null,
    editReason: aiResult
      ? (sourceLanguage === 'ko' ? 'ai_long_post' : 'ai_translation')
      : wantsAiEdit ? 'ai_failed_fallback' : 'short_korean_post',
    sourceLanguage,
    sourcePublishedAt: latest.published || null,
  });
  if (aiResult) {
    intentBase = {
      ...intentBase,
      title: aiResult.data.title,
      subtitle: aiResult.data.subtitle,
      body: aiResult.data.body,
      highlights: aiResult.data.highlights,
      metadata: {
        editor: 'ai',
        editedAt: new Date().toISOString(),
      },
    };
  } else {
    Object.assign(intentBase, originalPostCard(preview));
  }

  if (config.aiqEnabled) {
    intentBase.actionButtons = [
      {
        label: '이 소식 더 알아보기',
        customId: `research:enrich:youtube_post:${latest.id}`,
        style: 'secondary' as const,
      },
    ];
  }
  const { messages, trials } = composeCommunityMessages(
    intentBase,
    { signals, original: latest.content, overflow },
    {
      v2Mode: config.discordComponentsV2Mode,
      layoutMode,
      // Home pilot enables non-collapsible adaptive cards only. Native Collapsible starts with /wiki.
      collapsible: pilot === 'on' ? false : config.discordCollapsibleEnabled,
    },
  );
  // Reserve immediately before external delivery. Only a verified complete
  // delivery may advance this cursor; pending/uncertain claims fail closed.
  const claimed = await claimYouTubeDelivery(getSupabaseClient(), {
    sourceId: row.id,
    youtubeId: latest.id,
    kind: 'community_post',
    channelId: channel.id,
    insight: editInsight,
  });
  if (!claimed) {
    await updateRow(row, latest);
    return 0;
  }

  const delivery = createYouTubeDeliveryRecorder(getSupabaseClient(), { sourceId: row.id, youtubeId: latest.id });
  // This cache is the latest layout observation for the item, not the
  // authoritative per-destination delivery ledger. Record the actual plan
  // before sending, and only mark 'sent' after all receipts are committed.
  const recordLayoutOutcome = async (outcome: CommunityDeliveryOutcome) => {
    if (!layoutRecord) return;
    // Log each delivery attempt even when a source item fans out to multiple
    // destinations; never copy the title, source URL, content or raw errors.
    console.info('[adaptive-layout] community outcome', {
      mode: layoutMode, homePilot: pilot === 'on', analysis: layoutRecord.analysis,
      trials: trials.map(({layout,usable,size}) => ({layout,usable,size})), outcome,
    });
    await updateYouTubeItemMetadata(getSupabaseClient(), {
      kind: 'community_post',
      youtubeId: latest.id,
      metadata: itemMetadata(buildCommunityLayoutRecord(layoutRecord, trials, outcome)),
    });
  };
  const sentMessage = await deliverCommunityMessages(messages, {
    send: (payload) => sendOrDefer(() => channel.send(payload)),
    record: delivery.record,
    overflow: async (message, remaining) => {
      // DMs have no threads; deliver the rest inline so nothing is lost. The
      // thread path also falls back inline if Discord refuses the thread.
      const threaded = channel.type === ChannelType.DM
        ? false
        : await postOverflowToThread(message, threadTitle('이어서 보기', latest), remaining, {
            footer: displayLink(latest), onSent: delivery.record,
          });
      if (!threaded) {
        await postOverflowInline(channel, remaining, { footer: displayLink(latest), onSent: delivery.record });
      }
    },
    complete: delivery.complete,
    uncertain: delivery.uncertain,
    release: delivery.release,
    persist: layoutRecord ? recordLayoutOutcome : undefined,
  });
  onDelivered();

  void insertWeaveNode({
    sourceKind: 'community_post',
    visibility: privateRow ? 'private' : 'community',
    ownerUserId: privateRow ? row.user_id : null,
    title: latest.title,
    body: latest.content || latest.title,
    tags: [latest.author].filter(Boolean),
    sourceRef: {
      discord_message_id: sentMessage.id,
      youtube_id: latest.id,
      channel_id: channelId,
      url: displayLink(latest),
    },
  });

  if (!privateRow && !isPrivacyHoldActive() && latest.content) {
    cachePost({
      id: latest.id,
      title: latest.title,
      content: latest.content,
      author: latest.author,
      link: latest.link,
      published: latest.published,
      cachedAt: Date.now(),
    });
  }

  await updateRow(row, latest);
  return 1;
};

const processRow = async (client: Client, row: SourceRow, onDelivered: () => void): Promise<number> => {
  if (getMode(row) === 'videos') {
    return processVideoRow(client, row, onDelivered);
  }
  return processCommunityRow(client, row, onDelivered);
};

/** Pages of 100 messages read per orphaned claim before giving up (fail closed). */
const ORPHAN_SCAN_PAGES = 5;
const ORPHAN_RECONCILE_TIMEOUT_MS = 60_000;

type HistoryMessage = {
  id: string;
  channelId?: string | null;
  author?: { id?: string } | null;
  content?: string | null;
  embeds?: unknown[];
  components?: unknown[];
};
/** Match the actual single-message video card, not an arbitrary mention of an ID. */
export const isExactVideoDeliveryMessage = (
  message: HistoryMessage,
  youtubeId: string,
  kind: string,
  botId: string,
  channelId: string,
): boolean => {
  if (!/^[A-Za-z0-9_-]{11}$/.test(youtubeId) || (kind !== 'video' && kind !== 'shorts')
    || message.author?.id !== botId || message.channelId !== channelId) return false;
  const url = kind === 'shorts' ? `https://www.youtube.com/shorts/${youtubeId}` : `https://www.youtube.com/watch?v=${youtubeId}`;
  const footerPrefix = kind === 'shorts' ? 'YouTube · 쇼츠' : 'YouTube · 영상';
  const plain = (part: unknown): any => {
    const builder = part as { toJSON?: () => unknown } | null;
    return typeof builder?.toJSON === 'function' ? builder.toJSON() : part;
  };
  try {
    const embedFound = message.embeds?.map(plain).some((embed) =>
      embed?.url === url && (embed?.footer?.text === footerPrefix || embed?.footer?.text?.startsWith(`${footerPrefix} · `)));
    const buttonFound = message.components?.map(plain).some((row) =>
      Array.isArray(row?.components) && row.components.some((button: any) => button?.label === '영상 보기' && button.url === url && button.style === 5));
    return Boolean(embedFound && buttonFound);
  } catch { return false; }
};

type HistoryReader = {
  fetch: (options: { after: string; limit: number }) => Promise<{ size: number; values(): Iterable<HistoryMessage> }>;
};

/**
 * Reads the source's real delivery channel for the bot's own message carrying
 * an orphaned claim's item. Throws when the window can't be read in full, so
 * the reconciler leaves the claim alone instead of guessing.
 */
/**
 * The persisted claim target is the only channel that may be examined. A
 * changed source target, unprovable scope, or missing channel is inconclusive.
 * Unlike normal private delivery, reconciliation must never create or switch DMs.
 */
export const resolveOrphanClaimChannel = async (
  client: Pick<Client, 'channels'>,
  source: Pick<SourceRow, 'id' | 'user_id' | 'guild_id' | 'channel_id'>,
  claimedChannelId: string | null,
  botId: string,
): Promise<SendableChannel> => {
  if (!claimedChannelId || source.channel_id !== claimedChannelId) {
    throw new Error('orphan delivery channel is absent or differs from the current source');
  }
  // Historical private claims may predate actual-target recording. Do not
  // infer a completed DM from an operator alert or a normalized destination.
  if (source.guild_id === null) throw new Error('private orphan requires operator reconciliation');
  const channel = await client.channels.fetch(claimedChannelId);
  if (!isSendable(channel) || channel.id !== claimedChannelId) {
    throw new Error('orphan delivery channel is not readable');
  }
  if (!('guildId' in channel) || channel.guildId !== source.guild_id) {
    throw new Error('orphan delivery guild scope changed');
  }
  const permissionsFor = (channel as unknown as { permissionsFor?: (id: string) => { has: (bits: bigint) => boolean } | null }).permissionsFor;
  const permissions = permissionsFor?.call(channel, botId);
  if (!permissions?.has(PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory)) {
    throw new Error('bot cannot establish ViewChannel and ReadMessageHistory');
  }
  return channel;
};

export const findDeliveredYouTubeMessages = (client: Client): FindDeliveredMessages => async (row, sinceIso) => {
  const botId = client.user?.id;
  if (!botId) throw new Error('bot user is not ready');
  const { data: source, error } = await getSupabaseClient()
    .from('sources')
    .select('id,user_id,guild_id,channel_id')
    .eq('id', row.source_id)
    .maybeSingle();
  if (error) throw new Error(`source lookup failed: ${error.message}`);
  if (!source) throw new Error(`source ${row.source_id} does not exist`);
  const channel = await resolveOrphanClaimChannel(client, source as Pick<SourceRow, 'id' | 'user_id' | 'guild_id' | 'channel_id'>, row.channel_id, botId);
  const history = (channel as unknown as { messages?: Partial<HistoryReader> }).messages;
  if (typeof history?.fetch !== 'function') throw new Error('delivery channel history is not readable');
  const reader = history as HistoryReader;

  let after = SnowflakeUtil.generate({ timestamp: Date.parse(sinceIso) }).toString();
  const found: FoundReceipt[] = [];
  for (let page = 0; page < ORPHAN_SCAN_PAGES; page += 1) {
    const batch = await reader.fetch({ after, limit: 100 });
    let newest = after;
    for (const message of batch.values()) {
      if (BigInt(message.id) > BigInt(newest)) newest = message.id;
      if (BigInt(message.id) <= BigInt(after)) continue;
      if (isExactVideoDeliveryMessage(message, row.youtube_id, row.kind, botId, channel.id)) {
        found.push({ message_id: message.id, channel_id: message.channelId ?? null });
      }
    }
    if (batch.size < 100 || newest === after) return found;
    after = newest;
  }
  if (found.length > 0) return found;
  throw new Error('too many messages after the claim to rule out a send');
};

/** Discord's block ends on a whole second; wait slightly past it. */
const RESUME_MARGIN_MS = 2_000;

/** Send deferred items when the block ends instead of at the next regular tick. */
const scheduleResume = (client: Client, retryAtMs: number): void => {
  if (resumeTimer) clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => {
    resumeTimer = null;
    requestYouTubeMonitorSync(client, 'resume');
  }, Math.max(0, retryAtMs - Date.now()) + RESUME_MARGIN_MS);
  resumeTimer.unref?.();
};

export const runYouTubeMonitorTick = async (client: Client): Promise<void> => {
  // While the circuit is open only the half-open probe window may run; a
  // successful source load closes the circuit again. This lets the monitor
  // recover on its own when ENABLE_JOB_WORKER=false (MUE-59 / PR #242 finding).
  if (isSupabaseDataApiRestricted() && !isSupabaseDataApiProbeDue()) {
    lastTickStatus = 'restricted';
    lastTickMessage = 'skipped=supabase_data_api_restricted';
    return;
  }
  if (running) {
    return;
  }

  running = true;
  lastTickStartedAt = new Date().toISOString();
  lastTickStatus = 'idle';
  lastTickMessage = null;
  lastTickChecked = 0;
  lastTickSent = 0;
  lastTickFailed = 0;
  try {
    const rows = await loadRows();
    recordSupabaseDataApiSuccess();
    // Settle claims a restart left unfinished before this tick claims anything.
    // The history reads would only hang during a host-level block.
    if (!getDiscordBlockedUntil()) try {
      const orphans = await withDeadline(
        reconcileOrphanedYouTubeDeliveries(getSupabaseClient(), findDeliveredYouTubeMessages(client), { scanCursor: orphanScanCursor }),
        ORPHAN_RECONCILE_TIMEOUT_MS,
        'youtube orphan reconcile',
      );
      if (orphans.delivered + orphans.released + orphans.untouched > 0) {
        console.log('[youtube] orphaned claims reconciled', orphans);
      }
    } catch (error) {
      console.warn('[youtube] orphan reconcile skipped', formatUnknownError(error));
    }
    let failed = 0;
    let sent = 0;
    let checked = 0;
    let deferred = 0;
    let resumeAtMs = 0;
    let restriction: string | null = null;
    await mapWithConcurrency(
      rows,
      config.youtubeMonitorConcurrency,
      async (row): Promise<void> => {
        if (isSupabaseDataApiRestricted()) return;
        checked += 1;
        try {
          // A row that never settles (e.g. a Discord send or receipt write that
          // hangs) must not hold the tick, and through it the job queue, open.
          await withDeadline(
            processRow(client, row, () => { sent += 1; }),
            config.youtubeRowTimeoutMs,
            `youtube row ${row.id}`,
          );
        } catch (error) {
          if (error instanceof DiscordSendDeferredError) {
            deferred += 1;
            resumeAtMs = Math.max(resumeAtMs, error.retryAtMs);
            await updateRowNoLatest(row, 'deferred_discord_block').catch((statusError) => {
              observeSupabaseDataApiError(statusError);
              console.warn(`[youtube] row ${row.id} deferred status update failed`, statusError);
            });
            return;
          }
          // A Supabase 402 reached directly by the monitor must open the shared
          // circuit so readiness and other consumers see the restriction.
          failed += 1;
          if (observeSupabaseDataApiError(error)) {
            restriction = formatUnknownError(error);
            // Drain already-started rows before releasing the tick guard. This
            // preserves their receipts/counts and prevents overlapping ticks.
            return;
          }
          console.warn(`[youtube] row ${row.id} failed`, error);
          try {
            await updateRowError(row, error);
          } catch (statusError) {
            if (observeSupabaseDataApiError(statusError)) restriction = formatUnknownError(statusError);
            console.warn(`[youtube] row ${row.id} error status update failed`, statusError);
          }
          return;
        }
      },
    );

    if (deferred > 0) {
      scheduleResume(client, resumeAtMs);
      console.warn('[youtube] deliveries deferred; Discord is refusing messages ' + JSON.stringify({
        deferred, resumeAt: new Date(resumeAtMs).toISOString(),
      }));
    }
    lastTickChecked = checked;
    lastTickSent = sent;
    lastTickFailed = failed;
    lastTickStatus = restriction ? 'restricted' : failed > 0 ? 'error' : 'success';
    lastTickMessage = `checked=${checked} sent=${sent} failed=${failed}`
      + (deferred > 0 ? ` deferred=${deferred}` : '')
      + (restriction ? ` supabase_data_api_restricted: ${restriction}`.slice(0, 200) : '');
    if (sent > 0) {
      console.log(`[youtube] tick checked=${checked} sent=${sent} failed=${failed}`);
    }
  } catch (error) {
    const message = formatUnknownError(error);
    if (observeSupabaseDataApiError(error)) {
      lastTickStatus = 'restricted';
      lastTickMessage = `supabase_data_api_restricted: ${message}`.slice(0, 240);
      console.warn('[youtube] tick hit Supabase restriction; circuit opened', message);
    } else {
      lastTickStatus = 'error';
      lastTickMessage = message;
      console.warn('[youtube] tick failed', error);
    }
  } finally {
    lastTickFinishedAt = new Date().toISOString();
    running = false;
  }
};

export const requestYouTubeMonitorSync = (
  client: Client,
  trigger: 'timer' | 'websub' | 'resume' = 'timer',
): void => {
  if (isSupabaseDataApiRestricted()) {
    lastTickStatus = 'restricted';
    lastTickMessage = `skipped=supabase_data_api_restricted trigger=${trigger}`;
    return;
  }
  if (!config.enableJobWorker) {
    void runYouTubeMonitorTick(client);
    return;
  }

  const bucketSize = trigger !== 'timer' ? 15_000 : config.youtubeMonitorIntervalMs;
  const bucket = Math.floor(Date.now() / Math.max(bucketSize, 1));
  void enqueueJob(
    getSupabaseClient(),
    'sync_youtube_sources',
    { requestedAt: new Date().toISOString(), trigger },
    `sync_youtube_sources:${trigger}:${bucket}`,
  ).catch((error) => {
    console.warn('[youtube] failed to enqueue sync job', error);
  });
};

export const startYouTubeMonitor = (client: Client): void => {
  if (timer) {
    return;
  }

  const requestTick = () => {
    requestYouTubeMonitorSync(client);
  };
  const renewWebSub = () => {
    if (isSupabaseDataApiRestricted()) return;
    void renewYouTubeWebSubSubscriptions()
      .then(({ attempted, accepted }) => {
        if (attempted > 0) {
          console.log('[youtube-websub] renewal requested', { attempted, accepted });
        }
      })
      .catch((error) => {
        console.warn('[youtube-websub] renewal failed', error);
      });
  };
  const runLifecycle = () => {
    if (lifecycleRunning || isSupabaseDataApiRestricted()) return;
    lifecycleRunning = true;
    void runYouTubeApiDataLifecycle()
      .then((result) => {
        if (result.metadataRefreshed || result.deleted || result.statsRefreshed || result.failed) {
          console.log('[youtube-lifecycle] maintenance complete', result);
        }
      })
      .catch((error) => {
        console.warn('[youtube-lifecycle] maintenance failed', error);
      })
      .finally(() => {
        lifecycleRunning = false;
      });
  };

  requestTick();
  timer = setInterval(requestTick, config.youtubeMonitorIntervalMs);
  if (config.youtubeWebSubEnabled && config.youtubeWebSubCallbackUrl) {
    renewWebSub();
    webSubTimer = setInterval(renewWebSub, config.youtubeWebSubRenewIntervalMs);
  }
  runLifecycle();
  lifecycleTimer = setInterval(runLifecycle, config.youtubeLifecycleIntervalMs);

  // Hourly internal upkeep: alert the operator about unresolved delivery
  // claims and take one reaction snapshot per day-old delivery. Both are
  // read-only toward Discord channels and independent of the tick.
  const runInsights = () => {
    if (insightsRunning || isSupabaseDataApiRestricted()) return;
    insightsRunning = true;
    const supabase = getSupabaseClient();
    void Promise.allSettled([
      alertStaleYouTubeDeliveries(supabase),
      collectYouTubeDeliveryReactions(client, supabase),
    ])
      .then(([alerts, reactions]) => {
        const queued = alerts.status === 'fulfilled' ? alerts.value : 0;
        const observed = reactions.status === 'fulfilled' ? reactions.value : 0;
        if (queued || observed) console.log('[youtube-insights] upkeep', { queued, observed });
      })
      .finally(() => {
        insightsRunning = false;
      });
  };
  setTimeout(runInsights, 60_000).unref?.();
  insightsTimer = setInterval(runInsights, 60 * 60_000);
};

export const getYouTubeMonitorStatus = () => ({
  running,
  intervalMs: config.youtubeMonitorIntervalMs,
  concurrency: config.youtubeMonitorConcurrency,
  lastTickStartedAt,
  lastTickFinishedAt,
  lastTickStatus,
  lastTickMessage,
  lastTickChecked,
  lastTickSent,
  lastTickFailed,
  webSubEnabled: config.youtubeWebSubEnabled,
  webSubConfigured: Boolean(config.youtubeWebSubCallbackUrl),
  webSubRenewing: Boolean(webSubTimer),
  lifecycleRunning,
  lifecycleScheduled: Boolean(lifecycleTimer),
  insightsScheduled: Boolean(insightsTimer),
});

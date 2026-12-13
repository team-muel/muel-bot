import { ChannelType, Client, SnowflakeUtil } from 'discord.js';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { config } from './config.js';
import { getSupabaseClient } from './supabase.js';
import {
  scrapeLatestCommunityPostByChannelId,
  scrapeLatestCommunityPostByInnerTube,
  type ScrapedCommunityPost,
} from './youtubeCommunityScraper.js';
import { parseYouTubeChannelId } from './youtubeSubscriptionStore.js';
import { fetchWithTimeout } from './utils/network.js';
import { cachePost } from './youtubePostCache.js';
import { renderDiscordMessage } from './rendering/discordRenderer.js';
import { renderDiscordComponentsV2WithFallback } from './rendering/discordComponentsV2.js';
import { insertWeaveNode } from './weaveNodes.js';
import type { MuelRenderablePart, RenderTone } from './rendering/types.js';
import { enqueueJob } from './muelJobs.js';
import { getPrimaryTextModel } from './modelRegistry.js';
import { logMuelBackgroundAiEvent } from './muelAiEvents.js';
import {
  fetchYouTubeChannelMetadata,
  fetchYouTubeUploadsPlaylistItems,
  fetchYouTubeVideoMetadata,
  type YouTubeVideoMetadata,
} from './youtubeMetadataClient.js';
import { buildVideoItemInput, claimYouTubeDelivery, createYouTubeDeliveryRecorder, peekYouTubeDeliveryState, upsertYouTubeItem } from './youtubeItemStore.js';
import { postOverflowInline, postOverflowToThread } from './rendering/discordDelivery.js';
import { safeBreakIndex } from './rendering/discordText.js';
import { renewYouTubeWebSubSubscriptions } from './youtubeWebSub.js';
import { runYouTubeApiDataLifecycle } from './youtubeLifecycle.js';
import { mapWithConcurrency } from './utils/concurrency.js';
import { withDeadline } from './utils/deadline.js';
import {
  reconcileOrphanedYouTubeDeliveries,
  serializedMessageMentions,
  type FindDeliveredMessages,
  type FoundReceipt,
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

type LatestEntry = {
  id: string;
  title: string;
  content: string;
  link: string;
  author: string;
  published: string;
  isShorts?: boolean;
  images?: string[];
};

let timer: NodeJS.Timeout | null = null;
let webSubTimer: NodeJS.Timeout | null = null;
let lifecycleTimer: NodeJS.Timeout | null = null;
let lifecycleRunning = false;
let insightsTimer: NodeJS.Timeout | null = null;
let insightsRunning = false;
let running = false;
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

const decodeXml = (value: string): string => {
  return value
    .replace(/<!\[CDATA\[(.*?)\]\]>/gs, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
};

const extractTag = (xml: string, tag: string): string => {
  const match = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return match?.[1] ? decodeXml(match[1]) : '';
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

export const parseYouTubeVideoFeed = (xml: string): LatestEntry[] => {
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)];
  return entries.flatMap((match) => {
    const entry = match[1] ?? '';
    const id = extractTag(entry, 'yt:videoId') || extractTag(entry, 'id').split(':').pop() || '';
    if (!id) return [];
    const title = extractTag(entry, 'title');
    const author = extractTag(entry, 'name') || 'YouTube Channel';
    const published = extractTag(entry, 'published');
    return [{
      id,
      title: title || 'YouTube video',
      content: title || '',
      link: `https://www.youtube.com/watch?v=${id}`,
      author,
      published,
    }];
  });
};

export const selectUnseenVideoEntries = (
  entries: LatestEntry[],
  previousVideoId: string | null,
): LatestEntry[] => {
  const chronological = [...entries].sort((left, right) => {
    const leftTime = Date.parse(left.published);
    const rightTime = Date.parse(right.published);
    if (Number.isFinite(leftTime) && Number.isFinite(rightTime)) return leftTime - rightTime;
    return 0;
  });
  if (chronological.length === 0) return [];
  if (!previousVideoId) return [chronological[chronological.length - 1]!];
  const previousIndex = chronological.findIndex((entry) => entry.id === previousVideoId);
  if (previousIndex < 0) return [];
  return chronological.slice(previousIndex + 1);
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

/**
 * The RSS feed has been serving new uploads to Render's egress up to ~20h
 * late (first-seen times cluster once or twice a day while the 5-minute tick
 * runs around the clock). With a Data API key, also read the channel's uploads
 * playlist on every tick (playlistItems.list = 1 quota unit; the uploads id is
 * derived from the channel id, so no channels.list call) and merge it with the
 * feed. Failure here never fails the tick; the feed result stands.
 */
export const mergeVideoEntries = (feed: LatestEntry[], extra: LatestEntry[]): LatestEntry[] => {
  const seen = new Set(feed.map((entry) => entry.id));
  return [...feed, ...extra.filter((entry) => !seen.has(entry.id))];
};

const uploadsPlaylistIdFor = (channelId: string): string | null =>
  /^UC[\w-]{22}$/.test(channelId) ? `UU${channelId.slice(2)}` : null;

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

const truncate = (input: string, maxLength: number): string => {
  const text = String(input || '').trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(1, maxLength - 1))}...`;
};

const splitCommunityBody = (input: string): { preview: string; overflow: string } => {
  const text = String(input || '').replace(/\r\n/g, '\n').trim();
  const maxPreviewLength = 1950;
  if (text.length <= maxPreviewLength) {
    return { preview: text, overflow: '' };
  }

  // URL-safe boundary: never split inside a link when carving preview/overflow.
  const at = safeBreakIndex(text, maxPreviewLength);
  return {
    preview: text.slice(0, at).trim(),
    overflow: text.slice(at).trim(),
  };
};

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
  truncate(`${prefix} ${latest.title || latest.author}`, 90);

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

const CommunityPostSchema = z.object({
  title: z.string().describe('한국어 Discord 카드 제목. 최대 50자. 원문 핵심을 충실히 요약한다.'),
  subtitle: z.string().optional().describe('선택 한국어 한 줄 설명. 최대 100자. 유용한 맥락이 없으면 생략한다.'),
  body: z.string().describe('한국어 본문. 원문의 사실, 숫자, 날짜, 링크, 고유명사는 보존하고 없는 내용을 만들지 않는다.'),
  highlights: z.array(z.string()).optional().describe('선택 한국어 bullet 항목. 날짜, 링크, 보상, 일정처럼 중요한 항목만 포함한다.'),
});
export type EditedCommunityPost = z.infer<typeof CommunityPostSchema>;

const PRESERVED_LITERAL_RES = [
  /https?:\/\/\S+/g,
  /\b\d{4}-\d{2}-\d{2}\b/g,
  /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}\b/g,
  /\b\d{1,3}(?:,\d{3})+\b/g,
  /\b\d+(?:\.\d+)?%/g,
  /\b\d{1,2}\s?(?:AM|PM|am|pm)\b/g,
  /\b[A-Z][A-Za-z]+:\s*[A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)*\b/g,
  /\b[A-Z][A-Z0-9]{2,}\b/g,
];

const preserveSourceLiterals = (rawContent: string, data: EditedCommunityPost): EditedCommunityPost => {
  const literals = [...new Set(PRESERVED_LITERAL_RES.flatMap((re) => rawContent.match(re) ?? []))];
  if (literals.length === 0) return data;

  const rendered = [
    data.title,
    data.subtitle ?? '',
    data.body,
    ...(data.highlights ?? []),
  ].join('\n');
  const missing = literals.filter((literal) => !rendered.includes(literal));
  if (missing.length === 0) return data;

  return {
    ...data,
    body: [data.body, `원문 표기: ${missing.join(', ')}`].filter(Boolean).join('\n'),
  };
};

/**
 * Hard length caps on the AI edit, so a verbose model answer can't push the
 * card past Discord limits or bury the post. The original text still goes to
 * the overflow thread when it is long.
 */
export const clampEditedPost = (data: EditedCommunityPost): EditedCommunityPost => {
  const clip = (value: string, max: number): string => {
    const text = value.trim();
    if (text.length <= max) return text;
    return `${text.slice(0, safeBreakIndex(text, max - 1)).trimEnd()}…`;
  };
  return {
    title: clip(data.title, 60),
    subtitle: data.subtitle ? clip(data.subtitle, 120) : undefined,
    body: clip(data.body, 1500),
    highlights: data.highlights?.slice(0, 6).map((item) => clip(item, 160)),
  };
};

export const editCommunityPost = async (authorName: string, rawContent: string): Promise<{ data: EditedCommunityPost, modelId: string } | null> => {
  const resolvedModel = getPrimaryTextModel('summary');
  if (!resolvedModel) {
    return null;
  }

  const supabase = getSupabaseClient();
  const startedAt = Date.now();

  try {
    const { output: object, usage, providerMetadata } = await generateText({
      model: resolvedModel.model,
      output: Output.object({ schema: CommunityPostSchema }),
      prompt: `You are editing a YouTube community post from channel "${authorName}" into a concise Discord embed card for Korean Discord users.

Rules:
- Write the title, subtitle, body, and highlights in natural Korean by default.
- If the source is English, Japanese, or another language, translate the meaning into Korean.
- Preserve every fact, number, date, link, event name, game title, person name, and proper noun that you include.
- Do not add, infer, or rewrite facts that are not present in the source.
- If a source detail is ambiguous, keep the original wording instead of guessing.
- Keep official titles, URLs, character names, and product names unchanged when translating them would be misleading.
- Preserve exact URL and time expressions such as "8 PM"; do not translate or normalize them.
- Keep the tone neutral and editorial. Do not turn the post into exaggerated marketing copy.
- Use Markdown only when it improves readability.

Source post:
${rawContent}`,
      temperature: 0.1, // Lower temperature for faithfulness
    });
    void logMuelBackgroundAiEvent(supabase, {
      source: 'youtube_monitor',
      status: 'success',
      taskType: 'summary',
      resolvedModel: { provider: resolvedModel.provider, modelId: resolvedModel.modelId, task: resolvedModel.task },
      startedAt,
      usage,
      providerMetadata,
      metadata: { step: 'edit_community_post', authorName },
    });
    return { data: preserveSourceLiterals(rawContent, clampEditedPost(object)), modelId: resolvedModel.modelId };
  } catch (error) {
    const errClass = error instanceof Error ? error.name : typeof error;
    const errMsg = error instanceof Error ? error.message : String(error);
    const isSchemaFailure = errClass === 'AI_NoObjectGeneratedError' || errMsg.includes('did not match schema');
    void logMuelBackgroundAiEvent(supabase, {
      source: 'youtube_monitor',
      status: isSchemaFailure ? 'fallback' : 'error',
      taskType: 'summary',
      resolvedModel: { provider: resolvedModel.provider, modelId: resolvedModel.modelId, task: resolvedModel.task },
      startedAt,
      errorClass: errClass,
      errorMessage: errMsg.slice(0, 240),
      fallbackReason: isSchemaFailure ? 'summary_schema_match_failed' : null,
      metadata: { step: 'edit_community_post', authorName },
    });
    console.warn('[youtube] failed to edit community post with AI', error);
    return null;
  }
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

  const channel = await resolveDeliveryDestination(client, row);
  const privateRow = isPrivateRow(row);

  let sent = 0;
  for (const candidate of candidates) {
    // Shorts remain a discovery by-product. Probe only a genuinely new upload,
    // then advance the source cursor without caching or delivering it.
    const isShorts = await detectShortsVideo(candidate.id);
    const latest: LatestEntry = { ...candidate, isShorts };
    if (config.youtubeSuppressShorts && isShorts) {
      await updateRow(row, latest);
      continue;
    }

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

    const claimed = await claimYouTubeDelivery(getSupabaseClient(), {
      sourceId: row.id,
      youtubeId: latest.id,
      kind: isShorts ? 'shorts' : 'video',
      channelId: row.channel_id,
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
    const delivery = createYouTubeDeliveryRecorder(getSupabaseClient(), { sourceId: row.id, youtubeId: latest.id });
    let sentMessage: { id?: string };
    try {
      sentMessage = await channel.send(renderDiscordMessage(intent));
      await delivery.record(sentMessage);
      await delivery.complete();
      onDelivered();
    } catch (error) {
      await delivery.uncertain(error).catch((checkpointError) => console.warn('[youtube] delivery needs reconciliation; checkpoint failed', checkpointError));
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

    if (latest.content) {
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

  const channel = await resolveDeliveryDestination(client, row);
  const privateRow = isPrivateRow(row);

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
    raw: {
      source: 'youtube_community_experimental',
      images: latest.images ?? [],
    },
  });

  const { preview, overflow } = splitCommunityBody(latest.content);

  let intentBase: MuelRenderablePart = {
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
    // Fallback heuristic
    const firstNewline = preview.indexOf('\n');
    if (firstNewline !== -1) {
      const firstLine = preview.slice(0, firstNewline).trim();
      if (firstLine.length > 0 && firstLine.length <= 100) {
        intentBase.title = firstLine;
        intentBase.body = preview.slice(firstNewline + 1).trim();
      }
    } else if (preview.length > 0 && preview.length <= 100) {
      intentBase.title = preview;
      intentBase.body = '';
    }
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
  const intent: MuelRenderablePart[] = [intentBase];

  const communityMessage = config.discordComponentsV2Mode === 'off'
    ? renderDiscordMessage(intent)
    : renderDiscordComponentsV2WithFallback(intent);
  // Reserve immediately before external delivery. Only a verified complete
  // delivery may advance this cursor; pending/uncertain claims fail closed.
  const claimed = await claimYouTubeDelivery(getSupabaseClient(), {
    sourceId: row.id,
    youtubeId: latest.id,
    kind: 'community_post',
    channelId: row.channel_id,
    insight: editInsight,
  });
  if (!claimed) {
    await updateRow(row, latest);
    return 0;
  }

  const delivery = createYouTubeDeliveryRecorder(getSupabaseClient(), { sourceId: row.id, youtubeId: latest.id });
  let sentMessage: Awaited<ReturnType<typeof channel.send>> & { id?: string };
  try {
    sentMessage = await channel.send(communityMessage);
    await delivery.record(sentMessage);

    if (overflow) {
      // DMs have no threads; deliver the rest inline so nothing is lost. The
      // thread path also falls back inline if Discord refuses the thread.
      const threaded = channel.type === ChannelType.DM
        ? false
        : await postOverflowToThread(sentMessage, threadTitle('이어서 보기', latest), overflow, {
            footer: displayLink(latest), onSent: delivery.record,
          });
      if (!threaded) {
        await postOverflowInline(channel, overflow, { footer: displayLink(latest), onSent: delivery.record });
      }
    }
    await delivery.complete();
    onDelivered();
  } catch (error) {
    await delivery.uncertain(error).catch((checkpointError) => console.warn('[youtube] delivery needs reconciliation; checkpoint failed', checkpointError));
    throw error;
  }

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

  if (latest.content) {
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

const serializeForMatch = (message: { content?: string | null; embeds?: unknown[]; components?: unknown[] }): string => {
  const plain = (part: unknown): unknown => {
    const maybe = part as { toJSON?: () => unknown } | null;
    return typeof maybe?.toJSON === 'function' ? maybe.toJSON() : part;
  };
  try {
    return JSON.stringify({
      content: message.content ?? '',
      embeds: (message.embeds ?? []).map(plain),
      components: (message.components ?? []).map(plain),
    });
  } catch {
    return message.content ?? '';
  }
};

type HistoryMessage = {
  id: string;
  channelId?: string | null;
  author?: { id?: string } | null;
  content?: string | null;
  embeds?: unknown[];
  components?: unknown[];
};
type HistoryReader = {
  fetch: (options: { after: string; limit: number }) => Promise<{ size: number; values(): Iterable<HistoryMessage> }>;
};

/**
 * Reads the source's real delivery channel for the bot's own message carrying
 * an orphaned claim's item. Throws when the window can't be read in full, so
 * the reconciler leaves the claim alone instead of guessing.
 */
export const findDeliveredYouTubeMessages = (client: Client): FindDeliveredMessages => async (row, sinceIso) => {
  const botId = client.user?.id;
  if (!botId) throw new Error('bot user is not ready');
  const { data: source, error } = await getSupabaseClient()
    .from('sources')
    .select('id,user_id,guild_id,channel_id')
    .eq('id', row.source_id)
    .maybeSingle();
  if (error) throw new Error(`source lookup failed: ${error.message}`);
  if (!source?.channel_id) throw new Error(`source ${row.source_id} has no delivery channel`);
  const channel = await resolveDeliveryDestination(client, source as Pick<SourceRow, 'id' | 'user_id' | 'guild_id' | 'channel_id'>);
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
      if (message.author?.id !== botId) continue;
      if (serializedMessageMentions(serializeForMatch(message), row.youtube_id)) {
        found.push({ message_id: message.id, channel_id: message.channelId ?? null });
      }
    }
    if (batch.size < 100 || newest === after) return found;
    after = newest;
  }
  if (found.length > 0) return found;
  throw new Error('too many messages after the claim to rule out a send');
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
    try {
      const orphans = await withDeadline(
        reconcileOrphanedYouTubeDeliveries(getSupabaseClient(), findDeliveredYouTubeMessages(client)),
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

    lastTickChecked = checked;
    lastTickSent = sent;
    lastTickFailed = failed;
    lastTickStatus = restriction ? 'restricted' : failed > 0 ? 'error' : 'success';
    lastTickMessage = `checked=${checked} sent=${sent} failed=${failed}`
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
  trigger: 'timer' | 'websub' = 'timer',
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

  const bucketSize = trigger === 'websub' ? 15_000 : config.youtubeMonitorIntervalMs;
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

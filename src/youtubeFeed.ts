export type LatestEntry = {
  id: string;
  title: string;
  content: string;
  link: string;
  author: string;
  published: string;
  isShorts?: boolean;
  images?: string[];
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

/**
 * The RSS feed has been serving new uploads to Render's egress up to ~20h
 * late (first-seen times cluster once or twice a day while the 5-minute tick
 * runs around the clock). With a Data API key, also read the channel's uploads
 * playlist on every tick (playlistItems.list = 1 quota unit; the uploads id is
 * derived from the channel id, so no channels.list call) and merge it with the
 * feed. Failure here never fails the tick; the feed result stands.
 */
export const mergeVideoEntries = (feed: LatestEntry[], extra: LatestEntry[]): LatestEntry[] => {
  const unique = new Map<string, LatestEntry>();
  for (const item of [...feed, ...extra]) {
    if (!unique.has(item.id)) unique.set(item.id, item);
  }
  return [...unique.values()];
};

export const uploadsPlaylistIdFor = (channelId: string): string | null =>
  /^UC[\w-]{22}$/.test(channelId) ? `UU${channelId.slice(2)}` : null;

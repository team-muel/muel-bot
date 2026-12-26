import type { ContentSignals, LinkSignal, ScheduleSignal } from './contentSignals.js';
import type { CardActionButton, MuelRenderablePart } from './types.js';

/**
 * Chooses a card layout from what a post contains. The output is a plan made of
 * a fixed set of blocks, not a Discord payload: `discordLayout.ts` turns it into
 * components and enforces platform limits. No model call and no I/O.
 */

export type CommunityPostCard = Extract<MuelRenderablePart, { type: 'youtube-community-post-card' }>;

export type LayoutBlock =
  | { kind: 'heading'; title: string; meta: Array<string | undefined> }
  | { kind: 'schedule'; lines: string[] }
  | { kind: 'body'; text: string }
  | { kind: 'highlights'; items: string[] }
  | { kind: 'images'; urls: string[]; lead: boolean }
  | { kind: 'collapsed'; label: string; text: string }
  | { kind: 'actions'; links: Array<{ label: string; url: string }>; buttons: CardActionButton[] };

export type LayoutPlan = {
  tone: CommunityPostCard['tone'];
  imageDescription: string;
  blocks: LayoutBlock[];
  /** The plan carries the overflow text itself; do not post it again. */
  absorbsOverflow: boolean;
};

/** Two content links, the original post and one action fit in a single row. */
const MAX_LINK_BUTTONS = 2;
/**
 * With a few images the first is usually the key visual, so it gets the full
 * width. Two sit side by side; a large set (posters, screenshots) is a grid,
 * where enlarging one would only push the buttons further down.
 */
const imageLayout = (count: number): 'none' | 'grid' | 'lead' =>
  count === 0 ? 'none' : count >= 3 && count <= 5 ? 'lead' : 'grid';

export const pickLinkButtons = (links: LinkSignal[], sourceUrl: string): LinkSignal[] => {
  const labels = new Set<string>();
  return links
    .filter((link) => link.url !== sourceUrl && (link.score >= 1 || (links.length === 1 && link.score === 0)))
    .map((link, index) => ({ link, index }))
    .sort((a, b) => b.link.score - a.link.score || a.index - b.index)
    .map(({ link }) => link)
    // Two buttons with the same words would be indistinguishable.
    .filter((link) => !labels.has(link.label) && Boolean(labels.add(link.label)))
    .slice(0, MAX_LINK_BUTTONS);
};

const relative = (unix: number): string => `<t:${unix}:R>`;

const countdown = (item: ScheduleSignal, now: number): string => {
  const parts: string[] = [];
  if (item.startAt !== null && item.startTimed && item.startAt > now) parts.push(`${relative(item.startAt)} 시작`);
  if (item.endAt !== null) parts.push(`${relative(item.endAt)} 종료`);
  return parts.join(' · ');
};

const scheduleLine = (item: ScheduleSignal, now: number): string => {
  // Korean source wording stays as written. For other languages Discord's own
  // timestamp shows the date in the reader's language and time zone.
  const korean = /[가-힣]/.test(item.line);
  const stamp = (unix: number, timed: boolean): string => `<t:${unix}:${timed ? 'f' : 'D'}>`;
  const dates = korean
    ? item.text
    : [
        item.startAt === null ? '' : stamp(item.startAt, item.startTimed),
        item.endAt === null ? '' : `~ ${stamp(item.endAt, true)}`,
      ].filter(Boolean).join(' ');
  return [`**${item.label ?? '일정'}** ${dates}`, countdown(item, now)].filter(Boolean).join(' · ');
};

const HASHTAG_LINE_RE = /^#[^\s#]+(?:\s+#[^\s#]+)*$/u;

export const planCommunityLayout = (
  card: CommunityPostCard,
  signals: ContentSignals,
  options: { now?: number; overflow?: string; original?: string; collapsible?: boolean } = {},
): LayoutPlan => {
  const now = options.now ?? Math.floor(Date.now() / 1_000);
  const links = pickLinkButtons(signals.links, card.sourceUrl);
  const bodyLines = card.body.replace(/\r\n?/g, '\n').split('\n').map((line) => line.trimEnd());
  const inBody = new Set(bodyLines.map((line) => line.trim()));

  const scheduleLines: string[] = [];
  const removed = new Set<string>();
  const annotated = new Map<string, string>();
  for (const item of signals.schedules) {
    if (item.form === 'listed' && inBody.has(item.line)) {
      annotated.set(item.line, `${item.line} · ${countdown(item, now)}`);
      continue;
    }
    scheduleLines.push(scheduleLine(item, now));
    if (item.form === 'labelled') removed.add(item.line);
  }
  // A line that is only "label: URL" is fully represented by its button.
  for (const link of links) if (link.standalone) removed.add(link.line);

  const body = bodyLines
    .filter((line) => !removed.has(line.trim()))
    .map((line) => {
      const text = line.trim();
      return annotated.get(text) ?? (HASHTAG_LINE_RE.test(text) ? `-# ${text}` : line);
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const images = (card.imageUrls ?? []).filter((url) => /^https?:\/\//i.test(url)).slice(0, 10);
  const aiEdited = card.metadata?.editor === 'ai';
  // An edited card should offer the whole original, not only its tail.
  const hidden = options.overflow ? (aiEdited ? options.original ?? options.overflow : options.overflow) : '';
  const collapsed = Boolean(options.collapsible && hidden);

  const blocks: LayoutBlock[] = [{
    kind: 'heading',
    title: card.title || card.subtitle || `${card.authorName} 커뮤니티`,
    meta: ['YouTube 커뮤니티', card.authorName, card.publishedAt],
  }];
  if (scheduleLines.length > 0) blocks.push({ kind: 'schedule', lines: scheduleLines });
  if (body) blocks.push({ kind: 'body', text: body });
  if (card.highlights?.length) blocks.push({ kind: 'highlights', items: card.highlights });
  if (images.length > 0) blocks.push({ kind: 'images', urls: images, lead: imageLayout(images.length) === 'lead' });
  if (collapsed) blocks.push({ kind: 'collapsed', label: aiEdited ? '원문 전체 보기' : '이어서 보기', text: hidden });
  blocks.push({
    kind: 'actions',
    links: [
      ...links.map(({ label, url }) => ({ label, url })),
      { label: '원문 보기', url: card.sourceUrl },
    ],
    buttons: card.actionButtons ?? [],
  });

  return {
    tone: card.tone,
    imageDescription: `${card.authorName} YouTube 커뮤니티 이미지`,
    blocks,
    absorbsOverflow: collapsed,
  };
};

/** Compact, content-free record of the choice, stored with the source item. */
export const describeLayoutChoice = (signals: ContentSignals, sourceUrl: string): Record<string, unknown> => ({
  version: 1,
  schedules: signals.schedules.map(({ kind, form, label, startAt, endAt }) => ({ kind, form, label, startAt, endAt })),
  buttons: pickLinkButtons(signals.links, sourceUrl).map(({ label, url }) => ({ label, url })),
  images: imageLayout(signals.imageCount),
  length: signals.length,
});

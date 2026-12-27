import { AttachmentBuilder, type MessageCreateOptions } from 'discord.js';
import { z } from 'zod';
import { mailboxConnectionPart, mailboxConnectionSender } from './mailboxDelivery.js';
import { renderDiscordComponentsV2 } from './rendering/discordComponentsV2.js';
import { renderDiscordMessage } from './rendering/discordRenderer.js';
import { splitForDiscord } from './rendering/discordText.js';
import type { MuelRenderablePart } from './rendering/types.js';

// Only presentation data is accepted. No recipient, channel, arbitrary Discord
// payload, custom_id, select menu, remote attachment fetch or executable action.
const nonempty = (max: number) => z.string().trim().min(1).max(max);
const https = z.string().max(500).refine((value) => {
  try {
    const url = new URL(value);
    return /^https:\/\//i.test(value) && url.protocol === 'https:' &&
      Boolean(url.hostname) && !url.username && !url.password && !/\s/.test(value);
  } catch { return false; }
}, 'Expected an HTTPS URL without credentials');
const tone = z.enum(['muel', 'neutral', 'warning', 'success']).optional();
const linkButton = z.strictObject({ label: nonempty(80), url: https }).optional();
const section = z.strictObject({
  header: nonempty(200), content: nonempty(700), inline: z.boolean().optional(),
});
const field = z.strictObject({
  name: nonempty(200), value: nonempty(700), inline: z.boolean().optional(),
});
const highlights = z.array(nonempty(120)).min(1).max(6);
const publishedAt = nonempty(80).optional();
const renderPart = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: nonempty(1800) }),
  z.strictObject({
    type: z.literal('info-card'), title: nonempty(200), body: nonempty(2600).optional(),
    tone, fields: z.array(field).max(3).optional(), footer: nonempty(300).optional(),
    sourceUrl: https.optional(), linkButton,
  }),
  z.strictObject({
    type: z.literal('rich-card'), title: nonempty(200), subtitle: nonempty(160).optional(),
    body: nonempty(2600).optional(), tone, sections: z.array(section).max(2).optional(),
    footer: nonempty(300).optional(), sourceUrl: https.optional(), linkButton,
    bannerImage: https.optional(), thumbnail: https.optional(),
  }),
  z.strictObject({
    type: z.literal('youtube-community-post-card'), title: nonempty(200),
    subtitle: nonempty(160).optional(), authorName: nonempty(120), body: nonempty(1400),
    tone, highlights: highlights.optional(), sourceUrl: https,
    publishedAt, imageUrls: z.array(https).max(10).optional(),
  }),
  z.strictObject({
    type: z.literal('announcement-card'), title: nonempty(200), body: nonempty(2400),
    sourceUrl: https.optional(), imageUrl: https.optional(), author: nonempty(120).optional(),
    publishedAt, sections: z.array(section).max(3).optional(),
  }),
  z.strictObject({
    type: z.literal('release-note-card'), product: nonempty(120),
    version: nonempty(60).optional(), highlights, sourceUrl: https.optional(),
  }),
  z.strictObject({
    type: z.literal('video-card'), title: nonempty(200), author: nonempty(120),
    url: https, isShorts: z.boolean().optional(), publishedAt,
    videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/).optional(),
  }),
]);

const partsSchema = z.array(renderPart).min(1).max(8);
const formatSchema = z.enum(['text', 'auto', 'card', 'embed', 'file']);
export type OpsFormat = z.infer<typeof formatSchema>;
type Row = {
  kind: string; title: string; body: string; link: string | null;
  format?: OpsFormat; render_parts?: unknown;
};
export const OPS_MESSAGE_LIMIT = 1900;
/** Split text into Discord-sized chunks, preferring paragraph, then line breaks. */
export const chunkForDiscord = (text: string, limit = OPS_MESSAGE_LIMIT): string[] => {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf('\n\n');
    if (cut < limit * 0.5) cut = window.lastIndexOf('\n');
    if (cut < limit * 0.5) cut = window.lastIndexOf(' ');
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
};

const noMentions = { parse: [] as [], repliedUser: false };

/** Build and validate the complete DM plan before the first network send. */
export function buildOpsPayloads(row: Row, legacyText: string): MessageCreateOptions[] {
  const format = formatSchema.parse(row.format ?? 'text');
  const connectionSender = mailboxConnectionSender(row.kind);
  // Dedicated connection tests derive their declared source from a fixed kind,
  // not untrusted arbitrary title/body/render parts. Ordinary reports keep the
  // existing renderer and producer contract.
  if (connectionSender && (format !== 'embed' || row.render_parts != null)) {
    throw new Error('private delivery connection test requires embed without custom render_parts');
  }
  const parts = connectionSender ? [mailboxConnectionPart(connectionSender)]
    : row.render_parts == null ? null : partsSchema.parse(row.render_parts);
  if (parts && (format === 'text' || format === 'file')) {
    throw new Error('render_parts requires auto, card or embed');
  }
  if (format === 'text' || (format === 'auto' && !parts && !row.link && row.body.length <= 500)) {
    return chunkForDiscord(legacyText).map((content) => ({ content, allowedMentions: noMentions }));
  }
  if (format === 'file') {
    // Generate the attachment locally from the queued text, never from a remote URL or filesystem path.
    return [{
      content: '**' + row.title.trim() + '**',
      files: [new AttachmentBuilder(Buffer.from(legacyText, 'utf8'), { name: 'muel-report.md' })],
      allowedMentions: noMentions,
    }];
  }

  const link = https.safeParse(row.link);
  const chunks = splitForDiscord(row.body, 2600);
  const fallback: MuelRenderablePart[] = (chunks.length ? chunks : ['']).map((body, index) => ({
    type: 'rich-card', tone: 'muel',
    title: chunks.length > 1 ? row.title.trim() + ' (' + (index + 1) + '/' + chunks.length + ')' : row.title.trim(),
    body: body || undefined,
    footer: row.kind,
    linkButton: index === 0 && link.success ? { label: '원문 보기', url: link.data } : undefined,
  }));
  // A separate message per part bounds embed totals and component counts.
  // Text parts use normal messages, even within a mixed plan.
  const payloads = (parts ?? fallback).map((part: MuelRenderablePart): MessageCreateOptions => {
    if (part.type === 'text') return { content: part.text, allowedMentions: noMentions };
    const payload = format === 'embed' ? renderDiscordMessage([part]) : renderDiscordComponentsV2([part]);
    // Validate builders, including the legacy path, before any send.
    for (const embed of payload.embeds ?? []) {
      if ('toJSON' in embed) embed.toJSON();
    }
    for (const component of payload.components ?? []) {
      if ('toJSON' in component) component.toJSON();
    }
    return { ...payload, allowedMentions: noMentions };
  });
  if (payloads.length === 0) throw new Error('Empty operator DM payload');
  return payloads;
}

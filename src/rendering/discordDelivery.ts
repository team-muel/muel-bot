import { EmbedBuilder, ThreadAutoArchiveDuration } from 'discord.js';
import { splitForDiscord } from './discordText.js';
import { DISCORD_LIMITS, DISCORD_SAFE } from './discordLimits.js';
import { MUEL_BRAND_COLOR } from '../uiColors.js';

/** A Discord message we can open a thread off of (structural — testable). */
type ThreadableMessage = {
  id?: string;
  channelId?: string;
  startThread?: (options: {
    name: string;
    autoArchiveDuration: ThreadAutoArchiveDuration;
    reason?: string;
  }) => Promise<{ send: (payload: { embeds: EmbedBuilder[] }) => Promise<unknown> }>;
};

/** Minimal shape of a channel we can post plain follow-up messages to. */
type ChannelSend = {
  send?: (payload: { content: string; allowedMentions?: { parse: never[] } }) => Promise<unknown>;
};

/**
 * Move overflow text into a thread off `message`, rendered as EMBEDS (not raw
 * text) so long continuations stay readable and branded. The body is split
 * URL-safely; nothing is dropped. Returns true only after every chunk succeeds.
 * A partial send throws; callers must not fall back inline and duplicate it.
 */
export const postOverflowToThread = async (
  message: ThreadableMessage,
  name: string,
  body: string,
  opts: { color?: number; reason?: string; footer?: string; onSent?: (message: unknown) => Promise<void> } = {},
): Promise<boolean> => {
  if (typeof message.startThread !== 'function') return false;
  const chunks = splitForDiscord(body, DISCORD_SAFE.infoDescription);
  if (chunks.length === 0) return false;

  let thread: Awaited<ReturnType<NonNullable<ThreadableMessage['startThread']>>>;
  try {
    thread = await message.startThread({
      name: (name || '이어서').slice(0, 90),
      autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
      reason: opts.reason ?? 'Muel overflow thread',
    });
  } catch (error) {
    console.warn('[discord] overflow thread could not be opened', error);
    return false;
  }
  // Once the thread exists, a failed chunk must not report `false`: callers use
  // `false` to fall back to inline posting, which would duplicate the chunks
  // already delivered into the thread.
  try {
    for (let i = 0; i < chunks.length; i += 1) {
      const embed = new EmbedBuilder()
        .setColor(opts.color ?? MUEL_BRAND_COLOR)
        .setDescription(chunks[i]!);
      if (opts.footer && i === chunks.length - 1) {
        embed.setFooter({ text: opts.footer.slice(0, DISCORD_LIMITS.embedFooter) });
      }
      const sent = await thread.send({ embeds: [embed] });
      await opts.onSent?.(sent);
    }
    return true;
  } catch (error) {
    console.warn('[discord] overflow thread send failed after thread was opened; not falling back inline', error);
    throw error;
  }
};

/** Minimal shape of a channel that accepts embed payloads (DMs have no threads). */
type EmbedChannelSend = {
  send?: (payload: { embeds: EmbedBuilder[] }) => Promise<unknown>;
};

/**
 * Deliver overflow as follow-up embeds in the same channel. This is the
 * thread-less path for DMs (Discord has no threads in DM channels) and the
 * fallback when `postOverflowToThread` could not open a thread, so a long
 * community post is never silently truncated. Returns the number of chunks sent.
 */
export const postOverflowInline = async (
  channel: EmbedChannelSend,
  body: string,
  opts: { color?: number; footer?: string; onSent?: (message: unknown) => Promise<void> } = {},
): Promise<number> => {
  if (typeof channel.send !== 'function') throw new Error('Discord overflow destination cannot send');
  const chunks = splitForDiscord(body, DISCORD_SAFE.infoDescription);
  let sent = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const embed = new EmbedBuilder()
      .setColor(opts.color ?? MUEL_BRAND_COLOR)
      .setDescription(chunks[i]!);
    if (opts.footer && i === chunks.length - 1) {
      embed.setFooter({ text: opts.footer.slice(0, DISCORD_LIMITS.embedFooter) });
    }
    const message = await channel.send({ embeds: [embed] });
    await opts.onSent?.(message);
    sent += 1;
  }
  return sent;
};

/**
 * Deliver reply overflow without dropping content. `anchor` is the already-sent
 * first reply. Up to `maxInline` extra chunks are posted as normal follow-up
 * messages; anything beyond that moves into a thread (as embeds) so the channel
 * isn't flooded.
 */
export const deliverOverflowChunks = async (
  message: { channel?: unknown },
  anchor: ThreadableMessage,
  rest: string[],
  opts: { maxInline?: number; threadName?: string; color?: number } = {},
): Promise<void> => {
  if (rest.length === 0) return;
  const maxInline = opts.maxInline ?? 2;
  const channel = message.channel as ChannelSend | undefined;

  if (rest.length <= maxInline && typeof channel?.send === 'function') {
    for (const chunk of rest) {
      await channel.send({ content: chunk, allowedMentions: { parse: [] } });
    }
    return;
  }

  await postOverflowToThread(anchor, opts.threadName ?? '이어서', rest.join('\n\n'), {
    color: opts.color,
  });
};

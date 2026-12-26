import { MessageFlags, type EmbedBuilder } from 'discord.js';
import { renderDiscordMessage } from './rendering/discordRenderer.js';
import type { RenderTone } from './rendering/types.js';

/**
 * The one way slash commands, and the buttons, menus and forms they open, talk
 * back. Every answer is an embed card: `muel` for information, `success` when
 * something changed, `warning` when it did not. Conversation (mentions, DMs)
 * stays plain text and does not go through here. See docs/command-surface.md.
 */

export type CommandCardExtra = {
  tone?: RenderTone;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  footer?: string;
  components?: any[];
};

export type CommandCardPayload = {
  content: string;
  embeds: EmbedBuilder[];
  components: any[];
  allowedMentions: { parse: [] };
};

/**
 * `content` and `components` are always present, so editing a message with a
 * card also clears whatever text and controls the message had before.
 */
export const commandCard = (title: string, body: string, extra: CommandCardExtra = {}): CommandCardPayload => ({
  content: '',
  embeds: renderDiscordMessage([{
    type: 'info-card',
    tone: extra.tone ?? 'muel',
    title,
    body,
    fields: extra.fields,
    footer: extra.footer,
  }]).embeds as EmbedBuilder[],
  components: extra.components ?? [],
  allowedMentions: { parse: [] },
});

export const doneCard = (title: string, body: string, extra: CommandCardExtra = {}) =>
  commandCard(title, body, { tone: 'success', ...extra });

export const failCard = (title: string, body: string, extra: CommandCardExtra = {}) =>
  commandCard(title, body, { tone: 'warning', ...extra });

type Respondable = {
  deferred: boolean;
  replied: boolean;
  reply(payload: any): Promise<unknown>;
  editReply(payload: any): Promise<unknown>;
};

/** Answers only the person who used the command, whether or not it was deferred. */
export const respondCard = async (interaction: Respondable, card: CommandCardPayload): Promise<void> => {
  if (interaction.deferred || interaction.replied) await interaction.editReply(card);
  else await interaction.reply({ ...card, flags: MessageFlags.Ephemeral });
};

/** The same card for the HTTP transport, as plain JSON. */
export const commandCardJson = (card: CommandCardPayload) => ({
  content: card.content,
  embeds: card.embeds.map((embed) => embed.toJSON()),
  components: card.components.map((row) => (typeof row.toJSON === 'function' ? row.toJSON() : row)),
  allowed_mentions: { parse: [] as string[] },
});

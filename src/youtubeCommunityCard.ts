import { DiscordAPIError, type MessageCreateOptions } from 'discord.js';
import type { DiscordAdaptiveLayoutMode, DiscordComponentsV2Mode } from './config.js';
import { planCommunityLayout, type CommunityPostCard } from './rendering/adaptiveLayout.js';
import type { ContentSignals } from './rendering/contentSignals.js';
import { renderDiscordComponentsV2WithFallback } from './rendering/discordComponentsV2.js';
import { renderLayoutPlan } from './rendering/discordLayout.js';
import { renderDiscordMessage } from './rendering/discordRenderer.js';

export type CommunityMessage = {
  payload: MessageCreateOptions;
  /** Text still to be posted after this message, empty when it is in the card. */
  overflow: string;
};

/**
 * Messages to try, in order. The fixed card is always last, so a post that the
 * adaptive layout cannot express is still delivered exactly as before.
 */
export const composeCommunityMessages = (
  card: CommunityPostCard,
  source: { signals: ContentSignals; original: string; overflow: string },
  options: {
    v2Mode: DiscordComponentsV2Mode;
    layoutMode: DiscordAdaptiveLayoutMode;
    collapsible: boolean;
    now?: number;
  },
): CommunityMessage[] => {
  const fixed: CommunityMessage = {
    payload: options.v2Mode === 'off' ? renderDiscordMessage([card]) : renderDiscordComponentsV2WithFallback([card]),
    overflow: source.overflow,
  };
  if (options.v2Mode === 'off' || options.layoutMode === 'off') return [fixed];

  // With collapsible on, a long original that does not fit falls back to the
  // same layout without it, and the overflow continues in a thread.
  const adaptive: CommunityMessage[] = [];
  for (const collapsible of options.collapsible && source.overflow ? [true, false] : [false]) {
    try {
      const plan = planCommunityLayout(card, source.signals, {
        now: options.now, overflow: source.overflow, original: source.original, collapsible,
      });
      adaptive.push({ payload: renderLayoutPlan(plan), overflow: plan.absorbsOverflow ? '' : source.overflow });
    } catch (error) {
      console.warn('[youtube] adaptive layout not usable', {
        postId: card.id, collapsible, reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return options.layoutMode === 'on' ? [...adaptive, fixed] : [fixed];
};

/**
 * Send the first message Discord accepts. Only HTTP 400 moves on to the next
 * one: it means Discord refused the payload and created nothing. A timeout or a
 * 5xx may have created the message, so it is rethrown and never resent.
 */
export const sendFirstAccepted = async <T>(
  send: (payload: MessageCreateOptions) => Promise<T>,
  messages: CommunityMessage[],
): Promise<{ sent: T; overflow: string }> => {
  for (const [index, message] of messages.entries()) {
    try {
      return { sent: await send(message.payload), overflow: message.overflow };
    } catch (error) {
      const refused = error instanceof DiscordAPIError && error.status === 400;
      if (!refused || index === messages.length - 1) throw error;
      console.warn('[youtube] Discord refused the adaptive card; trying the next layout', { code: error.code });
    }
  }
  throw new Error('No community message to send');
};

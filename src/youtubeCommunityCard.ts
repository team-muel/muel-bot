import { DiscordSendDeferredError } from './discordHostBlock.js';
import { DiscordAPIError, type MessageCreateOptions } from 'discord.js';
import type { DiscordAdaptiveLayoutMode, DiscordComponentsV2Mode } from './config.js';
import { describeLayoutChoice, planCommunityLayout, type CommunityPostCard } from './rendering/adaptiveLayout.js';
import { analyzeContent, type ContentSignals } from './rendering/contentSignals.js';
import { renderDiscordComponentsV2WithFallback } from './rendering/discordComponentsV2.js';
import { measureLayout, type LayoutSize } from './rendering/homeLayout.js';
import { renderLayoutPlan } from './rendering/discordLayout.js';
import { renderDiscordMessage } from './rendering/discordRenderer.js';

export type LayoutName = 'collapsible' | 'adaptive' | 'fixed';

/** Whether a layout could be built within Discord's limits, and why not. */
export type LayoutTrial = { layout: LayoutName; usable: boolean; reason?: string; size?: LayoutSize };

export type CommunityMessage = {
  layout: LayoutName;
  payload: MessageCreateOptions;
  /** Text still to be posted after this message, empty when it is in the card. */
  overflow: string;
};

const reasonOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 200);

/**
 * Read a post for the adaptive layout. The layout is optional, so a failure here
 * must never stop the fixed card: it is recorded and the post goes out as before.
 */
export const readCommunityPost = (
  post: { content: string; imageCount: number; sourceUrl: string },
  mode: DiscordAdaptiveLayoutMode,
  analyze: typeof analyzeContent = analyzeContent,
): { signals: ContentSignals | null; record: Record<string, unknown> | null } => {
  if (mode === 'off') return { signals: null, record: null };
  try {
    const signals = analyze(post.content, { imageCount: post.imageCount });
    return { signals, record: { mode, analysis: 'success', ...describeLayoutChoice(signals, post.sourceUrl) } };
  } catch (error) {
    console.warn('[youtube] adaptive layout analysis failed; using the fixed card', { reason: reasonOf(error) });
    return { signals: null, record: { mode, analysis: 'failed', error: reasonOf(error) } };
  }
};

/**
 * Messages to try, in order. The fixed card is always last, so a post that the
 * adaptive layout cannot express is still delivered exactly as before.
 */
export const composeCommunityMessages = (
  card: CommunityPostCard,
  source: { signals: ContentSignals | null; original: string; overflow: string },
  options: {
    v2Mode: DiscordComponentsV2Mode;
    layoutMode: DiscordAdaptiveLayoutMode;
    collapsible: boolean;
    now?: number;
  },
): { messages: CommunityMessage[]; trials: LayoutTrial[] } => {
  const fixed: CommunityMessage = {
    layout: 'fixed',
    payload: options.v2Mode === 'off' ? renderDiscordMessage([card]) : renderDiscordComponentsV2WithFallback([card]),
    overflow: source.overflow,
  };
  if (options.v2Mode === 'off' || options.layoutMode === 'off' || !source.signals) {
    return { messages: [fixed], trials: [] };
  }

  // With collapsible on, a long original that does not fit falls back to the
  // same layout without it, and the overflow continues in a thread.
  const adaptive: CommunityMessage[] = [];
  const trials: LayoutTrial[] = [];
  for (const collapsible of options.collapsible && source.overflow ? [true, false] : [false]) {
    const layout = collapsible ? 'collapsible' : 'adaptive';
    try {
      const plan = planCommunityLayout(card, source.signals, {
        now: options.now, overflow: source.overflow, original: source.original, collapsible,
      });
      const payload = renderLayoutPlan(plan);
      adaptive.push({ layout, payload, overflow: plan.absorbsOverflow ? '' : source.overflow });
      trials.push({ layout, usable: true, size: measureLayout(payload.components) });
    } catch (error) {
      trials.push({ layout, usable: false, reason: reasonOf(error) });
      console.warn('[youtube] adaptive layout not usable', {
        postId: card.id, layout, reason: reasonOf(error),
      });
    }
  }
  return { messages: options.layoutMode === 'on' ? [...adaptive, fixed] : [fixed], trials };
};

/**
 * Send the first message Discord accepts. Only HTTP 400 moves on to the next
 * one: it means Discord refused the payload and created nothing. A timeout or a
 * 5xx may have created the message, so it is rethrown and never resent.
 */
export const sendFirstAccepted = async <T>(
  send: (payload: MessageCreateOptions) => Promise<T>,
  messages: CommunityMessage[],
): Promise<{ sent: T; overflow: string; layout: LayoutName; refused: LayoutName[] }> => {
  const refused: LayoutName[] = [];
  for (const [index, message] of messages.entries()) {
    try {
      return { sent: await send(message.payload), overflow: message.overflow, layout: message.layout, refused };
    } catch (error) {
      const isRefusal = error instanceof DiscordAPIError && error.status === 400;
      if (!isRefusal || index === messages.length - 1) throw error;
      refused.push(message.layout);
      console.warn('[youtube] Discord refused the adaptive card; trying the next layout', { code: error.code });
    }
  }
  throw new Error('No community message to send');
};


export type CommunityDeliveryOutcome = {
  /** 'sent' requires every overflow segment and the final ledger checkpoint. */
  status: 'pending' | 'sent' | 'uncertain' | 'deferred';
  primary: 'pending' | 'accepted' | 'uncertain' | 'refused';
  layout?: LayoutName;
  refused?: LayoutName[];
  phase?: 'primary' | 'receipt' | 'overflow' | 'completion';
};

export const buildCommunityLayoutRecord = (
  record: Record<string, unknown>,
  trials: LayoutTrial[],
  outcome: CommunityDeliveryOutcome,
): Record<string, unknown> => ({
  ...record,
  plan: trials.length === 0 ? 'not_attempted' : trials.some((trial) => trial.usable) ? 'usable' : 'unusable',
  trials,
  outcome,
});

/**
 * Execute the already claimed delivery and record its actual outcome, not just
 * the primary Discord message. Shadow bookkeeping is best effort and cannot
 * change the delivery verdict or cause a resend.
 */
export const deliverCommunityMessages = async <T>(
  messages: CommunityMessage[],
  deps: {
    send: (payload: MessageCreateOptions) => Promise<T>;
    record: (sent: T) => Promise<void>;
    overflow: (sent: T, remaining: string) => Promise<void>;
    complete: () => Promise<void>;
    uncertain: (error: unknown) => Promise<void>;
    /** Discord refused every attempt at the primary message; nothing was sent. */
    release: (error: DiscordSendDeferredError) => Promise<void>;
    persist?: (outcome: CommunityDeliveryOutcome) => Promise<void>;
  },
): Promise<T> => {
  const persist = async (outcome: CommunityDeliveryOutcome) => {
    try {
      await deps.persist?.(outcome);
    } catch {
      console.warn('[youtube] failed to write layout outcome');
    }
  };
  let outcome: CommunityDeliveryOutcome = { status: 'pending', primary: 'pending' };
  await persist(outcome);
  try {
    outcome = { status: 'uncertain', primary: 'uncertain', phase: 'primary' };
    const accepted = await sendFirstAccepted(deps.send, messages);
    outcome = { status: 'uncertain', primary: 'accepted', layout: accepted.layout, refused: accepted.refused, phase: 'receipt' };
    await deps.record(accepted.sent);
    outcome = { ...outcome, phase: 'overflow' };
    if (accepted.overflow) await deps.overflow(accepted.sent, accepted.overflow);
    outcome = { ...outcome, phase: 'completion' };
    await deps.complete();
    await persist({ status: 'sent', primary: 'accepted', layout: accepted.layout, refused: accepted.refused });
    return accepted.sent;
  } catch (error) {
    const refused = error instanceof DiscordSendDeferredError && outcome.primary !== 'accepted';
    if (refused) outcome = { status: 'deferred', primary: 'refused', phase: 'primary' };
    try {
      await (refused ? deps.release(error) : deps.uncertain(error));
    } catch {
      console.warn('[youtube] delivery needs reconciliation; checkpoint failed');
    }
    await persist(outcome);
    throw error;
  }
};

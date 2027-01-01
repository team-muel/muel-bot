import {
  getConversationWindows, handleWindowCommand, loadDmHistory, REPLY_FAILED_TEXT, smallerContext, windowScopeOf,
  WINDOW_HINT, type ConversationWindowContext, type WindowTicket,
} from './conversationWindow.js';
import { withDeadline } from './utils/deadline.js';
import { isPrivacyHoldActive, isExplicitPrivacyRequest, minimizeDiscordPrompt, privacyNotice } from './privacyHold.js';
import crypto from 'node:crypto';
import { PermissionFlagsBits, type Client, type Message } from 'discord.js';
import { getSupabaseClient } from './supabase.js';
import { gatewayMailboxScope, mailboxOwner } from './mailboxMode.js';
import { operatorDeliveryAlertResponse, explainDeliveryAlert } from './youtubeAlertReference.js';
import { enqueueMemoryExtractionJob } from './muelJobs.js';
import { upsertDiscordMuelProfile } from './muelProfiles.js';
import {
  getUserHistorySummary,
  prepareChatTurn,
  type UIMessage,
} from './muelConversationStore.js';
import { generateMuelReply, toDiscordReplyChunks } from './muelAgent.js';
import { deliverOverflowChunks } from './rendering/discordDelivery.js';
import { errorDetail, errorTypeName, flavorError } from './errorFlavor.js';
import { classifyNegativeText, recordFeedbackSignal } from './feedbackSignals.js';
import { schedulePendingObservation } from './feedbackObserver.js';
import { formatForContext } from './channelBuffer.js';
import { formatGuildTopology } from './guildTopology.js';
import { config } from './config.js';
import { logMuelAiEvent } from './muelAiEvents.js';
import { shouldEnqueueUserMemoryExtraction } from './capabilities.js';
import { classifyMentionIntent } from './muelRouter.js';
import { acquireMentionSlot, formatLimitReplyMessage } from './mentionRateLimit.js';
import { logMuelAgentAction } from './agentActions.js';
import { REACTION_DONE, tagMessage } from './agentReactions.js';
import { classifyActionDraft } from './actionDraft.js';
import { classifyProposeMemo, buildMemoProposalCard } from './memoProposal.js';
import { buildHubActionConfirmation } from './actionConfirmations.js';
import {
  isSupabaseDataApiProbeDue,
  isSupabaseDataApiRestricted,
  isSupabaseQuotaRestriction,
  recordSupabaseDataApiSuccess,
  recordSupabaseQuotaRestriction,
} from './serviceRestriction.js';

const recentRequests = new Map<string, { content: string; at: number }>();
const RECENT_REQUEST_TTL_MS = 20_000;
const RECENT_REQUEST_SWEEP_INTERVAL_MS = 60_000;

let lastRecentRequestSweepAt = 0;

const TOOLISH_TEXT_RE =
  /(현재|지금|오늘|최신|최근|latest|current|search|검색|찾아|알아봐|news|뉴스|출시|발표|가격|주가|환율|날씨|대통령|ceo|공개\s*정보|post|게시글|영상|video|shorts|쇼츠|기억|remember|전에|지난번|꿈|dream|schedule|일정)/iu;

const isLightweightTurn = (userText: string): boolean => {
  const normalized = userText.trim();
  return normalized.length > 0 && normalized.length <= 24 && !TOOLISH_TEXT_RE.test(normalized);
};

const stripBotMention = (content: string, botId: string): string => {
  return content
    .replace(new RegExp(`<@!?${botId}>`, 'g'), '')
    .replace(/\s+/g, ' ')
    .trim();
};

const RECENT_REQUEST_MAX = 5000;

const sweepRecentRequests = (now: number): void => {
  const overCap = recentRequests.size > RECENT_REQUEST_MAX;
  if (!overCap && now - lastRecentRequestSweepAt < RECENT_REQUEST_SWEEP_INTERVAL_MS) return;
  lastRecentRequestSweepAt = now;

  for (const [key, value] of recentRequests.entries()) {
    if (now - value.at > RECENT_REQUEST_TTL_MS) {
      recentRequests.delete(key);
    }
  }

  // TTL 정리 후에도 상한 초과면 오래된 항목부터 제거(메모리 가드).
  if (recentRequests.size > RECENT_REQUEST_MAX) {
    const sorted = [...recentRequests.entries()].sort((a, b) => a[1].at - b[1].at);
    const remove = sorted.length - RECENT_REQUEST_MAX;
    for (let i = 0; i < remove; i++) recentRequests.delete(sorted[i][0]);
  }
};

export const shouldMuelRespond = async (message: Message, client: Client<true>): Promise<boolean> => {
  if (message.author.bot) return false;
  if (!client.user) return false;

  const isDM = message.channel.isDMBased?.() ?? false;
  const explicitlyMentioned = message.mentions.users.has(client.user.id);

  if (isPrivacyHoldActive()) {
    return isExplicitPrivacyRequest({
      directMessage: isDM,
      mentionedBot: explicitlyMentioned,
      repliedToBot: message.mentions.repliedUser?.id === client.user.id
        || (!!message.reference?.messageId && message.channel.messages.cache.get(message.reference.messageId)?.author.id === client.user.id),
      content: message.content,
    });
  }

  let isReplyToMuel = false;
  if (message.reference?.messageId) {
    try {
      const referencedMessage = await message.channel.messages.fetch(message.reference.messageId);
      isReplyToMuel = referencedMessage.author.id === client.user.id;
    } catch {
      // Ignored
    }
  }

  const startsWithCommand =
    message.content.startsWith('!muel') ||
    message.content.startsWith('/muel');

  return isDM || explicitlyMentioned || isReplyToMuel || startsWithCommand;
};

const pickStringField = (record: Record<string, unknown> | undefined, key: string): string | null => {
  if (!record) return null;
  const value = record[key];
  if (typeof value === 'string' && value.length > 0) return value;
  return null;
};

const pickNumberField = (record: Record<string, unknown> | undefined, key: string): number | null => {
  if (!record) return null;
  const value = record[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
};

const pickUnknownField = (record: Record<string, unknown> | undefined, key: string): unknown => {
  if (!record) return undefined;
  return record[key];
};

// Stand-in user turn for a bare @Muel mention (no text/image). Long enough that
// isLightweightTurn() treats it as substantive so the full context window is
// built; phrased as an internal directive, not words put in the user's mouth.
const BARE_MENTION_PROMPT =
  '(사용자가 본문 없이 나를 불렀어. 최근 대화 맥락을 보고 짧게 자연스럽게 먼저 말을 걸거나, 도울 게 있는지 캐릭터답게 물어봐. 맥락이 마땅치 않으면 가볍게 인사만.)';

/** No persistent chat, personalization, or telemetry on this path. The short conversation window applies only where its privacy stage is released. An explicit operator delivery-alert reply can read exact bookkeeping locally without AI. */
const handlePrivacyLimitedMention = async (client: Client<true>, message: Message): Promise<void> => {
  const text = minimizeDiscordPrompt(stripBotMention(message.content, client.user.id).replace(/^[!/]muel(?:\s+|$)/, ''));
  if (text === '개인정보' || text === '/개인정보') {
    await message.reply({
      content: privacyNotice(Boolean(config.ownedGuildId && message.guildId === config.ownedGuildId)),
      allowedMentions: { parse: [], repliedUser: false },
    });
    return;
  }
  const windows = getConversationWindows();
  const scope = windowScopeOf(message);
  const control = await handleWindowCommand(windows, {
    scope, userId: message.author.id, text, at: message.createdTimestamp,
    loadHistory: () => loadDmHistory(message, client.user.id),
  });
  if (control) {
    await message.reply({ content: control, allowedMentions: { parse: [], repliedUser: false } });
    return;
  }
  if (!text) {
    await message.reply({
      content: message.attachments.size > 0 ? '개인정보 보호 모드에서는 첨부 분석이 잠시 중단됐어. 질문을 텍스트로 보내줘.' : '어떤 도움이 필요해? 예를 들어 “이 문장을 두 줄로 줄여줘”처럼 질문과 내용을 함께 보내줘. ' + (windows.isReleased(scope) ? '이 대화는 짧게만 기억해.' : '지금은 이번 메시지만 읽어.') + ' 자세한 안내는 /개인정보에서 볼 수 있어.',
      allowedMentions: { parse: [], repliedUser: false },
    });
    return;
  }
  const limit = acquireMentionSlot({ userId: message.author.id, channelId: message.channelId });
  if (!limit.allowed) {
    await message.reply({ content: formatLimitReplyMessage(limit), allowedMentions: { parse: [], repliedUser: false } });
    return;
  }
  let ticket: WindowTicket | null = null;
  try {
    const explanation = await operatorDeliveryAlertResponse({
      owner: Boolean(mailboxOwner(gatewayMailboxScope(config.opsOperatorDiscordUserId,
        message.author.id, message.guildId, message.channel))),
      channelId: message.channelId,
      referenceChannelId: message.reference?.channelId,
      referenceMessageId: message.reference?.messageId,
      text,
    }, (reference) => withDeadline(explainDeliveryAlert(getSupabaseClient(), reference),
      2000, 'deliveryAlertReference'));
    if (explanation !== null) {
      // Only explicit operator alert questions reach this deterministic path;
      // a missing/unproven reference never becomes an outside AI guess.
      await message.reply({ content: explanation, allowedMentions: { parse: [], repliedUser: false } });
      return;
    }
    // Null while the scope's privacy stage is held, after an opt-out, or when the
    // opt-out record cannot be read. The reply then uses the current text only.
    ticket = await windows.prepare({
      scope, userId: message.author.id, messageId: message.id, text, at: message.createdTimestamp,
      loadHistory: () => loadDmHistory(message, client.user.id),
    });
    const answer = (window: ConversationWindowContext | null) => withDeadline(generateMuelReply({
      mode: 'text-only', userText: text, window,
    }), config.mentionReplyTimeoutMs, 'privacyLimitedReply');
    const window = ticket?.context ?? null;
    // The provider counts tokens per minute for everyone. A shorter window is
    // better than no answer, so a rate limit gets one smaller try.
    const reply = await answer(window).catch(async (error: unknown) => {
      if (!window?.recent.length || !/HTTP (?:413|429)/.test(String(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      return answer(smallerContext(window));
    });
    const chunks = toDiscordReplyChunks(ticket?.hint ? `${reply.text}\n${WINDOW_HINT}` : reply.text);
    const sent = await message.reply({ content: chunks[0]!, allowedMentions: { parse: [], repliedUser: false } });
    if (chunks.length > 1) await deliverOverflowChunks(message, sent, chunks.slice(1), { threadName: '이어서 말할게' });
    if (ticket) windows.commit(ticket, { text: reply.text, messageId: sent.id, at: sent.createdTimestamp });
  } catch {
    if (ticket) windows.abandon(ticket);
    console.warn('[muel-privacy] direct reply failed');
    await message.reply({ content: REPLY_FAILED_TEXT, allowedMentions: { parse: [], repliedUser: false } }).catch(() => {});
  } finally {
    limit.release();
  }
};

export const handleMuelMention = async (
  client: Client<true>,
  message: Message,
): Promise<void> => {
  if (!(await shouldMuelRespond(message, client))) {
    return;
  }

  if (isPrivacyHoldActive()) {
    await handlePrivacyLimitedMention(client, message);
    return;
  }

  const userText = stripBotMention(message.content, client.user.id);
  const imageParts = [...message.attachments.values()]
    .filter((a) => (a.contentType ?? '').startsWith('image/'))
    .slice(0, 4)
    .map((a) => ({ type: 'image' as const, image: a.url }));
  // Bare @Muel (no text, no image): read the recent channel context and react
  // instead of returning a canned "give me something". If the channel has
  // nothing to go on, fall back to a light in-character greeting (not an error).
  const bareMention = !userText && imageParts.length === 0;
  if (bareMention && !formatForContext(message.channelId, client.user.id, 4).trim()) {
    await message.reply({
      content: '왔어. 무슨 얘기 하고 있었어? 도와줄 거 있으면 말해줘.',
      allowedMentions: { parse: [], repliedUser: false },
    });
    return;
  }
  const effectiveText = bareMention ? BARE_MENTION_PROMPT : userText;

  if (!bareMention) {
    const dedupContent = userText || imageParts.map((p) => p.image).join('|');
    const requestKey = `${message.channelId}:${message.author.id}`;
    const now = Date.now();
    sweepRecentRequests(now);
    const previous = recentRequests.get(requestKey);
    if (previous && previous.content === dedupContent && now - previous.at < RECENT_REQUEST_TTL_MS) {
      previous.at = now;
      await message.reply({
        content: '방금 본 내용이야. 너무 연속으로 보내면 곤란해.',
        allowedMentions: { parse: [], repliedUser: false },
      });
      return;
    }
    recentRequests.set(requestKey, { content: dedupContent, at: now });
  }

  const supabase = getSupabaseClient();

  // 부정 피드백 신호 — Muel 을 부르며 욕/부정 표현이 섞였으면 적재(응답 흐름 비차단).
  {
    const neg = classifyNegativeText(userText);
    if (neg.negative) {
      void recordFeedbackSignal(supabase, {
        signalType: neg.abuse ? 'abuse' : 'reply_negative',
        sentiment: neg.abuse ? 'abuse' : 'negative',
        guildId: message.guildId ?? null,
        channelId: message.channelId,
        channelType: message.guildId ? 'guild' : 'dm',
        messageId: message.id,
        userId: message.author.id,
        severity: neg.abuse ? 4 : 2,
        evidence: userText.slice(0, 300),
      });
    }
  }

  // Rate limit / concurrency guard. Runs before any LLM work.
  const limitDecision = acquireMentionSlot({ userId: message.author.id, channelId: message.channelId });
  if (!limitDecision.allowed) {
    await message.reply({
      content: formatLimitReplyMessage(limitDecision),
      allowedMentions: { parse: [], repliedUser: false },
    }).catch(() => {});

    const aiEventId = await logMuelAiEvent(supabase, {
      status: 'fallback',
      discordGuildId: message.guildId,
      discordChannelId: message.channelId,
      discordUserId: message.author.id,
      lightweightTurn: isLightweightTurn(effectiveText),
      taskType: 'chat',
      modelLane: 'chat',
      fallbackReason: limitDecision.reason,
      latencyMs: 0,
      metadata: {
        discordMessageId: message.id,
        retryHintSeconds: limitDecision.retryHintSeconds,
      },
    });

    void logMuelAgentAction(supabase, {
      triggerSource: 'mention',
      triggerDetail: 'rate_limit',
      status: 'rate_limited',
      discordGuildId: message.guildId,
      discordChannelId: message.channelId,
      discordUserId: message.author.id,
      targetMessageId: message.id,
      aiEventId,
      metadata: { reason: limitDecision.reason, retryHintSeconds: limitDecision.retryHintSeconds },
    });
    return;
  }

  let inboundMessageId: string | null = null;
  let chatId: string | null = null;
  // Half-open probe: once the restriction backoff has elapsed, the next mention
  // is allowed to touch the Data API again. If it succeeds the circuit closes
  // (recordSupabaseDataApiSuccess); if it fails we fall back to stateless below.
  // This keeps recovery possible when ENABLE_JOB_WORKER=false and no other
  // periodic path probes Supabase (MUE-59 / PR #242 finding).
  let statelessMode = isSupabaseDataApiRestricted() && !isSupabaseDataApiProbeDue();
  const lightweightTurn = isLightweightTurn(effectiveText);
  const replyStartedAt = Date.now();

  try {
    const typingChannel = message.channel as { sendTyping?: () => Promise<void> };
    if (typeof typingChannel.sendTyping === 'function') {
      await typingChannel.sendTyping();
    }

    if (!statelessMode) {
      void upsertDiscordMuelProfile(supabase, message.author).catch((profileError) => {
        if (isSupabaseQuotaRestriction(profileError)) {
          recordSupabaseQuotaRestriction(profileError);
        }
        console.warn('[muel] profile upsert failed', profileError);
      });
    }

    const userMessageId = crypto.randomUUID();
    const userParts = effectiveText ? [{ type: 'text', text: effectiveText }, ...imageParts] : imageParts;
    const messageMetadata = {
      discordGuildId: message.guildId,
      discordChannelId: message.channelId,
      discordMessageId: message.id,
      discordUserId: message.author.id,
      discordUsername: message.author.username,
      externalMessageId: message.id,
    };
    const buildStatelessHistory = (): UIMessage[] => [{
      id: userMessageId,
      role: 'user',
      parts: userParts,
      metadata: messageMetadata,
    } as UIMessage];
    let history: UIMessage[];
    if (statelessMode) {
      chatId = crypto.randomUUID();
      history = buildStatelessHistory();
    } else {
      try {
        const prepared = await prepareChatTurn(supabase, {
          source: 'discord',
          sourceChannelId: message.channelId,
          sourceThreadId: message.channelId,
          userMessageId,
          userParts,
          metadata: messageMetadata,
        });
        chatId = prepared.chatId;
        history = prepared.messages;
        recordSupabaseDataApiSuccess();
      } catch (error) {
        if (!isSupabaseQuotaRestriction(error)) throw error;
        recordSupabaseQuotaRestriction(error);
        statelessMode = true;
        chatId = crypto.randomUUID();
        history = buildStatelessHistory();
        console.warn('[muel] Supabase quota restriction detected; continuing stateless');
      }
    }
    inboundMessageId = userMessageId;

    if (!statelessMode && shouldEnqueueUserMemoryExtraction(userText)) {
      void enqueueMemoryExtractionJob(supabase, {
        chatId,
        messageId: userMessageId,
        source: 'discord',
        createdAt: new Date().toISOString(),
        ownerUserId: message.author.id,
      });
    }

    // Router classification is awaited so the spam gate can short-circuit.
    // Even when the gate doesn't fire, the router row still lands in
    // muel_ai_events with task_type='router' inside classifyMentionIntent.
    const routerDecision = await classifyMentionIntent(supabase, {
      chatId,
      userText: effectiveText,
      discordGuildId: message.guildId,
      discordChannelId: message.channelId,
      discordUserId: message.author.id,
    });

    // 이 핸들러에 도달한 메시지는 전부 명시적 호출(mention/DM/reply/!muel)이라
    // 일반 임계(spamBlockMinConfidence) 대신 상향 임계를 쓴다 — 사용자가 일부러
    // 부른 메시지를 오분류로 침묵시키는 비용이 크다(reflection 제안 07-10).
    if (
      config.spamBlockEnabled &&
      routerDecision &&
      routerDecision.intent === 'spam' &&
      routerDecision.confidence >= config.spamBlockMentionMinConfidence
    ) {
      // Silently drop. No Discord reply (per "응답 생략" decision). Audit row
      // captures the denial with router metadata for review.
      const aiEventId = await logMuelAiEvent(supabase, {
        status: 'fallback',
        chatId,
        messageId: inboundMessageId,
        discordGuildId: message.guildId,
        discordChannelId: message.channelId,
        discordUserId: message.author.id,
        latencyMs: Date.now() - replyStartedAt,
        lightweightTurn,
        taskType: 'chat',
        modelLane: 'chat',
        fallbackReason: 'spam_intent_blocked',
        metadata: {
          discordMessageId: message.id,
          routerIntent: routerDecision.intent,
          routerConfidence: routerDecision.confidence,
          spamBlockThreshold: config.spamBlockMentionMinConfidence,
        },
      });
      void logMuelAgentAction(supabase, {
        triggerSource: 'mention',
        triggerDetail: 'spam_intent_blocked',
        status: 'denied',
        discordGuildId: message.guildId,
        discordChannelId: message.channelId,
        discordUserId: message.author.id,
        targetMessageId: message.id,
        aiEventId,
        metadata: {
          routerIntent: routerDecision.intent,
          routerConfidence: routerDecision.confidence,
        },
      });
      return;
    }

    if (message.guildId && !statelessMode) {
      const draft = await classifyActionDraft(supabase, {
        chatId,
        userText: effectiveText,
        discordGuildId: message.guildId,
        discordChannelId: message.channelId,
        discordUserId: message.author.id,
      });

      if (draft && draft.action !== 'none' && draft.confidence >= 0.82) {
        const hasPermission = message.member?.permissions.has(PermissionFlagsBits.ManageChannels) ?? false;
        if (!hasPermission) {
          const sent = await message.reply({
            content: '그 작업은 채널 관리 권한이 있어야 해. 권한이 있는 사람이 `/허브`에서 처리할 수 있어.',
            allowedMentions: { parse: [], repliedUser: false },
          });
          void logMuelAgentAction(supabase, {
            triggerSource: 'mention',
            triggerDetail: `action_draft_${draft.action}`,
            status: 'denied',
            discordGuildId: message.guildId,
            discordChannelId: message.channelId,
            discordUserId: message.author.id,
            targetMessageId: message.id,
            responseMessageId: sent.id,
            metadata: { reason: 'missing_manage_channels', confidence: draft.confidence },
          });
          return;
        }

        const sent = await message.reply(buildHubActionConfirmation({
          action: draft.action,
          userId: message.author.id,
          channelId: message.channelId,
        }));
        void logMuelAgentAction(supabase, {
          triggerSource: 'mention',
          triggerDetail: `action_draft_${draft.action}`,
          status: 'responded',
          discordGuildId: message.guildId,
          discordChannelId: message.channelId,
          discordUserId: message.author.id,
          targetMessageId: message.id,
          responseMessageId: sent.id,
          metadata: { phase: 'pending_confirmation', confidence: draft.confidence, reason: draft.reason ?? null },
        });
        return;
      }
    }

    const mentionedUsers = message.mentions.users.filter((u) => u.id !== client.user.id && u.id !== message.author.id);
    const relevantUserIds = mentionedUsers.size > 0 ? mentionedUsers.map((u) => u.id) : [message.author.id];

    let userHistory = null;
    let mentionedHistories: Array<{ name: string; summary: Awaited<ReturnType<typeof getUserHistorySummary>> }> = [];
    let channelActivity = '';
    let guildTopology = '';

    if (!lightweightTurn) {
      // In-memory context (channel buffer, guild topology) needs no database and
      // stays available in stateless mode (MUE-59 / PR #241 finding).
      channelActivity = formatForContext(message.channelId, client.user.id, 6);
      guildTopology = message.guild ? formatGuildTopology(message.guild) : '';

      if (!statelessMode) {
        const mentionedHistoryPromises = mentionedUsers.map((u) =>
          getUserHistorySummary(supabase, u.id).catch(() => null).then((summary) => ({
            name: u.displayName ?? u.username,
            summary,
          })),
        );

        [userHistory, ...mentionedHistories] = await Promise.all([
          getUserHistorySummary(supabase, message.author.id).catch(() => null),
          ...mentionedHistoryPromises,
        ]);
      } else {
        mentionedHistories = mentionedUsers.map((u) => ({ name: u.displayName ?? u.username, summary: null }));
      }
    }

    const authorName = message.author.displayName ?? message.author.username;
    const reply = await withDeadline(generateMuelReply({
      mode: 'conversation', supabase, chatId, userText: effectiveText, authorName, history,
      guildId: message.guildId, relevantUserIds, channelActivity, userHistory,
      mentionedUsers: mentionedHistories, guildTopology, sourceUserId: message.author.id,
      currentChannelId: message.channelId, databaseAvailable: !statelessMode,
    }), imageParts.length > 0 ? config.mentionImageReplyTimeoutMs : config.mentionReplyTimeoutMs, 'generateMuelReply');

    const replyChunks = toDiscordReplyChunks(reply.text);
    const sent = await message.reply({
      content: replyChunks[0]!,
      allowedMentions: {
        parse: [],
        repliedUser: false,
      },
    });
    if (replyChunks.length > 1) {
      await deliverOverflowChunks(message, sent, replyChunks.slice(1), { threadName: '이어서 말할게' });
    }

    void tagMessage(message, REACTION_DONE);

    // ADR-003 P4a propose_memo (2026-06-09): Muel 답 직후 사용자 발언이 *기억 가치* 있는지
    // fire-and-forget 분류. should_propose=true 면 [가르치기][아니] 카드 발행. silent 멘션.
    if (!statelessMode) void (async () => {
      try {
        const proposal = await classifyProposeMemo(supabase, {
          userText: userText,
          chatId,
          discordUserId: message.author.id,
        });
        if (!proposal?.should_propose || !proposal.content || proposal.content.trim().length < 5) return;
        await message.reply({
          ...buildMemoProposalCard(proposal.content),
          allowedMentions: { parse: [], repliedUser: false },
        });
      } catch (err) {
        console.warn('[propose-memo] follow-up failed', err);
      }
    })();

    // 지연 관찰 등록 — 답변 ~90초 뒤 이 메시지의 리액션/후속 반응을 보고 부정 피드백 적재.
    void schedulePendingObservation(supabase, {
      guildId: message.guildId ?? null,
      channelId: message.channelId,
      muelMessageId: sent.id,
      userId: message.author.id,
      replyExcerpt: reply.text.slice(0, 200),
    });

    const meta = (reply.metadata ?? {}) as Record<string, unknown>;
    const taskType = pickStringField(meta, 'taskType') ?? 'chat';
    const modelLane = pickStringField(meta, 'modelLane') ?? 'chat';
    const fallbackReason = pickStringField(meta, 'fallbackReason');
    const modelCandidates = pickUnknownField(meta, 'modelCandidates');
    const inputTokens = pickNumberField(meta, 'inputTokens');
    const outputTokens = pickNumberField(meta, 'outputTokens');
    const totalTokens = pickNumberField(meta, 'totalTokens');

    console.log('[muel] mention replied', {
      event: 'mention_replied',
      chatId,
      messageId: inboundMessageId,
      model: reply.model,
      provider: reply.provider,
      latencyMs: Date.now() - replyStartedAt,
      lightweightTurn,
      taskType,
      modelLane,
      routerIntent: routerDecision?.intent ?? null,
      inputTokens,
      outputTokens,
      discordMessageId: message.id,
      discordReplyId: sent.id,
    });

    const aiEventId = statelessMode ? null : await logMuelAiEvent(supabase, {
      status: reply.provider === 'none'
        ? 'fallback'
        : fallbackReason
          ? 'fallback'
          : 'success',
      chatId,
      messageId: inboundMessageId,
      responseMessageId: sent.id,
      discordGuildId: message.guildId,
      discordChannelId: message.channelId,
      discordUserId: message.author.id,
      provider: reply.provider,
      model: reply.model,
      latencyMs: Date.now() - replyStartedAt,
      lightweightTurn,
      taskType,
      modelLane,
      fallbackReason,
      modelCandidates,
      inputTokens,
      outputTokens,
      totalTokens,
      metadata: {
        discordMessageId: message.id,
        statelessMode,
        routerIntent: routerDecision?.intent ?? null,
        routerConfidence: routerDecision?.confidence ?? null,
        // 섹션별 컨텍스트 회계 — P2: 이전엔 생성만 되고 적재가 안 돼 쿼리 불가였다.
        contextWindow: pickUnknownField(meta, 'contextWindow') ?? null,
      },
    });

    if (!statelessMode) void logMuelAgentAction(supabase, {
      triggerSource: 'mention',
      status: 'responded',
      discordGuildId: message.guildId,
      discordChannelId: message.channelId,
      discordUserId: message.author.id,
      targetMessageId: message.id,
      responseMessageId: sent.id,
      aiEventId,
      metadata: {
        provider: reply.provider,
        model: reply.model,
        latencyMs: Date.now() - replyStartedAt,
        taskType,
        modelLane,
        routerIntent: routerDecision?.intent ?? null,
        inputTokens,
        outputTokens,
        totalTokens,
      },
    });
  } catch (error) {
    const reason = errorDetail(error);
    console.error('[muel] mention handling failed', error);
    console.warn('[muel] mention failed metadata', {
      event: 'mention_failed',
      messageId: inboundMessageId,
      errorClass: errorTypeName(error),
      reason,
      stack: error instanceof Error ? error.stack : undefined,
    });

    await message.reply({
      content: flavorError(error),
      allowedMentions: { parse: [], repliedUser: false },
    }).catch(() => {});

    const aiEventId = await logMuelAiEvent(supabase, {
      status: 'error',
      chatId,
      messageId: inboundMessageId,
      discordGuildId: message.guildId,
      discordChannelId: message.channelId,
      discordUserId: message.author.id,
      latencyMs: Date.now() - replyStartedAt,
      lightweightTurn,
      taskType: 'chat',
      modelLane: 'chat',
      errorClass: errorTypeName(error),
      errorMessage: reason,
      metadata: {
        discordMessageId: message.id,
      },
    });

    void logMuelAgentAction(supabase, {
      triggerSource: 'mention',
      status: 'error',
      discordGuildId: message.guildId,
      discordChannelId: message.channelId,
      discordUserId: message.author.id,
      targetMessageId: message.id,
      aiEventId,
      metadata: { errorMessage: reason.slice(0, 240) },
    });
  } finally {
    limitDecision.release();
  }
};

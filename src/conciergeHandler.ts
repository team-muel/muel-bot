import { withDeadline } from './utils/deadline.js';
import { isPrivacyHoldActive } from './privacyHold.js';
import crypto from 'node:crypto';
import type { ChatInputCommandInteraction, Client, Message } from 'discord.js';
import { MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import { getSupabaseClient } from './supabase.js';
import { prepareChatTurn, getUserHistorySummary } from './muelConversationStore.js';
import { upsertDiscordMuelProfile } from './muelProfiles.js';
import { generateMuelReply, toDiscordReplyChunks } from './muelAgent.js';
import { deliverOverflowChunks } from './rendering/discordDelivery.js';
import { errorDetail, flavorError } from './errorFlavor.js';
import { commandCard, doneCard, failCard, respondCard } from './commandReply.js';
import { formatForContext } from './channelBuffer.js';
import { formatGuildTopology } from './guildTopology.js';
import { config } from './config.js';
import { logMuelAiEvent, classifyAiError } from './muelAiEvents.js';
import { classifyMentionIntent, type MuelRouterIntent } from './muelRouter.js';
import { intentHasSurfaceCue } from './hubResponsiveness.js';
import { acquireMentionSlot } from './mentionRateLimit.js';
import { logMuelAgentAction } from './agentActions.js';
import { REACTION_DONE, REACTION_QUESTION, REACTION_SEEN, tagMessage } from './agentReactions.js';
import {
  activateHubChannel,
  deactivateHubChannel,
  getHubChannelConfig,
  listHubChannels,
} from './hubChannels.js';

/**
 * Concierge entry points.
 *
 *   1. /허브 slash command (보기 / 켜기 / 켜고 먼저 인사하기 / 끄기) — config
 *      only, no LLM call. Default-member-permissions = ManageChannels.
 *
 *   2. handleHubChannelMessage — fires on plain (non-mention) messages in a
 *      hub-activated channel. Always runs the router classifier first and
 *      only proceeds to the chat lane when intent ∈ RESPONSIVE_INTENTS with
 *      confidence ≥ the channel's responsive_confidence_min (configured per
 *      channel; default 0.6). Non-responsive intents are logged as
 *      muel_agent_actions(status='denied'), no Discord reply.
 *
 * Write tools and reaction triggers stay out of scope.
 */

export const HUB_COMMAND_NAME = '허브';
const HUB_SUB_ACTIVATE = '활성화';
const HUB_SUB_DEACTIVATE = '비활성화';
const HUB_SUB_STATUS = '상태';
const HUB_SUB_FULL = '100';

const RESPONSIVE_INTENTS = new Set<MuelRouterIntent>([
  'cs_help',
  'news_query',
  'memory_query',
  'meta',
]);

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

export const buildHubSlashCommand = () =>
  new SlashCommandBuilder()
    .setName(HUB_COMMAND_NAME)
    .setDescription('이 채널에서 Muel이 먼저 답할지 관리')
    .addStringOption((opt) =>
      opt
        .setName('동작')
        .setDescription('비우면 보기')
        .setRequired(false)
        .addChoices(
          { name: '보기', value: HUB_SUB_STATUS },
          { name: '켜기', value: HUB_SUB_ACTIVATE },
          { name: '켜고 먼저 인사하기', value: HUB_SUB_FULL },
          { name: '끄기', value: HUB_SUB_DEACTIVATE },
        ),
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .toJSON();

export const handleHubSlashInteraction = async (
  interaction: ChatInputCommandInteraction,
): Promise<void> => {
  const supabase = getSupabaseClient();
  const guildId = interaction.guildId;
  const channelId = interaction.channelId;

  await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

  if (!guildId) {
    await respondCard(interaction, failCard('허브', '서버 안에서만 쓸 수 있어.')).catch(() => {});
    return;
  }

  // Defense in depth — Discord hides the command from users without
  // ManageChannels via setDefaultMemberPermissions, but the cache can lag.
  const hasPermission = interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels) ?? false;
  if (!hasPermission) {
    await respondCard(interaction, failCard('허브', '채널 관리 권한이 있어야 쓸 수 있어.')).catch(() => {});
    void logMuelAgentAction(supabase, {
      triggerSource: 'slash_command',
      triggerDetail: `hub_${interaction.options.getString('동작', false) ?? 'unknown'}_denied`,
      status: 'denied',
      discordGuildId: guildId,
      discordChannelId: channelId,
      discordUserId: interaction.user.id,
      metadata: { reason: 'missing_manage_channels' },
    });
    return;
  }

  const subcommand = interaction.options.getString('동작', false) ?? HUB_SUB_STATUS;

  if (isPrivacyHoldActive() && (subcommand === HUB_SUB_ACTIVATE || subcommand === HUB_SUB_FULL)) {
    await respondCard(interaction, failCard('허브를 켤 수 없어', '개인정보 보호 검토 중에는 먼저 답하는 기능을 쉬고 있어. 직접 멘션하면 답할게.'));
    return;
  }

  if (subcommand === HUB_SUB_ACTIVATE || subcommand === HUB_SUB_FULL) {
    const full = subcommand === HUB_SUB_FULL;
    try {
      await activateHubChannel(supabase, {
        guildId,
        channelId,
        activatedByUserId: interaction.user.id,
        activatedByUsername: interaction.user.username,
      });
      await supabase.from('muel_proactive_configs').upsert(
        full
          ? { guild_id: guildId, channel_id: channelId, enabled: true, morning: true, spike: true }
          : { guild_id: guildId, channel_id: channelId, enabled: false },
        { onConflict: 'guild_id,channel_id' },
      );
      await respondCard(interaction, doneCard('허브를 켰어', full ? '이 채널에서 답하고, 먼저 인사도 할게.' : '이 채널에서는 멘션 없이도 답할게.'));
      void logMuelAgentAction(supabase, {
        triggerSource: 'slash_command',
        triggerDetail: full ? 'hub_activate_full' : 'hub_activate',
        status: 'responded',
        discordGuildId: guildId,
        discordChannelId: channelId,
        discordUserId: interaction.user.id,
        metadata: { username: interaction.user.username, full },
      });
    } catch (error) {
      console.error('[hub] activate failed', error);
      await respondCard(interaction, failCard('허브', flavorError(error))).catch(() => {});
      void logMuelAgentAction(supabase, {
        triggerSource: 'slash_command',
        triggerDetail: 'hub_activate',
        status: 'error',
        discordGuildId: guildId,
        discordChannelId: channelId,
        discordUserId: interaction.user.id,
        metadata: { errorMessage: errorDetail(error).slice(0, 240) },
      });
    }
    return;
  }

  if (subcommand === HUB_SUB_DEACTIVATE) {
    try {
      await deactivateHubChannel(supabase, { guildId, channelId });
      await supabase.from('muel_proactive_configs').upsert(
        { guild_id: guildId, channel_id: channelId, enabled: false },
        { onConflict: 'guild_id,channel_id' },
      );
      await respondCard(interaction, doneCard('허브를 껐어', '이 채널에서는 멘션할 때만 답할게.'));
      void logMuelAgentAction(supabase, {
        triggerSource: 'slash_command',
        triggerDetail: 'hub_deactivate',
        status: 'responded',
        discordGuildId: guildId,
        discordChannelId: channelId,
        discordUserId: interaction.user.id,
      });
    } catch (error) {
      console.error('[hub] deactivate failed', error);
      await respondCard(interaction, failCard('허브', flavorError(error))).catch(() => {});
      void logMuelAgentAction(supabase, {
        triggerSource: 'slash_command',
        triggerDetail: 'hub_deactivate',
        status: 'error',
        discordGuildId: guildId,
        discordChannelId: channelId,
        discordUserId: interaction.user.id,
        metadata: { errorMessage: errorDetail(error).slice(0, 240) },
      });
    }
    return;
  }

  try {
    const channels = await listHubChannels(supabase, { guildId });
    const active = channels.some((row) => row.channelId === channelId);
    const { data: pro } = active
      ? await supabase.from('muel_proactive_configs').select('enabled')
        .eq('guild_id', guildId).eq('channel_id', channelId).maybeSingle()
      : { data: null };
    const proactiveOn = Boolean((pro as { enabled?: boolean } | null)?.enabled);
    const here = isPrivacyHoldActive()
      ? '개인정보 보호 검토 중이라 모든 채널에서 먼저 답하는 기능을 쉬고 있어. 직접 멘션하면 답할게.'
      : !active
        ? '이 채널은 꺼져 있어. 멘션하면 답할게.'
        : proactiveOn
          ? '이 채널은 켜져 있어. 멘션 없이도 답하고 먼저 인사해.'
          : '이 채널은 켜져 있어. 멘션 없이도 답해.';
    await respondCard(interaction, commandCard('허브', here, {
      fields: channels.length
        ? [{ name: `켜 둔 채널 ${channels.length}개`, value: channels.map((row) => `<#${row.channelId}>`).join(' ') }]
        : [],
    }));
    void logMuelAgentAction(supabase, {
      triggerSource: 'slash_command',
      triggerDetail: 'hub_status',
      status: 'responded',
      discordGuildId: guildId,
      discordChannelId: channelId,
      discordUserId: interaction.user.id,
      metadata: { count: channels.length },
    });
  } catch (error) {
    console.error('[hub] status failed', error);
    await respondCard(interaction, failCard('허브', flavorError(error))).catch(() => {});
  }
};

export const handleHubChannelMessage = async (
  client: Client<true>,
  message: Message,
): Promise<void> => {
  if (message.author.bot) return;
  if (isPrivacyHoldActive() || !message.guildId) return;
  const userText = message.content?.trim() ?? '';
  const imageParts = [...message.attachments.values()]
    .filter((a) => (a.contentType ?? '').startsWith('image/'))
    .slice(0, 4)
    .map((a) => ({ type: 'image' as const, image: a.url }));
  if (!userText) return;

  const supabase = getSupabaseClient();
  const userId = message.author.id;
  const channelId = message.channelId;
  const guildId = message.guildId;
  const authorName = message.author.displayName ?? message.author.username;
  const startedAt = Date.now();

  const channelConfig = await getHubChannelConfig(supabase, { guildId, channelId }).catch(() => null);
  const responsiveMin = channelConfig?.responsiveConfidenceMin ?? 0.6;

  // Rate limit — same buckets as the mention path so abuse can't shift channels.
  const limitDecision = acquireMentionSlot({ userId, channelId });
  if (!limitDecision.allowed) {
    // Quiet rate-limit on the channel path: no reply (avoid Discord noise),
    // but record the denial for observability.
    void logMuelAgentAction(supabase, {
      triggerSource: 'allowlist_channel',
      triggerDetail: 'rate_limit',
      status: 'rate_limited',
      discordGuildId: guildId,
      discordChannelId: channelId,
      discordUserId: userId,
      targetMessageId: message.id,
      metadata: { reason: limitDecision.reason },
    });
    return;
  }

  try {
    // Router gate — non-responsive intents drop without reply.
    const decision = await classifyMentionIntent(supabase, {
      chatId: null,
      userText,
      discordGuildId: guildId,
      discordChannelId: channelId,
      discordUserId: userId,
    });

    const responsive = !!decision && RESPONSIVE_INTENTS.has(decision.intent);
    // A responsive intent only fires when the text shows a real surface cue that
    // it's FOR Muel — not peer banter the router mislabeled with high confidence.
    // P6: 활기 우선 채널은 surface_cue_required=false 로 이 게이트를 끌 수 있다
    // (라우터 confidence 게이트는 유지). 기본은 true — #211 동작 그대로.
    const surfaceCueRequired = channelConfig?.surfaceCueRequired !== false;
    const reflexSuppressed = responsive && surfaceCueRequired && !intentHasSurfaceCue(decision!.intent, userText);
    if (
      !decision ||
      !responsive ||
      decision.confidence < responsiveMin ||
      reflexSuppressed
    ) {
      void logMuelAgentAction(supabase, {
        triggerSource: 'allowlist_channel',
        triggerDetail: decision?.intent ?? 'router_unavailable',
        status: 'denied',
        discordGuildId: guildId,
        discordChannelId: channelId,
        discordUserId: userId,
        targetMessageId: message.id,
        metadata: {
          confidence: decision?.confidence ?? null,
          intent: decision?.intent ?? null,
          channelResponsiveMin: responsiveMin,
          reason: reflexSuppressed ? 'responsive_intent_without_surface_cue' : 'intent_not_responsive_or_low_confidence',
        },
      });
      return;
    }

    void tagMessage(message, REACTION_SEEN);
    if (decision.intent === 'cs_help' || decision.intent === 'memory_query') {
      void tagMessage(message, REACTION_QUESTION);
    }

    void upsertDiscordMuelProfile(supabase, message.author).catch((profileError) => {
      console.warn('[hub] profile upsert failed', profileError);
    });

    const userMessageId = crypto.randomUUID();
    const prepared = await prepareChatTurn(supabase, {
      source: 'discord',
      sourceChannelId: channelId,
      sourceThreadId: channelId,
      userMessageId,
      userParts: [{ type: 'text', text: userText }, ...imageParts],
      metadata: {
        discordGuildId: guildId,
        discordChannelId: channelId,
        discordMessageId: message.id,
        discordUserId: userId,
        discordUsername: message.author.username,
        externalMessageId: message.id,
        surface: 'discord_hub',
        triggerSource: 'allowlist_channel',
        routerIntent: decision.intent,
        routerConfidence: decision.confidence,
        channelResponsiveMin: responsiveMin,
      },
    });
    const chatId = prepared.chatId;
    const history = prepared.messages;

    const userHistory = await getUserHistorySummary(supabase, userId).catch(() => null);
    const channelActivity = formatForContext(channelId, client.user.id, 6);
    const guildTopology = message.guild ? formatGuildTopology(message.guild) : '';

    const typingChannel = message.channel as { sendTyping?: () => Promise<void> };
    if (typeof typingChannel.sendTyping === 'function') {
      await typingChannel.sendTyping().catch(() => {});
    }

    const reply = await withDeadline(generateMuelReply({
      mode: 'conversation', supabase, chatId, userText, authorName, history, guildId,
      relevantUserIds: [userId], channelActivity, userHistory, mentionedUsers: [],
      guildTopology, sourceUserId: userId, currentChannelId: channelId,
      socialTuning: { lowCommitMin: channelConfig?.lowCommitMin ?? null },
      databaseAvailable: true,
    }), config.mentionReplyTimeoutMs, 'hub generateMuelReply');

    const replyChunks = toDiscordReplyChunks(reply.text);
    const sent = await message.reply({
      content: replyChunks[0]!,
      allowedMentions: { parse: [], repliedUser: false },
    }).catch((err) => {
      console.warn('[hub] message.reply failed', err);
      return null;
    });

    if (sent) {
      if (replyChunks.length > 1) {
        await deliverOverflowChunks(message, sent, replyChunks.slice(1), { threadName: '이어서 말할게' });
      }
      void tagMessage(message, REACTION_DONE);
    }

    const meta = (reply.metadata ?? {}) as Record<string, unknown>;
    const taskType = pickStringField(meta, 'taskType') ?? 'chat';
    const modelLane = pickStringField(meta, 'modelLane') ?? 'chat';
    const fallbackReason = pickStringField(meta, 'fallbackReason');
    const inputTokens = pickNumberField(meta, 'inputTokens');
    const outputTokens = pickNumberField(meta, 'outputTokens');
    const totalTokens = pickNumberField(meta, 'totalTokens');
    const contextWindowDiag = (meta as Record<string, unknown>)['contextWindow'] ?? null;

    const aiEventId = await logMuelAiEvent(supabase, {
      source: 'discord_hub',
      status: reply.provider === 'none' ? 'fallback' : fallbackReason ? 'fallback' : 'success',
      chatId,
      messageId: userMessageId,
      responseMessageId: sent?.id ?? null,
      discordGuildId: guildId,
      discordChannelId: channelId,
      discordUserId: userId,
      provider: reply.provider,
      model: reply.model,
      latencyMs: Date.now() - startedAt,
      // 회계 수리(P2): 허브 이벤트에 lightweight_turn 이 안 실려 잡담/실질 구분 불가였다.
      lightweightTurn: Boolean((contextWindowDiag as { lightweightTurn?: boolean } | null)?.lightweightTurn),
      taskType,
      modelLane,
      fallbackReason,
      inputTokens,
      outputTokens,
      totalTokens,
      metadata: {
        triggerSource: 'allowlist_channel',
        routerIntent: decision.intent,
        routerConfidence: decision.confidence,
        channelResponsiveMin: responsiveMin,
        discordMessageId: message.id,
        contextWindow: contextWindowDiag,
      },
    });

    void logMuelAgentAction(supabase, {
      triggerSource: 'allowlist_channel',
      triggerDetail: decision.intent,
      status: 'responded',
      discordGuildId: guildId,
      discordChannelId: channelId,
      discordUserId: userId,
      targetMessageId: message.id,
      responseMessageId: sent?.id ?? null,
      aiEventId,
      metadata: {
        provider: reply.provider,
        model: reply.model,
        latencyMs: Date.now() - startedAt,
        routerConfidence: decision.confidence,
        channelResponsiveMin: responsiveMin,
        inputTokens,
        outputTokens,
        totalTokens,
      },
    });
  } catch (error) {
    const classifiedAiError = classifyAiError(error);
    const reason = classifiedAiError.errorMessage;
    console.error('[hub] channel message handling failed', error);

    const aiEventId = await logMuelAiEvent(supabase, {
      source: 'discord_hub',
      status: 'error',
      discordGuildId: guildId,
      discordChannelId: channelId,
      discordUserId: userId,
      latencyMs: Date.now() - startedAt,
      taskType: 'chat',
      modelLane: 'chat',
      errorClass: classifiedAiError.errorClass,
      errorMessage: reason,
      metadata: { triggerSource: 'allowlist_channel', discordMessageId: message.id },
    });

    void logMuelAgentAction(supabase, {
      triggerSource: 'allowlist_channel',
      triggerDetail: 'error',
      status: 'error',
      discordGuildId: guildId,
      discordChannelId: channelId,
      discordUserId: userId,
      targetMessageId: message.id,
      aiEventId,
      metadata: { errorMessage: reason.slice(0, 240) },
    });
  } finally {
    limitDecision.release();
  }
};

import { isPrivacyHoldActive } from './privacyHold.js';
import type { ButtonInteraction, MessageReplyOptions } from 'discord.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { activateHubChannel, deactivateHubChannel } from './hubChannels.js';
import { logMuelAgentAction } from './agentActions.js';
import { errorDetail, flavorError } from './errorFlavor.js';
import { commandCard, doneCard, failCard, respondCard } from './commandReply.js';

const PREFIX = 'muel:action';
const HUB_ON = 'hub_on';
const HUB_OFF = 'hub_off';
const CANCEL = 'cancel';

type HubAction = typeof HUB_ON | typeof HUB_OFF;

const labelFor = (action: HubAction): string =>
  action === HUB_ON ? '켜기' : '끄기';

const parseCustomId = (customId: string): { kind: HubAction | typeof CANCEL; userId: string; channelId: string } | null => {
  const parts = customId.split(':');
  if (parts.length !== 5) return null;
  const [prefixA, prefixB, kind, userId, channelId] = parts;
  if (`${prefixA}:${prefixB}` !== PREFIX) return null;
  if (kind !== HUB_ON && kind !== HUB_OFF && kind !== CANCEL) return null;
  if (!/^\d{17,20}$/.test(userId) || !/^\d{17,20}$/.test(channelId)) return null;
  return { kind, userId, channelId };
};

const buildCustomId = (kind: HubAction | typeof CANCEL, userId: string, channelId: string): string =>
  `${PREFIX}:${kind}:${userId}:${channelId}`;

export const isMuelActionButton = (customId: string): boolean => customId.startsWith(`${PREFIX}:`);

export const buildHubActionConfirmation = (args: {
  action: 'hub_activate' | 'hub_deactivate';
  userId: string;
  channelId: string;
}): MessageReplyOptions => {
  const kind: HubAction = args.action === 'hub_activate' ? HUB_ON : HUB_OFF;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(buildCustomId(kind, args.userId, args.channelId))
      .setLabel(labelFor(kind))
      .setStyle(kind === HUB_ON ? ButtonStyle.Success : ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(buildCustomId(CANCEL, args.userId, args.channelId))
      .setLabel('취소')
      .setStyle(ButtonStyle.Secondary),
  );

  const question = kind === HUB_ON ? '이 채널에서 허브를 켤까?' : '이 채널에서 허브를 끌까?';
  return {
    ...commandCard(question, '채널 관리 권한이 있는 요청한 사람만 누를 수 있어.', { components: [row] }),
    allowedMentions: { parse: [], repliedUser: false },
  };
};

export const handleMuelActionButton = async (
  supabase: SupabaseClient,
  interaction: ButtonInteraction,
): Promise<void> => {
  const parsed = parseCustomId(interaction.customId);
  if (!parsed) {
    await respondCard(interaction, failCard('허브', '확인 버튼 데이터가 손상됐어.')).catch(() => {});
    return;
  }

  if (interaction.user.id !== parsed.userId) {
    await respondCard(interaction, failCard('허브', '이 확인 버튼은 요청한 사람만 누를 수 있어.')).catch(() => {});
    return;
  }

  if (parsed.kind === CANCEL) {
    await interaction.update(commandCard('취소했어', '아무것도 바꾸지 않았어.')).catch(() => {});
    return;
  }

  if (parsed.kind === HUB_ON && isPrivacyHoldActive()) {
    await respondCard(interaction, failCard('허브', '이전 활성화 요청은 만료됐어. 개인정보 보호 검토 중에는 직접 멘션해 줘.'));
    return;
  }

  if (!interaction.guildId) {
    await respondCard(interaction, failCard('허브', '서버 안에서만 실행할 수 있어.')).catch(() => {});
    return;
  }

  if (interaction.channelId !== parsed.channelId) {
    await respondCard(interaction, failCard('허브', '요청했던 채널에서만 실행할 수 있어.')).catch(() => {});
    return;
  }

  const hasPermission = interaction.memberPermissions?.has(PermissionFlagsBits.ManageChannels) ?? false;
  if (!hasPermission) {
    await respondCard(interaction, failCard('허브', '채널 관리 권한이 있어야 실행할 수 있어.')).catch(() => {});
    void logMuelAgentAction(supabase, {
      triggerSource: 'mention',
      triggerDetail: parsed.kind,
      status: 'denied',
      discordGuildId: interaction.guildId,
      discordChannelId: interaction.channelId,
      discordUserId: interaction.user.id,
      metadata: { triggerKind: 'action_confirmation', reason: 'missing_manage_channels' },
    });
    return;
  }

  try {
    if (parsed.kind === HUB_ON) {
      await activateHubChannel(supabase, {
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        activatedByUserId: interaction.user.id,
        activatedByUsername: interaction.user.username,
      });
    } else {
      await deactivateHubChannel(supabase, {
        guildId: interaction.guildId,
        channelId: interaction.channelId,
      });
    }

    await interaction.update(parsed.kind === HUB_ON
      ? doneCard('허브를 켰어', '이 채널에서는 멘션 없이도 답할게.')
      : doneCard('허브를 껐어', '이 채널에서는 멘션할 때만 답할게.')).catch(() => {});

    void logMuelAgentAction(supabase, {
      triggerSource: 'mention',
      triggerDetail: parsed.kind,
      status: 'responded',
      discordGuildId: interaction.guildId,
      discordChannelId: interaction.channelId,
      discordUserId: interaction.user.id,
      metadata: { triggerKind: 'action_confirmation' },
    });
  } catch (error) {
    await respondCard(interaction, failCard('허브', flavorError(error))).catch(() => {});
    void logMuelAgentAction(supabase, {
      triggerSource: 'mention',
      triggerDetail: parsed.kind,
      status: 'error',
      discordGuildId: interaction.guildId,
      discordChannelId: interaction.channelId,
      discordUserId: interaction.user.id,
      metadata: {
        triggerKind: 'action_confirmation',
        errorMessage: errorDetail(error).slice(0, 240),
      },
    });
  }
};

import { privacyNotice } from './privacyHold.js';
import { Client, Events, MessageFlags } from 'discord.js';
import { getSupabaseClient } from './supabase.js';
import { renderDiscordMessage } from './rendering/discordRenderer.js';
import {
  handleFlatSubscribeCommand,
  SUBSCRIBE_COMMAND_NAME,
} from './subscribe.js';
import {
  handleHubSlashInteraction,
  HUB_COMMAND_NAME,
} from './conciergeHandler.js';
import {
  handleResearchEnrichButton,
  handleResearchDeepButton,
  isResearchEnrichButton,
  isResearchDeepButton,
} from './researchEnrich.js';
import { handleMuelActionButton, isMuelActionButton } from './actionConfirmations.js';
import {
  handleMemoCommand,
  handleMemoSelectMenu,
  isMemoSelectMenu,
  MEMO_COMMAND_NAME,
} from './memoHandler.js';
import {
  ROLLING_COMMAND_NAME,
  handleRollingCommand,
  handleRollingButton,
  handleRollingSelect,
  isRollingButton,
  isRollingSelect,
} from './rollingPaperHandler.js';
import { handleMemoProposalButton, isMemoProposalButton } from './memoProposal.js';
import { WELCOME_COMMAND_NAME, handleWelcomeCommand } from './welcomeHandler.js';
import {
  ARCHIVE_POLICY_COMMAND_NAME,
  handleArchivePolicyCommand,
} from './archivist/policy.js';
import { onSafeDiscordEvent } from './discordEventSafety.js';
import { config } from './config.js';

const buildHelpMessage = () => renderDiscordMessage([{
  type: 'info-card',
  tone: 'muel',
  title: 'Muel 사용법',
  body: [
    '**질문하기**',
    '예시 · @Muel 이 공지를 세 줄로 요약해 줘. 공지 내용을 같은 메시지에 붙여 줘.',
    '현재 질문만 읽어. 민감한 정보와 개인 연락처는 빼 줘.',
    '',
    '**유튜브 알림 받기**',
    '`/구독`에서 추가 → 영상 또는 게시글 → 채널 링크 순으로 선택해.',
    '혼자 받고 싶으면 DM에서 등록해. 조회와 제거도 같은 곳에서 할 수 있어.',
    '',
    '**기록 관리하기**',
    '`/메모`로 작성하고 목록에서 확인하거나 지워. `/롤링페이퍼`로는 친구에게 한 줄을 남길 수 있어.',
    `[내 기록 열기](${config.hubUrl}/weave) · [개인정보 안내](${config.hubUrl}/privacy)`,
    '',
    '`/개인정보` 또는 @Muel 개인정보 · 연결 확인 `/ping`',
    '개인정보 보호 검토 중에는 `/허브` 자동 응답을 쉬고 있어.',
  ].join('\n'),
  footer: 'Muel은 AI이며 인물 등에 관한 정보 제공 시 실수를 할 수 있어요.',
}]);

export const registerMuelInteractionEvents = (client: Client): void => {
  if (config.enableHttpInteractions) return;

  onSafeDiscordEvent(client, Events.InteractionCreate, async (interaction) => {
    if (interaction.isButton()) {
      if (isResearchEnrichButton(interaction.customId)) {
        await handleResearchEnrichButton(client as Client<true>, interaction);
      } else if (isResearchDeepButton(interaction.customId)) {
        await handleResearchDeepButton(client as Client<true>, interaction);
      } else if (isMuelActionButton(interaction.customId)) {
        await handleMuelActionButton(getSupabaseClient(), interaction);
      } else if (isRollingButton(interaction.customId)) {
        await handleRollingButton(interaction);
      } else if (isMemoProposalButton(interaction.customId)) {
        await handleMemoProposalButton(interaction);
      }
      return;
    }

    if (interaction.isStringSelectMenu()) {
      if (isMemoSelectMenu(interaction.customId)) {
        await handleMemoSelectMenu(interaction);
      } else if (isRollingSelect(interaction.customId)) {
        await handleRollingSelect(interaction);
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;

    if (interaction.commandName === '개인정보') {
      await interaction.reply({ content: privacyNotice(!!config.ownedGuildId && interaction.guildId === config.ownedGuildId), flags: MessageFlags.Ephemeral });
      return;
    }

    if (interaction.commandName === 'ping') {
      await interaction.reply({ content: '응, 여기 있어.', flags: [MessageFlags.Ephemeral] });
      return;
    }

    if (interaction.commandName === '도움말') {
      await interaction.reply({ ...buildHelpMessage(), flags: [MessageFlags.Ephemeral] });
      return;
    }

    if (interaction.commandName === SUBSCRIBE_COMMAND_NAME) {
      try {
        await handleFlatSubscribeCommand(interaction);
      } catch (error) {
        console.error('[youtube-subscribe] interaction failed', {
          interactionId: interaction.id,
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          error,
        });
        const fallback = { content: '구독 명령을 처리하지 못했어요. 잠시 뒤 다시 시도해주세요.' };
        try {
          if (interaction.deferred || interaction.replied) {
            await interaction.editReply(fallback);
          } else {
            await interaction.reply(interaction.inGuild()
              ? { ...fallback, flags: [MessageFlags.Ephemeral] }
              : fallback);
          }
        } catch (replyError) {
          console.error('[youtube-subscribe] fallback response failed', {
            interactionId: interaction.id,
            replyError,
          });
        }
      }
      return;
    }

    if (interaction.commandName === HUB_COMMAND_NAME) {
      await handleHubSlashInteraction(interaction);
      return;
    }
    if (interaction.commandName === MEMO_COMMAND_NAME) {
      await handleMemoCommand(interaction);
      return;
    }
    if (interaction.commandName === ROLLING_COMMAND_NAME) {
      await handleRollingCommand(interaction);
      return;
    }
    if (interaction.commandName === WELCOME_COMMAND_NAME) {
      await handleWelcomeCommand(interaction);
      return;
    }
    if (interaction.commandName === ARCHIVE_POLICY_COMMAND_NAME) {
      await handleArchivePolicyCommand(interaction);
      return;
    }

    await interaction.reply({
      ...renderDiscordMessage([{
        type: 'info-card',
        tone: 'warning',
        title: '알 수 없는 명령어',
        body: '/도움말 에서 사용 가능한 명령을 확인해 줘.',
      }]),
      flags: [MessageFlags.Ephemeral],
    });
  });
};

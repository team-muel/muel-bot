import { SUPPORT_COMMAND, configuredSupportScope, handleSupportInteraction, isSupportForm } from './supportInbox.js';
import { handleWikiCommand, handleWikiControl, isWikiControl } from './wikiHandler.js';
import { WIKI_COMMAND } from './wikiReader.js';
import { commandHelp } from './commandHelp.js';
import { privacyCard } from './privacyCard.js';
import { Client, Events, MessageFlags, type Interaction } from 'discord.js';
import { commandCard, failCard, respondCard } from './commandReply.js';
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
  QOTD_COMMAND_NAME,
  handleQotdButton,
  handleQotdCommand,
  handleQotdForm,
  isQotdControl,
} from './qotdHandler.js';
import {
  ANNOUNCEMENT_COMMAND_NAME,
  handleAnnouncementCommand,
  handleAnnouncementControl,
  handleAnnouncementForm,
  isAnnouncementControl,
} from './announcementHandler.js';
import {
  ARCHIVE_POLICY_COMMAND_NAME,
  handleArchivePolicyCommand,
} from './archivist/policy.js';
import { onSafeDiscordEvent } from './discordEventSafety.js';
import { config } from './config.js';
import { createGameModeStore, gameModeGate, gameModeCard } from './fakeAiModeGate.js';
import { FAKE_AI_COMMAND_NAME, isFakeAiControl, handleFakeAiInteraction, isFakeAiOffInteraction } from './fakeAiGame.js';
import { MAILBOX_COMMAND, mailboxOwner, gatewayMailboxScope, mailboxGate,
  mailboxBlockedCard, handleMailboxAction, handleMailboxOnControl, isMailboxOnControl, isMailboxOffControl, parseMailboxAction, createSupabaseMailboxStore, type StoreFactory } from './mailboxMode.js';

const buildHelpMessage = (guildId: string | null) => renderDiscordMessage([{
  type: 'info-card',
  tone: 'muel',
  title: 'Muel 사용법',
  body: commandHelp(config.hubUrl, false, Boolean(guildId && configuredSupportScope()?.guild === guildId)),
  footer: 'Muel은 AI이며 인물 등에 관한 정보 제공 시 실수를 할 수 있어요.',
}]);

/** Returns true when an interaction was handled/refused by the mailbox. */
export const handleMailboxGatewayInteraction = async (interaction: Interaction,
  store: StoreFactory = () => createSupabaseMailboxStore(getSupabaseClient()),
  operatorId = config.opsOperatorDiscordUserId): Promise<boolean> => {
  const scope = gatewayMailboxScope(operatorId, interaction.user.id,
    interaction.guildId, interaction.channel, interaction.context);
  // The escape command must remain available even when the mode is on or
  // its state cannot be read. Reject non-owners before touching storage.
  if (interaction.isChatInputCommand() && interaction.commandName === MAILBOX_COMMAND) {
    if (mailboxOwner(scope)) await interaction.deferReply();
    await respondCard(interaction, await handleMailboxAction(scope,
      parseMailboxAction(interaction.options.data), interaction.id, store));
    return true;
  }
  if (interaction.isButton() && isMailboxOnControl(interaction.customId)) {
    if (mailboxOwner(scope)) await interaction.deferReply();
    await respondCard(interaction, await handleMailboxOnControl(scope, interaction.customId, interaction.id, store));
    return true;
  }
  if (interaction.isButton() && isMailboxOffControl(interaction.customId)) {
    if (mailboxOwner(scope)) await interaction.deferReply();
    await respondCard(interaction, await handleMailboxAction(scope, 'disable', interaction.id, store));
    return true;
  }
  const gate = await mailboxGate(scope, store);
  if (gate === 'pass') return false;
  if (interaction.isAutocomplete()) await interaction.respond([]);
  else if (interaction.isRepliable()) await respondCard(interaction, mailboxBlockedCard(gate));
  return true;
};

export const registerMuelInteractionEvents = (client: Client): void => {
  if (config.enableHttpInteractions) return;

  onSafeDiscordEvent(client, Events.InteractionCreate, async (interaction) => {
    // Withdrawal is the only game operation allowed before the mailbox gate; never content.
    if (isFakeAiOffInteraction(interaction)) {
      if (interaction.isChatInputCommand() || interaction.isButton()) await handleFakeAiInteraction(client, interaction);
      return;
    }
    const scopedGameControl =
      (interaction.isChatInputCommand() && interaction.commandName===FAKE_AI_COMMAND_NAME)
      || ((interaction.isButton() || interaction.isModalSubmit()) && isFakeAiControl(interaction.customId));
    if (!scopedGameControl) {
      const scope = gatewayMailboxScope(config.opsOperatorDiscordUserId, interaction.user.id, interaction.guildId, interaction.channel, interaction.context);
      const gate = await gameModeGate(scope, (actor,eventId)=>createGameModeStore(getSupabaseClient())(actor,eventId),undefined,interaction.id);
      if (gate !== 'pass') {
        if (interaction.isAutocomplete()) await interaction.respond([]);
        else if (interaction.isRepliable()) await respondCard(interaction,gameModeCard(gate));
        return;
      }
    }
    if (await handleMailboxGatewayInteraction(interaction)) return;
    if (interaction.isButton()) {
      if (isFakeAiControl(interaction.customId)) { await handleFakeAiInteraction(client, interaction); return; }
      if (isWikiControl(interaction.customId)) {
        await handleWikiControl(interaction);
      } else if (isResearchEnrichButton(interaction.customId)) {
        await handleResearchEnrichButton(client as Client<true>, interaction);
      } else if (isResearchDeepButton(interaction.customId)) {
        await handleResearchDeepButton(client as Client<true>, interaction);
      } else if (isMuelActionButton(interaction.customId)) {
        await handleMuelActionButton(getSupabaseClient(), interaction);
      } else if (isRollingButton(interaction.customId)) {
        await handleRollingButton(interaction);
      } else if (isMemoProposalButton(interaction.customId)) {
        await handleMemoProposalButton(interaction);
      } else if (isQotdControl(interaction.customId)) {
        await handleQotdButton(interaction);
      } else if (isAnnouncementControl(interaction.customId)) {
        await handleAnnouncementControl(interaction);
      }
      return;
    }

    if (interaction.isModalSubmit()) {
      if (isSupportForm(interaction.customId)) { await handleSupportInteraction(interaction); return; }
      if (isFakeAiControl(interaction.customId)) { await handleFakeAiInteraction(client, interaction); return; }
      if (isAnnouncementControl(interaction.customId)) {
        await handleAnnouncementForm(interaction);
      } else if (isQotdControl(interaction.customId)) {
        await handleQotdForm(interaction);
      }
      return;
    }

    if (interaction.isRoleSelectMenu()) {
      if (isAnnouncementControl(interaction.customId)) {
        await handleAnnouncementControl(interaction);
      }
      return;
    }

    if (interaction.isStringSelectMenu()) {
      if (isWikiControl(interaction.customId)) {
        await handleWikiControl(interaction);
      } else if (isMemoSelectMenu(interaction.customId)) {
        await handleMemoSelectMenu(interaction);
      } else if (isRollingSelect(interaction.customId)) {
        await handleRollingSelect(interaction);
      } else if (isAnnouncementControl(interaction.customId)) {
        await handleAnnouncementControl(interaction);
      }
      return;
    }

    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName === FAKE_AI_COMMAND_NAME) { await handleFakeAiInteraction(client, interaction); return; }

    if (interaction.commandName === SUPPORT_COMMAND) { await handleSupportInteraction(interaction); return; }

    if (interaction.commandName === WIKI_COMMAND) {
      await handleWikiCommand(interaction);
      return;
    }

    if (interaction.commandName === '개인정보') {
      await respondCard(interaction, privacyCard(!!config.ownedGuildId && interaction.guildId === config.ownedGuildId));
      return;
    }

    if (interaction.commandName === 'ping') {
      await respondCard(interaction, commandCard('연결 확인', '응, 여기 있어.'));
      return;
    }

    if (interaction.commandName === '도움말') {
      await interaction.reply({ ...buildHelpMessage(interaction.guildId), flags: [MessageFlags.Ephemeral] });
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
        const fallback = failCard('구독', '처리하지 못했어. 잠시 뒤 다시 해 줘.');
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
    if (interaction.commandName === QOTD_COMMAND_NAME) {
      await handleQotdCommand(interaction);
      return;
    }
    if (interaction.commandName === ANNOUNCEMENT_COMMAND_NAME) {
      await handleAnnouncementCommand(interaction);
      return;
    }
    if (interaction.commandName === ARCHIVE_POLICY_COMMAND_NAME) {
      await handleArchivePolicyCommand(interaction);
      return;
    }

    await respondCard(interaction, failCard('지금은 없는 명령어야', '`/도움말`에서 쓸 수 있는 명령어를 확인해 줘.'));
  });
};

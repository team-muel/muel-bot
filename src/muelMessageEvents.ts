import { isPrivacyHoldActive } from './privacyHold.js';
import { Client, Events } from 'discord.js';
import { config } from './config.js';
import { createGameModeStore, gameModeGate, gameModeCard } from './fakeAiModeGate.js';
import { ChannelType } from 'discord.js';
import { gatewayMailboxScope, mailboxGate, createSupabaseMailboxStore } from './mailboxMode.js';
import { handleMuelMention, shouldMuelRespond } from './mentionHandler.js';
import { getConversationWindows } from './conversationWindow.js';
import { pushMessage } from './channelBuffer.js';
import { getSupabaseClient } from './supabase.js';
import { isNegativeEmoji, recordFeedbackSignal } from './feedbackSignals.js';
import { observeCommunityMessage } from './communityFlow.js';
import { handleHubChannelMessage } from './conciergeHandler.js';
import { isHubChannelActive } from './hubChannels.js';
import {
  archiveMemberAdd,
  archiveMemberRemove,
  archiveMessageCreate,
  archiveMessageDelete,
  archiveMessageUpdate,
} from './archivist/index.js';
import { postMemberLeftIfConfigured } from './memberLeftRuntime.js';
import { postWelcomeIfConfigured } from './welcomeHandler.js';
import { onSafeDiscordEvent } from './discordEventSafety.js';

const MUEL_WELCOME_DM = [
  '안녕, 나는 Muel (뮤엘) 이야.',
  '이 서버 어디서든 `@Muel` 멘션해서 부르거나, 여기 DM 으로도 바로 얘기할 수 있어.',
  '뭐든 질문해도 돼. 모르면 모른다고 할게.',
  '개인정보 안내는 `/개인정보` 또는 `@Muel 개인정보`로 확인해. 직접 질문한 텍스트는 AI 제공자에게 전달될 수 있어. 민감정보는 보내지 마.',
].join('\n');

export const registerMuelMessageEvents = (client: Client): void => {
  onSafeDiscordEvent(client, Events.MessageCreate, async (message) => {
    if (!client.isReady()) return;

    // Before any message content, AI, archive, buffer, or community observer.
    if (!message.author.bot) {
      const gameScope = gatewayMailboxScope(config.opsOperatorDiscordUserId, message.author.id, message.guildId, message.channel);
      const game = await gameModeGate(gameScope, (actor,eventId)=>createGameModeStore(getSupabaseClient())(actor,eventId), message.id);
      if (game !== 'pass') {
        // Do not quote/reply-to the incoming message, include its content or attachment metadata.
        if (gameScope.botDm && message.channel.type === ChannelType.DM) {
          await message.channel.send(gameModeCard(game)).catch(()=>{});
        }
        return;
      }
    }
    void archiveMessageCreate(message).catch((error) => {
      console.warn('[archivist] messageCreate failed', { messageId: message.id, error });
    });
    if (message.author.bot) return;
    const scope = gatewayMailboxScope(config.opsOperatorDiscordUserId, message.author.id,
      message.guildId, message.channel);
    // Operator-only mailbox mode suppresses conversational AI; the independent
    // opsDmLog event listener and outbox remain unchanged.
    if (await mailboxGate(scope, () => createSupabaseMailboxStore(getSupabaseClient())) !== 'pass') return;

    let mentionPathHandled = false;
    try {
      mentionPathHandled = await shouldMuelRespond(message, client);
    } catch (error) {
      console.warn('[muel] shouldMuelRespond check failed', error);
    }

    if (mentionPathHandled) {
      await handleMuelMention(client, message);
    } else if (!isPrivacyHoldActive() && message.guildId && message.content) {
      try {
        const active = await isHubChannelActive(getSupabaseClient(), {
          guildId: message.guildId,
          channelId: message.channelId,
        });
        if (active) await handleHubChannelMessage(client, message);
      } catch (error) {
        console.warn('[hub] channel auto-respond failed', error);
      }
    }

    if (!isPrivacyHoldActive() && message.content) {
      pushMessage(message.channelId, {
        id: message.id,
        authorId: message.author.id,
        authorName: message.author.displayName ?? message.author.username,
        content: message.content,
        timestamp: message.createdTimestamp,
        replyToId: message.reference?.messageId ?? undefined,
      });
      try {
        observeCommunityMessage(getSupabaseClient(), message);
      } catch (error) {
        console.warn('[community-flow] skipped observe', error);
      }
    }
  });

  onSafeDiscordEvent(client, Events.MessageUpdate, async (oldMessage, newMessage) => {
    // Link previews also fire updates; only a real edit makes the kept text stale.
    if (newMessage.editedTimestamp) getConversationWindows().forgetMessage(newMessage.id, !newMessage.guildId);
    try {
      await archiveMessageUpdate(oldMessage, newMessage);
    } catch (error) {
      console.warn('[archivist] messageUpdate failed', { messageId: newMessage.id, error });
    }
  });

  onSafeDiscordEvent(client, Events.MessageDelete, async (message) => {
    getConversationWindows().forgetMessage(message.id, !message.guildId);
    try {
      await archiveMessageDelete(message);
    } catch (error) {
      console.warn('[archivist] messageDelete failed', { messageId: message.id, error });
    }
  });

  onSafeDiscordEvent(client, Events.MessageBulkDelete, async (messages) => {
    for (const id of messages.keys()) getConversationWindows().forgetMessage(id);
  });

  onSafeDiscordEvent(client, Events.MessageReactionAdd, async (reaction, user) => {
    if (isPrivacyHoldActive()) return;
    try {
      if (user.bot) return;
      const dmScope=gatewayMailboxScope(config.opsOperatorDiscordUserId,user.id,reaction.message.guildId,reaction.message.channel);
      if(await gameModeGate(dmScope,(actor,eventId)=>createGameModeStore(getSupabaseClient())(actor,eventId))!=='pass')return;
      if (reaction.partial) {
        try { await reaction.fetch(); } catch { return; }
      }
      const msg = reaction.message;
      if (msg.partial) {
        try { await msg.fetch(); } catch { return; }
      }
      if (!client.user || msg.author?.id !== client.user.id) return;
      if (!isNegativeEmoji(reaction.emoji.name)) return;
      await recordFeedbackSignal(getSupabaseClient(), {
        signalType: 'reaction_negative',
        sentiment: 'negative',
        guildId: msg.guildId ?? null,
        channelId: msg.channelId,
        channelType: msg.guildId ? 'guild' : 'dm',
        muelMessageId: msg.id,
        userId: user.id,
        severity: 2,
        evidence: `reaction:${reaction.emoji.name ?? '?'}`,
        metadata: { emoji: reaction.emoji.name },
      });
    } catch (error) {
      console.warn('[feedback-signal] reaction handler failed', error);
    }
  });

  onSafeDiscordEvent(client, Events.GuildMemberAdd, async (member) => {
    try {
      await archiveMemberAdd(member);
    } catch (error) {
      console.warn('[archivist] guildMemberAdd restore failed', { userId: member.id, error });
    }
    if (member.user.bot) return;
    try {
      await member.send(MUEL_WELCOME_DM);
    } catch {
      console.warn('[muel-welcome] DM blocked');
    }
    await postWelcomeIfConfigured(member);
  });

  onSafeDiscordEvent(client, Events.GuildMemberRemove, async (member) => {
    // No new join or other log events; leave delivery does not wait on archival masking.
    const departure = postMemberLeftIfConfigured(member, client).catch(()=>console.warn('[member-left] handler unavailable'));
    try {
      await archiveMemberRemove(member);
    } catch (error) {
      console.warn('[archivist] guildMemberRemove mask failed', { userId: member.id, error });
    }
    await departure;
  });
};

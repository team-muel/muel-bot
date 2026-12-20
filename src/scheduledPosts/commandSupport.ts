import {
  ChannelType,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
  type GuildBasedChannel,
} from 'discord.js';
import { isScheduledPostChannelType } from './runtime.js';

/** Shared checks for the admin commands that schedule server posts. */

export const SCHEDULED_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement] as const;

export const NOT_IN_GUILD = '이건 서버 안에서만 돼.';
export const NEED_MANAGE_GUILD = '이건 서버 관리 권한 있는 사람만 정할 수 있어.';
export const TABLES_NOT_READY = '아직 준비 중인 기능이야. 운영자가 저장소를 열면 바로 쓸 수 있어.';

export const hasManageGuild = (interaction: { memberPermissions?: { has(flag: bigint): boolean } | null }): boolean =>
  interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;

export type TargetChannel = { id: string; channel: GuildBasedChannel };

/**
 * The channel option, or the channel the command was used in. Only text and
 * announcement channels qualify; threads and forums cannot hold a scheduled post.
 */
export const resolveTargetChannel = (
  interaction: ChatInputCommandInteraction,
  optionName: string,
): TargetChannel | { error: string } => {
  const picked = interaction.options.getChannel(optionName, false);
  const candidate = (picked ?? interaction.channel) as GuildBasedChannel | null;
  if (!candidate || !('type' in candidate) || !isScheduledPostChannelType(candidate.type)) {
    return { error: picked
      ? '일반 텍스트 채널이나 공지 채널만 고를 수 있어.'
      : '여기선 못 올려. `채널` 옵션으로 일반 텍스트 채널이나 공지 채널을 골라 줘.' };
  }
  return { id: candidate.id, channel: candidate };
};

/**
 * Permissions Muel is missing in the channel, by Discord's own labels.
 * `blocking` means nothing can be posted; `warnings` degrade the feature
 * (no discussion room, no restart recovery lookup).
 */
export const missingBotPermissions = (
  target: TargetChannel,
  botUserId: string,
  needsThreads: boolean,
): { blocking: string[]; warnings: string[] } => {
  const perms = 'permissionsFor' in target.channel ? target.channel.permissionsFor(botUserId) : null;
  const result = { blocking: [] as string[], warnings: [] as string[] };
  if (!perms) return result;
  if (!perms.has(PermissionFlagsBits.ViewChannel)) result.blocking.push('채널 보기');
  if (!perms.has(PermissionFlagsBits.SendMessages)) result.blocking.push('메시지 보내기');
  if (!perms.has(PermissionFlagsBits.EmbedLinks)) result.blocking.push('링크 첨부');
  if (!perms.has(PermissionFlagsBits.ReadMessageHistory)) result.warnings.push('메시지 기록 보기');
  if (needsThreads && !perms.has(PermissionFlagsBits.CreatePublicThreads)) result.warnings.push('공개 스레드 만들기');
  return result;
};

export const supabaseErrorText = (error: { message?: string } | null | undefined): string =>
  (error?.message ?? '알 수 없는 오류').slice(0, 200);

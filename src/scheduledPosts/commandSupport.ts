import {
  ChannelType,
  PermissionFlagsBits,
  type GuildBasedChannel,
  type ModalSubmitInteraction,
} from 'discord.js';
import { isScheduledPostChannelType } from './runtime.js';

/** Shared checks for the admin commands that schedule server posts. */

export const SCHEDULED_CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement] as const;

export const NOT_IN_GUILD = '서버 안에서만 쓸 수 있어.';
export const NEED_MANAGE_GUILD = '서버 관리 권한이 있어야 바꿀 수 있어.';
export const TABLES_NOT_READY = '아직 준비 중인 기능이야. 운영자가 저장소를 열면 바로 쓸 수 있어.';

export const hasManageGuild = (interaction: { memberPermissions?: { has(flag: bigint): boolean } | null }): boolean =>
  interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;

export type TargetChannel = { id: string; channel: GuildBasedChannel };

/** Only text and announcement channels qualify; threads and forums cannot hold a scheduled post. */
export const asTargetChannel = (candidate: unknown): TargetChannel | null => {
  const channel = candidate as GuildBasedChannel | null | undefined;
  if (!channel || typeof channel !== 'object' || !('type' in channel) || !isScheduledPostChannelType(channel.type)) return null;
  return { id: channel.id, channel };
};

/** The channel picked in a form. Prefers the cached channel, which can answer permission checks. */
export const pickedTargetChannel = (interaction: ModalSubmitInteraction, fieldId: string): TargetChannel | null => {
  const picked = interaction.fields.getSelectedChannels(fieldId, false)?.first();
  if (!picked) return null;
  return asTargetChannel(interaction.guild?.channels.cache.get(picked.id) ?? picked);
};

/** "21:00", "9:5", "21", "오후 9시", "오전 7시 30분". Null when it is not a time of day. */
export const parseClock = (raw: string): { hour: number; minute: number } | null => {
  const match = /^(오전|오후)?\s*(\d{1,2})\s*(?:(?::|시)\s*(?:(\d{1,2})\s*분?)?)?$/.exec(raw.trim());
  if (!match) return null;
  let hour = Number(match[2]);
  const minute = Number(match[3] ?? 0);
  if (match[1]) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (match[1] === '오후' ? 12 : 0);
  }
  return hour <= 23 && minute <= 59 ? { hour, minute } : null;
};

export const BAD_CLOCK = '시각은 `21:00`이나 `오후 9시`처럼 적어 줘. 한국 시간이야.';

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

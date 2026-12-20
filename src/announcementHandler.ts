import {
  ActionRowBuilder,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { getSupabaseClient } from './supabase.js';
import { MUEL_BRAND_COLOR } from './uiColors.js';
import {
  ANNOUNCEMENT_MAX_LENGTH,
  ANNOUNCEMENT_TITLE_MAX_LENGTH,
  buildAnnouncementPayload,
} from './scheduledPosts/content.js';
import { announcementRule, type AnnouncementRow } from './scheduledPosts/engine.js';
import { isMissingRelationError } from './scheduledPosts/runtime.js';
import {
  DAY_CHOICES,
  DEFAULT_TIME_ZONE,
  daysMaskFromChoice,
  describeDays,
  describeInstant,
  describeTime,
  nextOccurrence,
} from './scheduledPosts/schedule.js';
import {
  NEED_MANAGE_GUILD,
  NOT_IN_GUILD,
  SCHEDULED_CHANNEL_TYPES,
  TABLES_NOT_READY,
  hasManageGuild,
  missingBotPermissions,
  resolveTargetChannel,
  supabaseErrorText,
} from './scheduledPosts/commandSupport.js';

/**
 * Recurring server announcements ("매주 월요일 16:00 주간 초기화"). Only members
 * with Manage Server can create or change them. The text is what the admin
 * typed into the modal; posts never ping anyone except the one role the admin
 * chose.
 */

export const ANNOUNCEMENT_COMMAND_NAME = '반복공지';
export const MAX_ANNOUNCEMENTS_PER_GUILD = 10;

const SUB_ADD = '추가';
const SUB_LIST = '목록';
const SUB_DELETE = '삭제';
const SUB_PAUSE = '일시정지';
const SUB_RESUME = '재개';
const OPT_DAYS = '요일';
const OPT_HOUR = '시';
const OPT_MINUTE = '분';
const OPT_CHANNEL = '채널';
const OPT_ROLE = '알림역할';
const OPT_NUMBER = '번호';
const FIELD_TITLE = 'title';
const FIELD_BODY = 'body';
const MODAL_PREFIX = 'ann:add:';
const EPHEMERAL = MessageFlags.Ephemeral;

export const isAnnouncementModal = (customId: string): boolean => customId.startsWith(MODAL_PREFIX);

export const buildAnnouncementSlashCommand = () =>
  new SlashCommandBuilder()
    .setName(ANNOUNCEMENT_COMMAND_NAME)
    .setDescription('정해진 요일·시각에 공지를 자동으로 올려요')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) => sub
      .setName(SUB_ADD)
      .setDescription('반복 공지를 만들어요. 내용은 다음 창에서 적어요')
      .addStringOption((o) => o
        .setName(OPT_DAYS)
        .setDescription('언제 올릴지')
        .setRequired(true)
        .addChoices(...DAY_CHOICES.map(({ name, value }) => ({ name, value }))))
      .addIntegerOption((o) => o.setName(OPT_HOUR).setDescription('몇 시에, 한국 시간 0~23').setRequired(true).setMinValue(0).setMaxValue(23))
      .addIntegerOption((o) => o.setName(OPT_MINUTE).setDescription('몇 분에 0~59 (기본 0)').setMinValue(0).setMaxValue(59))
      .addChannelOption((o) => o.setName(OPT_CHANNEL).setDescription('올릴 채널 (비우면 지금 채널)').addChannelTypes(...SCHEDULED_CHANNEL_TYPES))
      .addRoleOption((o) => o.setName(OPT_ROLE).setDescription('올릴 때 알림을 보낼 역할 (비우면 알림 없음)')))
    .addSubcommand((sub) => sub.setName(SUB_LIST).setDescription('이 서버의 반복 공지를 봐요'))
    .addSubcommand((sub) => sub
      .setName(SUB_DELETE)
      .setDescription('반복 공지를 지워요')
      .addIntegerOption((o) => o.setName(OPT_NUMBER).setDescription('목록에 나온 번호').setRequired(true).setMinValue(1)))
    .addSubcommand((sub) => sub
      .setName(SUB_PAUSE)
      .setDescription('반복 공지를 잠시 멈춰요')
      .addIntegerOption((o) => o.setName(OPT_NUMBER).setDescription('목록에 나온 번호').setRequired(true).setMinValue(1)))
    .addSubcommand((sub) => sub
      .setName(SUB_RESUME)
      .setDescription('멈춘 반복 공지를 다시 켜요')
      .addIntegerOption((o) => o.setName(OPT_NUMBER).setDescription('목록에 나온 번호').setRequired(true).setMinValue(1)));

export type AnnouncementDraft = {
  daysMask: number;
  hour: number;
  minute: number;
  channelId: string;
  roleId: string | null;
};

/** Settings from the slash command ride in the modal id (max 100 chars). */
export const encodeAnnouncementModalId = (draft: AnnouncementDraft): string =>
  `${MODAL_PREFIX}${draft.daysMask}:${draft.hour}:${draft.minute}:${draft.channelId}:${draft.roleId ?? '0'}`;

export const decodeAnnouncementModalId = (customId: string): AnnouncementDraft | null => {
  const match = /^ann:add:(\d{1,3}):(\d{1,2}):(\d{1,2}):(\d{17,20}):(\d{17,20}|0)$/.exec(customId);
  if (!match) return null;
  const daysMask = Number(match[1]);
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  if (daysMask < 1 || daysMask > 127 || hour > 23 || minute > 59) return null;
  return { daysMask, hour, minute, channelId: match[4]!, roleId: match[5] === '0' ? null : match[5]! };
};

const describeRule = (row: Pick<AnnouncementRow, 'days_mask' | 'post_hour' | 'post_minute'>): string =>
  `${describeDays(row.days_mask)} ${describeTime(row.post_hour, row.post_minute)}`;

const failText = (error: unknown, action: string): string =>
  isMissingRelationError(error) ? TABLES_NOT_READY : `${action}: ${supabaseErrorText(error as { message?: string })}. 잠깐 뒤 다시.`;

const reply = async (interaction: ChatInputCommandInteraction | ModalSubmitInteraction, content: string) => {
  if (interaction.deferred || interaction.replied) await interaction.editReply({ content });
  else await interaction.reply({ content, flags: EPHEMERAL });
};

const handleAdd = async (interaction: ChatInputCommandInteraction, guildId: string) => {
  const daysMask = daysMaskFromChoice(interaction.options.getString(OPT_DAYS, true));
  if (!daysMask) return reply(interaction, '요일을 다시 골라 줘.');
  const target = resolveTargetChannel(interaction, OPT_CHANNEL);
  if ('error' in target) return reply(interaction, target.error);
  const perms = missingBotPermissions(target, interaction.client.user.id, false);
  if (perms.blocking.length) {
    return reply(interaction, `<#${target.id}>에 내 권한이 부족해: ${perms.blocking.join(', ')}. 권한을 준 뒤 다시 만들어 줘.`);
  }
  const role = interaction.options.getRole(OPT_ROLE, false);
  if (role && role.id === guildId) {
    return reply(interaction, '@everyone 알림은 쓸 수 없어. 알릴 역할을 따로 골라 줘.');
  }

  // No database call before showModal: the modal must answer within 3 seconds.
  // The per-server limit is checked when the modal is submitted.
  const draft: AnnouncementDraft = {
    daysMask,
    hour: interaction.options.getInteger(OPT_HOUR, true),
    minute: interaction.options.getInteger(OPT_MINUTE, false) ?? 0,
    channelId: target.id,
    roleId: role?.id ?? null,
  };
  const modal = new ModalBuilder()
    .setCustomId(encodeAnnouncementModalId(draft))
    .setTitle(`반복 공지 · ${describeDays(daysMask)} ${describeTime(draft.hour, draft.minute)}`.slice(0, 45))
    .addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder().setCustomId(FIELD_TITLE).setLabel('제목 (비우면 "공지")')
          .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(ANNOUNCEMENT_TITLE_MAX_LENGTH),
      ),
      new ActionRowBuilder<TextInputBuilder>().addComponents(
        new TextInputBuilder().setCustomId(FIELD_BODY).setLabel('내용')
          .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(ANNOUNCEMENT_MAX_LENGTH),
      ),
    );
  await interaction.showModal(modal);
};

export const handleAnnouncementModal = async (interaction: ModalSubmitInteraction): Promise<void> => {
  const guildId = interaction.guildId;
  if (!guildId) return void await reply(interaction, NOT_IN_GUILD);
  if (!hasManageGuild(interaction)) return void await reply(interaction, NEED_MANAGE_GUILD);
  const draft = decodeAnnouncementModalId(interaction.customId);
  if (!draft) return void await reply(interaction, '만료된 창이야. `/반복공지 추가`를 다시 해 줘.');
  const title = interaction.fields.getTextInputValue(FIELD_TITLE).trim() || null;
  const body = interaction.fields.getTextInputValue(FIELD_BODY).trim();
  if (!body || body.length > ANNOUNCEMENT_MAX_LENGTH) {
    return void await reply(interaction, `내용은 1~${ANNOUNCEMENT_MAX_LENGTH}자로 적어 줘.`);
  }

  await interaction.deferReply({ flags: EPHEMERAL });
  const supabase = getSupabaseClient();
  const { count, error: countError } = await supabase
    .from('muel_announcements')
    .select('id', { count: 'exact', head: true })
    .eq('guild_id', guildId);
  if (countError) return void await reply(interaction, failText(countError, '못 만들었어'));
  if ((count ?? 0) >= MAX_ANNOUNCEMENTS_PER_GUILD) {
    return void await reply(interaction, `반복 공지는 서버당 ${MAX_ANNOUNCEMENTS_PER_GUILD}개까지야. 안 쓰는 걸 \`/반복공지 삭제\`로 지운 뒤 다시 만들어 줘.`);
  }

  const { data, error } = await supabase
    .from('muel_announcements')
    .insert({
      guild_id: guildId,
      channel_id: draft.channelId,
      title: title ? title.slice(0, ANNOUNCEMENT_TITLE_MAX_LENGTH) : null,
      body,
      days_mask: draft.daysMask,
      post_hour: draft.hour,
      post_minute: draft.minute,
      timezone: DEFAULT_TIME_ZONE,
      mention_role_id: draft.roleId,
      enabled: true,
      created_by_user_id: interaction.user.id,
    })
    .select('id,guild_id,channel_id,title,body,days_mask,post_hour,post_minute,timezone,mention_role_id')
    .single();
  if (error || !data) return void await reply(interaction, failText(error, '못 만들었어'));
  const row = data as AnnouncementRow;

  const next = nextOccurrence(announcementRule(row), Date.now());
  const preview = buildAnnouncementPayload({ id: row.id, title: row.title, body: row.body, mentionRoleId: row.mention_role_id });
  await interaction.editReply({
    content: [
      `#${row.id} 반복 공지를 만들었어. ${describeRule(row)}에 <#${row.channel_id}>에 올릴게.`,
      next ? `처음 올라가는 때: ${describeInstant(next.atMs, row.timezone)}` : null,
      row.mention_role_id ? `올릴 때 <@&${row.mention_role_id}> 역할에 알림이 가.` : '알림 없이 올라가.',
      '아래는 미리보기야.',
    ].filter(Boolean).join('\n'),
    embeds: preview.embeds ?? [],
    allowedMentions: { parse: [] },
  });
};

const handleList = async (interaction: ChatInputCommandInteraction, guildId: string) => {
  const { data, error } = await getSupabaseClient()
    .from('muel_announcements')
    .select('id,channel_id,title,days_mask,post_hour,post_minute,timezone,mention_role_id,enabled')
    .eq('guild_id', guildId)
    .order('id', { ascending: true })
    .limit(MAX_ANNOUNCEMENTS_PER_GUILD * 2);
  if (error) return reply(interaction, failText(error, '목록을 못 읽었어'));
  const rows = (data ?? []) as Array<AnnouncementRow & { enabled: boolean }>;
  if (rows.length === 0) return reply(interaction, '반복 공지가 없어. `/반복공지 추가`로 만들 수 있어.');
  const now = Date.now();
  const lines = rows.map((row) => {
    const next = row.enabled ? nextOccurrence(announcementRule(row), now) : null;
    const state = row.enabled ? (next ? `다음 ${describeInstant(next.atMs, row.timezone || DEFAULT_TIME_ZONE)}` : '') : '멈춤';
    return `**#${row.id}** ${row.title?.trim() || '공지'} · ${describeRule(row)} · <#${row.channel_id}>${row.mention_role_id ? ` · <@&${row.mention_role_id}> 알림` : ''} · ${state}`;
  });
  const embed = new EmbedBuilder().setColor(MUEL_BRAND_COLOR).setTitle('반복 공지').setDescription(lines.join('\n').slice(0, 4000));
  await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
};

const handleToggle = async (
  interaction: ChatInputCommandInteraction,
  guildId: string,
  mode: 'delete' | 'pause' | 'resume',
) => {
  const id = interaction.options.getInteger(OPT_NUMBER, true);
  const supabase = getSupabaseClient();
  const table = supabase.from('muel_announcements');
  const query = mode === 'delete'
    ? table.delete().eq('id', id).eq('guild_id', guildId).select('id')
    : table.update({ enabled: mode === 'resume', updated_at: new Date().toISOString() }).eq('id', id).eq('guild_id', guildId).select('id');
  const { data, error } = await query;
  if (error) return reply(interaction, failText(error, '바꾸지 못했어'));
  if (!data || data.length === 0) return reply(interaction, `#${id} 반복 공지는 이 서버에 없어. \`/반복공지 목록\`에서 번호를 확인해 줘.`);
  const done = mode === 'delete' ? '지웠어' : mode === 'pause' ? '멈췄어' : '다시 켰어';
  return reply(interaction, `#${id} 반복 공지를 ${done}.`);
};

export const handleAnnouncementCommand = async (interaction: ChatInputCommandInteraction): Promise<void> => {
  const guildId = interaction.guildId;
  if (!guildId) return void await reply(interaction, NOT_IN_GUILD);
  if (!hasManageGuild(interaction)) return void await reply(interaction, NEED_MANAGE_GUILD);
  const sub = interaction.options.getSubcommand(true);
  try {
    // A modal must be the first response, so 추가 runs its checks undeferred.
    if (sub === SUB_ADD) {
      await handleAdd(interaction, guildId);
      return;
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    if (sub === SUB_LIST) await handleList(interaction, guildId);
    else if (sub === SUB_DELETE) await handleToggle(interaction, guildId, 'delete');
    else if (sub === SUB_PAUSE) await handleToggle(interaction, guildId, 'pause');
    else if (sub === SUB_RESUME) await handleToggle(interaction, guildId, 'resume');
    else await reply(interaction, '모르는 동작이야. `/도움말`을 봐 줘.');
  } catch (error) {
    console.warn('[announcement] command failed', { guildId, error: error instanceof Error ? error.message : String(error) });
    await reply(interaction, failText(error, '처리하지 못했어'));
  }
};

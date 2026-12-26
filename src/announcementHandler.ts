import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  InteractionContextType,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  RoleSelectMenuBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
  type RoleSelectMenuInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { getSupabaseClient } from './supabase.js';
import { commandCard, failCard, respondCard, type CommandCardPayload } from './commandReply.js';
import {
  ANNOUNCEMENT_MAX_LENGTH,
  ANNOUNCEMENT_TITLE_MAX_LENGTH,
  buildAnnouncementPayload,
} from './scheduledPosts/content.js';
import { announcementRule, occurrenceToSkip, type AnnouncementRow } from './scheduledPosts/engine.js';
import { isMissingRelationError, skipAnnouncementOccurrence } from './scheduledPosts/runtime.js';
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
  BAD_CLOCK,
  NEED_MANAGE_GUILD,
  NOT_IN_GUILD,
  SCHEDULED_CHANNEL_TYPES,
  TABLES_NOT_READY,
  asTargetChannel,
  hasManageGuild,
  missingBotPermissions,
  parseClock,
  pickedTargetChannel,
  supabaseErrorText,
} from './scheduledPosts/commandSupport.js';
import { withDeadline } from './utils/deadline.js';

/**
 * Recurring server announcements ("매주 월요일 16:00 주간 초기화"). One command
 * opens a private panel; everything else is a button, menu or form on it. Only
 * members with Manage Server can use it, and every control checks that again.
 * Posts never ping anyone except the one role the admin chose.
 */

export const ANNOUNCEMENT_COMMAND_NAME = '반복공지';
export const MAX_ANNOUNCEMENTS_PER_GUILD = 10;

const PREFIX = 'ann:';
const NEW = 'ann:new';
const LIST = 'ann:list';
const PICK = 'ann:pick';
const FORM_NEW = 'ann:form:new';
const FIELD_DAYS = 'days';
const FIELD_TIME = 'time';
const FIELD_CHANNEL = 'channel';
const FIELD_TITLE = 'title';
const FIELD_BODY = 'body';
// A form must be the first answer, within Discord's 3 seconds.
const FORM_READ_DEADLINE_MS = 2_000;
const COLUMNS = 'id,guild_id,channel_id,title,body,days_mask,post_hour,post_minute,timezone,mention_role_id,enabled,created_at';

export type StoredAnnouncement = AnnouncementRow & { enabled: boolean };
type RowAction = 'edit' | 'pause' | 'resume' | 'delete' | 'confirm-delete' | 'open' | 'role';
type ComponentInteraction = ButtonInteraction | StringSelectMenuInteraction | RoleSelectMenuInteraction;

export const isAnnouncementControl = (customId: string): boolean => customId.startsWith(PREFIX);

export const parseAnnouncementControl = (customId: string): { action: RowAction; id: number } | null => {
  const match = /^ann:(edit|pause|resume|delete|confirm-delete|open|role):(\d{1,15})$/.exec(customId);
  return match ? { action: match[1] as RowAction, id: Number(match[2]) } : null;
};

export const buildAnnouncementSlashCommand = () =>
  new SlashCommandBuilder()
    .setName(ANNOUNCEMENT_COMMAND_NAME)
    .setDescription('정해진 요일과 시각에 올릴 공지 관리')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild);

const button = (customId: string, label: string, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);

const buttons = (...items: ButtonBuilder[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(...items);

const titleOf = (row: Pick<StoredAnnouncement, 'title'>): string => row.title?.trim() || '공지';

const describeRule = (row: Pick<AnnouncementRow, 'days_mask' | 'post_hour' | 'post_minute'>): string =>
  `${describeDays(row.days_mask)} ${describeTime(row.post_hour, row.post_minute)}`;

const describeNext = (row: StoredAnnouncement, now: number): string => {
  if (!row.enabled) return '멈춤';
  const next = nextOccurrence(announcementRule(row), now);
  return next ? `${describeInstant(next.atMs, row.timezone || DEFAULT_TIME_ZONE)} (당일 게시·종료 시 생략)` : '예정 없음';
};

const errorText = (error: unknown): string =>
  isMissingRelationError(error) ? TABLES_NOT_READY : `${supabaseErrorText(error as { message?: string })}. 잠깐 뒤 다시 해 줘.`;

export const buildAnnouncementPanel = (rows: StoredAnnouncement[], notice?: string, now = Date.now()): CommandCardPayload => {
  const full = rows.length >= MAX_ANNOUNCEMENTS_PER_GUILD;
  const lines = rows.map((row) =>
    `**${titleOf(row)}** · ${describeRule(row)} · <#${row.channel_id}>\n${row.enabled ? `다음 ${describeNext(row, now)}` : '멈춤'}`);
  const components: any[] = [];
  if (rows.length > 0) {
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder().setCustomId(PICK).setPlaceholder('고치거나 멈출 공지 고르기')
        .addOptions(rows.slice(0, 25).map((row) => ({
          label: titleOf(row).slice(0, 100),
          value: String(row.id),
          description: `${describeRule(row)}${row.enabled ? '' : ' · 멈춤'}`.slice(0, 100),
        }))),
    ));
  }
  components.push(buttons(button(NEW, '새 공지', ButtonStyle.Primary).setDisabled(full)));
  return commandCard('반복 공지', [
    notice ? `${notice}\n` : null,
    rows.length ? lines.join('\n\n') : '아직 없어. 새 공지를 누르면 요일과 시각을 정해 자동으로 올릴 수 있어.',
  ].filter(Boolean).join('\n'), {
    components,
    footer: `${rows.length}/${MAX_ANNOUNCEMENTS_PER_GUILD}개${full ? ' · 새로 만들려면 하나를 지워 줘' : ''}`,
  });
};

export const buildAnnouncementDetail = (row: StoredAnnouncement, notice?: string, now = Date.now()): CommandCardPayload => {
  const role = new RoleSelectMenuBuilder().setCustomId(`ann:role:${row.id}`)
    .setPlaceholder('올릴 때 알릴 역할 (비우면 알림 없음)').setMinValues(0).setMaxValues(1);
  if (row.mention_role_id) role.setDefaultRoles(row.mention_role_id);
  const card = commandCard(titleOf(row), notice ?? '아래 카드가 그대로 올라가.', {
    fields: [
      { name: '언제', value: describeRule(row), inline: true },
      { name: '어디에', value: `<#${row.channel_id}>`, inline: true },
      { name: '알림', value: row.mention_role_id ? `<@&${row.mention_role_id}>` : '없음', inline: true },
      { name: '다음', value: describeNext(row, now), inline: true },
    ],
    components: [
      new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(role),
      buttons(
        button(`ann:edit:${row.id}`, '고치기', ButtonStyle.Primary),
        row.enabled ? button(`ann:pause:${row.id}`, '멈추기') : button(`ann:resume:${row.id}`, '다시 켜기', ButtonStyle.Success),
        button(`ann:delete:${row.id}`, '지우기', ButtonStyle.Danger),
        button(LIST, '목록'),
      ),
    ],
  });
  const preview = buildAnnouncementPayload({ id: row.id, title: row.title, body: row.body, mentionRoleId: null });
  return { ...card, embeds: [...card.embeds, ...((preview.embeds ?? []) as any[])] };
};

const buildDeleteConfirm = (row: StoredAnnouncement) =>
  failCard(`${titleOf(row)} 공지를 지울까?`, `${describeRule(row)}에 <#${row.channel_id}>에 올리던 공지야. 지우면 되돌릴 수 없어.`, {
    components: [buttons(
      button(`ann:confirm-delete:${row.id}`, '지우기', ButtonStyle.Danger),
      button(`ann:open:${row.id}`, '그만두기'),
    )],
  });

export const buildAnnouncementForm = (row: StoredAnnouncement | null, defaultChannelId: string | null): ModalBuilder => {
  const channel = new ChannelSelectMenuBuilder().setCustomId(FIELD_CHANNEL).setRequired(true)
    .addChannelTypes(...SCHEDULED_CHANNEL_TYPES);
  const channelId = row?.channel_id ?? defaultChannelId;
  if (channelId) channel.setDefaultChannels(channelId);
  const time = new TextInputBuilder().setCustomId(FIELD_TIME).setStyle(TextInputStyle.Short)
    .setRequired(true).setMaxLength(12).setPlaceholder('21:00');
  const title = new TextInputBuilder().setCustomId(FIELD_TITLE).setStyle(TextInputStyle.Short)
    .setRequired(false).setMaxLength(ANNOUNCEMENT_TITLE_MAX_LENGTH).setPlaceholder('공지');
  const body = new TextInputBuilder().setCustomId(FIELD_BODY).setStyle(TextInputStyle.Paragraph)
    .setRequired(true).setMaxLength(ANNOUNCEMENT_MAX_LENGTH);
  if (row) {
    time.setValue(describeTime(row.post_hour, row.post_minute));
    if (row.title) title.setValue(row.title);
    body.setValue(row.body);
  }
  const days = DAY_CHOICES.filter((choice) => /^d\d$/.test(choice.value));
  return new ModalBuilder()
    .setCustomId(row ? `ann:form:${row.id}` : FORM_NEW)
    .setTitle(row ? '반복 공지 고치기' : '새 반복 공지')
    .addLabelComponents(
      new LabelBuilder().setLabel('요일').setDescription('여러 요일을 함께 고를 수 있어')
        .setStringSelectMenuComponent(new StringSelectMenuBuilder().setCustomId(FIELD_DAYS).setRequired(true)
          .setMinValues(1).setMaxValues(days.length)
          .addOptions(days.map(({ name, value, mask }) => ({ label: name, value, default: Boolean(row && (row.days_mask & mask)) })))),
      new LabelBuilder().setLabel('시각').setDescription('한국 시간').setTextInputComponent(time),
      new LabelBuilder().setLabel('올릴 채널').setChannelSelectMenuComponent(channel),
      new LabelBuilder().setLabel('제목').setDescription('비우면 "공지"로 올라가').setTextInputComponent(title),
      new LabelBuilder().setLabel('내용').setTextInputComponent(body),
    );
};

const loadRows = async (guildId: string): Promise<StoredAnnouncement[]> => {
  const { data, error } = await getSupabaseClient().from('muel_announcements').select(COLUMNS)
    .eq('guild_id', guildId).order('id', { ascending: true }).limit(MAX_ANNOUNCEMENTS_PER_GUILD * 2);
  if (error) throw error;
  return (data ?? []) as StoredAnnouncement[];
};

/** Always scoped to the guild, so an id from another server finds nothing. */
const loadRow = async (guildId: string, id: number): Promise<StoredAnnouncement | null> => {
  const { data, error } = await getSupabaseClient().from('muel_announcements').select(COLUMNS)
    .eq('guild_id', guildId).eq('id', id).maybeSingle();
  if (error) throw error;
  return data as StoredAnnouncement | null;
};

const updateRow = async (guildId: string, id: number, patch: Record<string, unknown>): Promise<StoredAnnouncement | null> => {
  const { data, error } = await getSupabaseClient().from('muel_announcements')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('guild_id', guildId).eq('id', id).select(COLUMNS).maybeSingle();
  if (error) throw error;
  return data as StoredAnnouncement | null;
};

/** For changes to when or whether it posts: never let the change itself trigger a late post. */
const reschedule = async (guildId: string, id: number, patch: Partial<StoredAnnouncement>): Promise<StoredAnnouncement | null> => {
  const before = await loadRow(guildId, id);
  if (!before) return null;
  const skip = occurrenceToSkip(before, { ...before, ...patch }, Date.now());
  if (skip) await skipAnnouncementOccurrence(getSupabaseClient(), before, skip);
  return updateRow(guildId, id, patch);
};

const GONE = '그 공지는 이미 없어.';

const accessProblem = (interaction: Parameters<typeof hasManageGuild>[0] & { guildId: string | null }): string | null =>
  !interaction.guildId ? NOT_IN_GUILD : hasManageGuild(interaction) ? null : NEED_MANAGE_GUILD;

export const handleAnnouncementCommand = async (interaction: ChatInputCommandInteraction): Promise<void> => {
  const problem = accessProblem(interaction);
  if (problem) return respondCard(interaction, failCard('반복 공지', problem));
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    await respondCard(interaction, buildAnnouncementPanel(await loadRows(interaction.guildId!)));
  } catch (error) {
    console.warn('[announcement] panel failed', { guildId: interaction.guildId, error: supabaseErrorText(error as Error) });
    await respondCard(interaction, failCard('목록을 못 읽었어', errorText(error)));
  }
};

export const handleAnnouncementControl = async (interaction: ComponentInteraction): Promise<void> => {
  const problem = accessProblem(interaction);
  if (problem) return respondCard(interaction, failCard('반복 공지', problem));
  const guildId = interaction.guildId!;

  try {
    if (interaction.customId === NEW) {
      await interaction.showModal(buildAnnouncementForm(null, asTargetChannel(interaction.channel)?.id ?? null));
      return;
    }
    const control = interaction.customId === PICK && interaction.isStringSelectMenu()
      ? { action: 'open' as const, id: Number(interaction.values[0]) }
      : parseAnnouncementControl(interaction.customId);

    if (control?.action === 'edit') {
      const row = await withDeadline(loadRow(guildId, control.id), FORM_READ_DEADLINE_MS, 'announcement form read');
      if (row) await interaction.showModal(buildAnnouncementForm(row, null));
      else await respondCard(interaction, failCard('반복 공지', GONE));
      return;
    }

    await interaction.deferUpdate();
    if (interaction.customId === LIST) {
      await interaction.editReply(buildAnnouncementPanel(await loadRows(guildId)));
      return;
    }
    if (!control) {
      await interaction.editReply(failCard('만료된 버튼이야', '`/반복공지`를 다시 열어 줘.'));
      return;
    }

    if (control.action === 'confirm-delete') {
      const { data, error } = await getSupabaseClient().from('muel_announcements').delete()
        .eq('guild_id', guildId).eq('id', control.id).select('id');
      if (error) throw error;
      await interaction.editReply(buildAnnouncementPanel(await loadRows(guildId), data?.length ? '공지를 지웠어.' : GONE));
      return;
    }

    let notice: string | undefined;
    let row: StoredAnnouncement | null;
    if (control.action === 'pause' || control.action === 'resume') {
      row = await reschedule(guildId, control.id, { enabled: control.action === 'resume' });
      notice = control.action === 'resume' ? '다시 켰어.' : '멈췄어. 다시 켤 때까지 올리지 않아.';
    } else if (control.action === 'role' && interaction.isRoleSelectMenu()) {
      const roleId = interaction.values[0] ?? null;
      if (roleId === guildId) {
        row = await loadRow(guildId, control.id);
        notice = '@everyone 알림은 쓸 수 없어. 다른 역할을 골라 줘.';
      } else {
        row = await updateRow(guildId, control.id, { mention_role_id: roleId });
        notice = roleId ? `올릴 때 <@&${roleId}> 역할에 알릴게.` : '이제 알림 없이 올릴게.';
      }
    } else {
      row = await loadRow(guildId, control.id);
    }
    if (!row) await interaction.editReply(buildAnnouncementPanel(await loadRows(guildId), GONE));
    else if (control.action === 'delete') await interaction.editReply(buildDeleteConfirm(row));
    else await interaction.editReply(buildAnnouncementDetail(row, notice));
  } catch (error) {
    console.warn('[announcement] control failed', { guildId, customId: interaction.customId, error: supabaseErrorText(error as Error) });
    // Keep the panel: a follow-up card explains the failure without losing the controls.
    const card = failCard('처리하지 못했어', errorText(error));
    if (interaction.deferred || interaction.replied) await interaction.followUp({ ...card, flags: MessageFlags.Ephemeral });
    else await respondCard(interaction, card);
  }
};

export const handleAnnouncementForm = async (interaction: ModalSubmitInteraction): Promise<void> => {
  const problem = accessProblem(interaction);
  if (problem) return respondCard(interaction, failCard('반복 공지', problem));
  const match = /^ann:form:(new|\d{1,15})$/.exec(interaction.customId);
  if (!match || !interaction.isFromMessage()) {
    return respondCard(interaction, failCard('만료된 창이야', '`/반복공지`를 다시 열어 줘.'));
  }
  const guildId = interaction.guildId!;
  await interaction.deferUpdate();

  const body = interaction.fields.getTextInputValue(FIELD_BODY).trim();
  // A form cannot be reopened with its input, so hand the text back for copying.
  const refuse = async (title: string, reason: string) => {
    await interaction.followUp({
      ...failCard(title, body ? `${reason}\n\n**적은 내용**\n${body}` : reason),
      flags: MessageFlags.Ephemeral,
    });
  };

  const daysMask = interaction.fields.getStringSelectValues(FIELD_DAYS)
    .reduce((mask, value) => mask | (daysMaskFromChoice(value) ?? 0), 0);
  if (!daysMask) return refuse('저장하지 못했어', '요일을 하나 이상 골라 줘.');
  const clock = parseClock(interaction.fields.getTextInputValue(FIELD_TIME));
  if (!clock) return refuse('저장하지 못했어', BAD_CLOCK);
  if (!body || body.length > ANNOUNCEMENT_MAX_LENGTH) return refuse('저장하지 못했어', `내용은 1~${ANNOUNCEMENT_MAX_LENGTH}자로 적어 줘.`);
  const target = pickedTargetChannel(interaction, FIELD_CHANNEL);
  if (!target) return refuse('저장하지 못했어', '일반 텍스트 채널이나 공지 채널을 골라 줘.');
  const { blocking } = missingBotPermissions(target, interaction.client.user.id, false);
  if (blocking.length) return refuse('저장하지 못했어', `<#${target.id}>에 내 권한이 부족해: ${blocking.join(', ')}. 권한을 준 뒤 다시 해 줘.`);

  const values = {
    channel_id: target.id,
    title: interaction.fields.getTextInputValue(FIELD_TITLE).trim().slice(0, ANNOUNCEMENT_TITLE_MAX_LENGTH) || null,
    body,
    days_mask: daysMask,
    post_hour: clock.hour,
    post_minute: clock.minute,
  };

  try {
    if (match[1] !== 'new') {
      const row = await reschedule(guildId, Number(match[1]), values);
      if (!row) return refuse('저장하지 못했어', GONE);
      await interaction.editReply(buildAnnouncementDetail(row, '고쳤어. 아래 카드가 그대로 올라가.'));
      return;
    }
    const supabase = getSupabaseClient();
    const countRows = async (): Promise<number> => {
      const { count, error } = await supabase.from('muel_announcements')
        .select('id', { count: 'exact', head: true }).eq('guild_id', guildId);
      if (error) throw error;
      return count ?? 0;
    };
    const refuseFull = () =>
      refuse('더 만들 수 없어', `반복 공지는 서버당 ${MAX_ANNOUNCEMENTS_PER_GUILD}개까지야. 안 쓰는 공지를 먼저 지워 줘.`);
    if (await countRows() >= MAX_ANNOUNCEMENTS_PER_GUILD) return await refuseFull();
    const { data, error } = await supabase.from('muel_announcements').insert({
      ...values,
      guild_id: guildId,
      timezone: DEFAULT_TIME_ZONE,
      mention_role_id: null,
      enabled: true,
      created_by_user_id: interaction.user.id,
    }).select(COLUMNS).single();
    if (error) throw error;
    // Two admins can pass the first count together, so count again and give way.
    if (await countRows() > MAX_ANNOUNCEMENTS_PER_GUILD) {
      const { error: undoError } = await supabase.from('muel_announcements').delete()
        .eq('guild_id', guildId).eq('id', (data as StoredAnnouncement).id);
      if (undoError) throw undoError;
      return await refuseFull();
    }
    await interaction.editReply(buildAnnouncementDetail(
      data as StoredAnnouncement,
      '만들었어. 아래 카드가 그대로 올라가. 알릴 역할이 있으면 골라 줘.',
    ));
  } catch (error) {
    console.warn('[announcement] save failed', { guildId, error: supabaseErrorText(error as Error) });
    await refuse('저장하지 못했어', errorText(error));
  }
};

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  InteractionContextType,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { getSupabaseClient } from './supabase.js';
import { commandCard, failCard, respondCard, type CommandCardPayload } from './commandReply.js';
import { QOTD_MAX_LENGTH } from './scheduledPosts/content.js';
import { postQotd, qotdRule, type QotdConfig } from './scheduledPosts/engine.js';
import { createScheduledPostDeps, isMissingRelationError } from './scheduledPosts/runtime.js';
import {
  DEFAULT_TIME_ZONE,
  dateKeyOf,
  describeInstant,
  describeTime,
  nextOccurrence,
  zonedParts,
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

/**
 * "오늘의 질문": one question card a day in a channel an admin picked, with a
 * discussion room (thread) under it. One command opens a private panel. Every
 * member can suggest a question there; members with Manage Server also get the
 * settings, and each of those controls checks the permission again. With no
 * approved questions left, a built-in deck is used. Muel never reads the replies.
 */

export const QOTD_COMMAND_NAME = '오늘의질문';
export const DEFAULT_QOTD_HOUR = 21;
export const MAX_PENDING_PER_USER = 3;
export const MAX_PENDING_PER_GUILD = 50;

const PREFIX = 'qotd:';
const HOME = 'qotd:home';
const OFF = 'qotd:off';
const ADD = 'qotd:add';
const SUGGEST = 'qotd:suggest';
const REVIEW = 'qotd:review';
const NOW = 'qotd:now';
const FORM_SETUP = 'qotd:form:setup';
const FORM_ADD = 'qotd:form:add';
const FORM_SUGGEST = 'qotd:form:suggest';
const FIELD_CHANNEL = 'channel';
const FIELD_TIME = 'time';
const FIELD_THREAD = 'thread';
const FIELD_QUESTION = 'question';

export type StoredQotdConfig = QotdConfig & { enabled: boolean };
type PendingQuestion = { id: number; question: string; suggested_by_user_id: string | null };
export type QotdPanelState = { config: StoredQotdConfig | null; approved: number; pending: number };
type SetupDefaults = { channelId: string | null; hour: number; minute: number; openThread: boolean };

export const isQotdControl = (customId: string): boolean => customId.startsWith(PREFIX);

export const buildQotdSlashCommand = () =>
  new SlashCommandBuilder()
    .setName(QOTD_COMMAND_NAME)
    .setDescription('매일 올라오는 질문 보기, 제안하기, 설정하기')
    .setContexts(InteractionContextType.Guild);

/** Trim, collapse whitespace; null when empty or too long. */
export const normalizeQuestion = (raw: string | null | undefined): string | null => {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > QOTD_MAX_LENGTH) return null;
  return text;
};

export const parseQotdReview = (customId: string): { action: 'approve' | 'reject'; id: number } | null => {
  const match = /^qotd:review:(approve|reject):(\d{1,18})$/.exec(customId);
  return match ? { action: match[1] as 'approve' | 'reject', id: Number(match[2]) } : null;
};

/** Current settings ride in the button id, so the form opens without a database read. */
export const encodeQotdSetupId = (value: SetupDefaults): string =>
  `qotd:setup:${value.channelId ?? '0'}:${value.hour}:${value.minute}:${value.openThread ? 1 : 0}`;

export const decodeQotdSetupId = (customId: string): SetupDefaults | null => {
  const match = /^qotd:setup:(\d{17,20}|0):(\d{1,2}):(\d{1,2}):([01])$/.exec(customId);
  if (!match || Number(match[2]) > 23 || Number(match[3]) > 59) return null;
  return {
    channelId: match[1] === '0' ? null : match[1]!,
    hour: Number(match[2]),
    minute: Number(match[3]),
    openThread: match[4] === '1',
  };
};

const button = (customId: string, label: string, style = ButtonStyle.Secondary) =>
  new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);

const buttons = (...items: ButtonBuilder[]) => new ActionRowBuilder<ButtonBuilder>().addComponents(...items);

const homeButton = () => button(HOME, '돌아가기');

const errorText = (error: unknown): string =>
  isMissingRelationError(error) ? TABLES_NOT_READY : `${supabaseErrorText(error as { message?: string })}. 잠깐 뒤 다시 해 줘.`;

export const buildQotdPanel = (
  state: QotdPanelState,
  options: { admin: boolean; notice?: string; now?: number },
): CommandCardPayload => {
  const { config } = state;
  const on = Boolean(config?.enabled);
  const next = config && on ? nextOccurrence(qotdRule(config), options.now ?? Date.now()) : null;
  const summary = config && on
    ? `매일 ${describeTime(config.post_hour, config.post_minute)}에 <#${config.channel_id}>에 질문이 올라와.`
    : '지금은 꺼져 있어.';
  const body = [options.notice, summary].filter(Boolean).join('\n\n');

  if (!options.admin) {
    return commandCard('오늘의 질문', `${body}\n질문을 제안하면 관리자가 보고 올려.`, {
      components: [buttons(button(SUGGEST, '질문 제안', ButtonStyle.Primary))],
    });
  }

  const setup = button(encodeQotdSetupId({
    channelId: config?.channel_id ?? null,
    hour: config?.post_hour ?? DEFAULT_QOTD_HOUR,
    minute: config?.post_minute ?? 0,
    openThread: config?.open_thread ?? true,
  }), on ? '설정' : '켜기', on ? ButtonStyle.Primary : ButtonStyle.Success);
  return commandCard('오늘의 질문', body, {
    fields: [
      ...(next ? [{ name: '다음 질문', value: describeInstant(next.atMs, config!.timezone || DEFAULT_TIME_ZONE), inline: true }] : []),
      ...(config && on ? [{ name: '대화방', value: config.open_thread ? '질문마다 열기' : '열지 않기', inline: true }] : []),
      { name: '준비된 질문', value: state.approved ? `${state.approved}개` : '없음 (기본 질문 사용)', inline: true },
    ],
    components: [buttons(
      setup,
      button(ADD, '질문 넣기'),
      button(REVIEW, state.pending ? `제안 ${state.pending}개` : '제안 없음').setDisabled(state.pending === 0),
      ...(on ? [button(NOW, '지금 올리기'), button(OFF, '끄기', ButtonStyle.Danger)] : []),
    )],
  });
};

export const buildReviewView = (question: PendingQuestion | null, pendingCount: number, notice?: string): CommandCardPayload => {
  if (!question) {
    return commandCard('검토할 제안이 없어', [notice, '멤버는 `/오늘의질문`에서 질문을 제안할 수 있어.'].filter(Boolean).join('\n\n'), {
      components: [buttons(homeButton())],
    });
  }
  // The mention names the suggester for the reviewing admin only; it never pings.
  return commandCard(`제안된 질문 · 남은 ${pendingCount}개`, question.question, {
    fields: [{ name: '제안한 사람', value: question.suggested_by_user_id ? `<@${question.suggested_by_user_id}>` : '알 수 없음' }],
    footer: notice,
    components: [buttons(
      button(`${REVIEW}:approve:${question.id}`, '승인', ButtonStyle.Success),
      button(`${REVIEW}:reject:${question.id}`, '거절', ButtonStyle.Danger),
      homeButton(),
    )],
  });
};

export const buildQotdSetupForm = (defaults: SetupDefaults): ModalBuilder => {
  const channel = new ChannelSelectMenuBuilder().setCustomId(FIELD_CHANNEL).setRequired(true)
    .addChannelTypes(...SCHEDULED_CHANNEL_TYPES);
  if (defaults.channelId) channel.setDefaultChannels(defaults.channelId);
  return new ModalBuilder().setCustomId(FORM_SETUP).setTitle('오늘의 질문 설정').addLabelComponents(
    new LabelBuilder().setLabel('올릴 채널').setChannelSelectMenuComponent(channel),
    new LabelBuilder().setLabel('매일 올릴 시각').setDescription('한국 시간').setTextInputComponent(
      new TextInputBuilder().setCustomId(FIELD_TIME).setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(12)
        .setPlaceholder('21:00').setValue(describeTime(defaults.hour, defaults.minute)),
    ),
    new LabelBuilder().setLabel('대화방').setDescription('질문 아래에 스레드를 열지').setStringSelectMenuComponent(
      new StringSelectMenuBuilder().setCustomId(FIELD_THREAD).setRequired(true).addOptions(
        { label: '질문마다 열기', value: 'on', default: defaults.openThread },
        { label: '열지 않기', value: 'off', default: !defaults.openThread },
      ),
    ),
  );
};

const buildQuestionForm = (customId: string, title: string): ModalBuilder =>
  new ModalBuilder().setCustomId(customId).setTitle(title).addLabelComponents(
    new LabelBuilder().setLabel('질문').setTextInputComponent(
      new TextInputBuilder().setCustomId(FIELD_QUESTION).setStyle(TextInputStyle.Paragraph)
        .setRequired(true).setMaxLength(QOTD_MAX_LENGTH).setPlaceholder('요즘 가장 자주 듣는 노래는?'),
    ),
  );

const countQuestions = async (guildId: string, status: 'pending' | 'approved', userId?: string): Promise<number> => {
  let query = getSupabaseClient().from('muel_qotd_questions').select('id', { count: 'exact', head: true })
    .eq('guild_id', guildId).eq('status', status);
  if (status === 'approved') query = query.is('used_at', null);
  if (userId) query = query.eq('suggested_by_user_id', userId);
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
};

const loadConfig = async (guildId: string): Promise<StoredQotdConfig | null> => {
  const { data, error } = await getSupabaseClient().from('muel_qotd_configs')
    .select('guild_id,channel_id,post_hour,post_minute,timezone,open_thread,enabled')
    .eq('guild_id', guildId).maybeSingle();
  if (error) throw error;
  return data as StoredQotdConfig | null;
};

const loadPanel = async (guildId: string, admin: boolean, notice?: string): Promise<CommandCardPayload> => {
  const [config, approved, pending] = await Promise.all([
    loadConfig(guildId),
    admin ? countQuestions(guildId, 'approved') : 0,
    admin ? countQuestions(guildId, 'pending') : 0,
  ]);
  return buildQotdPanel({ config, approved, pending }, { admin, notice });
};

const loadReview = async (guildId: string, notice?: string): Promise<CommandCardPayload> => {
  const [{ data, error }, pending] = await Promise.all([
    getSupabaseClient().from('muel_qotd_questions').select('id,question,suggested_by_user_id')
      .eq('guild_id', guildId).eq('status', 'pending').order('created_at', { ascending: true }).limit(1),
    countQuestions(guildId, 'pending'),
  ]);
  if (error) throw error;
  return buildReviewView(((data ?? [])[0] as PendingQuestion | undefined) ?? null, pending, notice);
};

export const handleQotdCommand = async (interaction: ChatInputCommandInteraction): Promise<void> => {
  const guildId = interaction.guildId;
  if (!guildId) return respondCard(interaction, failCard('오늘의 질문', NOT_IN_GUILD));
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    await respondCard(interaction, await loadPanel(guildId, hasManageGuild(interaction)));
  } catch (error) {
    console.warn('[qotd] panel failed', { guildId, error: supabaseErrorText(error as Error) });
    await respondCard(interaction, failCard('설정을 못 읽었어', errorText(error)));
  }
};

/**
 * The confirm button carries the id of the click that opened it. That id is the
 * ledger key, so pressing confirm twice cannot post two questions.
 */
const postNow = async (interaction: ButtonInteraction, guildId: string, nonce: string): Promise<string> => {
  const config = await loadConfig(guildId);
  if (!config) return '먼저 켜기를 눌러 채널을 정해 줘.';
  const dateKey = dateKeyOf(zonedParts(Date.now(), config.timezone || DEFAULT_TIME_ZONE));
  const result = await postQotd(createScheduledPostDeps(interaction.client, getSupabaseClient()), config, dateKey, `now-${nonce}`);
  if (result.outcome === 'posted') {
    return `<#${config.channel_id}>에 올렸어.${'result' in result && result.result?.threadError ? ' 대화방은 권한 문제로 못 열었어.' : ''}`;
  }
  if (result.outcome === 'skipped') return '방금 누른 질문은 이미 처리했어. 채널을 확인해 줘.';
  if (result.outcome === 'unknown') return '보냈는데 응답이 늦어. 채널을 먼저 확인해 줘. 다시 올리면 두 번 보일 수 있어.';
  return `못 올렸어${'error' in result && result.error ? `: ${result.error.slice(0, 150)}` : ''}. 채널 권한을 확인해 줘.`;
};

export const handleQotdButton = async (interaction: ButtonInteraction): Promise<void> => {
  const guildId = interaction.guildId;
  const id = interaction.customId;
  if (!guildId) return respondCard(interaction, failCard('오늘의 질문', NOT_IN_GUILD));
  const admin = hasManageGuild(interaction);
  if (!admin && id !== SUGGEST && id !== HOME) return respondCard(interaction, failCard('오늘의 질문', NEED_MANAGE_GUILD));

  try {
    if (id === SUGGEST) return void await interaction.showModal(buildQuestionForm(FORM_SUGGEST, '질문 제안'));
    if (id === ADD) return void await interaction.showModal(buildQuestionForm(FORM_ADD, '질문 넣기'));
    const setup = decodeQotdSetupId(id);
    if (setup) {
      const channelId = setup.channelId ?? asTargetChannel(interaction.channel)?.id ?? null;
      return void await interaction.showModal(buildQotdSetupForm({ ...setup, channelId }));
    }

    await interaction.deferUpdate();
    if (id === HOME) return void await interaction.editReply(await loadPanel(guildId, admin));
    if (id === REVIEW) return void await interaction.editReply(await loadReview(guildId));
    if (id === OFF) {
      const { error } = await getSupabaseClient().from('muel_qotd_configs')
        .update({ enabled: false, updated_at: new Date().toISOString() }).eq('guild_id', guildId);
      if (error) throw error;
      return void await interaction.editReply(await loadPanel(guildId, admin, '껐어. 넣어 둔 질문은 그대로 있어.'));
    }
    if (id === NOW) {
      return void await interaction.editReply(commandCard('지금 질문을 올릴까?', '다음 질문 하나가 설정한 채널에 바로 올라가.', {
        components: [buttons(button(`qotd:post:${interaction.id}`, '올리기', ButtonStyle.Primary), button(HOME, '그만두기'))],
      }));
    }
    const post = /^qotd:post:(\d{17,20})$/.exec(id);
    if (post) {
      const notice = await postNow(interaction, guildId, post[1]!);
      return void await interaction.editReply(await loadPanel(guildId, admin, notice));
    }
    const review = parseQotdReview(id);
    if (review) {
      // Guarded on guild and pending status, so an id from another server or an
      // already-reviewed question changes nothing.
      const { data, error } = await getSupabaseClient().from('muel_qotd_questions').update({
        status: review.action === 'approve' ? 'approved' : 'rejected',
        reviewed_by_user_id: interaction.user.id,
        reviewed_at: new Date().toISOString(),
      }).eq('id', review.id).eq('guild_id', guildId).eq('status', 'pending').select('id');
      if (error) throw error;
      const notice = !data?.length ? '이미 검토한 질문이야.' : review.action === 'approve' ? '승인했어.' : '거절했어.';
      return void await interaction.editReply(await loadReview(guildId, notice));
    }
    await interaction.editReply(failCard('만료된 버튼이야', '`/오늘의질문`을 다시 열어 줘.'));
  } catch (error) {
    console.warn('[qotd] control failed', { guildId, customId: id, error: supabaseErrorText(error as Error) });
    const card = failCard('처리하지 못했어', errorText(error));
    if (interaction.deferred || interaction.replied) await interaction.followUp({ ...card, flags: MessageFlags.Ephemeral });
    else await respondCard(interaction, card);
  }
};

const insertQuestion = async (guildId: string, userId: string, question: string, approved: boolean): Promise<number> => {
  const { data, error } = await getSupabaseClient().from('muel_qotd_questions').insert({
    guild_id: guildId,
    question,
    status: approved ? 'approved' : 'pending',
    suggested_by_user_id: userId,
    ...(approved ? { reviewed_by_user_id: userId, reviewed_at: new Date().toISOString() } : {}),
  }).select('id').single();
  if (error) throw error;
  return (data as { id: number }).id;
};

/** Why a suggestion does not fit, or null. `adding` counts one not yet saved. */
const suggestionLimit = async (guildId: string, userId: string, adding: 0 | 1): Promise<string | null> => {
  const [mine, all] = await Promise.all([
    countQuestions(guildId, 'pending', userId),
    countQuestions(guildId, 'pending'),
  ]);
  if (mine + adding > MAX_PENDING_PER_USER) {
    return `검토를 기다리는 제안이 이미 ${MAX_PENDING_PER_USER}개 있어. 관리자가 보고 나면 다시 내 줘.`;
  }
  return all + adding > MAX_PENDING_PER_GUILD ? '검토를 기다리는 제안이 많아. 조금 뒤에 다시 내 줘.' : null;
};

export const handleQotdForm = async (interaction: ModalSubmitInteraction): Promise<void> => {
  const guildId = interaction.guildId;
  if (!guildId) return respondCard(interaction, failCard('오늘의 질문', NOT_IN_GUILD));
  const admin = hasManageGuild(interaction);
  const id = interaction.customId;
  if (!admin && id !== FORM_SUGGEST) return respondCard(interaction, failCard('오늘의 질문', NEED_MANAGE_GUILD));
  if (!interaction.isFromMessage() || ![FORM_SETUP, FORM_ADD, FORM_SUGGEST].includes(id)) {
    return respondCard(interaction, failCard('만료된 창이야', '`/오늘의질문`을 다시 열어 줘.'));
  }
  await interaction.deferUpdate();
  const refuse = async (reason: string, typed?: string) => {
    await interaction.followUp({
      ...failCard('저장하지 못했어', typed ? `${reason}\n\n**적은 질문**\n${typed}` : reason),
      flags: MessageFlags.Ephemeral,
    });
  };

  if (id === FORM_SETUP) {
    try {
      const clock = parseClock(interaction.fields.getTextInputValue(FIELD_TIME));
      if (!clock) return await refuse(BAD_CLOCK);
      const target = pickedTargetChannel(interaction, FIELD_CHANNEL);
      if (!target) return await refuse('일반 텍스트 채널이나 공지 채널을 골라 줘.');
      const openThread = interaction.fields.getStringSelectValues(FIELD_THREAD)[0] !== 'off';
      const perms = missingBotPermissions(target, interaction.client.user.id, openThread);
      if (perms.blocking.length) {
        return await refuse(`<#${target.id}>에 내 권한이 부족해: ${perms.blocking.join(', ')}. 권한을 준 뒤 다시 해 줘.`);
      }
      const { error } = await getSupabaseClient().from('muel_qotd_configs').upsert({
        guild_id: guildId,
        channel_id: target.id,
        post_hour: clock.hour,
        post_minute: clock.minute,
        timezone: DEFAULT_TIME_ZONE,
        open_thread: openThread,
        enabled: true,
        set_by_user_id: interaction.user.id,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'guild_id' });
      if (error) throw error;
      const notice = perms.warnings.length
        ? `저장했어. ${perms.warnings.join(', ')} 권한이 없어서 일부가 안 될 수 있어.`
        : '저장했어.';
      await interaction.editReply(await loadPanel(guildId, admin, notice));
    } catch (error) {
      console.warn('[qotd] setup failed', { guildId, error: supabaseErrorText(error as Error) });
      await refuse(errorText(error));
    }
    return;
  }

  const typed = interaction.fields.getTextInputValue(FIELD_QUESTION);
  const question = normalizeQuestion(typed);
  if (!question) return refuse(`질문은 1~${QOTD_MAX_LENGTH}자로 적어 줘.`);
  try {
    if (id === FORM_SUGGEST) {
      const full = await suggestionLimit(guildId, interaction.user.id, 1);
      if (full) return await refuse(full, question);
    }
    const questionId = await insertQuestion(guildId, interaction.user.id, question, id === FORM_ADD);
    if (id === FORM_SUGGEST) {
      // Two forms can pass the first check together, so check again and give way.
      const over = await suggestionLimit(guildId, interaction.user.id, 0);
      if (over) {
        const { error } = await getSupabaseClient().from('muel_qotd_questions').delete()
          .eq('guild_id', guildId).eq('id', questionId).eq('status', 'pending');
        if (error) throw error;
        return await refuse(over, question);
      }
    }
    await interaction.editReply(await loadPanel(guildId, admin, id === FORM_ADD
      ? `넣었어: ${question}`
      : `제안 고마워. 관리자가 승인하면 올라가.\n> ${question}`));
  } catch (error) {
    console.warn('[qotd] question save failed', { guildId, error: supabaseErrorText(error as Error) });
    await refuse(errorText(error), question);
  }
};

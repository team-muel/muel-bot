import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseClient } from './supabase.js';
import { MUEL_BRAND_COLOR } from './uiColors.js';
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
 * "오늘의 질문": one question card a day in a channel an admin picked, with a
 * discussion room (thread) under it. Members may suggest questions with
 * /질문제안; an admin approves them in /오늘의질문 검토. With no approved
 * questions left, a built-in deck is used. Muel never reads the replies.
 */

export const QOTD_COMMAND_NAME = '오늘의질문';
export const QOTD_SUGGEST_COMMAND_NAME = '질문제안';

const SUB_SETUP = '설정';
const SUB_OFF = '끄기';
const SUB_ADD = '추가';
const SUB_REVIEW = '검토';
const SUB_NOW = '지금';
const OPT_CHANNEL = '채널';
const OPT_HOUR = '시';
const OPT_MINUTE = '분';
const OPT_THREAD = '대화방';
const OPT_QUESTION = '질문';

export const DEFAULT_QOTD_HOUR = 21;
export const MAX_PENDING_PER_USER = 3;
export const MAX_PENDING_PER_GUILD = 50;

const BTN_PREFIX = 'qotd:review:';
const EPHEMERAL = MessageFlags.Ephemeral;

export const isQotdButton = (customId: string): boolean => customId.startsWith(BTN_PREFIX);

export const buildQotdSlashCommand = () =>
  new SlashCommandBuilder()
    .setName(QOTD_COMMAND_NAME)
    .setDescription('매일 정해진 시각에 질문 카드를 올려 대화를 열어요')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) => sub
      .setName(SUB_SETUP)
      .setDescription('질문을 올릴 채널과 시각을 정하고 켜요')
      .addChannelOption((o) => o.setName(OPT_CHANNEL).setDescription('올릴 채널 (비우면 지금 채널)').addChannelTypes(...SCHEDULED_CHANNEL_TYPES))
      .addIntegerOption((o) => o.setName(OPT_HOUR).setDescription(`몇 시에 올릴지, 한국 시간 0~23 (기본 ${DEFAULT_QOTD_HOUR})`).setMinValue(0).setMaxValue(23))
      .addIntegerOption((o) => o.setName(OPT_MINUTE).setDescription('몇 분에 올릴지 0~59 (기본 0)').setMinValue(0).setMaxValue(59))
      .addBooleanOption((o) => o.setName(OPT_THREAD).setDescription('질문마다 대화방을 열지 (기본 켬)')))
    .addSubcommand((sub) => sub.setName(SUB_OFF).setDescription('오늘의 질문을 꺼요'))
    .addSubcommand((sub) => sub
      .setName(SUB_ADD)
      .setDescription('질문을 바로 승인된 상태로 넣어요')
      .addStringOption((o) => o.setName(OPT_QUESTION).setDescription('질문 내용').setRequired(true).setMaxLength(QOTD_MAX_LENGTH)))
    .addSubcommand((sub) => sub.setName(SUB_REVIEW).setDescription('멤버가 제안한 질문을 승인하거나 거절해요'))
    .addSubcommand((sub) => sub.setName(SUB_NOW).setDescription('다음 질문 하나를 지금 바로 올려요'));

export const buildQotdSuggestSlashCommand = () =>
  new SlashCommandBuilder()
    .setName(QOTD_SUGGEST_COMMAND_NAME)
    .setDescription('오늘의 질문에 쓸 질문을 제안해요. 관리자가 승인하면 올라가요')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) => o.setName(OPT_QUESTION).setDescription('질문 내용').setRequired(true).setMaxLength(QOTD_MAX_LENGTH));

/** Trim, collapse whitespace; null when empty or too long. */
export const normalizeQuestion = (raw: string | null | undefined): string | null => {
  const text = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!text || text.length > QOTD_MAX_LENGTH) return null;
  return text;
};

const reply = async (interaction: ChatInputCommandInteraction, content: string) => {
  if (interaction.deferred || interaction.replied) await interaction.editReply({ content });
  else await interaction.reply({ content, flags: EPHEMERAL });
};

const failText = (error: unknown, action: string): string =>
  isMissingRelationError(error) ? TABLES_NOT_READY : `${action}: ${supabaseErrorText(error as { message?: string })}. 잠깐 뒤 다시.`;

const loadConfig = async (supabase: SupabaseClient, guildId: string) =>
  supabase
    .from('muel_qotd_configs')
    .select('guild_id,channel_id,post_hour,post_minute,timezone,open_thread,enabled')
    .eq('guild_id', guildId)
    .maybeSingle();

const queueCounts = async (supabase: SupabaseClient, guildId: string) => {
  const [pending, approved] = await Promise.all([
    supabase.from('muel_qotd_questions').select('id', { count: 'exact', head: true })
      .eq('guild_id', guildId).eq('status', 'pending'),
    supabase.from('muel_qotd_questions').select('id', { count: 'exact', head: true })
      .eq('guild_id', guildId).eq('status', 'approved').is('used_at', null),
  ]);
  return { pending: pending.count ?? 0, approved: approved.count ?? 0, error: pending.error ?? approved.error };
};

const handleSetup = async (interaction: ChatInputCommandInteraction, guildId: string) => {
  const target = resolveTargetChannel(interaction, OPT_CHANNEL);
  if ('error' in target) return reply(interaction, target.error);
  const openThread = interaction.options.getBoolean(OPT_THREAD, false) ?? true;
  const perms = missingBotPermissions(target, interaction.client.user.id, openThread);
  if (perms.blocking.length) {
    return reply(interaction, `<#${target.id}>에 내 권한이 부족해: ${perms.blocking.join(', ')}. 권한을 준 뒤 다시 설정해 줘.`);
  }
  const hour = interaction.options.getInteger(OPT_HOUR, false) ?? DEFAULT_QOTD_HOUR;
  const minute = interaction.options.getInteger(OPT_MINUTE, false) ?? 0;

  const supabase = getSupabaseClient();
  const { error } = await supabase.from('muel_qotd_configs').upsert({
    guild_id: guildId,
    channel_id: target.id,
    post_hour: hour,
    post_minute: minute,
    timezone: DEFAULT_TIME_ZONE,
    open_thread: openThread,
    enabled: true,
    set_by_user_id: interaction.user.id,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'guild_id' });
  if (error) return reply(interaction, failText(error, '못 켰어'));

  const next = nextOccurrence(qotdRule({ post_hour: hour, post_minute: minute, timezone: DEFAULT_TIME_ZONE }), Date.now());
  const counts = await queueCounts(supabase, guildId);
  const lines = [
    `좋아, 매일 ${describeTime(hour, minute)}에 <#${target.id}>에 오늘의 질문을 올릴게.${openThread ? ' 질문마다 대화방도 열어.' : ''}`,
    next ? `첫 질문: ${describeInstant(next.atMs, DEFAULT_TIME_ZONE)}` : null,
    counts.approved > 0
      ? `준비된 질문 ${counts.approved}개를 먼저 쓰고, 다 쓰면 기본 질문으로 이어 가.`
      : '아직 넣은 질문이 없어서 기본 질문으로 시작해. `/오늘의질문 추가`로 넣거나 멤버가 `/질문제안`으로 낼 수 있어.',
    perms.warnings.length ? `참고: ${perms.warnings.join(', ')} 권한이 없어서 일부가 안 될 수 있어.` : null,
    '끄려면 `/오늘의질문 끄기`.',
  ];
  return reply(interaction, lines.filter(Boolean).join('\n'));
};

const handleOff = async (interaction: ChatInputCommandInteraction, guildId: string) => {
  const { data, error } = await getSupabaseClient()
    .from('muel_qotd_configs')
    .update({ enabled: false, updated_at: new Date().toISOString() })
    .eq('guild_id', guildId)
    .select('guild_id');
  if (error) return reply(interaction, failText(error, '못 껐어'));
  if (!data || data.length === 0) return reply(interaction, '켜 둔 오늘의 질문이 없어.');
  return reply(interaction, '알겠어, 오늘의 질문을 껐어. 넣어 둔 질문은 그대로 남아 있어.');
};

const handleAdd = async (interaction: ChatInputCommandInteraction, guildId: string) => {
  const question = normalizeQuestion(interaction.options.getString(OPT_QUESTION, true));
  if (!question) return reply(interaction, `질문은 1~${QOTD_MAX_LENGTH}자로 적어 줘.`);
  const supabase = getSupabaseClient();
  const { error } = await supabase.from('muel_qotd_questions').insert({
    guild_id: guildId,
    question,
    status: 'approved',
    suggested_by_user_id: interaction.user.id,
    reviewed_by_user_id: interaction.user.id,
    reviewed_at: new Date().toISOString(),
  });
  if (error) return reply(interaction, failText(error, '못 넣었어'));
  const counts = await queueCounts(supabase, guildId);
  return reply(interaction, `넣었어. 지금 준비된 질문은 ${counts.approved}개야.`);
};

type PendingQuestion = { id: number; question: string; suggested_by_user_id: string | null; created_at: string };

export const buildReviewView = (question: PendingQuestion | null, pendingCount: number) => {
  if (!question) {
    return {
      content: '검토할 질문이 없어. 멤버는 `/질문제안`으로 질문을 낼 수 있어.',
      embeds: [],
      components: [],
    };
  }
  const embed = new EmbedBuilder()
    .setColor(MUEL_BRAND_COLOR)
    .setTitle(`제안된 질문 · 남은 ${pendingCount}개`)
    .setDescription(question.question)
    .addFields({ name: '제안한 사람', value: question.suggested_by_user_id ? `<@${question.suggested_by_user_id}>` : '알 수 없음' });
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`${BTN_PREFIX}approve:${question.id}`).setLabel('승인').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`${BTN_PREFIX}reject:${question.id}`).setLabel('거절').setStyle(ButtonStyle.Danger),
  );
  return { content: '', embeds: [embed], components: [row] };
};

const loadReviewView = async (supabase: SupabaseClient, guildId: string) => {
  const [{ data, error }, counts] = await Promise.all([
    supabase.from('muel_qotd_questions')
      .select('id,question,suggested_by_user_id,created_at')
      .eq('guild_id', guildId)
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(1),
    queueCounts(supabase, guildId),
  ]);
  if (error || counts.error) return { error: error ?? counts.error };
  const question = ((data ?? [])[0] as PendingQuestion | undefined) ?? null;
  return { view: buildReviewView(question, counts.pending) };
};

const handleReview = async (interaction: ChatInputCommandInteraction, guildId: string) => {
  const loaded = await loadReviewView(getSupabaseClient(), guildId);
  if ('error' in loaded && loaded.error) return reply(interaction, failText(loaded.error, '목록을 못 불러왔어'));
  if (!('view' in loaded) || !loaded.view) return;
  // The mention field names the suggester for the reviewing admin only; it never pings.
  await interaction.editReply({ ...loaded.view, allowedMentions: { parse: [] } });
};

const handleNow = async (interaction: ChatInputCommandInteraction, guildId: string) => {
  const supabase = getSupabaseClient();
  const { data, error } = await loadConfig(supabase, guildId);
  if (error) return reply(interaction, failText(error, '설정을 못 읽었어'));
  const config = data as (QotdConfig & { enabled: boolean }) | null;
  if (!config) return reply(interaction, '먼저 `/오늘의질문 설정`으로 채널을 정해 줘.');
  const dateKey = dateKeyOf(zonedParts(Date.now(), config.timezone || DEFAULT_TIME_ZONE));
  const deps = createScheduledPostDeps(interaction.client, supabase);
  const result = await postQotd(deps, config, dateKey, `now-${interaction.id}`);
  if (result.outcome === 'posted') {
    return reply(interaction, `<#${config.channel_id}>에 올렸어.${'result' in result && result.result?.threadError ? ' 대화방은 권한 문제로 못 열었어.' : ''}`);
  }
  if (result.outcome === 'unknown') return reply(interaction, '보내는 중인데 응답이 늦어. 채널을 확인해 줘. 다시 누르면 두 번 올라갈 수 있어.');
  return reply(interaction, `못 올렸어${'error' in result && result.error ? `: ${result.error.slice(0, 150)}` : ''}. 채널 권한을 확인해 줘.`);
};

export const handleQotdCommand = async (interaction: ChatInputCommandInteraction): Promise<void> => {
  await interaction.deferReply({ flags: EPHEMERAL });
  const guildId = interaction.guildId;
  if (!guildId) return void await reply(interaction, NOT_IN_GUILD);
  if (!hasManageGuild(interaction)) return void await reply(interaction, NEED_MANAGE_GUILD);
  try {
    switch (interaction.options.getSubcommand(true)) {
      case SUB_SETUP: await handleSetup(interaction, guildId); return;
      case SUB_OFF: await handleOff(interaction, guildId); return;
      case SUB_ADD: await handleAdd(interaction, guildId); return;
      case SUB_REVIEW: await handleReview(interaction, guildId); return;
      case SUB_NOW: await handleNow(interaction, guildId); return;
      default: await reply(interaction, '모르는 동작이야. `/도움말`을 봐 줘.');
    }
  } catch (error) {
    console.warn('[qotd] command failed', { guildId, error: error instanceof Error ? error.message : String(error) });
    await reply(interaction, failText(error, '처리하지 못했어'));
  }
};

export const handleQotdSuggestCommand = async (interaction: ChatInputCommandInteraction): Promise<void> => {
  await interaction.deferReply({ flags: EPHEMERAL });
  const guildId = interaction.guildId;
  if (!guildId) return void await reply(interaction, NOT_IN_GUILD);
  const question = normalizeQuestion(interaction.options.getString(OPT_QUESTION, true));
  if (!question) return void await reply(interaction, `질문은 1~${QOTD_MAX_LENGTH}자로 적어 줘.`);

  const supabase = getSupabaseClient();
  const [mine, all] = await Promise.all([
    supabase.from('muel_qotd_questions').select('id', { count: 'exact', head: true })
      .eq('guild_id', guildId).eq('status', 'pending').eq('suggested_by_user_id', interaction.user.id),
    supabase.from('muel_qotd_questions').select('id', { count: 'exact', head: true })
      .eq('guild_id', guildId).eq('status', 'pending'),
  ]);
  const countError = mine.error ?? all.error;
  if (countError) return void await reply(interaction, failText(countError, '제안을 못 받았어'));
  if ((mine.count ?? 0) >= MAX_PENDING_PER_USER) {
    return void await reply(interaction, `검토를 기다리는 제안이 이미 ${MAX_PENDING_PER_USER}개 있어. 관리자가 보고 나면 다시 내 줘.`);
  }
  if ((all.count ?? 0) >= MAX_PENDING_PER_GUILD) {
    return void await reply(interaction, '검토 대기 중인 제안이 많아서 지금은 더 못 받아. 조금 뒤에 다시 내 줘.');
  }
  const { error } = await supabase.from('muel_qotd_questions').insert({
    guild_id: guildId,
    question,
    status: 'pending',
    suggested_by_user_id: interaction.user.id,
  });
  if (error) return void await reply(interaction, failText(error, '제안을 못 받았어'));
  await reply(interaction, '제안 고마워. 관리자가 승인하면 오늘의 질문으로 올라가.');
};

export const parseQotdButton = (customId: string): { action: 'approve' | 'reject'; id: number } | null => {
  const match = /^qotd:review:(approve|reject):(\d{1,18})$/.exec(customId);
  if (!match) return null;
  return { action: match[1] as 'approve' | 'reject', id: Number(match[2]) };
};

export const handleQotdButton = async (interaction: ButtonInteraction): Promise<void> => {
  const parsed = parseQotdButton(interaction.customId);
  const guildId = interaction.guildId;
  if (!parsed || !guildId) {
    await interaction.reply({ content: '만료된 버튼이야. `/오늘의질문 검토`를 다시 열어 줘.', flags: EPHEMERAL });
    return;
  }
  if (!hasManageGuild(interaction)) {
    await interaction.reply({ content: NEED_MANAGE_GUILD, flags: EPHEMERAL });
    return;
  }
  const supabase = getSupabaseClient();
  // Guarded on guild and pending status, so an id from another server or an
  // already-reviewed question changes nothing.
  const { error } = await supabase
    .from('muel_qotd_questions')
    .update({
      status: parsed.action === 'approve' ? 'approved' : 'rejected',
      reviewed_by_user_id: interaction.user.id,
      reviewed_at: new Date().toISOString(),
    })
    .eq('id', parsed.id)
    .eq('guild_id', guildId)
    .eq('status', 'pending');
  if (error) {
    await interaction.reply({ content: failText(error, '저장하지 못했어'), flags: EPHEMERAL });
    return;
  }
  const loaded = await loadReviewView(supabase, guildId);
  if (!('view' in loaded) || !loaded.view) {
    await interaction.update({ content: '저장했어. 다음 질문은 못 불러왔어.', embeds: [], components: [] });
    return;
  }
  const done = parsed.action === 'approve' ? '승인했어.' : '거절했어.';
  await interaction.update({
    ...loaded.view,
    content: loaded.view.content ? `${done} ${loaded.view.content}` : done,
    allowedMentions: { parse: [] },
  });
};

import { ChannelType, type ChatInputCommandInteraction, MessageFlags } from 'discord.js';
import {
  createYouTubeSubscription,
  deleteYouTubeSubscription,
  listYouTubeSubscriptions,
  type YouTubeSubscriptionKind,
} from './youtubeSubscriptionStore.js';
import {
  formatDiscordTarget,
  formatSubscriptionLine,
  formatYouTubeTarget,
  toKindLabel,
} from './subscribePresentation.js';
import { renderDiscordMessage } from './rendering/discordRenderer.js';
import type { RenderTone } from './rendering/types.js';
import { mapWithConcurrency } from './utils/concurrency.js';

export const SUBSCRIBE_COMMAND_NAME = '\uad6c\ub3c5';
export const OPTION_ACTION = '\ub3d9\uc791';
export const OPTION_KIND = '\uc885\ub958';
export const OPTION_LINK = '\ub9c1\ud06c';
const CHANNEL_FETCH_CONCURRENCY = 4;
export const SUBSCRIBE_ACTION_LIST = 'list';
export const SUBSCRIBE_ACTION_ADD = 'add';
export const SUBSCRIBE_ACTION_REMOVE = 'remove';

const getErrorMessage = (error: unknown): string =>
  error instanceof Error && error.message.startsWith('유효한 YouTube 채널 URL')
    ? '채널 주소를 확인해 줘. 예시 · https://www.youtube.com/@YouTube'
    : '결과를 확인하지 못했어. `/구독`에서 확인한 뒤 다시 해 줘.';

const buildSimpleEmbed = (title: string, description: string, tone: RenderTone = 'muel') =>
  renderDiscordMessage([{
    type: 'info-card',
    tone,
    title,
    body: description,
  }]) as any;

export const acknowledgeSubscribeCommand = async (
  interaction: ChatInputCommandInteraction,
): Promise<void> => {
  if (interaction.deferred || interaction.replied) return;
  await interaction.deferReply(interaction.inGuild()
    ? { flags: [MessageFlags.Ephemeral] }
    : {});
};

const sendSubscribeReply = async (
  interaction: ChatInputCommandInteraction,
  payload: ReturnType<typeof buildSimpleEmbed>,
): Promise<void> => {
  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(payload);
    return;
  }
  await interaction.reply(interaction.inGuild()
    ? { ...payload, flags: [MessageFlags.Ephemeral] }
    : payload);
};

const resolveRowChannelMeta = async (
  interaction: ChatInputCommandInteraction,
  row: Parameters<typeof formatSubscriptionLine>[0],
): Promise<string> => {
  if (!row.channel_id) return formatSubscriptionLine(row, null);
  if (!interaction.guild) {
    const channel = interaction.channel;
    if (channel?.id !== row.channel_id) return formatSubscriptionLine(row, null);
    return formatSubscriptionLine(row, {
      id: channel.id,
      name: getChannelName(channel),
      type: channel.type,
    });
  }
  try {
    const channel = await interaction.guild.channels.fetch(row.channel_id);
    if (!channel) return formatSubscriptionLine(row, null);
    return formatSubscriptionLine(row, { id: channel.id, name: channel.name, type: channel.type });
  } catch {
    return formatSubscriptionLine(row, null);
  }
};

const isValidSubscribeChannelType = (t: number): boolean =>
  t === ChannelType.GuildText ||
  t === ChannelType.GuildAnnouncement ||
  t === ChannelType.PublicThread ||
  t === ChannelType.PrivateThread ||
  t === ChannelType.AnnouncementThread ||
  t === ChannelType.DM;

const getChannelName = (channel: unknown): string | null => {
  if (!channel || typeof channel !== 'object' || !('name' in channel)) return null;
  const name = (channel as { name?: unknown }).name;
  return typeof name === 'string' ? name : null;
};

const getKindOption = (interaction: ChatInputCommandInteraction): YouTubeSubscriptionKind | null => {
  const raw = interaction.options.getString(OPTION_KIND)?.trim();
  if (raw === 'posts' || raw === 'videos') {
    return raw;
  }
  return null;
};

const getChannelInput = (interaction: ChatInputCommandInteraction): string => {
  return (interaction.options.getString(OPTION_LINK) || '').trim();
};

export const handleSubscribeYouTubeCommand = async (
  interaction: ChatInputCommandInteraction,
  kind: YouTubeSubscriptionKind,
): Promise<void> => {
  await acknowledgeSubscribeCommand(interaction);

  const channelInput = getChannelInput(interaction);
  const targetChannel = interaction.channel;

  if (!channelInput) {
    await sendSubscribeReply(interaction, buildSimpleEmbed('입력을 확인해 줘', '유튜브 채널 링크나 UC 채널 ID를 넣어 줘.', 'warning'));
    return;
  }

  if (!targetChannel || !isValidSubscribeChannelType(targetChannel.type)) {
    await sendSubscribeReply(interaction, buildSimpleEmbed('여기선 쓸 수 없어', 'Muel DM 또는 서버의 텍스트, 공지, 스레드 채널에서만 쓸 수 있어.', 'warning'));
    return;
  }

  try {
    const result = await createYouTubeSubscription({
      userId: interaction.user.id,
      guildId: interaction.guildId ?? null,
      discordChannelId: targetChannel.id,
      channelInput,
      kind,
    });
    await interaction.editReply(buildSimpleEmbed(
      result.created ? '구독을 추가했어' : '이미 구독 중이야',
      `[${toKindLabel(kind)}] ${formatYouTubeTarget(result.row)} → ${formatDiscordTarget({ id: targetChannel.id, name: getChannelName(targetChannel), type: targetChannel.type })}`,
      result.created ? 'success' : 'muel',
    ));
  } catch (error) {
    await interaction.editReply(buildSimpleEmbed('구독을 추가하지 못했어', getErrorMessage(error), 'warning'));
  }
};

export const handleSubscriptionListCommand = async (
  interaction: ChatInputCommandInteraction,
): Promise<void> => {
  await acknowledgeSubscribeCommand(interaction);

  try {
    const rows = await listYouTubeSubscriptions({
      guildId: interaction.guildId ?? null,
      userId: interaction.guildId ? undefined : interaction.user.id,
    });
    if (rows.length === 0) {
      await interaction.editReply(buildSimpleEmbed('구독 목록', '아직 받아보는 소식이 없어. `/구독 동작:추가`에서 종류를 고르고 채널 링크를 넣어 줘.', 'muel'));
      return;
    }

    const previewRows = rows.slice(0, 20);
    const lines = await mapWithConcurrency(
      previewRows,
      CHANNEL_FETCH_CONCURRENCY,
      (row) => resolveRowChannelMeta(interaction, row),
    );
    const suffix = rows.length > 20 ? `\n...(${rows.length - 20}개 더 있음)` : '';

    await interaction.editReply(buildSimpleEmbed('구독 목록', [...lines, suffix].filter(Boolean).join('\n'), 'muel'));
  } catch (error) {
    await interaction.editReply(buildSimpleEmbed('목록을 못 읽었어', getErrorMessage(error), 'warning'));
  }
};

export const handleUnsubscribeCommand = async (
  interaction: ChatInputCommandInteraction,
  forcedKind?: YouTubeSubscriptionKind,
): Promise<void> => {
  await acknowledgeSubscribeCommand(interaction);

  const kind = forcedKind ?? getKindOption(interaction);
  const channelInput = getChannelInput(interaction);
  const targetChannel = interaction.channel;

  if (!kind) {
    await sendSubscribeReply(interaction, buildSimpleEmbed('입력을 확인해 줘', '종류에서 영상이나 게시글을 골라 줘.', 'warning'));
    return;
  }

  if (!channelInput) {
    await sendSubscribeReply(interaction, buildSimpleEmbed('입력을 확인해 줘', '삭제할 유튜브 채널 링크를 넣어 줘.', 'warning'));
    return;
  }

  if (!targetChannel || !isValidSubscribeChannelType(targetChannel.type)) {
    await sendSubscribeReply(interaction, buildSimpleEmbed('여기선 쓸 수 없어', 'Muel DM 또는 서버의 텍스트, 공지, 스레드 채널에서만 쓸 수 있어.', 'warning'));
    return;
  }

  try {
    const result = await deleteYouTubeSubscription({
      userId: interaction.user.id,
      guildId: interaction.guildId ?? null,
      discordChannelId: targetChannel.id,
      channelInput,
      kind,
    });

    await interaction.editReply(buildSimpleEmbed(
      result.deleted ? '구독을 삭제했어' : '구독을 찾지 못했어',
      result.deleted
        ? `[${toKindLabel(kind)}] ${formatYouTubeTarget(result.channelId)} → ${formatDiscordTarget({ id: targetChannel.id, name: getChannelName(targetChannel), type: targetChannel.type })}`
        : `삭제할 항목이 없어: [${toKindLabel(kind)}] ${formatYouTubeTarget(result.channelId)} → ${formatDiscordTarget({ id: targetChannel.id, name: getChannelName(targetChannel), type: targetChannel.type })}`,
      result.deleted ? 'success' : 'warning',
    ));
  } catch (error) {
    await interaction.editReply(buildSimpleEmbed('구독을 삭제하지 못했어', getErrorMessage(error), 'warning'));
  }
};

export const handleGroupedSubscribeCommand = async (
  interaction: ChatInputCommandInteraction,
): Promise<void> => {
  await acknowledgeSubscribeCommand(interaction);
  const subcommand = interaction.options.getSubcommand(false);

  if (subcommand === 'list') {
    await handleSubscriptionListCommand(interaction);
    return;
  }

  if (subcommand === 'add') {
    const kind = getKindOption(interaction);
    if (!kind) {
      await sendSubscribeReply(interaction, buildSimpleEmbed('입력을 확인해 줘', '종류에서 영상이나 게시글을 골라 줘.', 'warning'));
      return;
    }
    await handleSubscribeYouTubeCommand(interaction, kind);
    return;
  }

  if (subcommand === 'remove') {
    await handleUnsubscribeCommand(interaction);
    return;
  }

  await handleSubscriptionListCommand(interaction);
};

export const handleFlatSubscribeCommand = async (
  interaction: ChatInputCommandInteraction,
): Promise<void> => {
  await acknowledgeSubscribeCommand(interaction);
  const action = interaction.options.getString(OPTION_ACTION)?.trim();

  // Without an action the command only shows. Inputs without an action are
  // ambiguous (add or remove), so ask instead of guessing.
  if (action === SUBSCRIBE_ACTION_LIST || (!action && !getKindOption(interaction) && !getChannelInput(interaction))) {
    await handleSubscriptionListCommand(interaction);
    return;
  }
  if (!action) {
    await sendSubscribeReply(interaction, buildSimpleEmbed('입력을 확인해 줘', '동작에서 추가나 삭제를 골라 줘.', 'warning'));
    return;
  }

  const kind = getKindOption(interaction);
  if (!kind) {
    await sendSubscribeReply(interaction, buildSimpleEmbed('입력을 확인해 줘', '종류에서 영상이나 게시글을 골라 줘.', 'warning'));
    return;
  }

  if (action === SUBSCRIBE_ACTION_ADD) {
    await handleSubscribeYouTubeCommand(interaction, kind);
    return;
  }

  if (action === SUBSCRIBE_ACTION_REMOVE) {
    await handleUnsubscribeCommand(interaction, kind);
    return;
  }

  await sendSubscribeReply(interaction, buildSimpleEmbed('입력을 확인해 줘', '동작에서 추가나 삭제를 골라 줘.', 'warning'));
};

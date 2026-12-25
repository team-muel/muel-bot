import {
  ChatInputCommandInteraction,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type GuildMember,
} from 'discord.js';
import { getSupabaseClient } from './supabase.js';
import { commandCard, doneCard, failCard, respondCard } from './commandReply.js';
import { NEED_MANAGE_GUILD, NOT_IN_GUILD, hasManageGuild, supabaseErrorText } from './scheduledPosts/commandSupport.js';
import { getArchiveOnboardingNotice } from './archivist/index.js';

export const WELCOME_COMMAND_NAME = '환영';
const ACTION = '동작';
const ACTION_SHOW = '보기';
const ACTION_SET = '설정';
const ACTION_CANCEL = '취소';

export const buildWelcomeSlashCommand = () =>
  new SlashCommandBuilder()
    .setName(WELCOME_COMMAND_NAME)
    .setDescription('새 멤버 환영 인사 관리')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption((opt) =>
      opt
        .setName(ACTION)
        .setDescription('비우면 보기')
        .addChoices(
          { name: '보기', value: ACTION_SHOW },
          { name: '이 채널에 켜기', value: ACTION_SET },
          { name: '끄기', value: ACTION_CANCEL },
        ),
    );

export const handleWelcomeCommand = async (
  interaction: ChatInputCommandInteraction,
): Promise<void> => {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const guildId = interaction.guildId;
  if (!guildId) return respondCard(interaction, failCard('환영 인사', NOT_IN_GUILD));
  if (!hasManageGuild(interaction)) return respondCard(interaction, failCard('환영 인사', NEED_MANAGE_GUILD));

  const action = interaction.options.getString(ACTION, false) ?? ACTION_SHOW;
  const table = getSupabaseClient().from('muel_welcome_configs');

  if (action === ACTION_CANCEL) {
    const { error } = await table
      .update({ enabled: false, updated_at: new Date().toISOString() })
      .eq('guild_id', guildId);
    return respondCard(interaction, error
      ? failCard('환영 인사를 끄지 못했어', `${supabaseErrorText(error)}. 잠깐 뒤 다시 해 줘.`)
      : doneCard('환영 인사를 껐어', '이제 새 멤버가 와도 인사를 올리지 않아.'));
  }

  if (action === ACTION_SET) {
    const { error } = await table.upsert(
      {
        guild_id: guildId,
        channel_id: interaction.channelId,
        enabled: true,
        set_by_user_id: interaction.user.id,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'guild_id' },
    );
    return respondCard(interaction, error
      ? failCard('환영 인사를 켜지 못했어', `${supabaseErrorText(error)}. 잠깐 뒤 다시 해 줘.`)
      : doneCard('환영 인사를 켰어', `새 멤버가 오면 <#${interaction.channelId}>에서 맞이할게.`));
  }

  const { data, error } = await table.select('channel_id, enabled').eq('guild_id', guildId).maybeSingle();
  if (error) return respondCard(interaction, failCard('설정을 못 읽었어', `${supabaseErrorText(error)}. 잠깐 뒤 다시 해 줘.`));
  return respondCard(interaction, data?.enabled && data.channel_id
    ? commandCard('환영 인사', `켜져 있어. 새 멤버가 오면 <#${data.channel_id}>에서 맞이해.\n\n바꾸려면 원하는 채널에서 \`/환영 동작:이 채널에 켜기\`, 멈추려면 \`/환영 동작:끄기\`.`)
    : commandCard('환영 인사', '꺼져 있어. 인사를 올릴 채널에서 `/환영 동작:이 채널에 켜기`를 써 줘.'));
};

// GuildMemberAdd 에서 호출. 서버에 환영 채널이 켜져 있으면 그 채널에 환영 메시지.
export const postWelcomeIfConfigured = async (member: GuildMember): Promise<void> => {
  if (member.user.bot) return;
  try {
    const supabase = getSupabaseClient();
    const { data, error } = await supabase
      .from('muel_welcome_configs')
      .select('channel_id, enabled')
      .eq('guild_id', member.guild.id)
      .maybeSingle();
    if (error || !data || !data.enabled || !data.channel_id) return;

    const channel = await member.guild.channels.fetch(data.channel_id).catch(() => null);
    if (!channel || !channel.isTextBased()) return;

    const archiveNotice = getArchiveOnboardingNotice(member.guild.id);
    await channel.send({
      content: [
        `${member} 어서 와. 나 뮤엘이야 — 여기 상주하면서 같이 떠들어. 뭐 할 수 있는지는 /도움말, 내가 너희를 어떻게 보는지는 Weave에서 볼 수 있어.`,
        archiveNotice,
      ].filter(Boolean).join('\n'),
      allowedMentions: { users: [member.id] },
    });
  } catch (err) {
    console.warn('[muel-welcome] channel post failed', {
      guildId: member.guild.id,
      err: err instanceof Error ? err.message : String(err),
    });
  }
};

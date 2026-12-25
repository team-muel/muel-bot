import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type StringSelectMenuInteraction,
} from 'discord.js';
import { getSupabaseClient } from './supabase.js';
import { commandCard, doneCard, failCard, respondCard } from './commandReply.js';
import { MUEL_BRAND_COLOR } from './uiColors.js';
import { mapWithConcurrency } from './utils/concurrency.js';

// Records have no guild column. Only the recipient may open their inbox.
// Older public-share buttons expire without fetching any card.
export const ROLLING_COMMAND_NAME = '롤링페이퍼';
const EPHEMERAL = MessageFlags.Ephemeral;
const OPT_TARGET = '대상';
const OPT_WRITE = '작성';
const MAX_LEN = 500;
const MAX_OPTIONS = 25;
const USER_FETCH_CONCURRENCY = 4;
const COLOR = MUEL_BRAND_COLOR;

const SEL_DELRECV = 'rp:sel:delrecv';
const SEL_UNBLOCK = 'rp:sel:unblock';
const SEL_DELSENT = 'rp:sel:delsent';
const BTN_BLOCK = 'rp:btn:block:';
const BTN_NOBLOCK = 'rp:btn:noblock';
const BTN_SHOW = 'rp:btn:show:';
const BTN_SHOWRECV = 'rp:btn:showrecv';

export const isRollingButton = (customId: string): boolean => customId.startsWith('rp:btn:');
export const isRollingSelect = (customId: string): boolean => customId.startsWith('rp:sel:');

export const buildRollingSlashCommand = () =>
  new SlashCommandBuilder()
    .setName(ROLLING_COMMAND_NAME)
    .setDescription('받은 롤링페이퍼 보기, 친구에게 한 줄 남기기')
    .addStringOption((o) =>
      o
        .setName(OPT_WRITE)
        .setDescription('받는 사람에게만 보이는 글')
        .setMaxLength(MAX_LEN),
    )
    .addUserOption((o) => o.setName(OPT_TARGET).setDescription('받을 사람'));

type AnyInteraction =
  | ChatInputCommandInteraction
  | StringSelectMenuInteraction
  | ButtonInteraction;

async function nameOf(interaction: AnyInteraction, id: string): Promise<string> {
  try {
    const u = await interaction.client.users.fetch(id);
    return u.globalName ?? u.username;
  } catch {
    return '유저';
  }
}

const resolveUserNames = async (
  interaction: AnyInteraction,
  ids: readonly string[],
): Promise<Map<string, string>> => {
  const uniqueIds = [...new Set(ids)];
  const names = await mapWithConcurrency(
    uniqueIds,
    USER_FETCH_CONCURRENCY,
    (id) => nameOf(interaction, id),
  );
  return new Map(uniqueIds.map((id, index) => [id, names[index] ?? '유저']));
};

export const handleRollingCommand = async (
  interaction: ChatInputCommandInteraction,
): Promise<void> => {
  await interaction.deferReply({ flags: EPHEMERAL });
  const me = interaction.user.id;
  const target = interaction.options.getUser(OPT_TARGET, false);
  const content = (interaction.options.getString(OPT_WRITE, false) ?? '').trim();

  if (target && !content) {
    await respondCard(interaction, failCard('롤링페이퍼', '다른 사람의 받은 글은 볼 수 없어. 글을 남기려면 대상과 작성을 함께 입력해 줘.'));
    return;
  }
  if (!target && content) {
    await respondCard(interaction, failCard('롤링페이퍼', '`대상` 도 같이 골라줘.'));
    return;
  }

  const supabase = getSupabaseClient();
  if (target && content) {
    if (content.length > MAX_LEN) { await respondCard(interaction, failCard('롤링페이퍼', `${MAX_LEN}자 이하로 적어 줘.`)); return; }
    if (target.id === me) { await respondCard(interaction, failCard('롤링페이퍼', '자기 자신한텐 못 남겨.')); return; }
    if (target.bot) { await respondCard(interaction, failCard('롤링페이퍼', '봇한텐 못 남겨.')); return; }

    const { data: blk, error: blockError } = await supabase
      .from('muel_rolling_blocks').select('author_id')
      .eq('target_id', target.id).eq('author_id', me).maybeSingle();
    if (blockError) { await respondCard(interaction, failCard('롤링페이퍼', '수신 설정을 확인하지 못해서 보내지 않았어.')); return; }
    if (blk) { await respondCard(interaction, failCard('롤링페이퍼', '그 사람이 너한텐 롤링페이퍼를 막아놨어.')); return; }

    const { error } = await supabase.from('muel_rolling_papers').upsert(
      { author_id: me, target_id: target.id, content, created_at: new Date().toISOString() },
      { onConflict: 'author_id,target_id' },
    );
    await respondCard(interaction, error
      ? failCard('롤링페이퍼', '저장 여부를 확인하지 못했어. 잠시 뒤 다시 해 줘.')
      : doneCard('한 줄을 남겼어', '같은 사람에게 다시 쓰면 이전 글이 바뀌어.'));
    return;
  }

  const [{ data: notes, error: readError }, { data: blocks, error: listError }] = await Promise.all([
    supabase.from('muel_rolling_papers').select('id, author_id, content, created_at').eq('target_id', me).order('created_at', { ascending: false }).limit(MAX_OPTIONS),
    supabase.from('muel_rolling_blocks').select('author_id, created_at').eq('target_id', me).order('created_at', { ascending: false }).limit(MAX_OPTIONS),
  ]);
  if (readError || listError) {
    await respondCard(interaction, failCard('롤링페이퍼', '받은 글을 불러오지 못했어. 잠시 후 다시 시도해 줘.'));
    return;
  }
  const noteRows = ((notes ?? []) as Array<{ id: string; author_id: string; content: string }>).slice(0, MAX_OPTIONS);
  const blockRows = ((blocks ?? []) as Array<{ author_id: string }>).slice(0, MAX_OPTIONS);
  const names = await resolveUserNames(
    interaction,
    [...noteRows.map((row) => row.author_id), ...blockRows.map((row) => row.author_id)],
  );
  const named = noteRows.map((row) => ({ ...row, name: names.get(row.author_id) ?? '유저' }));
  const namedBlocks = blockRows.map((row) => ({ ...row, name: names.get(row.author_id) ?? '유저' }));

  const lines: string[] = [];
  if (named.length) lines.push(...named.map((n, i) => `**${i + 1}.** ${n.name} — ${n.content}`));
  else lines.push('아직 받은 글이 없어. 친구에게 한 줄을 남기려면 대상과 작성을 함께 입력해 줘.');
  if (namedBlocks.length) lines.push('', `차단: ${namedBlocks.map((b) => b.name).join(', ')}`);

  const embed = new EmbedBuilder().setTitle('나에게 온 롤링페이퍼').setColor(COLOR).setDescription(lines.join('\n').slice(0, 4000));
  const components: ActionRowBuilder<StringSelectMenuBuilder>[] = [];
  if (named.length) {
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder().setCustomId(SEL_DELRECV).setPlaceholder('지울 카드 고르기 (지우면 차단할지 물어볼게)')
        .addOptions(named.map((n, i) => ({ label: `${i + 1}. ${n.name}`.slice(0, 100), description: n.content.slice(0, 90), value: n.id }))),
    ));
  }
  if (namedBlocks.length) {
    components.push(new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
      new StringSelectMenuBuilder().setCustomId(SEL_UNBLOCK).setPlaceholder('차단 풀 사람 고르기')
        .addOptions(namedBlocks.map((b) => ({ label: b.name.slice(0, 100), value: b.author_id }))),
    ));
  }
  await interaction.editReply({ embeds: [embed], components });
};

export const handleRollingSelect = async (interaction: StringSelectMenuInteraction): Promise<void> => {
  const me = interaction.user.id;
  const supabase = getSupabaseClient();
  const value = interaction.values[0];

  if (interaction.customId === SEL_DELRECV) {
    const { data: note, error } = await supabase.from('muel_rolling_papers')
      .delete().eq('id', value).eq('target_id', me).select('author_id').maybeSingle();
    if (error) { await respondCard(interaction, failCard('롤링페이퍼', '삭제 결과를 확인할 수 없어. 목록을 다시 열어 줘.')); return; }
    if (!note) { await interaction.update(commandCard('롤링페이퍼', '이미 없는 글이야.')); return; }
    const authorId = (note as { author_id: string }).author_id;
    const name = await nameOf(interaction, authorId);
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`${BTN_BLOCK}${authorId}`).setLabel('차단').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId(BTN_NOBLOCK).setLabel('놔둬').setStyle(ButtonStyle.Secondary),
    );
    await interaction.update(doneCard('글을 지웠어', `${name} 님이 다시 못 남기게 차단할까?`, { components: [row] }));
    return;
  }
  if (interaction.customId === SEL_UNBLOCK) {
    const { error } = await supabase.from('muel_rolling_blocks').delete().eq('target_id', me).eq('author_id', value);
    if (error) { await respondCard(interaction, failCard('롤링페이퍼', '차단 해제 결과를 확인하지 못했어.')); return; }
    const name = await nameOf(interaction, value);
    await interaction.update(doneCard('차단을 풀었어', `${name} 님이 다시 글을 남길 수 있어.`));
    return;
  }
  if (interaction.customId === SEL_DELSENT) {
    const { error } = await supabase.from('muel_rolling_papers').delete().eq('id', value).eq('author_id', me);
    if (error) { await respondCard(interaction, failCard('롤링페이퍼', '삭제 결과를 확인할 수 없어.')); return; }
    await interaction.update(doneCard('글을 지웠어', '보낸 글이 사라졌어.'));
    return;
  }
};

export const handleRollingButton = async (interaction: ButtonInteraction): Promise<void> => {
  const me = interaction.user.id;
  const cid = interaction.customId;
  if (cid === BTN_NOBLOCK) { await interaction.update(commandCard('차단하지 않았어', '나중에 다시 글을 받을 수 있어.')); return; }
  if (cid === BTN_SHOWRECV || cid.startsWith(BTN_SHOW)) {
    await respondCard(interaction, failCard('롤링페이퍼', '이전 공개 버튼은 만료됐어. 받은 글은 본인만 확인할 수 있어.'));
    return;
  }
  if (cid.startsWith(BTN_BLOCK)) {
    const authorId = cid.slice(BTN_BLOCK.length);
    const { error } = await getSupabaseClient().from('muel_rolling_blocks').upsert(
      { target_id: me, author_id: authorId, created_at: new Date().toISOString() },
      { onConflict: 'target_id,author_id' },
    );
    if (error) { await respondCard(interaction, failCard('롤링페이퍼', '차단 결과를 확인하지 못했어.')); return; }
    const name = await nameOf(interaction, authorId);
    await interaction.update(doneCard('차단했어', `${name} 님은 이제 글을 남길 수 없어. \`/롤링페이퍼\`에서 풀 수 있어.`));
    return;
  }
};

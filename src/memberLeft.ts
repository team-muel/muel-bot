import { createHmac } from 'node:crypto';
import { EmbedBuilder, escapeMarkdown, type MessageCreateOptions } from 'discord.js';
import { z } from 'zod';
import { MUEL_MEMBER_LEFT_COLOR } from './uiColors.js';

export const GODAK_LEFT_CHANNEL = '1335712050470453331';
export const APPROVED_HOME_GUILD='1514081748114210836';
export const APPROVED_HOME_CHANNEL='1515011851287662672';
export const MEMBER_LEFT_MARKER = 'Muel · 퇴장 기록';
export const DEFAULT_MEMBER_LEFT_TEMPLATE = '{user} 님이 {server} 서버를 떠났어요. 현재 멤버 {memberCount}명';
export const snowflake = z.string().regex(/^\d{17,20}$/);
const timestamp = z.string().refine(v => Number.isFinite(Date.parse(v)) && v.length <= 50);
const PLACEHOLDERS = /\{(?:user|server|memberCount)\}/g;
export const validMemberLeftTemplate = (value: string): boolean =>
  value.trim().length > 0 && value.length <= 1000 && !/[{}]/.test(value.replace(PLACEHOLDERS, ''));
const template = z.string().refine(validMemberLeftTemplate);

const settings = z.object({
  channel_id: snowflake,
  enabled: z.boolean(),
  message_template: template,
  show_nickname: z.boolean(),
  show_joined_at: z.boolean(),
  show_created_at: z.boolean(),
  show_banner: z.boolean(),
  dyno_disabled_confirmed: z.boolean(),
  alrohang_disabled_confirmed: z.boolean(),
}).strict();
export const memberLeftConfigSchema = settings.extend({ guild_id: snowflake, updated_at: timestamp }).strict();
export const memberLeftSaveSchema = settings.extend({ expected_updated_at: timestamp.nullable() }).strict();
export const memberLeftTestSchema = z.object({ channel_id: snowflake, test_confirmed: z.literal(true) }).strict();
export const memberLeftReadSchema = z.object({}).strict();
export type MemberLeftConfig = z.infer<typeof memberLeftConfigSchema>;
export type MemberLeftSettings = z.infer<typeof settings>;
export type MemberLeftScope = { guildId: string; channelId: string; name: 'godak' | 'home' };
export const defaultMemberLeftSettings = (channel_id: string): MemberLeftSettings => ({
  channel_id, enabled: false, message_template: DEFAULT_MEMBER_LEFT_TEMPLATE,
  show_nickname: true, show_joined_at: true, show_created_at: true, show_banner: true,
  dyno_disabled_confirmed: false, alrohang_disabled_confirmed: false,
});

export const memberLeftScope = (guildId: string, ownedGuildId: string | null, homeGuildId: string | null, homeChannelId: string | null, approvedGodakGuildId: string | null): MemberLeftScope | null => {
  if (!snowflake.safeParse(guildId).success) return null;
  if (approvedGodakGuildId && guildId === approvedGodakGuildId && ownedGuildId === approvedGodakGuildId) return {guildId, channelId: GODAK_LEFT_CHANNEL, name:'godak'};
  if (homeGuildId && homeGuildId !== approvedGodakGuildId && homeGuildId !== ownedGuildId && homeChannelId && homeChannelId !== GODAK_LEFT_CHANNEL
      && guildId === homeGuildId && snowflake.safeParse(homeChannelId).success) return {guildId, channelId:homeChannelId,name:'home'};
  return null;
};
export const mayPostDeparture = (scope: MemberLeftScope, row: MemberLeftConfig): boolean =>
  scope.name === 'godak' && scope.guildId === row.guild_id && scope.channelId === row.channel_id &&
  row.enabled && row.dyno_disabled_confirmed && row.alrohang_disabled_confirmed;
export const allowedSettings = (scope: MemberLeftScope, settings: MemberLeftSettings): boolean =>
  settings.channel_id === scope.channelId && (!settings.enabled ||
    (scope.name === 'godak' && settings.dyno_disabled_confirmed && settings.alrohang_disabled_confirmed));

export type MemberLeftSnapshot = {
  id: string | null; username: string | null; discriminator: string | null;
  bot: boolean | null; nickname: string | null; joinedAt: number | null;
  createdAt: number | null; avatar: string | null; banner: string | null;
  guildName: string; memberCount: number | null; departedAt: number;
  test?: boolean;
};
const safeLabel = (value: string | null, fallback = '알 수 없음'): string =>
  value ? escapeMarkdown(value.slice(0, 120)).replace(/@/g, '@\u200b').replace(/[<>]/g, '') || fallback : fallback;
const dateField = (value: number | null): string => value !== null && Number.isSafeInteger(value) && value > 0 && value <= 8640000000000000
  ? '<t:' + Math.floor(value/1000) + ':D>' : '알 수 없음';
const discordImage = (value: string | null): string | null => {
  if (!value) return null;
  try { const parsed = new URL(value); return parsed.protocol === 'https:' && parsed.hostname === 'cdn.discordapp.com' && !parsed.username && !parsed.password && !parsed.port ? value : null; }
  catch { return null; }
};
const boundedCount = (count: number | null) => count !== null && Number.isSafeInteger(count) && count >= 0 ? String(count) : '알 수 없음';
export const expandMemberLeftTemplate = (value: string, replacements: {user:string;server:string;memberCount:string}): string => {
  if (!validMemberLeftTemplate(value)) throw new Error('invalid member-left template');
  return value.replace(PLACEHOLDERS, match => replacements[match.slice(1,-1) as keyof typeof replacements]).slice(0, 2600);
};
export const renderMemberLeft = (m: MemberLeftSnapshot, settings: MemberLeftSettings): MessageCreateOptions => {
  const id = m.id && snowflake.safeParse(m.id).success && !m.test ? m.id : null;
  const user = id ? '<@' + id + '>' : m.test ? '[가상 멤버]' : '알 수 없는 사용자';
  const name = safeLabel(m.username);
  const tag = m.username && m.discriminator && /^\d{4}$/.test(m.discriminator) && (m.discriminator !== '0000' || m.test === true)
    ? name + '#' + m.discriminator : name;
  const message = expandMemberLeftTemplate(settings.message_template, {
    user, server: safeLabel(m.guildName), memberCount: boundedCount(m.memberCount),
  });
  const card = new EmbedBuilder()
    .setTitle(m.test ? '[테스트] 멤버 퇴장' : m.bot === true ? '봇 퇴장' : m.bot === false ? '멤버 퇴장' : '멤버 퇴장 · 유형 미확인')
    .setColor(MUEL_MEMBER_LEFT_COLOR)
    .setDescription(user + ' · **' + tag + '**\n' + message)
    .setFooter({text: MEMBER_LEFT_MARKER + ' · ' + (m.test ? '가상 ID' : 'ID: ' + (id ?? '알 수 없음'))})
    .setTimestamp(m.departedAt);
  const fields = [];
  if (settings.show_nickname) fields.push({ name:'서버 닉네임', value:safeLabel(m.nickname), inline:true });
  if (settings.show_joined_at) fields.push({ name:'서버 입장일', value:dateField(m.joinedAt), inline:true });
  if (settings.show_created_at) fields.push({ name:'계정 생성일', value:dateField(m.createdAt), inline:true });
  if (fields.length) card.addFields(fields);
  const avatar = discordImage(m.avatar);
  if (avatar) card.setThumbnail(avatar);
  const banner = settings.show_banner && discordImage(m.banner);
  if (banner && !m.test) card.setImage(banner);
  // Even a literal @everyone or mention typed in an approved config cannot ping.
  // Text stays inside this single embed (no separate content or follow-up message).
  return {embeds:[card], allowedMentions:{parse:[],users:[],roles:[],repliedUser:false}};
};

// Exclude only the Muel client's own cards with this marker; other bots and
// user messages are unaffected. This avoids bypassing departed-author masking
// by re-archiving the personal fields under the bot's identity.
export const isOwnMemberLeftLog = (message: {
  author?: {id?:string}; client?: {user?: {id?:string} | null};
  embeds?: readonly {footer?: {text?:string} | null}[];
}): boolean => Boolean(message.client?.user?.id && message.author?.id === message.client.user.id &&
  message.embeds?.some(e => e.footer?.text?.startsWith(MEMBER_LEFT_MARKER + ' · ')));

export const departureDedupeKey = (secret: string, guildId: string, userId: string): string =>
  createHmac('sha256', secret).update('muel-member-left-v1\0' + guildId + '\0' + userId).digest('hex');

export const departureMembershipKey=(secret:string,guildId:string,userId:string,joinedAt:number|null):string|null =>
  joinedAt!==null && Number.isSafeInteger(joinedAt) && joinedAt>0
    ? createHmac('sha256',secret).update('muel-member-left-membership-v1\0'+guildId+'\0'+userId+'\0'+joinedAt).digest('hex') : null;

// Known synthetic-only preview/test data; this never resolves a real profile.
export const renderSyntheticMemberLeft=(settings:MemberLeftSettings,now=Date.now()):MessageCreateOptions=>
  renderMemberLeft({
    id:null,username:'Muel Test',discriminator:'0000',bot:false,nickname:'가상 멤버',
    joinedAt:Date.UTC(2025,1,1),createdAt:Date.UTC(2024,1,1),
    avatar:'https://cdn.discordapp.com/embed/avatars/0.png',banner:null,guildName:'가상 서버',
    memberCount:42,departedAt:now,test:true,
  },settings);

import type { APIEmbed, MessageCreateOptions } from 'discord.js';
import { MUEL_BRAND_COLOR } from '../uiColors.js';
import { describeDateKey } from './schedule.js';

/**
 * What a scheduled post looks like in Discord. The embed footer doubles as the
 * marker used to find the bot's own message after a restart, so it must be
 * unique per occurrence within the search window (see engine.ts).
 */

export const QOTD_MAX_LENGTH = 300;
export const ANNOUNCEMENT_MAX_LENGTH = 1800;
export const ANNOUNCEMENT_TITLE_MAX_LENGTH = 100;

/**
 * Used when a server has no approved questions left. Picked by date so every
 * server sees a steady rotation without storing anything.
 */
export const BUILTIN_QUESTIONS: readonly string[] = [
  '요즘 하루 중 제일 기다려지는 시간은 언제야?',
  '최근에 산 것 중에 제일 만족스러운 건 뭐야?',
  '아무 데나 하루만 순간이동할 수 있다면 어디로 갈래?',
  '어릴 때 꿈이 뭐였어? 지금이랑 얼마나 닮았어?',
  '요즘 반복해서 듣는 노래 하나만 알려 줘.',
  '평생 한 가지 음식만 먹어야 한다면 뭘 고를래?',
  '최근에 웃겼던 일 하나 풀어 줘.',
  '주말에 아무 약속 없으면 보통 뭐 해?',
  '다시 해 보고 싶은 게임이나 다시 보고 싶은 작품이 있어?',
  '지금 책상이나 주변에서 제일 아끼는 물건은 뭐야?',
  '올해 안에 꼭 해 보고 싶은 거 하나는?',
  '여름파야, 겨울파야? 이유도 같이.',
  '처음 이 서버에 들어왔을 때 기억나?',
  '요즘 빠져 있는 취미나 관심사가 있어?',
  '하나만 배울 수 있다면 어떤 기술을 배우고 싶어?',
  '최고의 야식 조합을 알려 줘.',
  '기분 전환할 때 제일 효과 좋은 방법은 뭐야?',
  '지금까지 가 본 곳 중에 다시 가고 싶은 곳은?',
  '아침형 인간이야, 저녁형 인간이야?',
  '최근에 새로 알게 된 신기한 사실 하나 공유해 줘.',
  '추천하고 싶은 영상이나 채널이 있어?',
  '내가 만든 것 중에 자랑하고 싶은 게 있다면?',
  '비 오는 날 하고 싶은 일은 뭐야?',
  '요즘 고민 중인 선택이 있어? 같이 골라 줄게.',
  '제일 좋아하는 계절 간식은 뭐야?',
  '하루가 25시간이라면 남는 한 시간에 뭘 할래?',
  '최근에 누군가에게 고마웠던 순간이 있어?',
  '캐릭터 하나와 하루를 보낼 수 있다면 누구랑?',
  '어떤 소리를 들으면 마음이 편해져?',
  '이번 주에 잘한 일 하나 자랑해 줘.',
];

export const builtinQuestionFor = (dateKey: string): string => {
  const dayNumber = Math.floor(Date.parse(`${dateKey}T00:00:00Z`) / 86_400_000);
  const index = ((dayNumber % BUILTIN_QUESTIONS.length) + BUILTIN_QUESTIONS.length) % BUILTIN_QUESTIONS.length;
  return BUILTIN_QUESTIONS[index] ?? BUILTIN_QUESTIONS[0]!;
};

/** Scheduled posts use the plain date; an extra "지금" post adds a suffix. */
export const qotdMarker = (dateKey: string, extra = false): string =>
  `Muel 오늘의 질문 · ${dateKey}${extra ? ' · 추가' : ''}`;

export const qotdThreadName = (dateKey: string): string => `오늘의 질문 · ${describeDateKey(dateKey)}`;

export const announcementMarker = (announcementId: number | string): string => `Muel 반복 공지 #${announcementId}`;

export const buildQotdPayload = (question: string, dateKey: string, extra = false): MessageCreateOptions => {
  const embed: APIEmbed = {
    color: MUEL_BRAND_COLOR,
    title: `오늘의 질문 · ${describeDateKey(dateKey)}`,
    description: question.slice(0, QOTD_MAX_LENGTH),
    footer: { text: qotdMarker(dateKey, extra) },
  };
  return { embeds: [embed], allowedMentions: { parse: [] } };
};

export type AnnouncementContent = {
  id: number;
  title: string | null;
  body: string;
  mentionRoleId: string | null;
};

/**
 * Announcements never ping @everyone/@here or users, whatever the body says.
 * The only allowed ping is the one role an admin chose when creating it.
 */
export const buildAnnouncementPayload = (ann: AnnouncementContent): MessageCreateOptions => {
  const role = ann.mentionRoleId && /^\d{17,20}$/.test(ann.mentionRoleId) ? ann.mentionRoleId : null;
  const embed: APIEmbed = {
    color: MUEL_BRAND_COLOR,
    title: (ann.title?.trim() || '공지').slice(0, ANNOUNCEMENT_TITLE_MAX_LENGTH),
    description: ann.body.slice(0, ANNOUNCEMENT_MAX_LENGTH),
    footer: { text: announcementMarker(ann.id) },
  };
  return {
    ...(role ? { content: `<@&${role}>` } : {}),
    embeds: [embed],
    allowedMentions: { parse: [], roles: role ? [role] : [] },
  };
};

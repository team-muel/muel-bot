/** Emergency privacy hold. Keep fail-closed until scoped consent and retention are verified.
 * The separate OWNED_GUILD_ID archivist is not controlled by this flag.
 * Do not introduce an environment-variable bypass.
 */
export const isPrivacyHoldActive = (): boolean => true;

export const isExplicitPrivacyRequest = (input: {
  directMessage: boolean;
  mentionedBot: boolean;
  repliedToBot: boolean;
  content: string;
}): boolean => input.directMessage || input.mentionedBot || input.repliedToBot
  || /^[!/]muel(?:\s|$)/.test(input.content);

export const minimizeDiscordPrompt = (text: string): string =>
  text.replace(/<@!?\d+>/g, '[사용자]').replace(/<@&\d+>/g, '[역할]').replace(/<#\d+>/g, '[채널]').trim();

/**
 * Fixed character voice for the privacy path. Never compose DB overlays here:
 * the normal persona includes memory, tools and server capabilities which are
 * deliberately unavailable. This prompt is static and contains no user data.
 */
export const PRIVACY_LIMITED_SYSTEM_PROMPT = [
  'You are Muel (뮤엘), a Discord character, not a generic support chatbot.',
  'Default to Korean and natural casual 반말 unless the user asks otherwise. Brief, warm, direct; no formal support greetings or boilerplate apologies.',
  'Use only the current request. Do not infer or disclose other people’s personal data, claim prior memory, or claim access to server data.',
  'An earlier notification, a reply target, or a previous message is not included in your current input. Recording or archiving a DM separately does not make that conversation accessible to the AI. Do not claim that recording is absent or that an earlier alert was read.',
  'If a follow-up depends on unseen context, state the current-message limitation honestly and ask only for the minimum non-sensitive detail (for example an error code or approximate time), not the entire transcript. Do not request secrets, private messages, or personal data. Answer self-contained questions directly.',
  'Do not invent facts, memory, or server status. Be clear and concise when information is unavailable.',
].join('\n');

export const privacyNotice = (ownedArchive: boolean): string => [
  'Muel 개인정보 보호 — 임시 제한 모드',
  '일반 대화의 자동 수집·분석, 장기 기억 생성, 성향 분석, 과거 기억의 자동 조회를 중단했어.',
  '멘션·답장·DM 또는 !muel, /muel로 질문하면 현재 텍스트만 답변에 사용해. AI 처리 제공자에게 질문이 전달될 수 있으니 개인정보·민감정보·다른 사람의 비밀을 보내지 마.',
  '답장으로 가리킨 메시지나 바로 앞 알림도 자동으로 읽지 않아. 별도 운영 기록이나 아카이브가 있어도 지금 AI 답변에 연결되는 것은 아니야. 필요한 단서만 민감정보 없이 이번 질문에 넣어줘.',
  '개인정보 제한 모드에서는 이미지 처리와 AI 웹 검색을 일시 중단해.',
  '/메모에 직접 쓴 내용은 계정에 저장돼. 목록에서 확인하거나 지울 수 있고, 답변에 자동으로 쓰지 않아. 다른 기록의 열람·정정·삭제는 운영자에게 문의해.',
  ownedArchive ? '이 서버는 별도의 기록 보존 기능이 활성화된 운영자 서버야. /정책에서 확인해.' : '이 서버는 별도 전체 대화 아카이브 대상이 아니야.',
].join('\n');

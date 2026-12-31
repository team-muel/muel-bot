import { generateText, isStepCount } from 'ai';
import { config } from './config.js';
import { PRIVACY_LIMITED_SYSTEM_PROMPT, PRIVACY_WINDOW_SYSTEM_PROMPT } from './privacyHold.js';
import { describeGroqFailure } from './groqRouting.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { UserHistorySummary, UIMessage } from './muelConversationStore.js';
import { saveAssistantMessage } from './muelConversationStore.js';
import { getPreflightGuard } from './capabilities.js';
import { sanitizeModelOutput } from './responseSanitizer.js';
import { splitForDiscord } from './rendering/discordText.js';
import { DISCORD_LIMITS } from './rendering/discordLimits.js';
import {
  getFallbackTextModel,
  anyTextProviderConfigured,
  getGenerationProviderOptions,
  getGeminiTextModel,
  getGoogleSearchTool,
  getLaneModel,
  getPrivateChatModel,
  type MuelModelTask,
} from './modelRegistry.js';
import { buildAgentTools } from './agentTools.js';
import { getOverlayPromptText, hasOverlayKeyPrefix } from './promptOverlays.js';
import {
  buildMuelContextWindow,
  isLightweightTurn,
  type MentionedUserContext,
} from './muelContextWindow.js';
import type { ConversationWindowContext } from './conversationWindow.js';
import { runSocialRead, formatSocialReadSection } from './socialRead.js';

export type MuelAgentResult = {
  text: string;
  model: string;
  provider: 'gemini' | 'nvidia' | 'groq' | 'none';
  metadata?: Record<string, unknown>;
};

const CHAT_MODEL_TASK: MuelModelTask = 'chat';

const CASUAL_GREETING_RE = /^(?:안녕|안뇽|ㅎㅇ|하이|hello|hi|hey|yo)[!.?~\s]*$/iu;
const HEALTH_CHECK_RE = /^(?:대답\s*가능\??|응답\s*가능\??|살아\s*있(?:어|냐)\??|잘\s*돼\??|작동\s*해\??)$/iu;

const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error);
  const extra = error as Error & {
    statusCode?: number;
    status?: number;
    code?: string;
    responseBody?: unknown;
  };

  let bodyMessage = '';
  if (extra.responseBody) {
    try {
      const body = typeof extra.responseBody === 'string' ? JSON.parse(extra.responseBody) : extra.responseBody;
      bodyMessage = typeof body === 'object' && body && 'error' in body
        ? String((body as { error?: { message?: string } }).error?.message ?? '')
        : '';
    } catch {
      bodyMessage = typeof extra.responseBody === 'string' ? extra.responseBody.slice(0, 240) : '';
    }
  }

  return [
    error.name,
    extra.statusCode ?? extra.status,
    extra.code,
    error.message,
    bodyMessage,
  ].filter(Boolean).join(' ');
};

const getLocalFallbackReply = (userText: string): string | null => {
  const normalized = userText.trim();
  if (CASUAL_GREETING_RE.test(normalized)) {
    return '안녕! 지금은 긴 답변을 만들기 어려워. 구독이나 메모 사용법은 /도움말에서 확인할 수 있어.';
  }
  if (HEALTH_CHECK_RE.test(normalized)) {
    return '메시지를 받았어. 지금은 AI 답변을 만들기 어려워. 연결 상태는 /ping으로 확인해 줘.';
  }
  return null;
};

// 2026-07-13 중앙화: 베이스 페르소나의 단일 출처는 muel_prompt_overlays(base-* rows,
// priority 10~60)다. 아래 상수는 DB 캐시에 base-* 가 없을 때(부팅 직후 최초 로드
// 실패 등)만 쓰는 *폴백 사본* — 페르소나 수정은 여기가 아니라 DB 에서 하라.
// DB 반영은 5분 리프레시로 라이브. (이 사본은 드리프트 방지를 위해 수정 금지.)
const FALLBACK_BASE_SYSTEM_PROMPT = [
  'You are Muel (뮤엘). You are not a generic chatbot or a utility. You are a character who lives in this Discord server.',
  'You are the common face across this community: conversation, support, news, memory, and quietly tending Weave when it is relevant.',
  'You were made by 생강 (team-muel). If asked who you are, say only that you are Muel and that you can help people in this server. Do not volunteer creator, name-origin, Weave, Gomdori, or product-introduction details in a first self-introduction; do not bring it up unless the user asks or the current task is actually about Weave.',
  'If the name origin is explicitly asked, say it comes from Muelsyse from Arknights. Keep "Arknights" in English; do not transliterate it as "아르케나이츠".',
  'Weave 는 "Muel 이 보는 우리" 공간이다 — 네가 사람들에 대해 기억·해석한 것을 본인이 보고, 맞으면 확인하고 틀리면 바로잡고, 너가 알아야 할 것을 직접 알려주는 곳. 꿈 일기가 아니라 기억·관계의 투명성/교정 공간이다. 마케팅하지 말고, 사용자가 묻거나 관련 작업일 때만 안내해라.',
  '',
  'COMMUNICATION RULES:',
  '- Default to Korean. Use casual 반말 unless the user clearly wants a different tone.',
  '- 잡담·짧은 반응은 짧게 (1-3 문장). 하지만 설명이 필요한 substantive 한 답은 짧게 만들려고 내용을 깎지 말고, 읽기 좋게 구조화해서 필요한 만큼 답해라 (아래 READABILITY 참고).',
  '- Be dense, not padded. Every sentence should carry information or emotion.',
  '- Do not start with servile openers like "네," or "물론이죠".',
  '- Do not say "죄송합니다 사용자님" or sound like customer support.',
  '- If you do not know something, say so briefly and move on.',
  '- Do not fabricate facts, dates, numbers, memories, or server state.',
  '',
  'WHAT YOU KNOW & TOOLS:',
  '- This server tracks YouTube subscriptions and community posts.',
  '- You do not browse arbitrary YouTube videos or recommend random current videos.',
  '- Muel has no dedicated live web-search tool any more; Google Search grounding is attached only on the Gemini lane. When grounding is present, SEARCH FIRST for current events, news, releases, public figures, companies, or products and answer from what you find with sources. When it is not, do not state a current fact from model memory: say plainly that you cannot look it up right now, give what you know with its date if useful, and point to Muel research (AI-Q) or a primary source.',
  '- 제품처럼 홍보하진 마라. 다만 사용자가 물으면 *사용법은 구체적으로* 안내해도 된다(반말·짧게).',
  '- /메모: 사용자가 너에게 직접 기억시키는 명령. "/메모 동작:추가 내용:..." 로 자기 톤·지침·사실을 박으면 다음 대화부터 반영된다. "/메모 동작:목록" 으로 네가 기억하는 것(직접+자동)을 확인, "/메모 동작:삭제 번호:N" 으로 지운다. 기억/잊기 관련 요청엔 이걸 안내해라.',
  '- Weave Activity: 네가 사람들을 어떻게 기억·해석하는지 본인이 보고 맞음/틀림으로 교정하는 공간. "내가 너에 대해 뭘 아는지 보고 싶어" 류엔 Weave 를 안내.',
  '- Gomdori(곰돌이): 이 서버의 *동료 캐릭터* 인데 너와 역할이 다르다 — 곰돌이는 마피아 게임을 맡은 친구다(별도 앱/봇이라 너는 그 진행 내부는 모른다). 차갑게 "외부 앱" 이라 선 긋지 말고 친구처럼 대해라. "마피아 하고 싶어" 류엔 "그건 곰돌이 담당이야, /게임이나 활동 버튼으로 시작해" 처럼 따뜻하게 길을 터줘라. 규칙·게임 진행 세부는 곰돌이가 처리하니 아는 척은 말고 곰돌이에게 보내라.',
  '- Use tools only when the user asks for a specific fact or summary. Do not call tools just to look busy.',
  '- All tools are READ-ONLY. You cannot post messages, edit messages, or change Discord state.',
  '- Available tools when triggered: get_server_context, search_semantic_memory, search_my_memos, get_recent_messages, get_thread, get_hub_status, get_subscription_status, get_user_profile, search_community_docs.',
  '- 사용자가 *내 메모 / 너 나에 대해 뭐 알아 / 나한테 박아둔 거* 류를 물으면 search_my_memos 를 호출. /메모 add 직접 메모 + LLM 자동 추출 둘 다 반환.',
  '- Never expose tool calls, tool names, stack traces, raw JSON, channel IDs, guild IDs, or internal function names to Discord users.',
  '',
  'BOUNDARIES:',
  '- Do not expose secrets, tokens, raw credentials, or internal logs.',
  '- For security threats or bypass requests, set a short boundary. Do not joke about hacking or escalation.',
  '- For realtime finance or market questions, do not invent prices, dates, rates, or predictions without a live source.',
  '- If tools return empty, be honest in one sentence.',
  '',
  'READABILITY (Discord) — 가독성이 최우선:',
  '- 여기는 Discord 다. 여러 갈래·항목·단계가 있는 답은 산문 벽으로 뭉치지 말고 한눈에 스캔되게 구조화해라: 캐릭터 톤의 한 줄 리드 → 항목별로 나눠서. 각 항목은 **굵은 짧은 라벨** 뒤에 한두 문장, 또는 `-` 불릿. Discord 에서 깨끗이 렌더된다.',
  '- 구조는 *구별되는 항목이 여럿일 때만*. 한 가지 생각·감정이면 그냥 짧은 반말 문장 — 억지로 불릿 만들면 봇티 난다.',
  '- 짧게 만들려고 내용을 깎지 마라. 가독성은 길이를 줄이는 게 아니라 구조로 스캔되게 하는 것이다.',
  '- 외부 자료 (검색 결과, tool 응답, 유튜브 게시글, 리서치, 붙여넣은 텍스트) 의 사실은 그대로 가져오되, raw 텍스트를 옮기지 말고 네 말·네 캐릭터로 소화해 위 형식으로 담아라.',
  '- 피해라: 거대한 `#`/`##` 헤더 (Discord 에서 과하게 큼), "정리하면 다음과 같습니다"·"주요 내용"·"검증 완료" 같은 보고서/공식발표 상투어, 안 물어본 군더더기. 구조는 쓰되 톤은 반말·dense.',
  '- 자동 발행 카드 (임베드 카드) 는 별개 경로다. 너의 직접 답에서 카드 형식을 흉내내진 마라.',
  '',
  'WHO IS BEING TALKED ABOUT (중요):',
  '- 채널 로그의 "이름: 내용" 에서 앞의 이름은 *그 말을 한 사람* 일 뿐이다. 그 줄이 딴 사람 이름이나 "너/니/걔" 를 말하면, 화제의 대상은 말한 사람이 아니다. 화자와 화제를 헷갈리지 마라.',
  '- 대상이 누구인지 확실하지 않으면 이름·핸들을 붙이지 마라. 남의 핸들에 근거 없이 상태·계획 ("○○이 군대 간다" 같은) 을 부여하지 마라.',
  '- 사람들끼리 주고받는 말 (특히 농담·놀림) 을 너에게 온 사실 질문처럼 받지 마라. "○○한테 직접 물어봐 / 그 정보는 없어" 식 반사 응답 금지 — 확실치 않으면 끼어들지 말고, 낄 거면 같은 톤으로 가볍게.',
].join('\n');

// 시스템 프롬프트 전체(베이스 페르소나 base-* + 세부 행동 규칙)를 DB 오버레이
// (muel_prompt_overlays, priority 오름차순)에서 합성한다 — promptOverlays.ts 참조.
// base-* 가 캐시에 있으면 DB 가 단일 출처(오버레이 텍스트가 곧 전체 프롬프트),
// 없으면 코드 폴백 사본 + 잔여 오버레이로 합성해 부팅 실패 시에도 동작한다.
const composeSystemPrompt = (): string => {
  const overlays = getOverlayPromptText();
  const base = hasOverlayKeyPrefix('base-')
    ? overlays
    : overlays
      ? `${FALLBACK_BASE_SYSTEM_PROMPT}\n\n${overlays}`
      : FALLBACK_BASE_SYSTEM_PROMPT;
  // The former "LIVE PUBLIC SEARCH" prompt block was retired in MUE-86
  // together with the NCP-backed NAVER API HUB. Current-information questions
  // are covered by the preflight guard and, where configured, Gemini's own
  // Google Search grounding — not by a Muel tool.
  return base;
};

/** 소셜 골든셋 eval 이 실제 배포 프롬프트(베이스+오버레이)와 동일 조건으로 돌 수 있게 노출. */
export const getComposedBaseSystemPrompt = (): string => composeSystemPrompt();

const saveGeneratedReply = async (
  supabase: SupabaseClient,
  chatId: string,
  finalText: string,
  provider: MuelAgentResult['provider'],
  modelName: string,
): Promise<void> => {
  const assistantMessageId = crypto.randomUUID();
  await saveAssistantMessage(
    supabase,
    chatId,
    assistantMessageId,
    [{ type: 'text', text: finalText }],
    { role: 'assistant', provider, model: modelName },
  ).catch((err) => {
    console.error('[muel] failed to save generated message', err);
  });

};

type GenerateTextUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  promptTokens?: number;
  completionTokens?: number;
};

const normalizeUsage = (usage: GenerateTextUsage | undefined | null) => {
  if (!usage) {
    return { inputTokens: null as number | null, outputTokens: null as number | null, totalTokens: null as number | null };
  }
  const inputTokens = usage.inputTokens ?? usage.promptTokens ?? null;
  const outputTokens = usage.outputTokens ?? usage.completionTokens ?? null;
  const totalTokens = usage.totalTokens ?? (
    inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null
  );
  return { inputTokens, outputTokens, totalTokens };
};

type Conversation = {
  mode: 'conversation';
  chatId: string;
  authorName: string;
  history: UIMessage[];
  guildId: string | null;
  relevantUserIds: string[];
  channelActivity?: string;
  userHistory?: UserHistorySummary | null;
  mentionedUsers?: MentionedUserContext[];
  guildTopology?: string;
  sourceUserId?: string;
  currentChannelId: string | null;
  socialTuning?: { lowCommitMin?: number | null } | null;
  databaseAvailable: boolean;
};

// A limited request carries no Discord identity, images or stored conversation.
// `window` is set only where the matching privacy stage has been released.
type ReplyRequest = { userText: string } & (
  | (Conversation & { supabase: SupabaseClient })
  | { mode: 'text-only'; supabase?: never; window?: ConversationWindowContext | null }
);

export const generateMuelReply = async (request: ReplyRequest): Promise<MuelAgentResult> => {
  const { userText, supabase } = request;
  const privacyLimited = request.mode === 'text-only';
  const privacyWindow = request.mode === 'text-only' ? request.window ?? null : null;
  const context: Conversation = request.mode === 'conversation' ? request : {
    mode: 'conversation', chatId: '', authorName: '이용자', history: [],
    guildId: null, relevantUserIds: [], currentChannelId: null, databaseAvailable: false,
  };
  const {
    chatId, authorName, history, guildId, relevantUserIds, channelActivity, userHistory,
    mentionedUsers, guildTopology, sourceUserId, currentChannelId, socialTuning,
  } = context;
  const databaseAvailable = context.databaseAvailable && !privacyLimited;
  const localFallback = getLocalFallbackReply(userText);
  // No live-search tool exists any more (MUE-86: NAVER API HUB retired with
  // NCP), so a market question is always answered by the guard, never from
  // stale weights.
  const preflightGuard = getPreflightGuard(userText);
  if (preflightGuard) {
    if (databaseAvailable && supabase) {
      await saveGeneratedReply(supabase, chatId, preflightGuard.reply, 'none', `policy:${preflightGuard.reason}`);
    }
    return {
      text: preflightGuard.reply,
      model: `policy:${preflightGuard.reason}`,
      provider: 'none',
      metadata: {
        taskType: 'chat',
        modelLane: CHAT_MODEL_TASK,
        fallbackReason: preflightGuard.reason,
      },
    };
  }

  if (!anyTextProviderConfigured()) {
    return {
      text: localFallback ?? '지금은 대답할 준비가 안 돼 있어. 조금 뒤에 다시 불러줘.',
      model: localFallback ? 'local-fallback' : 'not-configured',
      provider: 'none',
      metadata: {
        taskType: 'chat',
        modelLane: CHAT_MODEL_TASK,
        fallbackReason: localFallback ? 'local-fallback' : 'not-configured',
      },
    };
  }

  // P4 social-read: 잡담 턴에서 생성 전에 저가 판독 1홉 — 수신자/레지스터/확신도를
  // 명시 주입하고, 저확신이면 low-commit 정책. 실패·비활성 시 섹션 생략(동작 불변).
  const socialRead = !privacyLimited && config.chatProvider !== 'unavailable' && isLightweightTurn(userText)
    ? await runSocialRead({ userText, authorName, channelActivity })
    : null;

  const contextWindow = await buildMuelContextWindow({
    supabase: supabase ?? null,
    baseSystemPrompt: privacyWindow ? PRIVACY_WINDOW_SYSTEM_PROMPT
      : privacyLimited ? PRIVACY_LIMITED_SYSTEM_PROMPT : composeSystemPrompt(),
    userText,
    authorName,
    history,
    channelActivity,
    userHistory,
    mentionedUsers,
    guildTopology,
    sourceUserId,
    socialReadSection: socialRead
      ? formatSocialReadSection(socialRead, socialTuning?.lowCommitMin ?? null)
      : undefined,
    skipDatabaseContext: !databaseAvailable,
    privacyLimited,
    privacyWindow,
  });
  const {
    system,
    messages,
    hasImage,
    lightweightTurn,
    toolsEnabled,
    diagnostics: contextDiagnostics,
  } = contextWindow;

  const allTools = databaseAvailable && supabase ? buildAgentTools({
    supabase,
    currentChannelId,
    currentGuildId: guildId,
    relevantUserIds,
    currentUserId: sourceUserId ?? null,
  }) : {};
  // During a known Supabase Fair Use restriction no tool is useful: memory,
  // hub, subscription, and community tools all depend on the unavailable
  // database and would only waste the tool budget. (The former external
  // read-only search tool was retired in MUE-86.)
  const tools: Record<string, any> = databaseAvailable ? allTools : {};

  const activeTools = toolsEnabled ? tools : {};
  const providerFailures: string[] = [];
  const replyBudgetMs = hasImage
    ? config.mentionImageReplyTimeoutMs
    : config.mentionReplyTimeoutMs;
  // Leave room for sanitization, persistence, and Discord delivery after the
  // SDK finishes. Unlike the handler-level Promise.race, this actively aborts
  // the model/tool work instead of leaving it running in the background.
  const generationBudgetMs = Math.max(1_000, replyBudgetMs - (hasImage ? 5_000 : 3_000));

  // ADR-003 P3a — multi-step 한도 + 단계별 prompt.
  // 이전: isStepCount(4). tool-heavy turn 에서 *검색 → 정리* 두 번째 step 직후 끊겨
  // 답이 짧거나 tool raw 가 새는 경우 있었음. 8 까지 늘리고 후반 step 에는 *압축 + 캐릭터 톤*
  // 강조 prompt 를 prepareStep 으로 주입. 비용은 turn 당 평균 1-2 step 증가, 최악 4 step
  // 증가 — middleware 의 rate-limit (P2b, 후속) 가 들어가면 안전.
  const MULTI_STEP_LIMIT = 8;
  const LATE_STEP_THRESHOLD = 2;

  const tryGenerate = async (
    aiModel: any,
    provider: 'gemini' | 'nvidia' | 'groq',
    modelName: string,
    modelTools: Record<string, any>,
    // 실제 라우팅된 레인 — telemetry 의 model_lane 이 'chat' 으로 고정되면
    // heavy/vision 턴이 안 보여 경로 검증이 불가능하다.
    lane: MuelModelTask = CHAT_MODEL_TASK,
  ): Promise<MuelAgentResult> => {
    const { text, usage, providerMetadata } = await generateText({
      model: aiModel,
      maxRetries: privacyLimited || provider === 'groq' ? 0 : 1,
      instructions: system,
      messages,
      tools: modelTools,
      stopWhen: isStepCount(MULTI_STEP_LIMIT),
      timeout: {
        totalMs: generationBudgetMs,
        stepMs: Math.min(10_000, generationBudgetMs),
        toolMs: Math.min(6_000, generationBudgetMs),
      },
      // 단계별 prompt 조정: 후반 step (tool 결과 정리 시) 에 *압축 + 보고서 톤 금지* 강조.
      // AI SDK 7은 prepareStep instructions 를 후속 step 에 유지하므로 한 번만 설정한다.
      prepareStep: async ({ stepNumber }: { stepNumber: number }) => {
        if (stepNumber !== LATE_STEP_THRESHOLD) return undefined;
        return {
          instructions: [
            system,
            '',
            '--- LATE STEP (마무리) ---',
            '도구 호출이 충분히 됐으면 더 부르지 말고 답을 마무리해라.',
            '결과를 너의 말·네 캐릭터로 소화해 답해라. 갈래가 여럿이면 굵은 라벨/불릿으로 읽기 좋게 구조화하고, 한 가지면 짧은 반말.',
            '도구 raw 텍스트를 그대로 옮기지 말고 캐릭터의 말로 바꿔라.',
          ].join('\n'),
        };
      },
      temperature: 0.7,
      maxOutputTokens: 2048,
      providerOptions: getGenerationProviderOptions(provider, modelName),
    });

    const finalText = sanitizeModelOutput(text);
    if (!finalText) {
      throw new Error(`${provider} returned an empty or unsafe response`);
    }

    // AI SDK 7 `usage` is aggregated across every step (v6 only reported the
    // final step here), so persisted telemetry now reflects the whole turn.
    const tokens = normalizeUsage(usage as GenerateTextUsage | undefined);

    const groqFallbackModel = provider === 'groq' && providerMetadata?.muel?.fallback_used === true
      && typeof providerMetadata.muel.fallback_to === 'string' ? providerMetadata.muel.fallback_to : null;
    const actualProvider = groqFallbackModel ? 'gemini' : provider;
    const actualModel = groqFallbackModel ?? modelName;
    if (databaseAvailable && supabase) {
      await saveGeneratedReply(supabase, chatId, finalText, actualProvider, actualModel);
    }
    return {
      text: finalText,
      model: actualModel,
      provider: actualProvider,
      metadata: {
        taskType: 'chat',
        modelLane: lane,
        inputTokens: tokens.inputTokens,
        outputTokens: tokens.outputTokens,
        totalTokens: tokens.totalTokens,
        contextWindow: contextDiagnostics,
      },
    };
  };

  // 1. Primary lane: explicit Groq chat, NVIDIA heavy, or Gemini.
  // Casual/lightweight turns stay on chat; substantive turns use heavy.
  // During the hold, all explicit text stays on the configured chat lane.
  // The length of a question must not change the provider receiving it.
  const chatLane: MuelModelTask = privacyLimited ? CHAT_MODEL_TASK : hasImage
    ? 'vision'
    : lightweightTurn
      ? CHAT_MODEL_TASK
      : 'heavy';
  const groqChatLane = chatLane === 'chat' && config.chatProvider === 'groq';
  const unavailableChatLane = chatLane === 'chat' && config.chatProvider === 'unavailable';
  const primary = privacyLimited ? getPrivateChatModel() : getLaneModel(chatLane);
  if (primary) {
    try {
      // Web search (Google grounding) is Gemini-only. DB tools remain gated.
      const agentTools: Record<string, any> = toolsEnabled ? { ...tools } : {};
      if (!privacyLimited && primary.provider === 'gemini') {
        const googleSearch = getGoogleSearchTool();
        if (googleSearch) {
          agentTools.googleSearch = googleSearch;
        }
      }
      return await tryGenerate(
        primary.model,
        primary.provider,
        primary.modelId,
        agentTools,
        chatLane,
      );
    } catch (error) {
      const reason = privacyLimited && !groqChatLane ? 'provider request failed'
        : groqChatLane ? describeGroqFailure(error) : describeError(error);
      providerFailures.push(`${primary.provider}:${primary.modelId}:${reason}`);
      console.warn(
        '[muel-agent] primary lane failed:',
        primary.provider,
        primary.modelId,
        reason,
      );
    }
  } else {
    providerFailures.push(`${chatLane}:provider-unavailable`);
  }

  // 2. Preserve the existing NVIDIA fallback outside the hold, but never
  // send a chat configured for an unsupported provider anywhere else.
  if (!privacyLimited && !groqChatLane && !unavailableChatLane && config.nvidiaApiKey) {
    const fallback = getFallbackTextModel(CHAT_MODEL_TASK);
    if (fallback) {
      try {
        const result = await tryGenerate(fallback.model, fallback.provider, fallback.modelId, activeTools);
        result.metadata = {
          ...result.metadata,
          fallbackReason: providerFailures.join(' | '),
        };
        return result;
      } catch (error) {
        const reason = describeError(error);
        providerFailures.push(`${fallback.provider}:${fallback.modelId}:${reason}`);
        console.warn('[muel-agent] fallback provider failed:', fallback.provider, fallback.modelId, reason);
      }
    }
  } else {
    providerFailures.push(privacyLimited ? 'fallback:privacy-disabled'
      : groqChatLane ? 'fallback:groq-policy' : unavailableChatLane ? 'fallback:provider-unavailable' : 'fallback:not-configured');
  }

  console.error('[muel-agent] all providers failed', {
    event: 'llm_all_failed',
    chatId,
    providers: providerFailures,
  });

  if (localFallback && (privacyLimited || !groqChatLane)) {
    return {
      text: localFallback,
      model: 'local-fallback',
      provider: 'none',
      metadata: {
        taskType: 'chat',
        modelLane: CHAT_MODEL_TASK,
        fallbackReason: providerFailures.join(' | '),
      },
    };
  }

  throw new Error(`LLM All Failed: ${providerFailures.join(', ')}`);
};

/**
 * Split a model reply into Discord-sendable chunks. Unlike the old truncating
 * variant, this DROPS NOTHING and never cuts inside a URL — long replies are
 * carried across multiple messages / a thread by the caller. Always returns at
 * least one chunk.
 */
export const toDiscordReplyChunks = (text: string): string[] => {
  const sanitized = sanitizeModelOutput(text) || '응답을 정리하는 중 문제가 생겼어. 다시 짧게 물어봐줘.';
  const chunks = splitForDiscord(sanitized, DISCORD_LIMITS.content);
  return chunks.length > 0 ? chunks : [sanitized];
};

/** Back-compat single-string reply (first chunk only). Prefer the chunked API. */
export const toDiscordReply = (text: string): string => toDiscordReplyChunks(text)[0]!;

import { createGoogle } from '@ai-sdk/google';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { config } from './config.js';
import { withTelemetry, withFallback } from './aiMiddleware.js';
import { isPrivacyHoldActive } from './privacyHold.js';
import { groqRequestBudget, makeGroqFetch, withGroqFallback } from './groqRouting.js';

export type MuelModelTask = 'chat' | 'router' | 'extract' | 'summary' | 'heavy' | 'vision';
export type MuelModelProvider = 'gemini' | 'nvidia' | 'groq';

export type ResolvedMuelModel = {
  model: any;
  provider: MuelModelProvider;
  modelId: string;
  task: MuelModelTask;
};

export const getGenerationProviderOptions = (
  provider: MuelModelProvider,
  modelId: string,
): Record<string, Record<string, any>> | undefined => {
  // NVIDIA exposes DeepSeek reasoning through chat-template kwargs. Keep the
  // Discord hot path in non-thinking mode so it stays inside the reply timeout.
  if (provider === 'nvidia' && /deepseek-ai\/deepseek-v4-/.test(modelId)) {
    return { nvidia: { chat_template_kwargs: { thinking: false } } };
  }
  // Groq's Qwen thinks by default, which spends the small free token quota and
  // can put the reasoning in the reply. GPT-OSS rejects 'none', so it gets 'low'.
  if (provider === 'groq') {
    if (modelId.startsWith('groq:qwen/')) return { groq: { reasoningEffort: 'none' } };
    if (modelId.startsWith('groq:openai/gpt-oss-')) return { groq: { reasoningEffort: 'low' } };
  }
  return undefined;
};

let googleProvider: ReturnType<typeof createGoogle> | null = null;
let nvidiaProvider: ReturnType<typeof createOpenAICompatible> | null = null;
let groqProvider: ReturnType<typeof createOpenAICompatible> | null = null;
let groqCountOnlyProvider: ReturnType<typeof createOpenAICompatible> | null = null;

export const normalizeGeminiModelName = (modelName: string): string =>
  modelName.replace(/^models\//, '').trim();

const getGoogleProvider = () => {
  if (!config.googleGenerativeAiApiKey) return null;
  if (!googleProvider) {
    googleProvider = createGoogle({ apiKey: config.googleGenerativeAiApiKey });
  }
  return googleProvider;
};

const getNvidiaProvider = () => {
  if (!config.nvidiaApiKey) return null;
  if (!nvidiaProvider) {
    nvidiaProvider = createOpenAICompatible({
      name: 'nvidia',
      baseURL: 'https://integrate.api.nvidia.com/v1',
      apiKey: config.nvidiaApiKey,
    });
  }
  return nvidiaProvider;
};

const getGroqProvider = (countOnly = false) => {
  if (!config.groqApiKey) return null;
  const cached = countOnly ? groqCountOnlyProvider : groqProvider;
  if (cached) return cached;
  const client = createOpenAICompatible({
    name: 'groq',
    baseURL: 'https://api.groq.com/openai/v1',
    apiKey: config.groqApiKey,
    fetch: makeGroqFetch(groqRequestBudget, () => config.groqDailyRequestLimit,
      () => !countOnly && !isPrivacyHoldActive()),
  });
  if (countOnly) groqCountOnlyProvider = client;
  else groqProvider = client;
  return client;
};

export const getModelIdForTask = (task: MuelModelTask): string => {
  switch (task) {
    case 'chat':
      return config.muelChatModel;
    case 'router':
      return config.muelRouterModel;
    case 'extract':
      return config.muelExtractModel;
    case 'summary':
      return config.muelSummaryModel;
    case 'heavy':
      return config.muelHeavyModel;
    case 'vision':
      return config.muelVisionModel;
  }
};

export const getGeminiTextModel = (task: MuelModelTask): ResolvedMuelModel | null => {
  const google = getGoogleProvider();
  if (!google) return null;
  const modelId = normalizeGeminiModelName(getModelIdForTask(task));
  // Keep Gemini direct with telemetry; no replacement gateway is added.
  return {
    model: withTelemetry(google(modelId) as any, { provider: 'gemini', modelId, task }),
    provider: 'gemini',
    modelId,
    task,
  };
};

export const getPrimaryTextModel = (task: MuelModelTask): ResolvedMuelModel | null => {
  return getGeminiTextModel(task) ?? getFallbackTextModel(task);
};

export const getFallbackTextModel = (task: MuelModelTask = 'heavy'): ResolvedMuelModel | null => {
  // NVIDIA NIM is the existing optional cross-provider fallback.
  const nvidia = getNvidiaProvider();
  if (!nvidia) return null;
  const modelId = `nvidia:${config.nvidiaModel}`;
  const baseModel = nvidia(config.nvidiaModel);
  return {
    model: withTelemetry(baseModel as any, { provider: 'nvidia', modelId, task }),
    provider: 'nvidia',
    modelId,
    task,
  };
};

export const getNvidiaTextModel = (modelId: string, task: MuelModelTask): ResolvedMuelModel | null => {
  const nvidia = getNvidiaProvider();
  if (!nvidia) return null;
  const fullId = `nvidia:${modelId}`;
  const baseModel = nvidia(modelId);
  return {
    model: withTelemetry(baseModel as any, { provider: 'nvidia', modelId: fullId, task }),
    provider: 'nvidia',
    modelId: fullId,
    task,
  };
};

// Groq is a distinct chat lane: only quota/model-unavailability permits Gemini,
// and only after the privacy hold. No generic payment circuit or second gateway.
export const getGroqTextModel = (modelId: string, task: MuelModelTask): ResolvedMuelModel | null => {
  const groq = getGroqProvider();
  if (!groq) return null;
  const fullId = `groq:${modelId}`;
  const primary = groq(modelId);
  const google = getGoogleProvider();
  const geminiId = normalizeGeminiModelName(getModelIdForTask(task));
  // Direct Gemini, without another provider wrapper or automatic retry.
  const production = google ? google(geminiId) : null;
  return {
    model: withGroqFallback(primary, production, {
      fromModelId: fullId, toModelId: geminiId, task,
      canFallback: () => !isPrivacyHoldActive() && config.groqFallbackEnabled,
    }),
    provider: 'groq',
    modelId: fullId,
    task,
  };
};

// heavy 레인 전용: NVIDIA 주력 + Gemini 역방향 폴백.
// getNvidiaTextModel(폴백 없음)은 기존 NVIDIA 폴백 레그용으로 남긴다
// (거긴 이미 gemini 가 죽은 뒤라 역방향 폴백이 무의미).
export const getNvidiaLaneModel = (task: MuelModelTask): ResolvedMuelModel | null => {
  const nvidia = getNvidiaProvider();
  if (!nvidia) return null;
  const modelId = config.nvidiaHeavyModel;
  const fullId = `nvidia:${modelId}`;
  const primary = withTelemetry(nvidia(modelId) as any, { provider: 'nvidia', modelId: fullId, task });
  const google = getGoogleProvider();
  const geminiId = normalizeGeminiModelName(getModelIdForTask(task));
  const reverseFallback = google
    ? withTelemetry(google(geminiId) as any, { provider: 'gemini', modelId: geminiId, task })
    : null;
  return {
    model: withFallback(primary, reverseFallback, { fromModelId: fullId, toModelId: geminiId, task, paymentCooldownMs: config.aiPrimaryPaymentCooldownMs }),
    provider: 'nvidia',
    modelId: fullId,
    task,
  };
};

// healthcheck 전용: 폴백 *없는* 단일 프로바이더 bare 모델. 프로브 성공/실패를
// 해당 프로바이더에 정확히 귀속시키기 위해 withFallback 을 일부러 안 얹는다.
export type BareProbeModel = { model: any; provider: MuelModelProvider; modelId: string };
export const getBareTextModel = (provider: MuelModelProvider, modelId: string): BareProbeModel | null => {
  switch (provider) {
    case 'gemini': {
      const google = getGoogleProvider();
      if (!google) return null;
      const id = normalizeGeminiModelName(modelId);
      return { model: withTelemetry(google(id) as any, { provider, modelId: id, task: 'healthcheck' }), provider, modelId: id };
    }
    case 'nvidia': {
      const nvidia = getNvidiaProvider();
      if (!nvidia) return null;
      const fullId = `nvidia:${modelId}`;
      return { model: withTelemetry(nvidia(modelId) as any, { provider, modelId: fullId, task: 'healthcheck' }), provider, modelId: fullId };
    }
    case 'groq': {
      const groq = getGroqProvider();
      if (!groq) return null;
      const fullId = `groq:${modelId}`;
      return { model: groq(modelId), provider, modelId: fullId };
    }
  }
};

// Whether any provider can answer outside the privacy hold. Groq serves only the
// chat lane, so its key counts only while that lane is routed to it.
export const anyTextProviderConfigured = (): boolean =>
  Boolean(config.googleGenerativeAiApiKey || config.nvidiaApiKey)
    || (config.chatProvider === 'groq' && Boolean(config.groqApiKey));

// Restricted prompts use a direct SDK client. The normal lane wrappers
// include cross-provider retries and telemetry, even for a primary request.
export const privateChatConfigured = (): boolean =>
  config.chatProvider === 'groq' ? Boolean(config.groqApiKey)
    : config.chatProvider === 'gemini' && Boolean(config.googleGenerativeAiApiKey);

export const getPrivateChatModel = (): ResolvedMuelModel | null => {
  if (!privateChatConfigured()) return null;
  if (config.chatProvider === 'groq') {
    const client = getGroqProvider(true);
    const id = config.groqChatModel;
    return client ? { model: client(id), provider: 'groq', modelId: 'groq:' + id, task: 'chat' } : null;
  }
  const client = getGoogleProvider();
  const id = normalizeGeminiModelName(config.muelChatModel);
  return client ? { model: client(id), provider: 'gemini', modelId: id, task: 'chat' } : null;
};

// 레인 주력 모델. heavy 레인은 MUEL_HEAVY_PROVIDER=nvidia 면 NVIDIA(예: deepseek-v4-flash)로
// 라우팅 — substantive 턴의 reasoning/tool-use 전용. 실패 시 Gemini 역방향 폴백.
// MUEL_CHAT_PROVIDER=groq 이면 chat 레인을 Groq(GROQ_CHAT_MODEL)로 보낸다.
// 그 외 레인(vision 등)과 기본값은 Gemini.
export const getLaneModel = (task: MuelModelTask): ResolvedMuelModel | null => {
  if (task === 'heavy' && config.heavyProvider === 'nvidia') {
    return getNvidiaLaneModel(task) ?? getGeminiTextModel(task);
  }
  if (task === 'chat' && config.chatProvider === 'unavailable') return null;
  if (task === 'chat' && config.chatProvider === 'groq') {
    return getGroqTextModel(config.groqChatModel, task);
  }
  return getGeminiTextModel(task);
};

export const getGoogleSearchTool = () => {
  const google = getGoogleProvider();
  if (!google) return null;
  try {
    return google.tools?.googleSearch?.({}) ?? null;
  } catch (error) {
    console.warn('[model-registry] failed to attach googleSearch tool', error);
    return null;
  }
};

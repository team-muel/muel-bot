/**
 * ADR-003 P2a + P10 — AI SDK middleware (wrapLanguageModel) 로
 * 모든 LLM 호출에 *공통 telemetry hook* 을 얹는다.
 *
 * 첫 단계 책임 (이 PR):
 * - latency (ms) 측정 + console 로그.
 * - input/output token usage 로그 + provider/modelId 표시.
 * - 에러 시 짧은 에러 메시지 + provider 컨텍스트.
 *
 * 후속 (별도 PR):
 * - P2b rate-limit (per-user, per-provider).
 * - P2c caching (fingerprint or semantic).
 * - P10 의 muel_ai_events 자동 insert (현재는 console + 다른 경로 적재).
 *
 * 적용처: `modelRegistry.ts` 의 `getGeminiTextModel` / `getFallbackTextModel`
 * 가 반환하는 model 을 `wrapLanguageModel` 로 감싼다.
 */

import { wrapLanguageModel } from 'ai';

// Provider wrappers and the fallback marker intentionally stay structurally
// typed because Muel combines Google and OpenAI-compatible model instances.
type WrappableLM = any;

const fmtMs = (ms: number): string => `${ms.toFixed(0)}ms`;

const usageSummary = (usage: any): string => {
  if (!usage || typeof usage !== 'object') return '?';
  const input = usage.inputTokens ?? usage.promptTokens ?? null;
  const output = usage.outputTokens ?? usage.completionTokens ?? null;
  const total = usage.totalTokens ?? null;
  return `in=${input ?? '?'} out=${output ?? '?'} total=${total ?? '?'}`;
};

export type TelemetryContext = {
  provider: string;
  modelId: string;
  task?: string;
};

/**
 * 단일 LLM 모델을 telemetry middleware 로 wrap.
 *
 * doGenerate / doStream 시점에:
 * - startedAt 기록
 * - 호출 직후 latency + usage 로그
 * - 에러 시 짧은 에러 로그 (throw 는 그대로 propagate)
 */
export const withTelemetry = (model: WrappableLM, ctx: TelemetryContext): WrappableLM => {
  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({ doGenerate }) => {
        const startedAt = Date.now();
        try {
          const result = await doGenerate();
          const elapsed = Date.now() - startedAt;
          console.log('[ai-telemetry]', {
            phase: 'generate',
            provider: ctx.provider,
            model: ctx.modelId,
            task: ctx.task ?? '?',
            latency: fmtMs(elapsed),
            usage: usageSummary(result?.usage),
            stop: result?.finishReason ?? '?',
          });
          return result;
        } catch (err) {
          const elapsed = Date.now() - startedAt;
          console.warn('[ai-telemetry] generate error', {
            provider: ctx.provider,
            model: ctx.modelId,
            task: ctx.task ?? '?',
            latency: fmtMs(elapsed),
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      },
      wrapStream: async ({ doStream }) => {
        const startedAt = Date.now();
        try {
          const result = await doStream();
          console.log('[ai-telemetry]', {
            phase: 'stream-start',
            provider: ctx.provider,
            model: ctx.modelId,
            task: ctx.task ?? '?',
            latency: fmtMs(Date.now() - startedAt),
          });
          return result;
        } catch (err) {
          console.warn('[ai-telemetry] stream error', {
            provider: ctx.provider,
            model: ctx.modelId,
            task: ctx.task ?? '?',
            error: err instanceof Error ? err.message : String(err),
          });
          throw err;
        }
      },
    },
  });
};

/**
 * Primary 모델 호출이 실패하면(예: Gemini 크레딧 고갈) fallback 모델로 *투명하게* 재시도.
 * params 를 그대로 fallback 에 넘긴다(LanguageModel doGenerate/doStream 스펙 공통).
 * 적용처: getGeminiTextModel — 전 레인(router/extract/summary/chat 등)이 자동 폴백.
 */
/**
 * Fallback 호출 시 *Gemini native tools (googleSearch 등)* 를 params 에서 제거.
 *
 * 2026-06-09 (PR #103 후속): cross-provider gateway 의 OpenAI 호환 모델은 Gemini native
 * tool 형식을 못 알아 듣고, *함수 호출 syntax 만* 텍스트로 emit → 사용자 노출.
 * sanitizer (PR #103) 가 잡아주지만 root fix 는 *애초에 tools 안 넘기기*.
 *
 * 결과: fallback 모델은 search 결과 없이 답 — 단, *깨진 답 X*. 검색 기반 답을
 * 굳이 fallback 까지 끌고 가지 않는 게 안전.
 */
const stripGoogleNativeTools = (params: any): any => {
  if (!params || typeof params !== 'object') return params;
  const cloned = { ...params };
  if ('tools' in cloned) cloned.tools = undefined;
  if ('toolChoice' in cloned) cloned.toolChoice = undefined;
  return cloned;
};

/**
 * fallback 응답에 *muel.fallback_used* 마커 박기.
 * 호출자 (muelAgent 등) 가 `result.providerMetadata.muel.fallback_used` 확인 후
 * muel_ai_events.provider 컬럼에 fallback provider 정확히 적재 가능.
 */
const markFallback = (result: any, ctx: { fromModelId: string; toModelId: string; task?: string }) => {
  if (!result || typeof result !== 'object') return result;
  return {
    ...result,
    providerMetadata: {
      ...(result.providerMetadata ?? {}),
      muel: {
        ...(result.providerMetadata?.muel ?? {}),
        fallback_used: true,
        fallback_from: ctx.fromModelId,
        fallback_to: ctx.toModelId,
        fallback_task: ctx.task ?? null,
      },
    },
  };
};

// ── Payment-required circuit (402) ─────────────────────────────────────────
// Gemini prepay ("Your prepayment credits are depleted") answers HTTP 402 and
// will keep doing so until someone tops up; Google advises not to retry it.
// Credits are per provider account, so the circuit is keyed by provider and
// shared by every lane that uses it as primary.
const DEFAULT_PAYMENT_COOLDOWN_MS = 10 * 60_000;
const paymentBlockedUntil = new Map<string, number>();

export const isPaymentRequiredError = (err: unknown): boolean => {
  const anyErr = err as { statusCode?: unknown; status?: unknown; lastError?: { statusCode?: unknown } } | null;
  const status = anyErr?.statusCode ?? anyErr?.status ?? anyErr?.lastError?.statusCode;
  if (status === 402) return true;
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /prepayment credits are depleted|payment required/i.test(message);
};

export const primaryProviderKey = (fromModelId: string): string => {
  const prefix = fromModelId.includes(':') ? fromModelId.split(':', 1)[0] : '';
  return prefix || 'gemini';
};

export const isPrimaryPaymentBlocked = (providerKey: string, now = Date.now()): boolean => {
  const until = paymentBlockedUntil.get(providerKey);
  if (until === undefined) return false;
  if (until <= now) {
    paymentBlockedUntil.delete(providerKey);
    return false;
  }
  return true;
};

export const resetPaymentCircuitForTests = (): void => {
  paymentBlockedUntil.clear();
};

const openPaymentCircuit = (providerKey: string, cooldownMs: number, err: unknown): void => {
  const alreadyOpen = isPrimaryPaymentBlocked(providerKey);
  paymentBlockedUntil.set(providerKey, Date.now() + cooldownMs);
  if (!alreadyOpen) {
    console.warn('[ai-fallback] primary payment required; skipping primary', {
      provider: providerKey,
      cooldownMs,
      error: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
    });
  }
};

type FallbackContext = {
  fromModelId: string;
  toModelId: string;
  task?: string;
  /** How long to skip the primary after a 402. Defaults to 10 minutes. */
  paymentCooldownMs?: number;
};

export const withFallback = (
  primary: WrappableLM,
  fallback: WrappableLM | null,
  ctx: FallbackContext,
): WrappableLM => {
  if (!fallback) return primary;
  const providerKey = primaryProviderKey(ctx.fromModelId);
  const cooldownMs = ctx.paymentCooldownMs ?? DEFAULT_PAYMENT_COOLDOWN_MS;
  const noteFailure = (err: unknown): void => {
    if (isPaymentRequiredError(err)) openPaymentCircuit(providerKey, cooldownMs, err);
  };
  return wrapLanguageModel({
    model: primary,
    middleware: {
      wrapGenerate: async ({ doGenerate, params }) => {
        if (isPrimaryPaymentBlocked(providerKey)) {
          const result = await (fallback as any).doGenerate(stripGoogleNativeTools(params));
          return markFallback(result, ctx);
        }
        try {
          return await doGenerate();
        } catch (err) {
          noteFailure(err);
          console.warn('[ai-fallback] generate primary->fallback', {
            from: ctx.fromModelId,
            to: ctx.toModelId,
            task: ctx.task ?? '?',
            error: err instanceof Error ? err.message : String(err),
          });
          const fallbackParams = stripGoogleNativeTools(params);
          const result = await (fallback as any).doGenerate(fallbackParams);
          return markFallback(result, ctx);
        }
      },
      wrapStream: async ({ doStream, params }) => {
        if (isPrimaryPaymentBlocked(providerKey)) {
          const result = await (fallback as any).doStream(stripGoogleNativeTools(params));
          return markFallback(result, ctx);
        }
        try {
          return await doStream();
        } catch (err) {
          noteFailure(err);
          console.warn('[ai-fallback] stream primary->fallback', {
            from: ctx.fromModelId,
            to: ctx.toModelId,
            error: err instanceof Error ? err.message : String(err),
          });
          const fallbackParams = stripGoogleNativeTools(params);
          const result = await (fallback as any).doStream(fallbackParams);
          return markFallback(result, ctx);
        }
      },
    },
  });
};

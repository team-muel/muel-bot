/**
 * 프로바이더 도달성 healthcheck — 부팅 시 각 설정된 프로바이더/모델에 초소형
 * generate 를 날려 muel_ai_events(source='healthcheck') 로 적재한다.
 *
 * Why: a configured provider/model ID does not prove that the routed model is
 * reachable. Check the concrete target with one small, independent probe.
 * 라우팅을 적극적으로 바꾸려면(heavy→NVIDIA 등) "이 경로로 답이 실제로
 * 돌아온다" 가 텔레메트리에 찍혀야 한다 — 추측 말고 관측.
 *
 * 설계:
 * - 폴백 없는 bare 모델(getBareTextModel)로 프로브 — 폴백이 끼면 성공이
 *   어느 프로바이더 덕인지 귀속(attribution)이 깨진다.
 * - 순차 실행(버스트 방지), 프로브당 maxOutputTokens 64 · maxRetries 0.
 * - 60초 provider deadline: 실제 요청을 abort하고, abort를 무시하는 SDK/transport도
 *   대기 루프를 막지 않게 한다. timeout은 미도달이지 모델 폐기 증거가 아니다.
 * - 실패해도 봇 기동에 영향 없음(fire-and-forget, 절대 throw 안 함).
 * - 비용: 부팅당 프로브 3~5회 × 수십 토큰 — 무시 가능.
 *
 * 판독: muel_ai_events 에서 source='healthcheck' 필터.
 *   status='success' = 해당 provider/model 로 실제 응답 도달.
 *   status='error'   = error_class/error_message 로 원인(무효 키·무효 모델ID 등) 확인.
 */

import { generateText } from 'ai';
import type { SupabaseClient } from '@supabase/supabase-js';
import { config } from './config.js';
import { getBareTextModel, getGenerationProviderOptions, type MuelModelProvider } from './modelRegistry.js';
import { classifyAiError, logMuelBackgroundAiEvent } from './muelAiEvents.js';
import { describeGroqFailure, groqFallbackReason } from './groqRouting.js';
import { isSupabaseDataApiRestricted } from './serviceRestriction.js';
import { isDeadlineExceededError, withDeadline } from './utils/deadline.js';

type Probe = { provider: MuelModelProvider; modelId: string; note: string };

/** 실제 라우팅에 쓰(일 수 있)는 프로바이더×모델 조합만 프로브한다. */
const buildProbes = (): Probe[] => {
  const probes: Probe[] = [];
  if (config.googleGenerativeAiApiKey) {
    probes.push({ provider: 'gemini', modelId: config.muelChatModel, note: 'lane-default' });
  }
  if (config.groqApiKey) {
    probes.push({ provider: 'groq', modelId: config.groqChatModel, note: 'chat-lane' });
  }
  if (config.nvidiaApiKey) {
    probes.push({ provider: 'nvidia', modelId: config.nvidiaHeavyModel, note: 'heavy-lane' });
    if (config.nvidiaModel !== config.nvidiaHeavyModel) {
      probes.push({ provider: 'nvidia', modelId: config.nvidiaModel, note: 'nvidia-fallback' });
    }
  }
  // 후보 모델 실측 (PROBE_EXTRA_MODELS="provider:modelId,..."). 레인 교체 *전에*
  // 도달성·레이턴시를 텔레메트리로 재는 용도 — env 만으로 붙였다 뗄 수 있다.
  for (const raw of (config.probeExtraModels ?? '').split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const sep = entry.indexOf(':');
    if (sep <= 0 || sep === entry.length - 1) {
      console.warn('[provider-healthcheck] malformed PROBE_EXTRA_MODELS entry, skipping:', entry);
      continue;
    }
    const provider = entry.slice(0, sep) as MuelModelProvider;
    const modelId = entry.slice(sep + 1);
    if (provider !== 'gemini' && provider !== 'nvidia' && provider !== 'groq') {
      console.warn('[provider-healthcheck] unknown provider in PROBE_EXTRA_MODELS, skipping:', entry);
      continue;
    }
    probes.push({ provider, modelId, note: 'extra-probe' });
  }
  return probes;
};

const PROBE_PROMPT = 'healthcheck ping. Reply with the single word: pong';
const PROBE_TIMEOUT_MS = 60_000;

export const runProviderHealthcheck = async (
  supabase: SupabaseClient | null,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
): Promise<void> => {
  // Optional shorter timeout for isolated regression fixtures; never disable or
  // extend the production bound by passing a malformed value.
  const deadlineMs = Number.isFinite(probeTimeoutMs) && probeTimeoutMs > 0
    ? Math.min(probeTimeoutMs, PROBE_TIMEOUT_MS) : PROBE_TIMEOUT_MS;
  if (!config.enableProviderHealthcheck) return;
  // A probe without durable telemetry cannot satisfy its observability goal.
  // Skip model spend until the Data API circuit closes again.
  if (supabase && isSupabaseDataApiRestricted()) return;
  const probes = buildProbes();
  if (probes.length === 0) return;
  console.log('[provider-healthcheck] probing', probes.map((p) => `${p.provider}:${p.modelId}`).join(', '));

  for (const probe of probes) {
    const startedAt = Date.now();
    const bare = getBareTextModel(probe.provider, probe.modelId);
    if (!bare) continue;
    const controller = new AbortController();
    try {
      // SDK cancellation is requested at the caller deadline. Racing the
      // operation itself also bounds waiting if a transport ignores abort.
      const { usage, finishReason } = await withDeadline(generateText({
        model: bare.model,
        prompt: PROBE_PROMPT,
        maxOutputTokens: 64,
        maxRetries: 0,
        abortSignal: controller.signal,
        temperature: 0,
        providerOptions: getGenerationProviderOptions(probe.provider, bare.modelId),
      }), deadlineMs, 'provider healthcheck');
      console.log('[provider-healthcheck] ok', { provider: probe.provider, model: bare.modelId, finishReason });
      if (supabase) {
        await logMuelBackgroundAiEvent(supabase, {
          source: 'healthcheck',
          status: 'success',
          taskType: 'provider_healthcheck',
          resolvedModel: { provider: probe.provider, modelId: bare.modelId, task: 'healthcheck' },
          startedAt,
          usage,
          metadata: { note: probe.note, finishReason: finishReason ?? null },
        });
      }
    } catch (err) {
      const timedOut = isDeadlineExceededError(err);
      if (timedOut) controller.abort(err);
      // Timeout classification is explicit and provider-neutral. Do not turn
      // this reachability failure into a model-not-found or fallback decision.
      // Groq provider error bodies are not recorded or echoed.
      const { errorClass, errorMessage } = timedOut
        ? { errorClass: 'probe-timeout', errorMessage: `provider healthcheck exceeded ${deadlineMs}ms` }
        : probe.provider === 'groq'
          ? { errorClass: groqFallbackReason(err) ?? 'provider-error', errorMessage: describeGroqFailure(err) }
          : classifyAiError(err);
      console.warn('[provider-healthcheck] FAILED', { provider: probe.provider, model: bare.modelId, errorClass, errorMessage });
      if (supabase) {
        await logMuelBackgroundAiEvent(supabase, {
          source: 'healthcheck',
          status: 'error',
          taskType: 'provider_healthcheck',
          resolvedModel: { provider: probe.provider, modelId: bare.modelId, task: 'healthcheck' },
          startedAt,
          errorClass,
          errorMessage,
          metadata: { note: probe.note },
        });
      }
    }
  }
};

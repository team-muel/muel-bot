import { wrapLanguageModel } from 'ai';

/** Process-local UTC budget; never stores prompts, IDs, credentials, or bodies.
 * Reserve synchronously immediately before dispatch, including failed attempts.
 * Restarts/other replicas have separate counters, not a provider-wide quota.
 */
export class GroqRequestBudget {
  private day = '';
  private count = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Requests this process has sent in the current UTC day. */
  used(): number {
    return this.day === this.now().toISOString().slice(0, 10) ? this.count : 0;
  }

  admit(limit: number, enforce: boolean): boolean {
    const day = this.now().toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.count = 0;
    }
    if (enforce && this.count >= limit) return false;
    const count = ++this.count;
    const fields = { day, count, limit };
    console.info('[groq-usage] request', fields);
    if (count === Math.ceil(limit * 0.8)) console.warn('[groq-usage] 80% daily budget reached', fields);
    if (count === limit) console.warn('[groq-usage] 100% daily budget reached', fields);
    return true;
  }
}

export const groqRequestBudget = new GroqRequestBudget();

/** Count each actual fetch dispatch, not successful generations or SDK steps.
 * A locally rejected request is represented as a structured 429 so the SDK
 * follows its ordinary error path; there is no Groq HTTP request in that case.
 */
export const makeGroqFetch = (
  budget: GroqRequestBudget,
  limit: () => number,
  enforce: () => boolean,
): typeof fetch => async (input, init) => {
  if (init?.signal?.aborted) throw init.signal.reason;
  if (!budget.admit(limit(), enforce())) {
    return Response.json({ error: { message: 'Local Groq daily request budget exhausted', type: 'rate_limit_error',
      code: 'muel_groq_daily_limit' } }, { status: 429 });
  }
  return globalThis.fetch(input, init);
};

type ErrorFields = { statusCode?: unknown; status?: unknown; responseBody?: unknown; data?: unknown };
const statusOf = (err: unknown): number | undefined => {
  if (typeof err !== 'object' || err === null) return undefined;
  const fields = err as ErrorFields;
  const status = fields.statusCode ?? fields.status;
  return typeof status === 'number' ? status : undefined;
};

const structuredModelCode = (raw: unknown): string | undefined => {
  let value: unknown = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  if (!value || typeof value !== 'object' || !('error' in value)) return undefined;
  const detail = value.error;
  if (!detail || typeof detail !== 'object' || !('code' in detail)) return undefined;
  return typeof detail.code === 'string' ? detail.code : undefined;
};

/** Only authoritative HTTP status/structured model codes; no message matching.
 * Authorization errors and resource/endpoint 404s remain provider failures.
 */
export const groqFallbackReason = (err: unknown): 'rate-limit' | 'model-unavailable' | null => {
  const status = statusOf(err);
  if (status === 429) return 'rate-limit'; // Includes the synthetic local cap response.
  if (status !== 400 && status !== 404) return null;
  const fields = err as ErrorFields;
  const code = structuredModelCode(fields.responseBody) ?? structuredModelCode(fields.data);
  return code === 'model_not_found' || code === 'model_decommissioned' ? 'model-unavailable' : null;
};

/** Do not expose provider response bodies/messages in user-facing logs. */
export const describeGroqFailure = (err: unknown): string => {
  const status = statusOf(err);
  return status === undefined ? 'Groq request failed (transport or unclassified error)'
    : `Groq request failed (HTTP ${status})`;
};

type FallbackPolicy = {
  canFallback: () => boolean;
  fromModelId: string;
  toModelId: string;
  task: string;
};

const fallbackParameters = (params: any): any => {
  // Preserve the existing wrapper's no-native-tools fallback contract. Do not
  // forward Groq-only reasoning options to Gemini.
  const { groq: _groq, ...providerOptions } = params.providerOptions ?? {};
  return { ...params, tools: undefined, toolChoice: undefined, providerOptions };
};

const markFallback = (result: any, policy: FallbackPolicy, reason: string) => ({
  ...result,
  providerMetadata: {
    ...(result.providerMetadata ?? {}),
    muel: {
      ...(result.providerMetadata?.muel ?? {}),
      fallback_used: true,
      fallback_from: policy.fromModelId,
      fallback_to: policy.toModelId,
      fallback_task: policy.task,
      fallback_reason: reason,
    },
  },
});

/** Distinct from the general all-error/payment-circuit fallback. With the
 * privacy hold or kill switch on, never send the request to a second provider.
 * Streaming errors after stream creation are intentionally not replayed.
 */
export const withGroqFallback = (primary: any, fallback: any | null, policy: FallbackPolicy): any => {
  if (!fallback) return primary;
  return wrapLanguageModel({
    model: primary,
    middleware: {
      wrapGenerate: async ({ doGenerate, params }) => {
        try {
          return await doGenerate();
        } catch (error) {
          const reason = groqFallbackReason(error);
          if (!reason || !policy.canFallback()) throw error;
          console.info('[groq-fallback]', { reason, task: policy.task });
          const result = await fallback.doGenerate(fallbackParameters(params));
          return markFallback(result, policy, reason);
        }
      },
      wrapStream: async ({ doStream, params }) => {
        try {
          return await doStream();
        } catch (error) {
          const reason = groqFallbackReason(error);
          if (!reason || !policy.canFallback()) throw error;
          console.info('[groq-fallback]', { reason, task: policy.task });
          return fallback.doStream(fallbackParameters(params));
        }
      },
    },
  });
};

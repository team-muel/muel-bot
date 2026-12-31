import assert from 'node:assert/strict';
import test from 'node:test';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createGoogle } from '@ai-sdk/google';
import { GroqRequestBudget, makeGroqFetch, withGroqFallback, groqFallbackReason } from '../../src/groqRouting.js';

process.env.DISCORD_BOT_TOKEN ||= 'groq-chat-lane-test';
const { config, parseChatProvider } = await import('../../src/config.js');
const { anyTextProviderConfigured, getLaneModel, getGeminiTextModel, getFallbackTextModel } = await import('../../src/modelRegistry.js');
const { runProviderHealthcheck } = await import('../../src/providerHealthcheck.js');
const { generateText } = await import('ai');

const isolateConfig = (t: { after: (fn: () => void) => void }) => {
  const saved = { ...config };
  t.after(() => { Object.assign(config, saved); });
  Object.assign(config, {
    chatProvider: 'groq', groqApiKey: 'fixture',
    googleGenerativeAiApiKey: null, nvidiaApiKey: null,
    probeExtraModels: null, enableProviderHealthcheck: true,
    groqDailyRequestLimit: 100, groqFallbackEnabled: true,
  });
};
const hostOf = (input: string | URL | Request) => new URL(input instanceof Request ? input.url : String(input)).hostname;

test('MUEL_CHAT_PROVIDER ignores case and never maps a typo to a real provider', t => {
  const error = t.mock.method(console, 'error', () => {});
  assert.equal(parseChatProvider(undefined), 'gemini');
  assert.equal(parseChatProvider(' Groq '), 'groq');
  assert.equal(error.mock.callCount(), 0);
  assert.equal(parseChatProvider('MINDLOGIC'), 'unavailable');
  assert.equal(parseChatProvider('grok'), 'unavailable');
  assert.equal(error.mock.callCount(), 2);
});

test('a Groq key counts as configured only when chat is routed to Groq', t => {
  isolateConfig(t);
  assert.equal(anyTextProviderConfigured(), true);
  Object.assign(config, { chatProvider: 'unavailable' });
  assert.equal(anyTextProviderConfigured(), false);
  Object.assign(config, { googleGenerativeAiApiKey: 'fixture' });
  assert.equal(getLaneModel('chat'), null, 'an unavailable or retired explicit chat lane cannot silently become Gemini');
  Object.assign(config, { chatProvider: 'groq', groqApiKey: null, googleGenerativeAiApiKey: null });
  assert.equal(anyTextProviderConfigured(), false);
});

const groqSuccess = () => Response.json({
  id: 'fixture', object: 'chat.completion', created: 1, model: 'fixture',
  choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});
const geminiSuccess = () => Response.json({
  candidates: [{ content: { role: 'model', parts: [{ text: 'pong' }] }, finishReason: 'STOP' }],
});
const errorResponse = (status: number, code?: string) => Response.json({
  error: { message: 'synthetic provider failure', type: 'invalid_request_error', ...(code ? { code } : {}) },
}, { status });

const syntheticChatModel = (budget: GroqRequestBudget, options: { hold: boolean; enabled: boolean; limit: number }) => {
  const groq = createOpenAICompatible({
    name: 'groq', baseURL: 'https://api.groq.com/openai/v1', apiKey: 'fixture',
    fetch: makeGroqFetch(budget, () => options.limit, () => !options.hold),
  });
  const gemini = createGoogle({ apiKey: 'fixture' });
  return withGroqFallback(groq('test-model'), gemini('gemini-3.6-flash'), {
    fromModelId: 'groq:test-model', toModelId: 'gemini-3.6-flash', task: 'chat',
    canFallback: () => !options.hold && options.enabled,
  });
};
const run = (model: any) => generateText({ model, prompt: 'synthetic ping', maxRetries: 0 });

test('eligible 429 or structured unavailable-model response routes only to direct Gemini', async t => {
  t.mock.method(console, 'info', () => {});
  let status = 429;
  let code: string | undefined;
  const hosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    hosts.push(hostOf(input));
    return hosts.at(-1) === 'api.groq.com' ? errorResponse(status, code) : geminiSuccess();
  });
  for (const fixture of [{ status: 429 }, { status: 404, code: 'model_not_found' }, { status: 400, code: 'model_decommissioned' }]) {
    status = fixture.status; code = fixture.code;
    hosts.length = 0;
    const result = await run(syntheticChatModel(new GroqRequestBudget(), { hold: false, enabled: true, limit: 100 }));
    assert.equal(result.text, 'pong');
    assert.equal(result.providerMetadata?.muel?.fallback_used, true);
    assert.deepEqual(hosts, ['api.groq.com', 'generativelanguage.googleapis.com']);
  }
});

test('5xx, payment, auth, ambiguous 404, network and disabled fallback never route to Gemini', async t => {
  t.mock.method(console, 'info', () => {});
  let response: () => Response;
  const hosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    hosts.push(hostOf(input));
    if (hosts.at(-1) !== 'api.groq.com') return geminiSuccess();
    return response();
  });
  for (const status of [500, 503, 402, 401, 403, 404, 400]) {
    hosts.length = 0;
    response = () => errorResponse(status, status === 403 ? 'model_permission_blocked_org' : undefined);
    await assert.rejects(run(syntheticChatModel(new GroqRequestBudget(), { hold: false, enabled: true, limit: 100 })));
    assert.deepEqual(hosts, ['api.groq.com']);
  }
  hosts.length = 0;
  response = () => { throw new TypeError('synthetic network failure'); };
  await assert.rejects(run(syntheticChatModel(new GroqRequestBudget(), { hold: false, enabled: true, limit: 100 })));
  assert.deepEqual(hosts, ['api.groq.com']);
  hosts.length = 0;
  response = () => errorResponse(429);
  await assert.rejects(run(syntheticChatModel(new GroqRequestBudget(), { hold: false, enabled: false, limit: 100 })));
  assert.deepEqual(hosts, ['api.groq.com']);
  assert.equal(groqFallbackReason({ statusCode: 403, responseBody: '{"error":{"code":"model_not_found"}}' }), null);
  assert.equal(groqFallbackReason({ statusCode: 404, message: 'model_not_found' }), null);
});

test('local cap atomically admits only the allowed requests, logs counts and resets next UTC day', async t => {
  let date = new Date('2026-12-26T23:59:58Z');
  const budget = new GroqRequestBudget(() => date);
  const info = t.mock.method(console, 'info', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  const hosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    hosts.push(hostOf(input));
    return hosts.at(-1) === 'api.groq.com' ? groqSuccess() : geminiSuccess();
  });
  const options = { hold: false, enabled: true, limit: 5 };
  const model = syntheticChatModel(budget, options);
  await Promise.all(Array.from({ length: 8 }, () => run(model)));
  assert.equal(hosts.filter(host => host === 'api.groq.com').length, 5);
  assert.equal(hosts.filter(host => host === 'generativelanguage.googleapis.com').length, 3);
  const requestLogs = info.mock.calls.filter(call => call.arguments[0] === '[groq-usage] request');
  assert.deepEqual(requestLogs.map(call => call.arguments[1]), [1, 2, 3, 4, 5].map(count => ({ day: '2026-12-26', count, limit: 5 })));
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[0]), [
    '[groq-usage] 80% daily budget reached', '[groq-usage] 100% daily budget reached',
  ]);
  options.enabled = false;
  hosts.length = 0;
  await assert.rejects(run(model));
  assert.equal(hosts.length, 0);
  date = new Date('2026-12-27T00:00:00Z');
  await run(model);
  assert.deepEqual(hosts, ['api.groq.com']);
});

test('the shared meter is count-only during hold, including requests beyond cap and 429s', async t => {
  const info = t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'warn', () => {});
  const hosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    hosts.push(hostOf(input));
    return errorResponse(429);
  });
  const model = syntheticChatModel(new GroqRequestBudget(), { hold: true, enabled: true, limit: 1 });
  await assert.rejects(run(model));
  await assert.rejects(run(model));
  assert.deepEqual(hosts, ['api.groq.com', 'api.groq.com']);
  assert.deepEqual(info.mock.calls.map(call => (call.arguments[1] as {count: number}).count), [1, 2]);
});

test('current registry keeps the hard-coded privacy hold, even with both provider keys and fallback enabled', async t => {
  isolateConfig(t);
  Object.assign(config, { googleGenerativeAiApiKey: 'fixture', groqDailyRequestLimit: 1 });
  t.mock.method(console, 'info', () => {});
  t.mock.method(console, 'warn', () => {});
  const hosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    hosts.push(hostOf(input));
    return errorResponse(429);
  });
  await assert.rejects(run(getLaneModel('chat')!.model));
  await assert.rejects(run(getLaneModel('chat')!.model));
  assert.deepEqual(hosts, ['api.groq.com', 'api.groq.com']);
  Object.assign(config, { groqApiKey: null });
  assert.equal(getLaneModel('chat'), null);
});

test('the healthcheck probes Groq when its key is set, whichever chat provider is chosen', async t => {
  isolateConfig(t);
  Object.assign(config, { chatProvider: 'unavailable', probeExtraModels: 'mindlogic:retired-model' });
  t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  const calls: Array<{ host: string; body: any }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ host: hostOf(input), body: JSON.parse(String(init?.body)) });
    return Response.json({
      id: 'fixture', object: 'chat.completion', created: 1, model: 'fixture',
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
    });
  });
  await runProviderHealthcheck(null);
  assert.deepEqual(calls.map(c => [c.host, c.body.model, c.body.reasoning_effort]), [['api.groq.com', config.groqChatModel, 'none']]);
  assert.equal(warn.mock.calls.some(call => String(call.arguments[0]).includes('unknown provider')), true);
  Object.assign(config, { groqApiKey: null });
  await runProviderHealthcheck(null);
  assert.equal(calls.length, 1);
});


test('removing the retired gateway does not add any new fallback to the Gemini summary lane', async t => {
  isolateConfig(t);
  Object.assign(config, { googleGenerativeAiApiKey: 'fixture', nvidiaEnabled: true, nvidiaApiKey: 'fixture' });
  t.mock.method(console, 'warn', () => {});
  const hosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    hosts.push(hostOf(input));
    return errorResponse(503);
  });
  const primary = getGeminiTextModel('summary');
  assert.equal(primary?.provider, 'gemini');
  await assert.rejects(run(primary!.model));
  assert.deepEqual(hosts, ['generativelanguage.googleapis.com']);
  assert.equal(getFallbackTextModel('summary')?.provider, 'nvidia', 'existing explicit fallback remains available');
  Object.assign(config, { nvidiaApiKey: null });
  assert.equal(getFallbackTextModel('summary'), null);
});


test('Gemini heavy with the existing GLM NVIDIA fallback probes the identical model once', async t => {
  isolateConfig(t);
  Object.assign(config, {
    chatProvider: 'groq', heavyProvider: 'gemini', googleGenerativeAiApiKey: 'fixture',
    nvidiaEnabled: true, nvidiaApiKey: 'fixture', nvidiaModel: 'z-ai/glm-5.3-flash',
    nvidiaHeavyModel: 'z-ai/glm-5.3-flash', groqApiKey: null,
  });
  assert.equal(getLaneModel('heavy')?.provider, 'gemini');
  assert.equal(getFallbackTextModel('heavy')?.modelId, 'nvidia:z-ai/glm-5.3-flash');
  // Inspect only the NVIDIA probe to verify de-duplication; no provider call
  // leaves the test process.
  Object.assign(config, { googleGenerativeAiApiKey: null });
  t.mock.method(console, 'log', () => {});
  const models: Array<{ host: string; model: string }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    models.push({ host: hostOf(input), model: JSON.parse(String(init?.body)).model });
    return groqSuccess();
  });
  await runProviderHealthcheck(null);
  assert.deepEqual(models, [{ host: 'integrate.api.nvidia.com', model: 'z-ai/glm-5.3-flash' }]);
});


test('a never-settling provider is aborted at the probe deadline and does not block or overwrite the next independent probe', async t => {
  isolateConfig(t);
  Object.assign(config, { googleGenerativeAiApiKey: 'fixture', groqApiKey: 'fixture' });
  const log = t.mock.method(console, 'log', () => {});
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'info', () => {});
  // withDeadline unrefs its timer; keep the isolated fixture process alive.
  const watchdog = setTimeout(() => {}, 5_000);
  t.after(() => clearTimeout(watchdog));
  const hosts: string[] = [];
  let firstSignal: AbortSignal | null | undefined;
  let finishHung: ((response: Response) => void) | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const host = hostOf(input);
    hosts.push(host);
    if (host === 'generativelanguage.googleapis.com') {
      firstSignal = init?.signal ?? (input instanceof Request ? input.signal : null);
      // An intentionally non-cooperative fixture: no abort handler; it never
      // settles within the probe's budget even after receiving cancellation.
      return new Promise<Response>(resolve => { finishHung = resolve; });
    }
    assert.equal(host, 'api.groq.com');
    assert.equal(firstSignal?.aborted, true, 'timed-out transport sees caller cancellation before continuation');
    return groqSuccess();
  });
  const rows: Array<Record<string, unknown>> = [];
  const fakeSupabase = {
    from: (table: string) => {
      assert.equal(table, 'muel_ai_events');
      return {
        insert: (row: Record<string, unknown>) => {
          rows.push(row);
          return { select: () => ({ single: async () => ({ data: { id: 'fixture' }, error: null }) }) };
        },
      };
    },
  } as unknown as Parameters<typeof runProviderHealthcheck>[0];
  await runProviderHealthcheck(fakeSupabase, 250);
  assert.deepEqual(hosts, ['generativelanguage.googleapis.com', 'api.groq.com']);
  assert.equal(firstSignal?.aborted, true);
  assert.deepEqual(rows.map(r => [r.source, r.provider, r.status, r.error_class]), [
    ['healthcheck', 'gemini', 'error', 'probe-timeout'],
    ['healthcheck', 'groq', 'success', null],
  ]);
  assert.equal(rows[0]?.error_message, 'provider healthcheck exceeded 250ms');
  assert.equal(warn.mock.calls.filter(c => c.arguments[0] === '[provider-healthcheck] FAILED').length, 1);
  assert.equal(log.mock.calls.filter(c => c.arguments[0] === '[provider-healthcheck] ok').length, 1);

  // If the non-cooperative fetch completes late, the race's loser must not
  // generate a second healthcheck row or overwrite the reported timeout.
  assert.equal(typeof finishHung, 'function');
  finishHung!(geminiSuccess());
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(rows.length, 2);
  assert.equal(log.mock.calls.filter(c => c.arguments[0] === '[provider-healthcheck] ok').length, 1);
});

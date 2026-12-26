import assert from 'node:assert/strict';
import test from 'node:test';

process.env.DISCORD_BOT_TOKEN ||= 'groq-chat-lane-test';
const { config, parseChatProvider } = await import('../../src/config.js');
const { anyTextProviderConfigured, getLaneModel } = await import('../../src/modelRegistry.js');
const { runProviderHealthcheck } = await import('../../src/providerHealthcheck.js');
const { generateText } = await import('ai');

const isolateConfig = (t: { after: (fn: () => void) => void }) => {
  const saved = { ...config };
  t.after(() => { Object.assign(config, saved); });
  Object.assign(config, {
    chatProvider: 'groq', groqApiKey: 'fixture',
    googleGenerativeAiApiKey: null, mindlogicApiKey: null, nvidiaApiKey: null,
    probeExtraModels: null, enableProviderHealthcheck: true,
  });
};
const hostOf = (input: string | URL | Request) => new URL(input instanceof Request ? input.url : String(input)).hostname;

test('MUEL_CHAT_PROVIDER ignores case and never maps a typo to a real provider', t => {
  const error = t.mock.method(console, 'error', () => {});
  assert.equal(parseChatProvider(undefined), 'gemini');
  assert.equal(parseChatProvider(' Groq '), 'groq');
  assert.equal(parseChatProvider('MINDLOGIC'), 'mindlogic');
  assert.equal(error.mock.callCount(), 0);
  assert.equal(parseChatProvider('grok'), 'unavailable');
  assert.equal(error.mock.callCount(), 1);
});

test('a Groq key counts as configured only when chat is routed to Groq', t => {
  isolateConfig(t);
  assert.equal(anyTextProviderConfigured(), true);
  Object.assign(config, { chatProvider: 'mindlogic' });
  assert.equal(anyTextProviderConfigured(), false);
  Object.assign(config, { chatProvider: 'groq', groqApiKey: null });
  assert.equal(anyTextProviderConfigured(), false);
});

test('outside the hold a failed Groq chat call falls back to Gemini', async t => {
  isolateConfig(t);
  Object.assign(config, { googleGenerativeAiApiKey: 'fixture' });
  t.mock.method(console, 'warn', () => {});
  const hosts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    hosts.push(hostOf(input));
    if (hosts.at(-1) === 'api.groq.com') return Response.json({ error: { message: 'busy' } }, { status: 503 });
    return Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'pong' }] }, finishReason: 'STOP' }] });
  });
  const { text } = await generateText({ model: getLaneModel('chat')!.model, prompt: 'ping', maxRetries: 0 });
  assert.equal(text, 'pong');
  assert.deepEqual(hosts, ['api.groq.com', 'generativelanguage.googleapis.com']);
});

test('the healthcheck probes Groq when its key is set, whichever chat provider is chosen', async t => {
  isolateConfig(t);
  Object.assign(config, { chatProvider: 'mindlogic' });
  t.mock.method(console, 'log', () => {});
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
  Object.assign(config, { groqApiKey: null });
  await runProviderHealthcheck(null);
  assert.equal(calls.length, 1);
});

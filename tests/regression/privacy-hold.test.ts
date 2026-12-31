import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isPrivacyHoldActive, isExplicitPrivacyRequest, minimizeDiscordPrompt, privacyNotice } from '../../src/privacyHold.js';

test('privacy hold is fail closed; ordinary guild conversation is not a request', () => {
  assert.equal(isPrivacyHoldActive(), true);
  const base = { directMessage: false, mentionedBot: false, repliedToBot: false, content: 'ordinary chat' };
  assert.equal(isExplicitPrivacyRequest(base), false);
  for (const override of [{ directMessage: true }, { mentionedBot: true }, { repliedToBot: true }, { content: '!muel hello' }]) {
    assert.equal(isExplicitPrivacyRequest({ ...base, ...override }), true);
  }
});
test('Discord mention identifiers are minimized', () => {
  assert.equal(minimizeDiscordPrompt('hello <@123> <@!456> <@&789> <#123>'), 'hello [사용자] [사용자] [역할] [채널]');
  assert.match(privacyNotice(true), /\/정책/);
  assert.match(privacyNotice(false), /아카이브 대상이 아니야/);
  assert.match(privacyNotice(false, false), /바로 앞 알림도 자동으로 읽지 않아/);
  assert.match(privacyNotice(false), /알림이나 다른 채널의 글은 읽지 않아/);
  assert.match(privacyNotice(true), /아카이브가 있어도 지금 AI 답변에 연결되는 것은 아니야/);
});
test('message ingress, worker reads, feedback, and direct reply have privacy gates', () => {
  const src = (p: string) => readFileSync(new URL('../../src/' + p, import.meta.url), 'utf8');
  assert.match(src('muelMessageEvents.ts'), /!isPrivacyHoldActive\(\) && message\.content/);
  assert.match(src('muelMessageEvents.ts'), /!isPrivacyHoldActive\(\) && message\.guildId/);
  assert.match(src('communityFlow.ts'), /if \(isPrivacyHoldActive\(\)\) return;[^\n]*\n  const \{ data: signal/);
  assert.match(src('memoryWorker.ts'), /if \(isPrivacyHoldActive\(\)\) return;[^\n]*\n  const supabase/);
  assert.match(src('feedbackObserver.ts'), /isPrivacyHoldActive\(\) \|\| isSupabaseDataApiRestricted/);
  assert.match(src('mentionHandler.ts'), /await handlePrivacyLimitedMention\(client, message\)/);
  assert.match(src('muelAgent.ts'), /databaseAvailable = context\.databaseAvailable && !privacyLimited/);
  assert.match(src('muelAgent.ts'), /!privacyLimited && primary\.provider === 'gemini'/);
});

test('prefixes need a word boundary and current text cannot inherit context', async () => {
  for (const content of ['!mueller', '/muelXYZ', 'ordinary !muel']) {
    assert.equal(isExplicitPrivacyRequest({ directMessage: false, mentionedBot: false, repliedToBot: false, content }), false);
  }
  const { buildMuelContextWindow } = await import('../../src/muelContextWindow.js');
  const result = await buildMuelContextWindow({
    privacyLimited: true, userText: '오늘 일정', baseSystemPrompt: 'base',
    supabase: new Proxy({} as any, { get() { throw Error('unexpected database access'); } }),
    authorName: 'SENSITIVE', sourceUserId: 'SENSITIVE', guildTopology: 'SENSITIVE',
    channelActivity: 'SENSITIVE', socialReadSection: 'SENSITIVE',
    history: [{ id: 'old', role: 'user', parts: [{type: 'text', text: 'SENSITIVE'}, {type: 'image', image: 'SENSITIVE'}] } as any],
  });
  assert.deepEqual(result.messages, [{ role: 'user', content: [{type: 'text', text: '오늘 일정'}] }]);
  assert.doesNotMatch(result.system, /SENSITIVE/);
  assert.equal(result.hasImage || result.toolsEnabled, false);
});

test('the scheduled inbox poller never reads memos while processing is paused', async () => {
  const { ingestPendingUserMemos } = await import('../../src/userMemoIngest.js');
  let reads = 0;
  const client = { from() { reads++; throw new Error('unexpected read'); } };
  assert.equal(await ingestPendingUserMemos(client as any), 0);
  assert.equal(reads, 0);
});

test('stale hub activation controls are refused without any database action', async () => {
  const { handleMuelActionButton } = await import('../../src/actionConfirmations.js');
  const id = '123456789012345678';
  let response = '';
  await handleMuelActionButton(new Proxy({} as any, { get() { throw Error('unexpected access'); } }), {
    customId: `muel:action:hub_on:${id}:${id}`, user: { id }, channelId: id, guildId: id,
    memberPermissions: { has: () => true }, reply: async (data: any) => { response = data.embeds[0].data.description; },
  } as any);
  assert.match(response, /만료/);
});

test('both command transports advertise the hold, HTTP does not promise gateway-only actions', async () => {
  const { commandHelp } = await import('../../src/commandHelp.js');
  for (const http of [false, true]) {
    const text = commandHelp('https://example.invalid', http);
    assert.match(text, /개인정보/);
    assert.match(text, /현재 질문/);
    assert.equal(text.includes('/롤링페이퍼'), !http);
  }
});

test('all secondary Weave producers stop before embedding or persistence', async (t) => {
  const { insertWeaveNode } = await import('../../src/weaveNodes.js');
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('unexpected fetch'); });
  let calls = 0;
  const client = { rpc: async () => { calls++; return { data: 'unexpected' }; } };
  for (const sourceKind of ['community_post', 'community_video', 'research_report', 'auto_memo', 'user_memo', 'dream', 'subscription_signal'] as const) {
    for (const embedding of [undefined, [0.5]]) {
      assert.equal(await insertWeaveNode({ sourceKind, body: 'synthetic text', client: client as any, embedding }), null);
    }
  }
  assert.equal(calls, 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test('limited prompts do not reach a second provider or a database, even on errors', async t => {
  const { config, parseChatProvider } = await import('../../src/config.js');
  const { generateMuelReply } = await import('../../src/muelAgent.js');
  const { privateChatConfigured } = await import('../../src/modelRegistry.js');
  const saved = { chatProvider: config.chatProvider, googleGenerativeAiApiKey: config.googleGenerativeAiApiKey, groqApiKey: config.groqApiKey, groqDailyRequestLimit: config.groqDailyRequestLimit, groqFallbackEnabled: config.groqFallbackEnabled };
  t.after(() => { Object.assign(config, saved); });
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  let success = false;
  let failureStatus = 503;
  const calls: string[] = [];
  const payloads: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(new URL(input instanceof Request ? input.url : String(input)).hostname);
    payloads.push(input instanceof Request ? await input.clone().text() : typeof init?.body === 'string' ? init.body : '');
    if (success) return Response.json({
      id: 'fixture', object: 'chat.completion', created: 1, model: 'fixture',
      choices: [{ index: 0, message: { role: 'assistant', content: '반가워요.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
    });
    return Response.json({ error: { message: 'synthetic failure', code: failureStatus, status: 'UNAVAILABLE' } }, { status: failureStatus });
  });
  Object.assign(config, { googleGenerativeAiApiKey: 'fixture', groqApiKey: 'fixture' });
  const run = () => generateMuelReply({ mode: 'text-only', userText: '간단한 봄맞이 인사말을 짧은 문장 세 개로 제안해 줘.' });
  const hosts = { gemini: 'generativelanguage.googleapis.com', groq: 'api.groq.com' };
  for (const provider of ['gemini', 'groq'] as const) {
    Object.assign(config, { chatProvider: provider });
    assert.ok(privateChatConfigured());
    calls.length = 0;
    await assert.rejects(run, /LLM All Failed/);
    assert.deepEqual(calls, [hosts[provider]]);
  }
  // Both an actual 429 and the local budget threshold keep the privacy route
  // single-provider; the hold is count-only, so no local bypass to Gemini.
  Object.assign(config, { chatProvider: 'groq', groqDailyRequestLimit: 1, groqFallbackEnabled: true });
  failureStatus = 429;
  calls.length = 0;
  await assert.rejects(run, /LLM All Failed/);
  await assert.rejects(run, /LLM All Failed/);
  assert.deepEqual(calls, ['api.groq.com', 'api.groq.com']);
  failureStatus = 503;
  calls.length = 0;
  Object.assign(config, { chatProvider: parseChatProvider('mindlogic') });
  assert.equal(privateChatConfigured(), false);
  await assert.rejects(run, /provider-unavailable/);
  assert.deepEqual(calls, []);
  Object.assign(config, { chatProvider: 'groq', groqApiKey: null });
  assert.equal(privateChatConfigured(), false);
  await assert.rejects(run, /provider-unavailable/);
  assert.deepEqual(calls, []);
  success = true;
  calls.length = 0;
  Object.assign(config, { chatProvider: 'groq', groqApiKey: 'fixture' });
  const currentQuestion = '이 알림이 왜 생긴 거야?';
  // Even if a caller accidentally supplies archive data to the text-only
  // request at runtime, it must never reach a provider or a database.
  const groqReply = await generateMuelReply({
    mode: 'text-only', userText: currentQuestion,
    history: [{ id: 'old', role: 'assistant', parts: [{ type: 'text', text: 'SYNTHETIC_PRIVATE_OLD_ALERT' }] }],
    authorName: 'SYNTHETIC_PRIVATE_AUTHOR',
    supabase: new Proxy({}, { get() { throw Error('unexpected database access'); } }),
  } as unknown as Parameters<typeof generateMuelReply>[0]);
  assert.equal(groqReply.text, '반가워요.');
  assert.equal(groqReply.provider, 'groq');
  assert.deepEqual(calls, ['api.groq.com']);
  const body = payloads.at(-1)!;
  assert.ok(body.length > 0);
  assert.doesNotMatch(body, /SYNTHETIC_PRIVATE_/);
  const messages = (JSON.parse(body) as { messages: Array<{ role: string; content: unknown }> }).messages;
  const system = messages.filter(message => message.role === 'system').map(message => JSON.stringify(message.content)).join('\n');
  const user = messages.filter(message => message.role === 'user');
  assert.equal(user.length, 1);
  assert.match(JSON.stringify(user[0]!.content), /이 알림이 왜 생긴 거야/);
  assert.equal(messages.some(message => message.role === 'assistant' || message.role === 'tool'), false);
  assert.match(system, /natural casual 반말/);
  assert.match(system, /does not make that conversation accessible to the AI/);
  assert.match(system, /minimum non-sensitive detail/);
  assert.match(system, /not the entire transcript/);
});

test('legacy social eval is blocked before any DB read on active privacy hold even if enabled', async t => {
  const { config } = await import('../../src/config.js');
  const { runSocialEval } = await import('../../src/socialEval.js');
  const old = config.enableSocialEval;
  t.after(() => { config.enableSocialEval = old; });
  config.enableSocialEval = true;
  let reads = 0;
  const db = new Proxy({}, { get() { reads++; throw new Error('unexpected DB access'); } });
  const net = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected provider call'); });
  await runSocialEval(db as any);
  assert.equal(reads, 0);
  assert.equal(net.mock.callCount(), 0);
});

test('synthetic social evaluator uses only static prompt and committed fake fixtures; mock labels do not imply model validation', async t => {
  const net = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected provider call'); });
  const { syntheticEvalPrompts, runSyntheticSocialEval, SYNTHETIC_GEMINI_CANDIDATE } = await import('../../src/socialEvalSynthetic.js');
  const prompts = syntheticEvalPrompts();
  assert.equal(prompts.length, 5);
  for (const prompt of prompts) {
    assert.deepEqual(Object.keys(prompt).sort(), ['id', 'messages', 'system']);
    assert.equal(prompt.messages.length, 1);
    assert.equal(prompt.messages[0]?.role, 'user');
    assert.match(prompt.system, /Use only the current request/);
  }
  const candidate = runSyntheticSocialEval();
  assert.equal(candidate.candidateModel, SYNTHETIC_GEMINI_CANDIDATE);
  assert.equal(candidate.passed, 5);
  assert.equal(runSyntheticSocialEval('synthetic-reference-mock').passed, 5);
  assert.equal(runSyntheticSocialEval('gemini-candidate-mock', 'negative').passed, 0);
  assert.equal(candidate.modelQualityVerified, false);
  assert.equal(candidate.productionGroqValidated, false);
  assert.equal(candidate.providerCalls, 0);
  assert.equal(candidate.databaseCalls, 0);
  assert.throws(() => runSyntheticSocialEval('gemini-candidate-mock', 'expected', 'unreviewed-model'));
  assert.throws(() => runSyntheticSocialEval('unreviewed-label' as any));
  assert.throws(() => runSyntheticSocialEval('gemini-candidate-mock', 'live-input' as any));
  assert.equal(net.mock.callCount(), 0);
  // Prevent a future transitive production adapter being imported into this offline mode.
  const source = readFileSync(new URL('../../src/socialEvalSynthetic.ts', import.meta.url), 'utf8');
  assert.deepEqual([...source.matchAll(/^import .*? from ['"]([^'"]+)['"]/gm)].map(x => x[1]), ['./privacyHold.js']);
});

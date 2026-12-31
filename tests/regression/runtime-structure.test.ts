import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildGomdoriGlobalCommands, buildMuelGlobalCommands, registerMuelMailboxCommand, mailboxRegistrationRequested, registerMuelWikiCommand, wikiRegistrationRequested, registerMuelFakeAiCommand, fakeAiRegistrationRequested, getCommandRegistrationStatus } from '../../src/discordCommandRegistry.js';
import { config } from '../../src/config.js';
import { buildFakeAiSlashCommand } from '../../src/fakeAiGame.js';
import { safeDiscordEvent } from '../../src/discordEventSafety.js';
import {
  buildRuntimeStatus,
  type RuntimeStatusSnapshot,
} from '../../src/runtimeStatus.js';
import { mapWithConcurrency } from '../../src/utils/concurrency.js';

const muelCommands = buildMuelGlobalCommands();
const muelNames = muelCommands.map((command) => command.name);
assert.deepEqual(muelNames, [
  '도움말',
  '가짜ai',
  '편지함',
  '위키',
  '개인정보',
  '구독',
  'ping',
  '메모',
  '허브',
  '롤링페이퍼',
  '환영',
  '오늘의질문',
  '반복공지',
  '뮤엘',
]);
assert.equal(new Set(muelNames).size, muelNames.length, 'Muel command names must be unique');
const fakeAi = muelCommands.find(c => c.name === '가짜ai');
assert.deepEqual(fakeAi?.contexts, [1], 'fake AI must stay BOT_DM only');
assert.deepEqual(fakeAi?.integration_types, [0], 'fake AI does not enable a new user-install scope');
assert.deepEqual(muelCommands.find(command => command.name === '편지함')?.contexts, [1], 'mailbox registration is BOT_DM only');

const gomdoriNames = buildGomdoriGlobalCommands().map((command) => command.name);
assert.deepEqual(gomdoriNames, ['ping', '게임', '도감']);

let active = 0;
let peak = 0;
const completed: number[] = [];
const results = await mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (value) => {
  active += 1;
  peak = Math.max(peak, active);
  await new Promise((resolve) => setTimeout(resolve, value % 2 === 0 ? 4 : 1));
  completed.push(value);
  active -= 1;
  return value * 10;
});

assert.equal(peak, 2, 'worker count must respect the configured limit');
assert.deepEqual(results, [0, 10, 20, 30, 40, 50], 'result order must match input order');
assert.notDeepEqual(completed, [0, 1, 2, 3, 4, 5], 'workers should make independent progress');
assert.deepEqual(await mapWithConcurrency([], 0, async () => 1), []);

const eventErrors: Array<{ name: string; error: unknown }> = [];
await assert.doesNotReject(() => safeDiscordEvent(
  'MessageCreate',
  async () => { throw new Error('representative handler rejection'); },
  (name, error) => { eventErrors.push({ name, error }); },
));
assert.equal(eventErrors.length, 1);
assert.equal(eventErrors[0]?.name, 'MessageCreate');

const baseSnapshot: RuntimeStatusSnapshot = {
  muelReady: true,
  muelLoginError: null,
  gomdoriConfigured: false,
  gomdoriReady: true,
  gomdoriLoginError: null,
  enableYoutubeMonitor: true,
  llmConfigured: true,
  youtubeMonitor: { lastTickStatus: 'ok', lastTickMessage: null } as RuntimeStatusSnapshot['youtubeMonitor'],
  jobWorker: { lastError: null } as RuntimeStatusSnapshot['jobWorker'],
  commands: { lastError: null } as RuntimeStatusSnapshot['commands'],
  gomdoriCommands: { lastError: null } as RuntimeStatusSnapshot['gomdoriCommands'],
  supabaseRestriction: { active: false } as RuntimeStatusSnapshot['supabaseRestriction'],
  archivist: { enabled: false, ready: true, lastError: null } as RuntimeStatusSnapshot['archivist'],
};

const statusCases: Array<{
  name: string;
  patch: Partial<RuntimeStatusSnapshot>;
  reason: string;
  forbiddenDetail?: string;
}> = [
  { name: 'Muel login', patch: { muelLoginError: 'secret login detail' }, reason: 'muel_login_error', forbiddenDetail: 'secret login detail' },
  { name: 'worker', patch: { jobWorker: { lastError: 'db.internal/path' } as RuntimeStatusSnapshot['jobWorker'] }, reason: 'job_worker_error', forbiddenDetail: 'db.internal/path' },
  { name: 'YouTube', patch: { youtubeMonitor: { lastTickStatus: 'error', lastTickMessage: 'upstream detail' } as RuntimeStatusSnapshot['youtubeMonitor'] }, reason: 'youtube_monitor_error', forbiddenDetail: 'upstream detail' },
  { name: 'LLM', patch: { llmConfigured: false }, reason: 'llm_not_configured' },
  { name: 'Muel commands', patch: { commands: { lastError: 'command raw error' } as RuntimeStatusSnapshot['commands'] }, reason: 'command_registration_error', forbiddenDetail: 'command raw error' },
  { name: 'Gomdori commands', patch: { gomdoriCommands: { lastError: 'gomdori raw error' } as RuntimeStatusSnapshot['gomdoriCommands'] }, reason: 'command_registration_error', forbiddenDetail: 'gomdori raw error' },
  { name: 'Supabase', patch: { supabaseRestriction: { active: true, reason: 'raw restriction' } as RuntimeStatusSnapshot['supabaseRestriction'] }, reason: 'supabase_data_api_restricted', forbiddenDetail: 'raw restriction' },
  { name: 'Archivist', patch: { archivist: { enabled: true, ready: false, lastError: 'schema.internal' } as RuntimeStatusSnapshot['archivist'] }, reason: 'archivist_not_ready', forbiddenDetail: 'schema.internal' },
];

for (const testCase of statusCases) {
  const status = buildRuntimeStatus({ ...baseSnapshot, ...testCase.patch });
  assert.ok(status.degradedReasons.includes(testCase.reason), `${testCase.name} reason missing`);
  if (testCase.forbiddenDetail) {
    assert.ok(
      status.degradedReasons.every((reason) => !reason.includes(testCase.forbiddenDetail!)),
      `${testCase.name} leaked raw detail`,
    );
  }
}

const optionalGomdori = buildRuntimeStatus({
  ...baseSnapshot,
  gomdoriConfigured: false,
  gomdoriReady: false,
});
assert.ok(!optionalGomdori.degradedReasons.includes('gomdori_not_ready'));

const sourceRoot = join(process.cwd(), 'src');
const indexSource = readFileSync(join(sourceRoot, 'index.ts'), 'utf8');
const httpServerSource = readFileSync(join(sourceRoot, 'runtimeHttpServer.ts'), 'utf8');
const runtimeStatusSource = readFileSync(join(sourceRoot, 'runtimeStatus.ts'), 'utf8');
const runtimeServicesSource = readFileSync(join(sourceRoot, 'runtimeServices.ts'), 'utf8');
const muelLifecycleSource = readFileSync(join(sourceRoot, 'muelClientLifecycle.ts'), 'utf8');
const muelInteractionSource = readFileSync(join(sourceRoot, 'muelInteractionEvents.ts'), 'utf8');
const muelMessageSource = readFileSync(join(sourceRoot, 'muelMessageEvents.ts'), 'utf8');
const gomdoriRuntimeSource = readFileSync(join(sourceRoot, 'gomdoriClientRuntime.ts'), 'utf8');
const memoryWorkerSource = readFileSync(join(sourceRoot, 'memoryWorker.ts'), 'utf8');
const webSubSource = readFileSync(join(sourceRoot, 'youtubeWebSub.ts'), 'utf8');
const youtubeLifecycleSource = readFileSync(join(sourceRoot, 'youtubeLifecycle.ts'), 'utf8');
const rollingPaperSource = readFileSync(join(sourceRoot, 'rollingPaperHandler.ts'), 'utf8');
const archivistWorkersSource = readFileSync(join(sourceRoot, 'archivist', 'workers.ts'), 'utf8');
const archivistStoreSource = readFileSync(join(sourceRoot, 'archivist', 'store.ts'), 'utf8');
const archivistIndexSource = readFileSync(join(sourceRoot, 'archivist', 'index.ts'), 'utf8');

assert.match(indexSource, /startRuntimeHttpServer\(\{/);
assert.match(indexSource, /buildRuntimeStatus\(collectRuntimeStatus\(\{/);
assert.doesNotMatch(
  indexSource,
  /getYouTubeMonitorStatus|getJobWorkerStatus|getSupabaseRestrictionStatus|getArchivistStatus|getCommandRegistrationStatus/,
  'index must not own dependency readiness aggregation',
);
assert.doesNotMatch(indexSource, /Events\.(InteractionCreate|MessageCreate|GuildMemberAdd)/);
assert.match(runtimeStatusSource, /export const collectRuntimeStatus/);
assert.match(runtimeStatusSource, /export const buildRuntimeStatus/);
assert.match(muelInteractionSource, /onSafeDiscordEvent/);
assert.match(muelMessageSource, /onSafeDiscordEvent/);
assert.match(gomdoriRuntimeSource, /onSafeDiscordEvent/);
assert.match(muelLifecycleSource, /onceSafeDiscordEvent/);
assert.match(gomdoriRuntimeSource, /onceSafeDiscordEvent/);
assert.match(muelLifecycleSource, /await startRuntimeServices\(readyClient\)/);
assert.ok(
  muelLifecycleSource.indexOf('await startRuntimeServices(readyClient)')
    < muelLifecycleSource.indexOf('if (config.registerDiscordCommandsOnReady)'),
  'runtime services must start before optional command registration',
);
assert.doesNotMatch(muelLifecycleSource, /loginError\s*=/);
assert.doesNotMatch(gomdoriRuntimeSource, /loginError\s*=/);
assert.match(readFileSync(join(sourceRoot, 'config.ts'), 'utf8'), /REGISTER_DISCORD_COMMANDS_ON_READY/);
assert.doesNotMatch(indexSource, /http\.createServer/);
assert.match(httpServerSource, /createRuntimeHttpServer/);
assert.match(httpServerSource, /import type \{ RuntimeStatus \} from '\.\/runtimeStatus\.js'/);
assert.match(httpServerSource, /\/admin\/reregister-commands/);
assert.match(httpServerSource, /\/archive\/openapi\.json/);
assert.ok(
  runtimeServicesSource.indexOf('await startArchivist(client)')
    < runtimeServicesSource.indexOf('startYouTubeMonitor(client)'),
  'Archivist Data API preflight must run before other background services',
);
assert.doesNotMatch(memoryWorkerSource, /runMemoryWorkerLoop|claim_pending_jobs/);
assert.match(memoryWorkerSource, /memoryJobPayloadSchema\.parse/);
assert.match(webSubSource, /mapWithConcurrency/);
assert.match(youtubeLifecycleSource, /mapWithConcurrency/);
assert.match(rollingPaperSource, /resolveUserNames/);
assert.match(rollingPaperSource, /new Set\(ids\)/);
const registryLoopStart = archivistWorkersSource.indexOf('for (const channel of baseChannels) {');
const registeredRepairStart = archivistWorkersSource.indexOf('await repairRegisteredThreadStarters(client, store);');
assert.ok(registryLoopStart >= 0 && registeredRepairStart > registryLoopStart);
assert.doesNotMatch(
  archivistWorkersSource.slice(registryLoopStart, registeredRepairStart),
  /backfillThreadStarter|channels\.fetch|fetchStarterMessage/,
  'channel registry persistence must remain free of Discord REST/message repair calls',
);
assert.match(
  archivistWorkersSource,
  /const threads = await collectArchivedThreads[\s\S]*await store\.upsertChannel\(channel\);[\s\S]*await backfillThreadStarter\(store, channel\);/,
  'archived thread registry discovery must also repair missing starters',
);
assert.match(
  archivistWorkersSource,
  /thread\.messages\.fetch\(\{ around: thread\.id, limit: 3, cache: true \}\)/,
  'thread starter repair must use Discord native around pagination',
);
assert.match(
  archivistWorkersSource,
  /guild\.channels\.cache\.values\(\)[\s\S]*await store\.upsertChannel\(channel\)[\s\S]*collectArchivedThreads/,
  'Archivist must persist the cached channel registry before archived-thread REST enumeration',
);
assert.match(
  archivistWorkersSource,
  /for \(const channel of baseChannels\)[\s\S]*await backfillChannel\(store, channel\)[\s\S]*collectArchivedThreads/,
  'cached channels and active threads must heal before archived-thread enumeration',
);
assert.match(
  archivistWorkersSource,
  /backfillThreadStarter[\s\S]*messages\.fetch\(\{ around: thread\.id/,
  'public/news thread starter gaps must be repaired through Discord message pagination',
);
assert.match(
  archivistWorkersSource,
  /repairRegisteredThreadStarters[\s\S]*client\.channels\.fetch\(channelId\)/,
  'registered historical thread gaps must be repairable by channel id',
);
assert.match(
  archivistWorkersSource,
  /mapWithConcurrency\(missingIds, 2,[\s\S]*withDeadline/,
  'historical starter repair must be concurrency-bounded and deadline-bounded',
);
assert.match(
  archivistWorkersSource,
  /await repairRegisteredThreadStarters\(client, store\);[\s\S]*await reconcileRegisteredThreadHistories\(client, store\);[\s\S]*collectArchivedThreads/,
  'starter repair and full thread-history reconciliation must run before broad archived-thread enumeration',
);
assert.match(
  archivistWorkersSource,
  /reconcileRegisteredThreadHistories[\s\S]*messages\.fetch\(\{ around: channelId, limit: 100[\s\S]*messages\.fetch\(\{ after: pageCursor, limit: 100/,
  'historical thread reconciliation must use Discord native starter-anchored around/after pagination',
);
assert.match(
  archivistWorkersSource,
  /pageMode === 'around'[\s\S]*\? !advanced[\s\S]*page\.size < 100 \|\| !advanced/,
  'a short around-page must not be treated as terminal history evidence',
);
assert.match(
  archivistWorkersSource,
  /saveThreadHistoryReconcileState\(channelId, pageCursor, done\)/,
  'thread-history reconciliation must persist a resumable cursor and completion state',
);
assert.match(
  archivistWorkersSource,
  /channel\.type === ChannelType\.GuildPublicThread[\s\S]*ChannelType\.GuildNewsThread/,
  'starter repair must be gated by Discord public/news thread enum types rather than the convenience isThread predicate',
);
assert.doesNotMatch(
  archivistWorkersSource,
  /backfillThreadStarter[\s\S]{0,600}channel\.isThread\(\)/,
  'starter repair must not depend on BaseChannel.isThread() as its runtime gate',
);
const projection = readFileSync(join(sourceRoot, 'archivist', 'richPayload.ts'), 'utf8');
const replacement = readFileSync(join(process.cwd(), 'supabase/migrations/20261213031100_archive_rich_payload.sql'), 'utf8');
assert.match(projection, /message\.embeds\.map[\s\S]*serializeEmbed/);
assert.match(projection, /message\.components[\s\S]*serializeComponent/);
assert.match(projection, /projectRichText[\s\S]*collectComponentText/);
assert.match(archivistStoreSource, /ingestMessage[\s\S]*replaceRichPayloads\(\[message\]\)/);
assert.match(archivistStoreSource, /ingestEmbedBackfillPage[\s\S]*replaceRichPayloads\(owned\)/);
assert.match(archivistStoreSource, /rpc\('replace_rich_payloads'[\s\S]*Array.from\(owned.values\(\), richPayload\)/);
assert.match(replacement, /m.guild_id = p_guild_id[\s\S]*m.tombstoned is false[\s\S]*for update;[\s\S]*if not found then continue;/);
assert.match(replacement, /insert into archive.message_embeds[\s\S]*insert into archive.message_components/);
assert.doesNotMatch(archivistStoreSource, /\.from\('messages'\)\.update\(\{\s*\}\)/);
assert.match(
  archivistWorkersSource,
  /rich payload reconcile page[\s\S]*saveEmbedReconcileState/,
  'rich payload reconciliation must persist a resumable cursor',
);
assert.match(
  archivistWorkersSource,
  /channel\.messages\.fetch\(\{ limit: 100,[\s\S]*before: cursor/,
  'embed reconciliation must use Discord native reverse message pagination',
);
assert.match(
  archivistWorkersSource,
  /for \(let pageNo = 0; pageNo < 10; pageNo \+= 1\)/,
  'embed reconciliation must yield after a bounded page slice so one channel cannot monopolize the queue',
);
assert.match(
  archivistStoreSource,
  /listMissingComponentsV2MessageIds[\s\S]*32768n[\s\S]*message_components/,
  'historical Components V2 repair must target archived IsComponentsV2 messages missing structured components',
);
assert.match(
  archivistWorkersSource,
  /repairComponentsV2ByMessageId[\s\S]*channel\.messages\.fetch\(messageId\)[\s\S]*ingestEmbedBackfillPage\(\[message\]\)/,
  'Components V2 repair must use exact Discord message fetches before broad history pagination',
);
assert.match(
  archivistStoreSource,
  /listEmbedReconcileChannels[\s\S]*\.order\('updated_at', \{ ascending: true \}\)/,
  'pending embed channels must rotate by least-recently-processed channel',
);
assert.match(
  archivistIndexSource,
  /startEmbedReconcileWorker\(client, store\)/,
  'Archivist startup must launch the embed reconciliation worker',
);

assert.equal(mailboxRegistrationRequested(undefined), false);
assert.equal(mailboxRegistrationRequested('false'), false);
assert.equal(mailboxRegistrationRequested('1'), false);
assert.equal(mailboxRegistrationRequested('true'), true);
const applicationId = '100000000000000001';
const mailboxManifest = muelCommands.find(c => c.name === '편지함')!;
let mailboxPosts = 0;
const registrationReply = {
  name: '편지함', type: 1, contexts: [1], integration_types: [1, 0],
  options: [{ name: '동작', type: 3, required: false, choices: [{name:'보기',value:'view'},{name:'켜기',value:'enable'},{name:'끄기',value:'disable'}] }],
};
const mailboxRest = {
  async post(route: string, opts: { body: unknown }) {
    mailboxPosts++;
    assert.equal(route, `/applications/${applicationId}/commands`);
    assert.deepEqual(opts.body, mailboxManifest);
    return registrationReply;
  },
};
await registerMuelMailboxCommand(applicationId, mailboxRest as any);
assert.equal(mailboxPosts, 1, 'exactly one global command POST');
for (const result of [
  { ...registrationReply, contexts: [0, 1] },
  { ...registrationReply, options: [{ name: '끄기', type: 3 }] },
  { ...registrationReply, options: [{ ...registrationReply.options[0], required: true }] },
  { ...registrationReply, options: [{ ...registrationReply.options[0], choices: [{name:'보기',value:'view'}] }] },
  { ...registrationReply, name: '구독' },
]) {
  await assert.rejects(registerMuelMailboxCommand(applicationId, { post: async () => result } as any), /failed or unverified/);
}
const muelLifecycle = readFileSync(join(sourceRoot, 'muelClientLifecycle.ts'), 'utf8');
const gomdoriLifecycle = readFileSync(join(sourceRoot, 'gomdoriClientRuntime.ts'), 'utf8');
assert.match(muelLifecycle, /else if \(mailboxRegistrationRequested\(process\.env\.REGISTER_MUEL_MAILBOX_COMMAND_ON_READY\)\)/);
assert.doesNotMatch(gomdoriLifecycle, /REGISTER_MUEL_MAILBOX_COMMAND_ON_READY|registerMuelMailboxCommand/);
console.log('✅ scoped mailbox registration: one POST, manifest verification and default-off');
console.log('✅ runtime structure, containment, and readiness contracts');

assert.equal(wikiRegistrationRequested(undefined),false);
assert.equal(wikiRegistrationRequested('false'),false);
assert.equal(wikiRegistrationRequested('true'),true);
const wikiCommand=muelCommands.find(c=>c.name==='위키')!;
let wikiPosts=0;
await registerMuelWikiCommand(applicationId,{async post(route:string,opts:{body:unknown}){
  wikiPosts++;assert.equal(route,`/applications/${applicationId}/commands`);assert.deepEqual(opts.body,wikiCommand);return wikiCommand;
}} as any);
assert.equal(wikiPosts,1);
await assert.rejects(registerMuelWikiCommand(applicationId,{post:async()=>({...wikiCommand,contexts:[0]})} as any),/failed or unverified/);
await assert.rejects(registerMuelWikiCommand(applicationId,{post:async()=>({...wikiCommand,options:('options' in wikiCommand ? wikiCommand.options?.slice(1) : [])})} as any),/failed or unverified/);
assert.doesNotMatch(gomdoriLifecycle,/REGISTER_MUEL_WIKI_COMMAND_ON_READY|registerMuelWikiCommand/);

assert.equal(fakeAiRegistrationRequested(undefined), false);
assert.equal(fakeAiRegistrationRequested('false'), false);
assert.equal(fakeAiRegistrationRequested('1'), false);
assert.equal(fakeAiRegistrationRequested('TRUE'), false);
assert.equal(fakeAiRegistrationRequested('true'), true);
assert.equal(fakeAiRegistrationRequested(' true '), true);

const fakeAiManifest = buildFakeAiSlashCommand();
assert.deepEqual(fakeAiManifest, fakeAi, 'single upsert and Muel gateway manifest must be identical');
const fakeAiOption = fakeAiManifest.options![0];
const fakeAiReply = {
  ...fakeAiManifest, application_id: applicationId, id: '100000000000000002',
  default_member_permissions: null, nsfw: false, version: '100000000000000003',
};
let fakeAiPosts = 0;
await registerMuelFakeAiCommand(applicationId, {
  async post(route: string, opts: { body: unknown }) {
    fakeAiPosts++;
    assert.equal(route, '/applications/' + applicationId + '/commands');
    assert.deepEqual(opts.body, fakeAiManifest);
    return fakeAiReply;
  },
} as any);
assert.equal(fakeAiPosts, 1, 'only one Muel application-global POST');
assert.equal(getCommandRegistrationStatus().lastError, null);
assert.ok(getCommandRegistrationStatus().registered.includes(fakeAiManifest.name));

for (const result of [
  null,
  { ...fakeAiReply, application_id: '100000000000000009' },
  { ...fakeAiReply, guild_id: '100000000000000009' },
  { ...fakeAiReply, id: undefined },
  { ...fakeAiReply, name: '구독' },
  { ...fakeAiReply, description: 'changed' },
  { ...fakeAiReply, type: 2 },
  { ...fakeAiReply, contexts: [0, 1] },
  { ...fakeAiReply, contexts: [2] },
  { ...fakeAiReply, integration_types: [0, 1] },
  { ...fakeAiReply, integration_types: [1] },
  { ...fakeAiReply, default_member_permissions: '8' },
  { ...fakeAiReply, nsfw: true },
  { ...fakeAiReply, dm_permission: false },
  { ...fakeAiReply, name_localizations: { en: 'game' } },
  { ...fakeAiReply, options: [] },
  { ...fakeAiReply, options: [fakeAiOption, fakeAiOption] },
  { ...fakeAiReply, options: [{ ...fakeAiOption, type: 5 }] },
  { ...fakeAiReply, options: [{ ...fakeAiOption, required: true }] },
  { ...fakeAiReply, options: [{ ...fakeAiOption, autocomplete: true }] },
  { ...fakeAiReply, options: [{ ...fakeAiOption, max_length: 1 }] },
  { ...fakeAiReply, options: [{ ...fakeAiOption, description: 'changed' }] },
  { ...fakeAiReply, options: [{ ...fakeAiOption, choices: [{ name: '켜기', value: 'on' }] }] },
  { ...fakeAiReply, options: [{ ...fakeAiOption, choices: [{ name: '끄기', value: 'off' }, { name: '켜기', value: 'on' }] }] },
  { ...fakeAiReply, options: [{ ...fakeAiOption, choices: [{ name: '끄기', value: 'off', name_localizations: { en: 'on' } }] }] },
]) {
  await assert.rejects(registerMuelFakeAiCommand(applicationId, { post: async () => result } as any), /failed or unverified/);
  assert.equal(getCommandRegistrationStatus().lastError, 'fake AI command registration failed or unverified');
}

await assert.rejects(registerMuelFakeAiCommand(applicationId, {
  async post() { throw new Error('synthetic secret response payload'); },
} as any), (error: unknown) => error instanceof Error &&
  error.message === 'fake AI command registration failed or unverified');
assert.doesNotMatch(getCommandRegistrationStatus().lastError!, /synthetic secret/);

// HTTP mode must neither publish Fake AI in a broad registration manifest nor
// permit a direct narrow upsert (there is no HTTP gameplay handler).
const oldHttpInteractions = config.enableHttpInteractions;
try {
  config.enableHttpInteractions = true;
  assert.ok(!buildMuelGlobalCommands().some(command => command.name === fakeAiManifest.name));
  await assert.rejects(registerMuelFakeAiCommand(applicationId, {
    async post() { fakeAiPosts++; return fakeAiReply; },
  } as any), /failed or unverified/);
  assert.equal(fakeAiPosts, 1, 'HTTP mode must reject before any REST call');
} finally {
  config.enableHttpInteractions = oldHttpInteractions;
}
assert.match(muelLifecycle,
  /else if \(!config\.enableHttpInteractions && fakeAiRegistrationRequested\(process\.env\.REGISTER_MUEL_FAKE_AI_COMMAND_ON_READY\)\)/);
const registrationOrder = [
  'if (config.registerDiscordCommandsOnReady)',
  'process.env.REGISTER_MUEL_SUPPORT_COMMAND_ON_READY',
  'process.env.REGISTER_MUEL_WIKI_COMMAND_ON_READY',
  'process.env.REGISTER_MUEL_MAILBOX_COMMAND_ON_READY',
  'process.env.REGISTER_MUEL_FAKE_AI_COMMAND_ON_READY',
].map(marker => muelLifecycle.indexOf(marker));
assert.ok(registrationOrder.every((index, i) => index >= 0 && (i === 0 || index > registrationOrder[i - 1])),
  'broad/support/wiki/mailbox precedence must remain ahead of Fake AI narrow registration');
assert.equal(Array.from(muelLifecycle.matchAll(/await registerMuelFakeAiCommand\(/g)).length, 1);
assert.doesNotMatch(gomdoriLifecycle, /REGISTER_MUEL_FAKE_AI_COMMAND_ON_READY|registerMuelFakeAiCommand/);
assert.doesNotMatch(httpServerSource, /REGISTER_MUEL_FAKE_AI_COMMAND_ON_READY|registerMuelFakeAiCommand/);
console.log('✅ scoped Fake AI registration: exact BOT_DM manifest, mismatch/HTTP rejection, one POST, default-off, startup precedence');

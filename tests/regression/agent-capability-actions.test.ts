/**
 * Regression invariants for AI SDK capability expansion.
 *
 * Guards:
 *   1. New AI tools are read-only status/catch-up surfaces.
 *   2. Natural-language write requests go through an action draft classifier.
 *   3. Reversible writes require Discord button confirmation and ManageChannels.
 *   4. Button confirmations are routed from InteractionCreate.
 *
 * Run: npx tsx tests/regression/agent-capability-actions.test.ts
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { looksLikeDurableMemoryCandidate, shouldEnqueueUserMemoryExtraction } from '../../src/capabilities.js';

const SRC = join(process.cwd(), 'src');

let passed = 0;
let failed = 0;
const assert = (name: string, condition: boolean, detail?: string): void => {
  if (condition) {
    console.log(`✅ ${name}`);
    passed += 1;
  } else {
    console.log(`❌ ${name}${detail ? ' — ' + detail : ''}`);
    failed += 1;
  }
};

const agentTools = readFileSync(join(SRC, 'agentTools.ts'), 'utf8');
const muelAgent = readFileSync(join(SRC, 'muelAgent.ts'), 'utf8');
const actionDraft = readFileSync(join(SRC, 'actionDraft.ts'), 'utf8');
const memoProposal = readFileSync(join(SRC, 'memoProposal.ts'), 'utf8');
const capabilities = readFileSync(join(SRC, 'capabilities.ts'), 'utf8');
const socialRead = readFileSync(join(SRC, 'socialRead.ts'), 'utf8');
const muelJobs = readFileSync(join(SRC, 'muelJobs.ts'), 'utf8');
const actionConfirmations = readFileSync(join(SRC, 'actionConfirmations.ts'), 'utf8');
const mentionSource = readFileSync(join(SRC, 'mentionHandler.ts'), 'utf8');
const mentionHandler = mentionSource.slice(mentionSource.indexOf('export const handleMuelMention ='));
assert('limited replies never draft actions', !mentionSource.slice(0, mentionSource.indexOf('export const handleMuelMention =')).includes('classifyActionDraft('));
const interactionEvents = readFileSync(join(SRC, 'muelInteractionEvents.ts'), 'utf8');

assert(
  'agentTools exposes read-only hub status tool',
  /get_hub_status:\s*tool\(/.test(agentTools) &&
    /Read Muel Hub status/.test(agentTools) &&
    /Read-only; does not enable or disable anything/.test(agentTools),
);

assert(
  'agentTools exposes read-only subscription status tool',
  /get_subscription_status:\s*tool\(/.test(agentTools) &&
    /Read YouTube subscription status/.test(agentTools) &&
    /Read-only; does not add\/remove subscriptions/.test(agentTools),
);

assert(
  'muelAgent prompt lists new read-only tools',
  /get_hub_status/.test(muelAgent) && /get_subscription_status/.test(muelAgent),
);

assert(
  'muelAgent self-introduction avoids unsolicited product and origin details',
  /Do not volunteer creator, name-origin, Weave, Gomdori, or product-introduction details/.test(muelAgent) &&
    /do not bring it up unless the user asks or the current task is actually about Weave/.test(muelAgent),
);

assert(
  'muelAgent keeps Arknights untranslated when origin is explicitly asked',
  /Keep "Arknights" in English/.test(muelAgent) &&
    /do not transliterate it as "아르케나이츠"/.test(muelAgent),
);

assert(
  'actionDraft uses schema-first AI SDK structured classification, not executor heuristics',
  /generateText\(/.test(actionDraft) &&
    /repairedObjectOutput\(ActionDraftSchema\)/.test(actionDraft) &&
    /ActionDraftSchema/.test(actionDraft) &&
    /hub_activate/.test(actionDraft) &&
    /hub_deactivate/.test(actionDraft) &&
    /The classifier only drafts an action/.test(actionDraft),
);

assert(
  'actionDraft skips LLM calls unless Hub plus an action verb is present',
  /shouldClassifyActionDraft\(text\)/.test(actionDraft) &&
    /HUB_ACTION_TOPIC_RE/.test(actionDraft) &&
    /HUB_ACTION_VERB_RE/.test(actionDraft),
);
assert(
  'memo proposal imports the durable-candidate cost gate',
  /looksLikeDurableMemoryCandidate/.test(memoProposal) &&
    /looksLikeDurableMemoryCandidate/.test(capabilities),
);
assert(
  'durable-memory gate still narrows the optional memo-proposal classifier',
  looksLikeDurableMemoryCandidate('앞으로 답변은 한국어로 짧게 써줘') &&
    !looksLikeDurableMemoryCandidate('오늘 저녁 뭐 먹을까?'),
);
assert(
  'automatic memory learning stays broad but coalesces to one user/chat/window job',
  shouldEnqueueUserMemoryExtraction('오늘 저녁 뭐 먹을까?') &&
    /MEMORY_EXTRACTION_WINDOW_MS = 30 \* 60 \* 1000/.test(muelJobs) &&
    /extract_memory:\$\{payload\.chatId\}:\$\{ownerKey\}:\$\{windowId\}/.test(muelJobs) &&
    /\.in\('status', \['pending', 'failed'\]\)/.test(muelJobs),
);
assert(
  'assistant replies no longer enqueue a second memory extraction job',
  !/enqueueMemoryExtractionJob/.test(muelAgent),
);
assert(
  'social-read reserves its extra model hop for ambiguous lightweight turns',
  /shouldRunSocialRead\(input\)/.test(socialRead) &&
    /AMBIGUOUS_SOCIAL_READ_RE/.test(socialRead),
);

assert(
  'mentionHandler asks for action draft before generateMuelReply',
  /await classifyActionDraft\(/.test(mentionHandler) &&
    mentionHandler.indexOf('classifyActionDraft(') < mentionHandler.indexOf('generateMuelReply('),
);

assert(
  'mentionHandler returns a confirmation card instead of executing directly',
  /buildHubActionConfirmation\(/.test(mentionHandler) &&
    /phase: 'pending_confirmation'/.test(mentionHandler) &&
    !/activateHubChannel\(/.test(mentionHandler) &&
    !/deactivateHubChannel\(/.test(mentionHandler),
);

assert(
  'action confirmation requires ManageChannels before hub mutation',
  /PermissionFlagsBits\.ManageChannels/.test(actionConfirmations) &&
    actionConfirmations.indexOf('PermissionFlagsBits.ManageChannels') < actionConfirmations.indexOf('activateHubChannel(') &&
    actionConfirmations.indexOf('PermissionFlagsBits.ManageChannels') < actionConfirmations.indexOf('deactivateHubChannel('),
);

assert(
  'Muel interaction module routes action buttons',
  /isMuelActionButton\(interaction\.customId\)/.test(interactionEvents) &&
    /handleMuelActionButton\(getSupabaseClient\(\), interaction\)/.test(interactionEvents),
);

console.log(`\n${'='.repeat(50)}`);
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

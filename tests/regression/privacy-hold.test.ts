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
});
test('message ingress, worker reads, feedback, and direct reply have privacy gates', () => {
  const src = (p: string) => readFileSync(new URL('../../src/' + p, import.meta.url), 'utf8');
  assert.match(src('muelMessageEvents.ts'), /!isPrivacyHoldActive\(\) && message\.content/);
  assert.match(src('muelMessageEvents.ts'), /!isPrivacyHoldActive\(\) && message\.guildId/);
  assert.match(src('communityFlow.ts'), /if \(isPrivacyHoldActive\(\)\) return;[^\n]*\n  const \{ data: signal/);
  assert.match(src('memoryWorker.ts'), /if \(isPrivacyHoldActive\(\)\) return;[^\n]*\n  const supabase/);
  assert.match(src('feedbackObserver.ts'), /isPrivacyHoldActive\(\) \|\| isSupabaseDataApiRestricted/);
  assert.match(src('mentionHandler.ts'), /await handlePrivacyLimitedMention\(client, message\)/);
  assert.match(src('muelAgent.ts'), /databaseAvailable = databaseAvailable && !privacyLimited/);
  assert.match(src('muelAgent.ts'), /!privacyLimited && primary\.provider === 'gemini'/);
});

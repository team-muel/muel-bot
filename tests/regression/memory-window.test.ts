/**
 * Regression checks for the conversation memory window (src/memoryWindow.ts).
 * Run: node --import tsx --test tests/regression/memory-window.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryWindowStore,
  buildDmPreviousContextSection,
  channelScope,
  dmScope,
  formatMemoryWindowSection,
} from '../../src/memoryWindow.js';

const HOUR = 60 * 60_000;

const makeStore = (overrides: ConstructorParameters<typeof MemoryWindowStore>[0] = {}) => {
  let now = 1_700_000_000_000;
  let hold = false;
  const store = new MemoryWindowStore({
    now: () => now,
    isPrivacyHoldActive: () => hold,
    ...overrides,
  });
  return {
    store,
    advance: (ms: number) => { now += ms; },
    setHold: (value: boolean) => { hold = value; },
  };
};

const say = (
  store: MemoryWindowStore,
  scope: ReturnType<typeof dmScope>,
  text: string,
  extra: { authorId?: string; topic?: string } = {},
) => store.record(scope, {
  authorId: extra.authorId ?? 'user-1',
  authorName: 'Tester',
  role: 'user',
  text,
  ...(extra.topic ? { topic: extra.topic } : {}),
});

test('short-term raw window keeps only the newest N entries per scope', () => {
  const { store } = makeStore({ maxRawEntries: 3 });
  const dm = dmScope('user-1');
  for (const text of ['one', 'two', 'three', 'four']) {
    assert.deepEqual(say(store, dm, text), { recorded: true });
  }
  const snapshot = store.snapshot(dm);
  assert.equal(snapshot.status, 'ok');
  assert.deepEqual(snapshot.recent.map((entry) => entry.text), ['two', 'three', 'four']);
  // 다른 스코프는 분리된다.
  assert.equal(store.snapshot(channelScope('chan-1')).status, 'empty');
});

test('raw entries expire after the TTL and summaries after theirs', async () => {
  const { store, advance } = makeStore({ rawTtlMs: HOUR, summaryTtlMs: 2 * HOUR, keepRecentOnCompact: 1 });
  const dm = dmScope('user-1');
  say(store, dm, 'old one');
  say(store, dm, 'old two');
  say(store, dm, 'recent');
  const compacted = await store.compact(dm, async () => '요약본');
  assert.equal(compacted.compacted, true);

  advance(HOUR + 1);
  let snapshot = store.snapshot(dm);
  assert.equal(snapshot.recent.length, 0, 'raw window expired');
  assert.equal(snapshot.summary?.text, '요약본', 'summary outlives raw entries');

  advance(HOUR + 1);
  snapshot = store.snapshot(dm);
  assert.equal(snapshot.status, 'empty', 'summary expired too');
});

test('compact folds old entries into one summary and keeps recent raw entries', async () => {
  const { store } = makeStore({ keepRecentOnCompact: 2 });
  const dm = dmScope('user-1');
  for (const text of ['a', 'b', 'c', 'd']) say(store, dm, text);

  let seenPrevious: string | null = 'unset';
  let seenFolded: string[] = [];
  const result = await store.compact(dm, async ({ previousSummary, entries }) => {
    seenPrevious = previousSummary;
    seenFolded = entries.map((entry) => entry.text);
    return 'a와 b를 얘기함';
  });
  assert.deepEqual(result, { compacted: true, foldedEntries: 2, keptRecent: 2 });
  assert.equal(seenPrevious, null);
  assert.deepEqual(seenFolded, ['a', 'b']);

  const snapshot = store.snapshot(dm);
  assert.equal(snapshot.summary?.text, 'a와 b를 얘기함');
  assert.equal(snapshot.summary?.foldedEntries, 2);
  assert.deepEqual(snapshot.recent.map((entry) => entry.text), ['c', 'd']);

  // 두 번째 compact는 이전 요약을 입력으로 받아 하나로 교체한다(요약은 항상 1개).
  say(store, dm, 'e');
  say(store, dm, 'f');
  const second = await store.compact(dm, async ({ previousSummary }) => {
    assert.equal(previousSummary, 'a와 b를 얘기함');
    return 'a부터 d까지 얘기함';
  });
  assert.equal(second.compacted, true);
  const after = store.snapshot(dm);
  assert.equal(after.summary?.text, 'a부터 d까지 얘기함');
  assert.equal(after.summary?.foldedEntries, 4);
  assert.deepEqual(after.recent.map((entry) => entry.text), ['e', 'f']);
});

test('compact failure keeps the raw entries untouched', async () => {
  const { store } = makeStore({ keepRecentOnCompact: 1 });
  const dm = dmScope('user-1');
  say(store, dm, 'keep me');
  say(store, dm, 'and me');
  const result = await store.compact(dm, async () => { throw new Error('provider down'); });
  assert.deepEqual(result, { compacted: false, reason: 'summarizer-failed' });
  assert.deepEqual(store.snapshot(dm).recent.map((entry) => entry.text), ['keep me', 'and me']);
});

test('topic windows are separated inside one scope', () => {
  const { store } = makeStore();
  const channel = channelScope('chan-1');
  say(store, channel, '게임 얘기', { topic: 'game' });
  say(store, channel, '점심 얘기', { topic: 'food' });
  say(store, channel, '그냥 얘기');

  assert.deepEqual(store.snapshot(channel, 'game').recent.map((e) => e.text), ['게임 얘기']);
  assert.deepEqual(store.snapshot(channel, 'food').recent.map((e) => e.text), ['점심 얘기']);
  assert.deepEqual(store.snapshot(channel).recent.map((e) => e.text), ['그냥 얘기']);
  assert.deepEqual(new Set(store.listTopics(channel)), new Set(['game', 'food', null]));
  // 검색은 주제 지정 시 그 주제만, 미지정 시 스코프 전체를 본다.
  assert.equal(store.search(channel, '얘기', 'game').length, 1);
  assert.equal(store.search(channel, '얘기').length, 3);
});

test('privacy hold blocks record, compact, search and snapshot but not deletion', async () => {
  const { store, setHold } = makeStore({ keepRecentOnCompact: 0 });
  const dm = dmScope('user-1');
  say(store, dm, 'before hold');

  setHold(true);
  assert.deepEqual(say(store, dm, 'during hold'), { recorded: false, reason: 'privacy-hold' });

  let summarizerCalled = false;
  const compacted = await store.compact(dm, async () => { summarizerCalled = true; return 'x'; });
  assert.deepEqual(compacted, { compacted: false, reason: 'privacy-hold' });
  assert.equal(summarizerCalled, false, 'summarizer must not run during hold');

  assert.deepEqual(store.search(dm, 'before'), []);
  const snapshot = store.snapshot(dm);
  assert.equal(snapshot.status, 'privacy-hold');
  assert.equal(snapshot.recent.length, 0);
  assert.equal(buildDmPreviousContextSection(store, 'user-1'), '');

  // 삭제/옵트아웃은 hold 중에도 된다.
  store.optOutUser('user-1');
  setHold(false);
  assert.equal(store.snapshot(dm).status, 'opted-out');
});

test('default gate is the real stage release: 1:1 DM only (L2), channels stay held (L3)', () => {
  const store = new MemoryWindowStore();
  const entry = { authorId: 'user-1', authorName: 'T', role: 'user' as const, text: 'hi' };
  assert.deepEqual(store.record(channelScope('chan-1'), entry), { recorded: false, reason: 'privacy-hold' });
  assert.equal(store.snapshot(channelScope('chan-1')).status, 'privacy-hold');
  assert.deepEqual(store.record(dmScope('user-1'), entry), { recorded: true });
});

test('opt-out purges existing entries and refuses new ones until opt-in', () => {
  const { store } = makeStore();
  const channel = channelScope('chan-1');
  say(store, channel, 'mine', { authorId: 'user-1' });
  say(store, channel, 'theirs', { authorId: 'user-2' });
  say(store, dmScope('user-1'), 'dm secret');

  store.optOutUser('user-1');
  assert.equal(store.isUserOptedOut('user-1'), true);
  assert.deepEqual(store.snapshot(channel).recent.map((e) => e.text), ['theirs']);
  assert.equal(store.snapshot(dmScope('user-1')).status, 'opted-out');
  assert.deepEqual(say(store, channel, 'again', { authorId: 'user-1' }), { recorded: false, reason: 'opted-out' });

  store.optInUser('user-1');
  assert.deepEqual(say(store, channel, 'back', { authorId: 'user-1' }), { recorded: true });
});

test('scope opt-out and deleteScope clear every topic window', () => {
  const { store } = makeStore();
  const channel = channelScope('chan-1');
  say(store, channel, 'one', { topic: 'a' });
  say(store, channel, 'two', { topic: 'b' });
  assert.equal(store.deleteScope(channel), 2);
  assert.equal(store.snapshot(channel, 'a').status, 'empty');

  say(store, channel, 'three');
  store.optOutScope(channel);
  assert.equal(store.snapshot(channel).status, 'opted-out');
  assert.deepEqual(say(store, channel, 'four'), { recorded: false, reason: 'opted-out' });
});

test('DM previous-context section formats summary plus recent raw entries', async () => {
  const { store } = makeStore({ keepRecentOnCompact: 1 });
  const dm = dmScope('user-1');
  say(store, dm, '어제 얘기');
  say(store, dm, '오늘 얘기');
  await store.compact(dm, async () => '어제 얘기 요약');

  const section = buildDmPreviousContextSection(store, 'user-1');
  assert.match(section, /\[이전 대화 요약\] 어제 얘기 요약/);
  assert.match(section, /Tester: 오늘 얘기/);
  assert.equal(formatMemoryWindowSection(store.snapshot(dmScope('nobody'))), '');
});

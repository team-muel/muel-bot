import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { PermissionFlagsBits } from 'discord.js';
import {
  ALL_DAYS,
  WEEKDAYS,
  daysMaskFromChoice,
  describeDays,
  dueOccurrence,
  latestOccurrence,
  nextOccurrence,
  zonedToInstant,
  type WeeklyRule,
} from '../../src/scheduledPosts/schedule.js';
import {
  BUILTIN_QUESTIONS,
  announcementMarker,
  buildAnnouncementPayload,
  buildQotdPayload,
  builtinQuestionFor,
  qotdMarker,
} from '../../src/scheduledPosts/content.js';
import {
  ANNOUNCEMENT_CATCH_UP_MS,
  MAX_RUN_ATTEMPTS,
  ORPHAN_MIN_UPTIME_MS,
  ORPHAN_RECOVERED_NOTE,
  ORPHAN_RELEASED_NOTE,
  QOTD_CATCH_UP_MS,
  markerForRun,
  occurrenceToSkip,
  postQotd,
  reconcileOrphanedRuns,
  runScheduledPostsTick,
  type AnnouncementRow,
  type ClaimInput,
  type EngineDeps,
  type OpsAlert,
  type PostResult,
  type QotdConfig,
  type RunRow,
  type ScheduledPostSender,
  type ScheduledPostStore,
} from '../../src/scheduledPosts/engine.js';
import { createSupabaseScheduledPostStore, isMissingRelationError, skipAnnouncementOccurrence, snowflakeFromMs } from '../../src/scheduledPosts/runtime.js';
import {
  buildQotdPanel,
  buildQotdSetupForm,
  buildQotdSlashCommand,
  buildReviewView,
  decodeQotdSetupId,
  encodeQotdSetupId,
  handleQotdButton,
  handleQotdForm,
  normalizeQuestion,
  parseQotdReview,
} from '../../src/qotdHandler.js';
import {
  MAX_ANNOUNCEMENTS_PER_GUILD,
  buildAnnouncementDetail,
  buildAnnouncementForm,
  buildAnnouncementPanel,
  buildAnnouncementSlashCommand,
  handleAnnouncementControl,
  handleAnnouncementForm,
  parseAnnouncementControl,
} from '../../src/announcementHandler.js';
import { asTargetChannel, parseClock } from '../../src/scheduledPosts/commandSupport.js';
import { buildMuelGlobalCommands } from '../../src/discordCommandRegistry.js';
import { commandCard, commandCardJson, respondCard } from '../../src/commandReply.js';

const GUILD = '111111111111111111';
const CHANNEL = '222222222222222222';
const ROLE = '333333333333333333';
const SEOUL = 'Asia/Seoul';
// 2026-12-21 is a Monday.
const at = (iso: string) => Date.parse(iso);

// ---------------------------------------------------------------- schedule

test('daily 21:00 KST resolves to 12:00 UTC and is due only inside the catch-up window', () => {
  const rule: WeeklyRule = { daysMask: ALL_DAYS, hour: 21, minute: 0, timeZone: SEOUL };
  assert.equal(zonedToInstant(2026, 12, 20, 21, 0, SEOUL), at('2026-12-20T12:00:00Z'));

  const before = at('2026-12-20T11:59:00Z');
  assert.equal(latestOccurrence(rule, before)?.dateKey, '2026-12-19');
  assert.equal(dueOccurrence(rule, before, QOTD_CATCH_UP_MS), null, 'yesterday is past the window');

  const onTime = at('2026-12-20T12:00:30Z');
  const due = dueOccurrence(rule, onTime, QOTD_CATCH_UP_MS);
  assert.equal(due?.dateKey, '2026-12-20');
  assert.equal(due?.key, '2026-12-20T21:00');

  assert.equal(dueOccurrence(rule, at('2026-12-20T13:59:00Z'), QOTD_CATCH_UP_MS)?.dateKey, '2026-12-20');
  assert.equal(dueOccurrence(rule, at('2026-12-20T14:01:00Z'), QOTD_CATCH_UP_MS), null);
  assert.equal(nextOccurrence(rule, onTime)?.dateKey, '2026-12-21');
});

test('a KST date boundary picks the local day, not the UTC day', () => {
  // 00:30 KST on Monday 12-21 is still Sunday 12-20 in UTC.
  const rule: WeeklyRule = { daysMask: daysMaskFromChoice('d0')!, hour: 0, minute: 30, timeZone: SEOUL };
  const occ = latestOccurrence(rule, at('2026-12-20T15:31:00Z'));
  assert.equal(occ?.key, '2026-12-21T00:30');
  assert.equal(occ?.atMs, at('2026-12-20T15:30:00Z'));
});

test('weekday masks skip days that are not selected', () => {
  const monday16 = { daysMask: daysMaskFromChoice('d0')!, hour: 16, minute: 0, timeZone: SEOUL };
  // Saturday → the next post is Monday 16:00 KST.
  assert.equal(nextOccurrence(monday16, at('2026-12-19T03:00:00Z'))?.key, '2026-12-21T16:00');
  // Tuesday → the latest one was Monday, long past the 30-minute window.
  assert.equal(latestOccurrence(monday16, at('2026-12-22T03:00:00Z'))?.key, '2026-12-21T16:00');
  assert.equal(dueOccurrence(monday16, at('2026-12-22T03:00:00Z'), ANNOUNCEMENT_CATCH_UP_MS), null);

  const weekdays = { daysMask: WEEKDAYS, hour: 9, minute: 0, timeZone: SEOUL };
  assert.equal(nextOccurrence(weekdays, at('2026-12-19T03:00:00Z'))?.dateKey, '2026-12-21');
  assert.equal(describeDays(WEEKDAYS), '평일');
  assert.equal(describeDays(daysMaskFromChoice('d4')!), '매주 금요일');
  assert.equal(describeDays(0b0000101), '매주 월·수');
  assert.equal(daysMaskFromChoice('nope'), null);
});

test('a DST zone keeps the local wall-clock time across the switch', () => {
  const ny = { daysMask: ALL_DAYS, hour: 9, minute: 0, timeZone: 'America/New_York' };
  assert.equal(nextOccurrence(ny, at('2026-03-07T20:00:00Z'))?.atMs, at('2026-03-08T13:00:00Z'));
  assert.equal(nextOccurrence(ny, at('2026-03-06T20:00:00Z'))?.atMs, at('2026-03-07T14:00:00Z'));
});

// ---------------------------------------------------------------- content

test('announcements never ping anyone but the one chosen role', () => {
  const plain = buildAnnouncementPayload({ id: 7, title: null, body: '@everyone 주간 초기화 <@444444444444444444>', mentionRoleId: null });
  assert.deepEqual(plain.allowedMentions, { parse: [], roles: [] });
  assert.equal(plain.content, undefined);
  const embed = plain.embeds?.[0] as { title?: string; footer?: { text: string } };
  assert.equal(embed.title, '공지');
  assert.equal(embed.footer?.text, announcementMarker(7));

  const withRole = buildAnnouncementPayload({ id: 7, title: '초기화', body: 'x', mentionRoleId: ROLE });
  assert.equal(withRole.content, `<@&${ROLE}>`);
  assert.deepEqual(withRole.allowedMentions, { parse: [], roles: [ROLE] });

  const bogus = buildAnnouncementPayload({ id: 7, title: null, body: 'x', mentionRoleId: '<@&1>' });
  assert.deepEqual(bogus.allowedMentions, { parse: [], roles: [] });
});

test('question cards carry a per-day marker and never ping', () => {
  const payload = buildQotdPayload('질문?', '2026-12-20');
  assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.equal((payload.embeds?.[0] as { footer?: { text: string } }).footer?.text, qotdMarker('2026-12-20'));
  assert.notEqual(qotdMarker('2026-12-20'), qotdMarker('2026-12-20', true));
  assert.equal(builtinQuestionFor('2026-12-20'), builtinQuestionFor('2026-12-20'));
  assert.notEqual(builtinQuestionFor('2026-12-20'), builtinQuestionFor('2026-12-21'));
  assert.ok(BUILTIN_QUESTIONS.every((q) => q.length > 0 && q.length <= 300));
});

// ---------------------------------------------------------------- engine

type Run = ClaimInput & { id: string; status: string; attempts: number; claimedAt: string; messageId?: string; lastError?: string };

const memoryStore = (options: { qotd?: QotdConfig[]; announcements?: AnnouncementRow[]; questions?: Array<{ id: number; question: string; used?: boolean }> } = {}) => {
  const runs: Run[] = [];
  const questions = (options.questions ?? []).map((q) => ({ ...q, used: q.used ?? false }));
  let seq = 0;
  const store: ScheduledPostStore = {
    async listQotdConfigs() { return options.qotd ?? []; },
    async listAnnouncements() { return options.announcements ?? []; },
    async nextQuestion() { const q = questions.find((x) => !x.used); return q ? { id: q.id, question: q.question } : null; },
    async markQuestionUsed(id) { const q = questions.find((x) => x.id === id); if (q) q.used = true; },
    async claimRun(input) {
      const existing = runs.find((r) => r.kind === input.kind && r.refId === input.refId && r.occurrenceKey === input.occurrenceKey);
      if (!existing) {
        const run: Run = { ...input, id: `run${++seq}`, status: 'pending', attempts: 1, claimedAt: `t${seq}` };
        runs.push(run);
        return { id: run.id, claimedAt: run.claimedAt, attempts: 1 };
      }
      if (existing.status !== 'released' || existing.attempts >= MAX_RUN_ATTEMPTS) return null;
      existing.status = 'pending';
      existing.attempts += 1;
      existing.claimedAt = `t${++seq}`;
      return { id: existing.id, claimedAt: existing.claimedAt, attempts: existing.attempts };
    },
    async markPosted(run, result) {
      const r = runs.find((x) => x.id === run.id && x.claimedAt === run.claimedAt && x.status === 'pending');
      if (r) { r.status = 'posted'; r.messageId = result.messageId; r.lastError = result.threadError ?? undefined; }
    },
    async releaseRun(run, error, final) {
      const r = runs.find((x) => x.id === run.id && x.claimedAt === run.claimedAt && x.status === 'pending');
      if (r) { r.status = final ? 'failed' : 'released'; r.lastError = error; }
    },
    async listPendingClaimedBefore() { return []; },
    async settleOrphan() { return false; },
  };
  return { store, runs, questions };
};

const recordingSender = (behaviour: (call: number) => PostResult | Error | 'hang' = () => ({ messageId: '900000000000000001', threadId: '900000000000000002', threadError: null })) => {
  const sent: Array<{ channelId: string; threadName?: string; footer?: string }> = [];
  let calls = 0;
  const sender: ScheduledPostSender = {
    async send(channelId, payload, opts) {
      const outcome = behaviour(++calls);
      if (outcome === 'hang') return new Promise<PostResult>(() => {});
      if (outcome instanceof Error) throw outcome;
      sent.push({ channelId, threadName: opts.threadName, footer: (payload.embeds?.[0] as { footer?: { text: string } })?.footer?.text });
      return outcome;
    },
    async findByMarker() { return []; },
  };
  return { sender, sent };
};

const qotdConfig: QotdConfig = { guild_id: GUILD, channel_id: CHANNEL, post_hour: 21, post_minute: 0, timezone: SEOUL, open_thread: true };
const announcement: AnnouncementRow = {
  id: 5, guild_id: GUILD, channel_id: CHANNEL, title: '주간 초기화', body: '초기화 됐어요', days_mask: daysMaskFromChoice('d0')!,
  post_hour: 16, post_minute: 0, timezone: SEOUL, mention_role_id: null,
};

test('each occurrence posts once, across ticks and across instances', async () => {
  const { store, runs, questions } = memoryStore({ qotd: [qotdConfig], announcements: [announcement], questions: [{ id: 1, question: '첫 질문' }] });
  const { sender, sent } = recordingSender();
  const deps: EngineDeps = { store, sender, settled: new Set() };
  const monday21 = at('2026-12-21T12:00:10Z');
  const monday16 = at('2026-12-21T07:00:10Z');

  assert.equal((await runScheduledPostsTick(deps, monday16)).posted, 1, 'announcement at 16:00');
  assert.equal((await runScheduledPostsTick(deps, monday16 + 60_000)).posted, 0);
  const first = await runScheduledPostsTick(deps, monday21);
  assert.equal(first.posted, 1, 'question at 21:00');
  // A second instance with its own cache still cannot win the claim.
  const other: EngineDeps = { store, sender, settled: new Set() };
  assert.equal((await runScheduledPostsTick(other, monday21 + 60_000)).posted, 0);

  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.threadName, '오늘의 질문 · 12월 21일');
  assert.equal(sent[1]?.footer, qotdMarker('2026-12-21'));
  assert.equal(runs.filter((r) => r.status === 'posted').length, 2);
  assert.equal(questions[0]?.used, true, 'the approved question is consumed only after it is posted');
});

test('with no approved questions the built-in deck is used, and no thread when it is off', async () => {
  const { store, runs } = memoryStore({ qotd: [{ ...qotdConfig, open_thread: false }] });
  const { sender, sent } = recordingSender();
  await runScheduledPostsTick({ store, sender }, at('2026-12-21T12:00:10Z'));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.threadName, undefined);
  assert.equal(runs[0]?.questionId, null);
});

test('a send failure releases the claim, retries, and gives up after the attempt limit with one alert', async () => {
  const { store, runs, questions } = memoryStore({ qotd: [qotdConfig], questions: [{ id: 9, question: 'q' }] });
  const { sender, sent } = recordingSender(() => new Error('Missing Access'));
  const alerts: OpsAlert[] = [];
  const deps: EngineDeps = { store, sender, settled: new Set(), alert: async (a) => { alerts.push(a); } };
  const base = at('2026-12-21T12:00:10Z');
  const outcomes = [];
  for (let i = 0; i < MAX_RUN_ATTEMPTS + 2; i += 1) outcomes.push(await runScheduledPostsTick(deps, base + i * 60_000));
  assert.deepEqual(outcomes.map((o) => (o.released ? 'released' : o.failed ? 'failed' : 'none')), ['released', 'released', 'failed', 'none', 'none']);
  assert.equal(runs[0]?.status, 'failed');
  assert.equal(runs[0]?.attempts, MAX_RUN_ATTEMPTS);
  assert.equal(sent.length, 0);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0]?.kind, 'scheduled_post_failed');
  assert.equal(questions[0]?.used, false, 'an unposted question stays in the queue');
});

test('a released claim posts on the next tick when the second send works', async () => {
  const { store, runs } = memoryStore({ announcements: [announcement] });
  const { sender, sent } = recordingSender((n) => (n === 1 ? new Error('503') : { messageId: '900000000000000003', threadId: null, threadError: null }));
  const deps: EngineDeps = { store, sender, settled: new Set() };
  const base = at('2026-12-21T07:00:10Z');
  await runScheduledPostsTick(deps, base);
  await runScheduledPostsTick(deps, base + 60_000);
  assert.equal(sent.length, 1);
  assert.equal(runs[0]?.status, 'posted');
  assert.equal(runs[0]?.attempts, 2);
});

test('a send that never settles is left pending, never re-sent', async () => {
  const { store, runs } = memoryStore({ announcements: [announcement] });
  const { sender } = recordingSender(() => 'hang');
  const deps: EngineDeps = { store, sender, settled: new Set(), sendDeadlineMs: 20 };
  const result = await runScheduledPostsTick(deps, at('2026-12-21T07:00:10Z'));
  assert.equal(result.unknown, 1);
  assert.equal(runs[0]?.status, 'pending');
  const again = await runScheduledPostsTick(deps, at('2026-12-21T07:01:10Z'));
  assert.equal(again.skipped, 1);
});

test('a message that went out but could not open its thread still counts as posted', async () => {
  const { store, runs } = memoryStore({ qotd: [qotdConfig] });
  const { sender } = recordingSender(() => ({ messageId: '900000000000000004', threadId: null, threadError: 'Missing Permissions' }));
  await runScheduledPostsTick({ store, sender }, at('2026-12-21T12:00:10Z'));
  assert.equal(runs[0]?.status, 'posted');
  assert.equal(runs[0]?.lastError, 'Missing Permissions');
});

test('an on-demand question is a separate occurrence from the scheduled one', async () => {
  const { store, runs } = memoryStore({ qotd: [qotdConfig] });
  const { sender, sent } = recordingSender();
  const deps: EngineDeps = { store, sender };
  assert.equal((await postQotd(deps, qotdConfig, '2026-12-21', 'now-1')).outcome, 'posted');
  await runScheduledPostsTick(deps, at('2026-12-21T12:00:10Z'));
  assert.equal(sent.length, 2);
  assert.equal(sent[0]?.footer, qotdMarker('2026-12-21', true));
  assert.deepEqual(runs.map((r) => r.occurrenceKey), ['2026-12-21#now-1', '2026-12-21']);
});

test('one broken item does not stop the others', async () => {
  const { store } = memoryStore({ qotd: [qotdConfig], announcements: [{ ...announcement, post_hour: 21 }] });
  const original = store.nextQuestion;
  store.nextQuestion = async () => { throw new Error('db down'); };
  const { sender, sent } = recordingSender();
  const result = await runScheduledPostsTick({ store, sender }, at('2026-12-21T12:00:10Z'));
  assert.equal(result.unknown, 1);
  assert.equal(result.posted, 1);
  assert.equal(sent.length, 1);
  store.nextQuestion = original;
});

// ---------------------------------------------------------------- restart reconcile

const orphanStore = (rows: RunRow[]) => {
  const settled: Array<{ id: string; status: string; messageId?: string; note: string }> = [];
  const store = {
    async listPendingClaimedBefore(beforeIso: string) { return rows.filter((r) => r.claimed_at < beforeIso); },
    async settleOrphan(row: RunRow, outcome: { status: 'posted'; messageId: string } | { status: 'released' }, note: string) {
      settled.push({ id: row.id, status: outcome.status, messageId: 'messageId' in outcome ? outcome.messageId : undefined, note });
      return true;
    },
  } as unknown as ScheduledPostStore;
  return { store, settled };
};

const START = at('2026-12-21T07:30:00Z');
const orphanRow = (over: Partial<RunRow> = {}): RunRow => ({
  id: 'r1', kind: 'announcement', ref_id: '5', occurrence_key: '2026-12-21T16:00', guild_id: GUILD, channel_id: CHANNEL,
  claimed_at: '2026-12-21T07:00:05.000Z', ...over,
});

test('orphan claims wait until the old instance is surely gone', async () => {
  const { store, settled } = orphanStore([orphanRow()]);
  const sender: ScheduledPostSender = { send: async () => { throw new Error('unused'); }, findByMarker: async () => { throw new Error('unexpected lookup'); } };
  const result = await reconcileOrphanedRuns({ store, sender }, { now: START + ORPHAN_MIN_UPTIME_MS - 1, startedAtMs: START });
  assert.deepEqual(result, { posted: 0, released: 0, untouched: 0 });
  assert.equal(settled.length, 0);
});

test('orphans: found → posted, not found → released, lookup error → untouched', async () => {
  const rows = [
    orphanRow({ id: 'found' }),
    orphanRow({ id: 'missing', kind: 'qotd', ref_id: GUILD, occurrence_key: '2026-12-20' }),
    orphanRow({ id: 'unreadable', ref_id: '6' }),
  ];
  const { store, settled } = orphanStore(rows);
  const markers: string[] = [];
  const alerts: OpsAlert[] = [];
  const sender: ScheduledPostSender = {
    send: async () => { throw new Error('unused'); },
    findByMarker: async (_channel, marker, since) => {
      markers.push(marker);
      assert.equal(since, '2026-12-21T06:59:05.000Z', 'search starts slightly before the claim');
      if (marker === announcementMarker(6)) throw new Error('Missing Access');
      return marker === announcementMarker(5) ? ['900000000000000009'] : [];
    },
  };
  const result = await reconcileOrphanedRuns({ store, sender, alert: async (a) => { alerts.push(a); } }, { now: START + ORPHAN_MIN_UPTIME_MS + 1, startedAtMs: START });
  assert.deepEqual(result, { posted: 1, released: 1, untouched: 1 });
  assert.deepEqual(markers, [announcementMarker(5), qotdMarker('2026-12-20'), announcementMarker(6)]);
  assert.deepEqual(settled, [
    { id: 'found', status: 'posted', messageId: '900000000000000009', note: ORPHAN_RECOVERED_NOTE },
    { id: 'missing', status: 'released', messageId: undefined, note: ORPHAN_RELEASED_NOTE },
  ]);
  assert.deepEqual(alerts.map((a) => a.kind), ['scheduled_post_recovered', 'scheduled_post_released']);
});

test('markers distinguish scheduled and extra question posts', () => {
  assert.equal(markerForRun({ kind: 'qotd', ref_id: GUILD, occurrence_key: '2026-12-20' }), qotdMarker('2026-12-20'));
  assert.equal(markerForRun({ kind: 'qotd', ref_id: GUILD, occurrence_key: '2026-12-20#now-1' }), qotdMarker('2026-12-20', true));
  assert.equal(markerForRun({ kind: 'announcement', ref_id: '12', occurrence_key: 'x' }), announcementMarker(12));
});

// ---------------------------------------------------------------- runtime helpers and commands

test('runtime helpers: snowflakes and the missing-migration signal', () => {
  assert.equal(snowflakeFromMs(1420070400000), '0');
  assert.equal(BigInt(snowflakeFromMs(at('2026-12-21T00:00:00Z'))) >> 22n, BigInt(at('2026-12-21T00:00:00Z') - 1420070400000));
  assert.equal(isMissingRelationError({ code: '42P01' }), true);
  assert.equal(isMissingRelationError({ code: 'PGRST205', message: "Could not find the table 'public.muel_qotd_configs'" }), true);
  assert.equal(isMissingRelationError({ code: '23505' }), false);
});

const idsOf = (card: { components: any[] }): string[] =>
  card.components.flatMap((row) => row.toJSON().components.map((c: any) => c.custom_id as string));
const textOf = (payload: any): string => JSON.stringify(payload.embeds[0].toJSON());

test('every command is one entry: no subcommands, no required action', () => {
  for (const command of buildMuelGlobalCommands()) {
    const options = ('options' in command ? command.options ?? [] : []) as Array<{ type: number; name: string; required?: boolean }>;
    assert.ok(options.every((o) => o.type > 2), `/${command.name} must not use subcommands`);
    assert.ok(options.every((o) => !o.required), `/${command.name} must show its state when used bare`);
  }
  const ann = buildAnnouncementSlashCommand().toJSON();
  const qotd = buildQotdSlashCommand().toJSON();
  assert.equal(ann.default_member_permissions, String(PermissionFlagsBits.ManageGuild));
  assert.ok(qotd.default_member_permissions == null, 'members open it to suggest a question');
  for (const command of [ann, qotd]) {
    assert.deepEqual(command.contexts, [0], `${command.name} is server-only`);
    assert.equal(command.options?.length ?? 0, 0);
  }
});

test('command answers are embeds, private, and clear what the message had before', async () => {
  const card = commandCard('제목', '내용');
  assert.equal(card.content, '');
  assert.deepEqual(card.components, []);
  assert.deepEqual(card.allowedMentions, { parse: [] });
  const calls: any[] = [];
  const target = (deferred: boolean) => ({
    deferred, replied: false,
    reply: async (p: any) => calls.push(['reply', p.flags]),
    editReply: async () => calls.push(['edit']),
  });
  await respondCard(target(false), card);
  await respondCard(target(true), card);
  assert.deepEqual(calls, [['reply', 64], ['edit']]);
  assert.equal(commandCardJson(card).embeds[0]?.title, '제목');
});

test('members only get the suggestion button; admins get the settings', () => {
  const state = { config: { ...qotdConfig, enabled: true }, approved: 2, pending: 1 };
  const now = at('2026-12-21T03:00:00Z');
  assert.deepEqual(idsOf(buildQotdPanel(state, { admin: false, now })), ['qotd:suggest']);
  assert.doesNotMatch(textOf(buildQotdPanel(state, { admin: false, now })), /준비된 질문/);
  assert.deepEqual(idsOf(buildQotdPanel(state, { admin: true, now })), [
    `qotd:setup:${CHANNEL}:21:0:1`, 'qotd:add', 'qotd:review', 'qotd:now', 'qotd:off',
  ]);
  const off = buildQotdPanel({ config: null, approved: 0, pending: 0 }, { admin: true, now });
  assert.deepEqual(idsOf(off), ['qotd:setup:0:21:0:1', 'qotd:add', 'qotd:review']);
  assert.match(textOf(off), /꺼져 있어/);
});

test('controls and forms refuse members without Manage Server before touching anything', async () => {
  const outcomes: string[] = [];
  const interaction = (customId: string) => ({
    customId, guildId: GUILD, memberPermissions: { has: () => false }, deferred: false, replied: false,
    reply: async (p: any) => { outcomes.push(textOf(p)); },
    deferUpdate: async () => { throw new Error('must not run'); },
    showModal: async () => { throw new Error('must not open'); },
  }) as any;
  for (const id of ['ann:new', 'ann:confirm-delete:5', 'ann:role:5']) await handleAnnouncementControl(interaction(id));
  await handleAnnouncementForm(interaction('ann:form:new'));
  for (const id of ['qotd:off', 'qotd:add', 'qotd:now', `qotd:post:${CHANNEL}`, 'qotd:review:approve:3', 'qotd:setup:0:21:0:1']) {
    await handleQotdButton(interaction(id));
  }
  for (const id of ['qotd:form:setup', 'qotd:form:add']) await handleQotdForm(interaction(id));
  assert.equal(outcomes.length, 12);
  assert.ok(outcomes.every((text) => text.includes('서버 관리 권한')));
});

test('posting now asks first, and the confirm button carries the ledger key', async () => {
  const edits: any[] = [];
  await handleQotdButton({
    customId: 'qotd:now', id: ROLE, guildId: GUILD, memberPermissions: { has: () => true }, deferred: false, replied: false,
    deferUpdate: async () => {}, editReply: async (p: any) => { edits.push(p); },
  } as any);
  assert.deepEqual(idsOf(edits[0]), [`qotd:post:${ROLE}`, 'qotd:home']);

  // The same key twice posts once.
  const { store } = memoryStore({ qotd: [qotdConfig] });
  const { sender, sent } = recordingSender();
  await postQotd({ store, sender }, qotdConfig, '2026-12-21', `now-${ROLE}`);
  assert.equal((await postQotd({ store, sender }, qotdConfig, '2026-12-21', `now-${ROLE}`)).outcome, 'skipped');
  assert.equal(sent.length, 1);
});

test('the announcement panel, detail and form stay inside Discord limits', () => {
  const row = { ...announcement, enabled: true, title: '가'.repeat(100), body: '나'.repeat(1800), mention_role_id: ROLE };
  const now = at('2026-12-21T03:00:00Z');
  assert.deepEqual(idsOf(buildAnnouncementPanel([], undefined, now)), ['ann:new']);
  const full = buildAnnouncementPanel(Array.from({ length: MAX_ANNOUNCEMENTS_PER_GUILD }, (_, i) => ({ ...row, id: i + 1 })), undefined, now);
  assert.equal(full.components[1].toJSON().components[0].disabled, true, 'no new one past the limit');

  const detail = buildAnnouncementDetail(row, undefined, now);
  assert.deepEqual(idsOf(detail), ['ann:role:5', 'ann:edit:5', 'ann:pause:5', 'ann:delete:5', 'ann:list']);
  assert.deepEqual(detail.allowedMentions, { parse: [] }, 'the preview never pings');
  assert.ok(idsOf(buildAnnouncementDetail({ ...row, enabled: false }, undefined, now)).includes('ann:resume:5'));

  const form = buildAnnouncementForm({ ...row, days_mask: WEEKDAYS }, null).toJSON() as any;
  assert.equal(form.components.length, 5, 'a form holds at most five fields');
  assert.equal(form.components[0].component.options.filter((o: any) => o.default).length, 5);
  assert.equal(form.components[1].component.value, '16:00');
  assert.equal((buildQotdSetupForm({ channelId: null, hour: 21, minute: 0, openThread: true }).toJSON() as any).components.length, 3);
});

test('a refused announcement form writes nothing and hands the text back', async () => {
  const followUps: any[] = [];
  const values: Record<string, string> = { time: '25:00', title: '', body: '주간 초기화 안내' };
  await handleAnnouncementForm({
    customId: 'ann:form:new', guildId: GUILD, memberPermissions: { has: () => true }, isFromMessage: () => true,
    deferUpdate: async () => {}, followUp: async (p: any) => { followUps.push(p); },
    editReply: async () => { throw new Error('the panel must stay as it was'); },
    fields: { getTextInputValue: (id: string) => values[id], getStringSelectValues: () => ['d0', 'd2'] },
  } as any);
  assert.equal(followUps.length, 1);
  assert.match(textOf(followUps[0]), /21:00/);
  assert.match(textOf(followUps[0]), /주간 초기화 안내/);
});

test('times of day are read the way people type them', () => {
  const cases: Array<[string, string | null]> = [
    ['21:00', '21:0'], ['9:05', '9:5'], ['21', '21:0'], ['21시', '21:0'], ['21시 30분', '21:30'], ['오후 9시', '21:0'],
    ['오전 12시', '0:0'], ['오후 12:30', '12:30'], ['24:00', null], ['9:60', null], ['오후 13시', null], ['저녁', null], ['', null],
  ];
  for (const [raw, want] of cases) {
    const got = parseClock(raw);
    assert.equal(got && `${got.hour}:${got.minute}`, want, raw);
  }
  assert.equal(asTargetChannel({ id: CHANNEL, type: 11 }), null, 'a thread cannot hold a scheduled post');
  assert.equal(asTargetChannel({ id: CHANNEL, type: 0 })?.id, CHANNEL);
});

test('control ids only accept well-formed values', () => {
  assert.deepEqual(parseQotdReview('qotd:review:approve:42'), { action: 'approve', id: 42 });
  assert.equal(parseQotdReview('qotd:review:delete:42'), null);
  assert.equal(parseQotdReview('qotd:review:approve:42;drop'), null);
  assert.deepEqual(parseAnnouncementControl('ann:confirm-delete:7'), { action: 'confirm-delete', id: 7 });
  assert.equal(parseAnnouncementControl('ann:drop:7'), null);
  assert.equal(parseAnnouncementControl('ann:pause:7x'), null);
  const setup = { channelId: CHANNEL, hour: 9, minute: 5, openThread: false };
  assert.deepEqual(decodeQotdSetupId(encodeQotdSetupId(setup)), setup);
  assert.equal(decodeQotdSetupId(`qotd:setup:${CHANNEL}:24:0:1`), null);
});

test('questions are normalized and the review card never pings the suggester', () => {
  assert.equal(normalizeQuestion('  요즘   뭐 해?\n '), '요즘 뭐 해?');
  assert.equal(normalizeQuestion('   '), null);
  assert.equal(normalizeQuestion('가'.repeat(301)), null);
  assert.deepEqual(idsOf(buildReviewView(null, 0)), ['qotd:home']);
  const view = buildReviewView({ id: 3, question: 'q', suggested_by_user_id: '444444444444444444' }, 2);
  assert.deepEqual(idsOf(view), ['qotd:review:approve:3', 'qotd:review:reject:3', 'qotd:home']);
  assert.deepEqual(view.allowedMentions, { parse: [] });
});

test('no interaction anywhere is answered with plain text', () => {
  const root = new URL('../../src/', import.meta.url);
  const files = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
  assert.ok(files.length > 50, 'the scan must reach the source tree');
  for (const file of files) {
    const source = readFileSync(new URL(file.replaceAll('\\', '/'), root), 'utf8');
    assert.doesNotMatch(source, /interaction\s*\.(?:reply|editReply|followUp|update)\(\s*\{\s*content\b/, `${file} sends plain text`);
  }
  const http = readFileSync(new URL('discordInteractions.ts', root), 'utf8');
  assert.doesNotMatch(http, /data: \{\s*content\b/, 'the HTTP transport sends plain text');
});

test('changing the time never posts the same announcement again', async () => {
  // The original was actually posted, then rescheduled into the catch-up
  // window and again into a future time the same local day.
  const row = { ...announcement, days_mask: ALL_DAYS, enabled: true };
  const options = { announcements: [row] };
  const { store, runs } = memoryStore(options);
  const { sender, sent } = recordingSender();
  const now = at('2026-12-21T07:10:00Z');
  const moved = { ...row, post_minute: 5 };
  assert.equal((await runScheduledPostsTick({ store, sender }, at('2026-12-21T07:00:10Z'))).posted, 1);
  const key = occurrenceToSkip(row, moved, now);
  assert.equal(key, '2026-12-21');
  assert.equal(await store.claimRun({ kind: 'announcement', refId: '5', occurrenceKey: key!, guildId: GUILD, channelId: CHANNEL, questionId: null }), null);
  options.announcements = [moved];
  assert.equal((await runScheduledPostsTick({ store, sender }, now)).posted, 0);
  const future = { ...moved, post_hour: 17 };
  assert.equal(occurrenceToSkip(moved, future, now), null);
  options.announcements = [future];
  // Fresh deps, so the persistence key and not the instance cache protects delivery.
  assert.equal((await runScheduledPostsTick({ store, sender }, at('2026-12-21T08:05:10Z'))).posted, 0);
  assert.equal(sent.length, 1);
  assert.equal((await runScheduledPostsTick({ store, sender }, at('2026-12-22T08:05:10Z'))).posted, 1);
  assert.equal((await runScheduledPostsTick({ store, sender }, at('2026-12-22T08:06:10Z'))).posted, 0);
  assert.equal(sent.length, 2);
  assert.deepEqual(runs.map((r) => r.occurrenceKey), ['2026-12-21', '2026-12-22']);

  assert.equal(occurrenceToSkip(row, { ...row, body: '고친 내용' }, now), null, 'a text edit keeps the due post');
  assert.equal(occurrenceToSkip({ ...row, enabled: false }, row, now), '2026-12-21', 'resuming does not catch up');
  assert.equal(occurrenceToSkip(row, { ...row, enabled: false }, now), null);
});

test('newly overdue reschedule closes today without posting and permits the next eligible day', async () => {
  const row = { ...announcement, days_mask: ALL_DAYS, enabled: true };
  const moved = { ...row, post_minute: 5 };
  const now = at('2026-12-21T07:10:00Z');
  const { store, runs } = memoryStore({ announcements: [moved] });
  const { sender, sent } = recordingSender();
  const key = occurrenceToSkip(row, moved, now);
  const run = await store.claimRun({ kind: 'announcement', refId: '5', occurrenceKey: key!, guildId: GUILD, channelId: CHANNEL, questionId: null });
  await store.releaseRun(run!, 'skipped', true);
  assert.equal((await runScheduledPostsTick({ store, sender }, now)).posted, 0);
  assert.equal((await runScheduledPostsTick({ store, sender }, at('2026-12-22T07:05:10Z'))).posted, 1);
  assert.equal(sent.length, 1);
  assert.deepEqual(runs.map((r) => r.occurrenceKey), ['2026-12-21', '2026-12-22']);
});

test('a prior date-and-time ledger claim closes the local day for new workers', async () => {
  const filters: unknown[] = [];
  const query = {
    select: () => query,
    eq: (name: string, value: string) => { filters.push([name, value]); return query; },
    like: (name: string, value: string) => { filters.push([name, value]); return query; },
    limit: async () => ({ data: [{ id: 'old' }], error: null }),
    insert: () => { throw new Error('must not insert a new claim'); },
  };
  const client = { from: () => query } as any;
  const store = createSupabaseScheduledPostStore(client);
  assert.equal(await store.claimRun({ kind: 'announcement', refId: '5', occurrenceKey: '2026-12-21', guildId: GUILD, channelId: CHANNEL, questionId: null }), null);
  assert.deepEqual(filters, [['kind', 'announcement'], ['ref_id', '5'], ['occurrence_key', '2026-12-21T%']]);
});

test('both daily and legacy workers safely skip a local-day unique-index collision', async () => {
  // Simulate the other worker claiming after the new worker's legacy check.
  // Postgres rejects the different occurrence key with 23505; the subsequent
  // exact-key lookup finds no row. Never attempt reclaim or send.
  for (const occurrenceKey of ['2026-12-21', '2026-12-21T16:00']) {
    const inserts: unknown[] = [];
    const lookups: unknown[] = [];
    const query = {
      insert: (row: unknown) => { inserts.push(row); return query; },
      select: () => query,
      eq: (name: string, value: string) => { lookups.push([name, value]); return query; },
      like: () => query,
      limit: async () => ({ data: [], error: null }),
      single: async () => ({ error: { code: '23505' }, data: null }),
      maybeSingle: async () => ({ data: null, error: null }),
      update: () => { throw new Error('no exact released claim to reclaim'); },
    };
    const store = createSupabaseScheduledPostStore({ from: () => query } as any);
    assert.equal(await store.claimRun({ kind: 'announcement', refId: '5', occurrenceKey, guildId: GUILD, channelId: CHANNEL, questionId: null }), null);
    assert.equal(inserts.length, 1);
    assert.deepEqual(lookups.at(-1), ['occurrence_key', occurrenceKey]);
  }
});

test('an announcement made after its time waits for the next one', async () => {
  const now = at('2026-12-21T07:10:00Z');
  const made = async (created_at: string) => {
    const { store } = memoryStore({ announcements: [{ ...announcement, created_at }] });
    const { sender, sent } = recordingSender();
    await runScheduledPostsTick({ store, sender }, now);
    return sent.length;
  };
  assert.equal(await made('2026-12-21T07:09:00Z'), 0);
  assert.equal(await made('2026-12-20T07:09:00Z'), 1, 'an older one still catches up');
});

test('closing an occurrence tolerates one that already ran, and nothing else', async () => {
  const inserted: any[] = [];
  const closed: any[] = [];
  const client = (error: unknown) => {
    const query = {
      insert: async (row: unknown) => { inserted.push(row); return { error }; },
      update: (patch: unknown) => { closed.push(patch); return query; },
      eq: () => query,
      like: () => query,
      in: async () => ({ error: null }),
    };
    return { from: () => query } as any;
  };
  const target = { id: 5, guild_id: GUILD, channel_id: CHANNEL };
  await skipAnnouncementOccurrence(client(null), target, '2026-12-21');
  assert.equal(inserted[0].status, 'failed', 'a closed row is never re-claimed');
  assert.equal(closed.length, 0);
  await skipAnnouncementOccurrence(client({ code: '23505', message: 'duplicate' }), target, '2026-12-21');
  assert.deepEqual(closed.map((c) => c.attempts), [MAX_RUN_ATTEMPTS]);
  await assert.rejects(skipAnnouncementOccurrence(client({ code: '08006', message: 'down' }), target, '2026-12-21'));
});

/** muel_scheduled_runs in memory, with the exact-key and the local-day unique indexes. */
const fakeRunsTable = () => {
  const rows: any[] = [];
  const from = () => {
    const tests: ((r: any) => boolean)[] = [];
    let inserted: any = null;
    let patch: any = null;
    const run = (): { data: any[] | null; error: any } => {
      if (inserted) {
        const day = (r: any) => `${r.ref_id}:${r.occurrence_key.slice(0, 10)}`;
        if (rows.some((r) => day(r) === day(inserted))) return { data: null, error: { code: '23505' } };
        const row = { id: `run-${rows.length}`, claimed_at: `claim-${rows.length}`, ...inserted };
        rows.push(row);
        return { data: [row], error: null };
      }
      const hit = rows.filter((r) => tests.every((t) => t(r)));
      if (patch) hit.forEach((r) => Object.assign(r, patch));
      return { data: hit.map((r) => ({ ...r })), error: null };
    };
    const one = async () => { const { data, error } = run(); return { data: data?.[0] ?? null, error }; };
    const query: any = {
      insert: (row: any) => { inserted = row; return query; },
      update: (p: any) => { patch = p; return query; },
      select: () => query,
      limit: () => query,
      eq: (k: string, v: unknown) => { tests.push((r) => r[k] === v); return query; },
      in: (k: string, v: unknown[]) => { tests.push((r) => v.includes(r[k])); return query; },
      like: (k: string, v: string) => { tests.push((r) => r[k].startsWith(v.replace(/%$/, ''))); return query; },
      single: one,
      maybeSingle: one,
      then: (ok: any, no: any) => Promise.resolve(run()).then(ok, no),
    };
    return query;
  };
  return { rows, client: { from } as any };
};

test('a skipped day stays closed when the send in flight fails afterwards', async () => {
  const { rows, client } = fakeRunsTable();
  const store = createSupabaseScheduledPostStore(client);
  const claim = { kind: 'announcement' as const, refId: '5', occurrenceKey: '2026-12-21', guildId: GUILD, channelId: CHANNEL, questionId: null };
  const run = await store.claimRun(claim);
  await skipAnnouncementOccurrence(client, { id: 5, guild_id: GUILD, channel_id: CHANNEL }, '2026-12-21');
  assert.equal(rows[0].status, 'pending', 'the send in flight keeps its claim');
  await store.releaseRun(run!, 'discord 500', false);
  assert.equal(await store.claimRun(claim), null);
  assert.equal(rows.length, 1);

  const next = await store.claimRun({ ...claim, occurrenceKey: '2026-12-22' });
  await skipAnnouncementOccurrence(client, { id: 5, guild_id: GUILD, channel_id: CHANNEL }, '2026-12-22');
  await store.markPosted(next!, { messageId: 'm', threadId: null, threadError: null });
  assert.equal(rows[1].status, 'posted', 'a send in flight may still finish');
});

test('skipping a day also closes a released claim under a legacy time key', async () => {
  const { client } = fakeRunsTable();
  const store = createSupabaseScheduledPostStore(client);
  const legacy = { kind: 'announcement' as const, refId: '5', occurrenceKey: '2026-12-21T16:00', guildId: GUILD, channelId: CHANNEL, questionId: null };
  await store.releaseRun((await store.claimRun(legacy))!, 'discord 500', false);
  const retry = await store.claimRun(legacy);
  assert.ok(retry, 'without a skip a legacy worker retries');
  await store.releaseRun(retry!, 'discord 500', false);
  await skipAnnouncementOccurrence(client, { id: 5, guild_id: GUILD, channel_id: CHANNEL }, '2026-12-21');
  assert.equal(await store.claimRun(legacy), null);
});

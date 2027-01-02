import type { MessageCreateOptions } from 'discord.js';
import {
  ALL_DAYS,
  dueOccurrence,
  type WeeklyRule,
} from './schedule.js';
import {
  announcementMarker,
  buildAnnouncementPayload,
  buildQotdPayload,
  builtinQuestionFor,
  qotdMarker,
  qotdThreadName,
} from './content.js';

/**
 * Scheduled server posts: "오늘의 질문" and recurring announcements.
 *
 * Delivery is at-most-once per occurrence. Before a send the bot claims
 * (kind, ref_id, occurrence_key) in muel_scheduled_runs; the unique key means a
 * second tick, a second instance or a retry after a crash can never post the
 * same occurrence twice.
 *   - send fails before any message → claim released (retried while still
 *     inside the catch-up window, up to MAX_RUN_ATTEMPTS, then `failed` + an
 *     operator DM);
 *   - message sent, thread creation fails → `posted` with the thread error;
 *   - send never settles → left `pending` (no blind retry).
 *
 * After a restart, `pending` claims made before this process started are
 * settled the same way as YouTube deliveries (PR #323): once the process has
 * been up ORPHAN_MIN_UPTIME_MS, look in the channel for the bot's own message
 * carrying the run's footer marker. Found → posted; read the whole window and
 * not found → released; anything inconclusive → untouched.
 *
 * Nothing here reads member messages. The only text posted is what an admin
 * or a member typed into a slash command, or the built-in question deck.
 */

export const QOTD_CATCH_UP_MS = 2 * 60 * 60_000;
export const ANNOUNCEMENT_CATCH_UP_MS = 30 * 60_000;
export const MAX_RUN_ATTEMPTS = 3;
export const SEND_DEADLINE_MS = 2 * 60_000;
export const ORPHAN_MIN_UPTIME_MS = 5 * 60_000;
export const ORPHAN_PER_TICK = 5;
export const ORPHAN_SEARCH_SKEW_MS = 60_000;

export type RunKind = 'qotd' | 'announcement';

export type QotdConfig = {
  guild_id: string;
  channel_id: string;
  post_hour: number;
  post_minute: number;
  timezone: string;
  open_thread: boolean;
};

export type AnnouncementRow = {
  id: number;
  guild_id: string;
  channel_id: string;
  title: string | null;
  body: string;
  days_mask: number;
  post_hour: number;
  post_minute: number;
  timezone: string;
  mention_role_id: string | null;
  created_at?: string;
  updated_at?: string;
};

export type QotdQuestion = { id: number; question: string };

export type ClaimInput = {
  kind: RunKind;
  refId: string;
  occurrenceKey: string;
  guildId: string;
  channelId: string;
  questionId: number | null;
  expectedUpdatedAt?: string;
};

export type ClaimedRun = { id: string; claimedAt: string; attempts: number };

export type RunRow = {
  id: string;
  kind: RunKind;
  ref_id: string;
  occurrence_key: string;
  guild_id: string;
  channel_id: string;
  claimed_at: string;
};

export type PostResult = { messageId: string; threadId: string | null; threadError: string | null };

export interface ScheduledPostStore {
  /** Enabled configs only. */
  listQotdConfigs(): Promise<QotdConfig[]>;
  /** Enabled announcements only. */
  listAnnouncements(): Promise<AnnouncementRow[]>;
  /** Oldest approved, unused question for the guild. */
  nextQuestion(guildId: string): Promise<QotdQuestion | null>;
  markQuestionUsed(questionId: number): Promise<void>;
  /** Null when the occurrence is already posted, in flight, or out of attempts. */
  claimRun(input: ClaimInput): Promise<ClaimedRun | null>;
  markPosted(run: ClaimedRun, result: PostResult): Promise<void>;
  /** `final` marks the run failed instead of released. */
  releaseRun(run: ClaimedRun, error: string, final: boolean): Promise<void>;
  listPendingClaimedBefore(beforeIso: string, limit: number): Promise<RunRow[]>;
  /** Guarded on the exact claim; false when the row changed meanwhile. */
  settleOrphan(row: RunRow, outcome: { status: 'posted'; messageId: string } | { status: 'released' }, note: string): Promise<boolean>;
}

export interface ScheduledPostSender {
  send(channelId: string, payload: MessageCreateOptions, options: { threadName?: string }): Promise<PostResult>;
  /**
   * Ids of the bot's own messages in the channel, sent at or after `sinceIso`,
   * whose embed footer equals `marker`. Empty means the whole window was read
   * and nothing matched; throw when that cannot be established.
   */
  findByMarker(channelId: string, marker: string, sinceIso: string): Promise<string[]>;
}

export type OpsAlert = { kind: string; title: string; body?: string; dedupeKey?: string | null };

export type EngineDeps = {
  store: ScheduledPostStore;
  sender: ScheduledPostSender;
  alert?: (alert: OpsAlert) => Promise<unknown>;
  /** Occurrences already settled in this process; skips repeat claims. */
  settled?: Set<string>;
  sendDeadlineMs?: number;
};

export type PostOutcome = 'posted' | 'skipped' | 'released' | 'failed' | 'unknown';

export type TickOutcome = Record<PostOutcome, number>;

const emptyOutcome = (): TickOutcome => ({ posted: 0, skipped: 0, released: 0, failed: 0, unknown: 0 });

const errorText = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, 480);

class SendDeadlineError extends Error {}

const sendWithDeadline = async (
  deps: EngineDeps,
  channelId: string,
  payload: MessageCreateOptions,
  options: { threadName?: string },
): Promise<PostResult> => {
  const timeoutMs = deps.sendDeadlineMs ?? SEND_DEADLINE_MS;
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      deps.sender.send(channelId, payload, options),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SendDeadlineError(`send exceeded ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

const settledKey = (input: Pick<ClaimInput, 'kind' | 'refId' | 'occurrenceKey'>): string =>
  `${input.kind}:${input.refId}:${input.occurrenceKey}`;

/** Claim → send → record. Shared by scheduled and on-demand posts. */
export const postOccurrence = async (
  deps: EngineDeps,
  claim: ClaimInput,
  payload: MessageCreateOptions,
  options: { threadName?: string; label: string },
): Promise<{ outcome: PostOutcome; result?: PostResult; error?: string }> => {
  const key = settledKey(claim);
  if (claim.kind !== 'announcement' && deps.settled?.has(key)) return { outcome: 'skipped' };
  const run = await deps.store.claimRun(claim);
  if (!run) {
    // A stale revision, busy row or temporarily released claim is not settled.
    if (claim.kind !== 'announcement') deps.settled?.add(key);
    return { outcome: 'skipped' };
  }

  let result: PostResult;
  try {
    result = await sendWithDeadline(deps, claim.channelId, payload, { threadName: options.threadName });
  } catch (error) {
    if (error instanceof SendDeadlineError) {
      // The send may still go out later; a release could duplicate it.
      console.warn('[scheduled-posts] send did not settle; claim left pending', { label: options.label, run: run.id });
      return { outcome: 'unknown', error: errorText(error) };
    }
    const message = errorText(error);
    const final = run.attempts >= MAX_RUN_ATTEMPTS;
    await deps.store.releaseRun(run, message, final);
    if (final) {
      deps.settled?.add(key);
      await deps.alert?.({
        kind: 'scheduled_post_failed',
        title: `예약 게시 실패: ${options.label}`,
        body: [
          `서버 ${claim.guildId} · 채널 ${claim.channelId} · ${claim.occurrenceKey}`,
          `${run.attempts}번 시도했지만 올리지 못해 이번 회차는 건너뛰어요.`,
          `마지막 오류: ${message}`,
        ].join('\n'),
        dedupeKey: `scheduled-post-failed:${key}`,
      });
      return { outcome: 'failed', error: message };
    }
    return { outcome: 'released', error: message };
  }

  await deps.store.markPosted(run, result);
  deps.settled?.add(key);
  if (claim.questionId !== null) await deps.store.markQuestionUsed(claim.questionId);
  return { outcome: 'posted', result };
};

export const qotdRule = (config: Pick<QotdConfig, 'post_hour' | 'post_minute' | 'timezone'>): WeeklyRule => ({
  daysMask: ALL_DAYS,
  hour: config.post_hour,
  minute: config.post_minute,
  timeZone: config.timezone,
});

export const announcementRule = (row: Pick<AnnouncementRow, 'days_mask' | 'post_hour' | 'post_minute' | 'timezone'>): WeeklyRule => ({
  daysMask: row.days_mask,
  hour: row.post_hour,
  minute: row.post_minute,
  timeZone: row.timezone,
});

/** Post today's question for one guild. `extraKey` makes an additional on-demand post. */
export const postQotd = async (
  deps: EngineDeps,
  config: QotdConfig,
  dateKey: string,
  extraKey?: string,
) => {
  const occurrenceKey = extraKey ? `${dateKey}#${extraKey}` : dateKey;
  if (deps.settled?.has(settledKey({ kind: 'qotd', refId: config.guild_id, occurrenceKey }))) {
    return { outcome: 'skipped' as const };
  }
  const question = await deps.store.nextQuestion(config.guild_id);
  const text = question?.question ?? builtinQuestionFor(dateKey);
  return postOccurrence(
    deps,
    {
      kind: 'qotd',
      refId: config.guild_id,
      occurrenceKey,
      guildId: config.guild_id,
      channelId: config.channel_id,
      questionId: question?.id ?? null,
    },
    buildQotdPayload(text, dateKey, Boolean(extraKey)),
    { threadName: config.open_thread ? qotdThreadName(dateKey) : undefined, label: `오늘의 질문 (${config.guild_id})` },
  );
};

export const postAnnouncement = async (deps: EngineDeps, row: AnnouncementRow, occurrenceKey: string) =>
  postOccurrence(
    deps,
    {
      kind: 'announcement',
      refId: String(row.id),
      occurrenceKey,
      guildId: row.guild_id,
      channelId: row.channel_id,
      questionId: null,
      expectedUpdatedAt: row.updated_at,
    },
    buildAnnouncementPayload({ id: row.id, title: row.title, body: row.body, mentionRoleId: row.mention_role_id }),
    { label: `반복 공지 #${row.id}` },
  );

/**
 * The local day that changing `before` into `after` would make due right now,
 * or null. The wall-clock key detects a newly overdue slot, but the ledger
 * claim is one local date per announcement. Editing only the text must not
 * cancel a post that is about to go out.
 */
export const occurrenceToSkip = (
  before: AnnouncementRow & { enabled: boolean },
  after: AnnouncementRow & { enabled: boolean },
  now: number,
): string | null => {
  if (!after.enabled) return null;
  const due = dueOccurrence(announcementRule(after), now, ANNOUNCEMENT_CATCH_UP_MS);
  if (!due) return null;
  const current = before.enabled ? dueOccurrence(announcementRule(before), now, ANNOUNCEMENT_CATCH_UP_MS) : null;
  return current?.key === due.key ? null : due.dateKey;
};

/** One scheduler pass. Each item is isolated: one failure never blocks the rest. */
export const runScheduledPostsTick = async (deps: EngineDeps, now = Date.now()): Promise<TickOutcome> => {
  const outcome = emptyOutcome();
  const record = (value: PostOutcome) => { outcome[value] += 1; };

  const configs = await deps.store.listQotdConfigs();
  for (const config of configs) {
    try {
      const occ = dueOccurrence(qotdRule(config), now, QOTD_CATCH_UP_MS);
      if (!occ) continue;
      record((await postQotd(deps, config, occ.dateKey)).outcome);
    } catch (error) {
      record('unknown');
      console.warn('[scheduled-posts] qotd failed', { guildId: config.guild_id, error: errorText(error) });
    }
  }

  const announcements = await deps.store.listAnnouncements();
  for (const row of announcements) {
    try {
      const occ = dueOccurrence(announcementRule(row), now, ANNOUNCEMENT_CATCH_UP_MS);
      if (!occ) continue;
      // A time that had already passed when the announcement was made is not a missed one.
      if (row.created_at && occ.atMs < Date.parse(row.created_at)) continue;
      // Local date, not wall-clock time: moving today's schedule cannot create
      // another automatic delivery key, even across workers or a restart.
      record((await postAnnouncement(deps, row, occ.dateKey)).outcome);
    } catch (error) {
      record('unknown');
      console.warn('[scheduled-posts] announcement failed', { id: row.id, error: errorText(error) });
    }
  }
  return outcome;
};

export const markerForRun = (row: Pick<RunRow, 'kind' | 'ref_id' | 'occurrence_key'>): string => {
  if (row.kind === 'announcement') return announcementMarker(row.ref_id);
  const [dateKey = row.occurrence_key, extra] = row.occurrence_key.split('#');
  return qotdMarker(dateKey, Boolean(extra));
};

export const ORPHAN_RECOVERED_NOTE = 'auto-reconciled: claim orphaned by a restart; the message was found in the channel';
export const ORPHAN_RELEASED_NOTE = 'auto-released: claim orphaned by a restart before the send; not found in the channel';

export type ReconcileOutcome = { posted: number; released: number; untouched: number };

export const reconcileOrphanedRuns = async (
  deps: Pick<EngineDeps, 'store' | 'sender' | 'alert'>,
  options: { now: number; startedAtMs: number },
): Promise<ReconcileOutcome> => {
  const result: ReconcileOutcome = { posted: 0, released: 0, untouched: 0 };
  if (options.now - options.startedAtMs < ORPHAN_MIN_UPTIME_MS) return result;

  const rows = await deps.store.listPendingClaimedBefore(new Date(options.startedAtMs).toISOString(), ORPHAN_PER_TICK);
  for (const row of rows) {
    let found: string[];
    try {
      const since = new Date(Date.parse(row.claimed_at) - ORPHAN_SEARCH_SKEW_MS).toISOString();
      found = await deps.sender.findByMarker(row.channel_id, markerForRun(row), since);
    } catch (error) {
      result.untouched += 1;
      console.warn('[scheduled-posts] orphan claim left for the operator; channel lookup inconclusive', {
        run: row.id,
        error: errorText(error),
      });
      continue;
    }

    const recovered = found.length > 0;
    const ok = await deps.store.settleOrphan(
      row,
      recovered ? { status: 'posted', messageId: found[0]! } : { status: 'released' },
      recovered ? ORPHAN_RECOVERED_NOTE : ORPHAN_RELEASED_NOTE,
    );
    if (!ok) {
      result.untouched += 1;
      continue;
    }
    if (recovered) result.posted += 1;
    else result.released += 1;

    const label = row.kind === 'qotd' ? '오늘의 질문' : `반복 공지 #${row.ref_id}`;
    await deps.alert?.({
      kind: recovered ? 'scheduled_post_recovered' : 'scheduled_post_released',
      title: recovered ? `예약 게시 기록 복구: ${label}` : `예약 게시 다시 보냄 대기: ${label}`,
      body: [
        `재시작 전에 예약만 되고 끝나지 않은 건이에요 (서버 ${row.guild_id}, 회차 ${row.occurrence_key}, 예약 ${row.claimed_at}).`,
        recovered
          ? '채널에서 실제로 올라간 메시지를 찾아 게시됨으로 기록했어요. 다시 올리지 않아요.'
          : '채널에서 찾지 못해 예약을 풀었어요. 아직 늦게 올릴 수 있는 시간이면 다음 확인 때 한 번 올려요.',
      ].join('\n'),
      dedupeKey: `scheduled-post-orphan:${row.id}:${row.claimed_at}`,
    });
  }
  return result;
};

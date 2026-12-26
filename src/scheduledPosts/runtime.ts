import {
  ChannelType,
  ThreadAutoArchiveDuration,
  type Client,
  type Message,
} from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { enqueueOpsAlert } from '../opsOutbox.js';
import { processStartedAtMs } from '../youtubeOrphanReconcile.js';
import {
  isSupabaseDataApiRestricted,
  isSupabaseQuotaRestriction,
  recordSupabaseQuotaRestriction,
} from '../serviceRestriction.js';
import {
  MAX_RUN_ATTEMPTS,
  reconcileOrphanedRuns,
  runScheduledPostsTick,
  type AnnouncementRow,
  type ClaimedRun,
  type EngineDeps,
  type QotdConfig,
  type RunRow,
  type ScheduledPostSender,
  type ScheduledPostStore,
} from './engine.js';

const TICK_MS = 60_000;
const FIRST_TICK_DELAY_MS = 15_000;
const RECONCILE_EVERY_TICKS = 5;
const MISSING_TABLE_PAUSE_MS = 10 * 60_000;
const SETTLED_CACHE_LIMIT = 5_000;
const FIND_PAGE_LIMIT = 100;
const DISCORD_EPOCH = 1420070400000n;

type PgError = { code?: string; message?: string } | null | undefined;

/** True when the migration has not been applied yet. */
export const isMissingRelationError = (error: unknown): boolean => {
  const code = (error as PgError)?.code;
  const message = (error as PgError)?.message ?? '';
  return code === '42P01' || code === 'PGRST205' || /relation .* does not exist|Could not find the table/i.test(message);
};

class StoreError extends Error {
  readonly code?: string;
  constructor(label: string, error: { code?: string; message?: string }) {
    super(`[scheduled-posts] ${label}: ${error.message ?? String(error)}`);
    this.code = error.code;
  }
}

const throwIfError = (error: PgError, label: string): void => {
  if (!error) return;
  if (isSupabaseQuotaRestriction(error)) recordSupabaseQuotaRestriction(error);
  throw new StoreError(label, error);
};

const toClaimed = (row: { id: string; claimed_at: string; attempts: number }): ClaimedRun => ({
  id: row.id,
  claimedAt: row.claimed_at,
  attempts: row.attempts,
});

/**
 * Close an announcement's local day without posting it. Write this before the
 * schedule change that would make it newly overdue. A posted claim is left as
 * is; a pending or released one can no longer be retried at the new time.
 */
export const skipAnnouncementOccurrence = async (
  supabase: SupabaseClient,
  row: { id: number; guild_id: string; channel_id: string },
  occurrenceKey: string,
): Promise<void> => {
  const { error } = await supabase.from('muel_scheduled_runs').insert({
    kind: 'announcement',
    ref_id: String(row.id),
    occurrence_key: occurrenceKey,
    guild_id: row.guild_id,
    channel_id: row.channel_id,
    status: 'failed',
    attempts: 1,
    last_error: 'skipped: the schedule was changed after this time had passed',
  });
  if (error?.code !== '23505') {
    throwIfError(error, 'skip occurrence failed');
    return;
  }
  // Another claim owns this day, possibly under a legacy date-and-time key. Use
  // up its attempts in one statement: a send in flight may still finish, but
  // neither its failure nor an already released claim can be retried later.
  const { error: closeError } = await supabase.from('muel_scheduled_runs')
    .update({ attempts: MAX_RUN_ATTEMPTS, last_error: 'skipped: the schedule was changed after this time had passed' })
    .eq('kind', 'announcement').eq('ref_id', String(row.id))
    .like('occurrence_key', `${occurrenceKey}%`)
    .in('status', ['pending', 'released']);
  throwIfError(closeError, 'close claimed occurrence failed');
};

export const createSupabaseScheduledPostStore = (supabase: SupabaseClient): ScheduledPostStore => ({
  async listQotdConfigs() {
    const { data, error } = await supabase
      .from('muel_qotd_configs')
      .select('guild_id,channel_id,post_hour,post_minute,timezone,open_thread')
      .eq('enabled', true);
    throwIfError(error, 'qotd config list failed');
    return (data ?? []) as QotdConfig[];
  },
  async listAnnouncements() {
    const { data, error } = await supabase
      .from('muel_announcements')
      .select('id,guild_id,channel_id,title,body,days_mask,post_hour,post_minute,timezone,mention_role_id,created_at')
      .eq('enabled', true);
    throwIfError(error, 'announcement list failed');
    return (data ?? []) as AnnouncementRow[];
  },
  async nextQuestion(guildId) {
    const { data, error } = await supabase
      .from('muel_qotd_questions')
      .select('id,question')
      .eq('guild_id', guildId)
      .eq('status', 'approved')
      .is('used_at', null)
      .order('created_at', { ascending: true })
      .limit(1);
    throwIfError(error, 'next question failed');
    const row = (data ?? [])[0] as { id: number; question: string } | undefined;
    return row ?? null;
  },
  async markQuestionUsed(questionId) {
    const { error } = await supabase
      .from('muel_qotd_questions')
      .update({ used_at: new Date().toISOString() })
      .eq('id', questionId)
      .is('used_at', null);
    throwIfError(error, 'mark question used failed');
  },
  async claimRun(input) {
    // Old deployments used YYYY-MM-DDTHH:MM for announcements. Treat any
    // existing legacy claim on this local day as closed for the new key,
    // including uncertain/released rows; never create a second delivery from
    // old history. This check is not needed for ordinary QOTD or manual posts.
    if (input.kind === 'announcement' && /^\d{4}-\d{2}-\d{2}$/.test(input.occurrenceKey)) {
      const { data: legacy, error: legacyError } = await supabase.from('muel_scheduled_runs')
        .select('id').eq('kind', input.kind).eq('ref_id', input.refId)
        .like('occurrence_key', `${input.occurrenceKey}T%`).limit(1);
      throwIfError(legacyError, 'legacy announcement claim lookup failed');
      if (legacy?.length) return null;
    }
    const row = {
      kind: input.kind,
      ref_id: input.refId,
      occurrence_key: input.occurrenceKey,
      guild_id: input.guildId,
      channel_id: input.channelId,
      question_id: input.questionId,
      status: 'pending',
      attempts: 1,
    };
    const { data, error } = await supabase
      .from('muel_scheduled_runs')
      .insert(row)
      .select('id,claimed_at,attempts')
      .single();
    if (!error && data) return toClaimed(data as { id: string; claimed_at: string; attempts: number });
    if (error && error.code !== '23505') throwIfError(error, 'claim failed');

    const { data: existing, error: readError } = await supabase
      .from('muel_scheduled_runs')
      .select('id,status,attempts')
      .eq('kind', input.kind)
      .eq('ref_id', input.refId)
      .eq('occurrence_key', input.occurrenceKey)
      .maybeSingle();
    throwIfError(readError, 'claim lookup failed');
    const current = existing as { id: string; status: string; attempts: number } | null;
    if (!current || current.status !== 'released' || current.attempts >= MAX_RUN_ATTEMPTS) return null;

    // Re-claim a released run; guarded so two claimers cannot both win.
    const { data: reclaimed, error: reclaimError } = await supabase
      .from('muel_scheduled_runs')
      .update({
        status: 'pending',
        claimed_at: new Date().toISOString(),
        attempts: current.attempts + 1,
        channel_id: input.channelId,
        question_id: input.questionId,
      })
      .eq('id', current.id)
      .eq('status', 'released')
      .eq('attempts', current.attempts)
      .select('id,claimed_at,attempts');
    throwIfError(reclaimError, 'reclaim failed');
    const won = (reclaimed ?? [])[0] as { id: string; claimed_at: string; attempts: number } | undefined;
    return won ? toClaimed(won) : null;
  },
  async markPosted(run, result) {
    const { error } = await supabase
      .from('muel_scheduled_runs')
      .update({
        status: 'posted',
        posted_at: new Date().toISOString(),
        message_id: result.messageId,
        thread_id: result.threadId,
        last_error: result.threadError ? `thread: ${result.threadError}`.slice(0, 500) : null,
      })
      .eq('id', run.id)
      .eq('status', 'pending')
      .eq('claimed_at', run.claimedAt);
    throwIfError(error, 'mark posted failed');
  },
  async releaseRun(run, lastError, final) {
    const { error } = await supabase
      .from('muel_scheduled_runs')
      .update({ status: final ? 'failed' : 'released', last_error: lastError.slice(0, 500) })
      .eq('id', run.id)
      .eq('status', 'pending')
      .eq('claimed_at', run.claimedAt);
    throwIfError(error, 'release failed');
  },
  async listPendingClaimedBefore(beforeIso, limit) {
    const { data, error } = await supabase
      .from('muel_scheduled_runs')
      .select('id,kind,ref_id,occurrence_key,guild_id,channel_id,claimed_at')
      .eq('status', 'pending')
      .lt('claimed_at', beforeIso)
      .order('claimed_at', { ascending: true })
      .limit(limit);
    throwIfError(error, 'orphan scan failed');
    return (data ?? []) as RunRow[];
  },
  async settleOrphan(row, outcome, note) {
    const patch = outcome.status === 'posted'
      ? { status: 'posted', posted_at: new Date().toISOString(), message_id: outcome.messageId, last_error: note }
      : { status: 'released', last_error: note };
    const { data, error } = await supabase
      .from('muel_scheduled_runs')
      .update(patch)
      .eq('id', row.id)
      .eq('status', 'pending')
      .eq('claimed_at', row.claimed_at)
      .select('id');
    if (error) {
      console.warn('[scheduled-posts] orphan settle failed', error.message);
      return false;
    }
    return Array.isArray(data) && data.length === 1;
  },
});

export const snowflakeFromMs = (ms: number): string =>
  ((BigInt(Math.max(0, Math.floor(ms))) - DISCORD_EPOCH) << 22n).toString();

/** Text and announcement channels: the two kinds that can hold a post and open a thread. */
export const isScheduledPostChannelType = (type: number): boolean =>
  type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement;

export const createDiscordScheduledPostSender = (client: Client<true>): ScheduledPostSender => ({
  async send(channelId, payload, options) {
    const channel = await client.channels.fetch(channelId);
    if (!channel || channel.isDMBased() || !channel.isTextBased() || !('send' in channel)) {
      throw new Error(`channel ${channelId} is not a server text channel`);
    }
    const message: Message = await channel.send(payload);
    let threadId: string | null = null;
    let threadError: string | null = null;
    if (options.threadName) {
      if (isScheduledPostChannelType(channel.type)) {
        try {
          const thread = await message.startThread({
            name: options.threadName.slice(0, 100),
            autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
          });
          threadId = thread.id;
        } catch (error) {
          threadError = error instanceof Error ? error.message : String(error);
        }
      } else {
        threadError = 'channel type cannot open threads';
      }
    }
    return { messageId: message.id, threadId, threadError };
  },
  async findByMarker(channelId, marker, sinceIso) {
    const channel = await client.channels.fetch(channelId);
    if (!channel || channel.isDMBased() || !channel.isTextBased() || !('messages' in channel)) {
      throw new Error(`channel ${channelId} is not readable`);
    }
    const page = await channel.messages.fetch({ after: snowflakeFromMs(Date.parse(sinceIso)), limit: FIND_PAGE_LIMIT });
    if (page.size >= FIND_PAGE_LIMIT) throw new Error('too many messages since the claim to scan in one page');
    const selfId = client.user.id;
    return [...page.values()]
      .filter((m) => m.author.id === selfId && m.embeds.some((e) => e.footer?.text === marker))
      .map((m) => m.id);
  },
});

export const createScheduledPostDeps = (
  client: Client<true>,
  supabase: SupabaseClient,
  settled?: Set<string>,
): EngineDeps => ({
  store: createSupabaseScheduledPostStore(supabase),
  sender: createDiscordScheduledPostSender(client),
  alert: (alert) => enqueueOpsAlert(supabase, alert),
  settled,
});

let started = false;

export const startScheduledPosts = (client: Client<true>, supabase: SupabaseClient): void => {
  if (started) return;
  started = true;
  const settled = new Set<string>();
  const deps = createScheduledPostDeps(client, supabase, settled);
  let running = false;
  let pausedUntil = 0;
  let missingTableWarned = false;
  let tickCount = 0;

  const tick = async (): Promise<void> => {
    if (running || isSupabaseDataApiRestricted() || Date.now() < pausedUntil) return;
    running = true;
    tickCount += 1;
    try {
      if (settled.size > SETTLED_CACHE_LIMIT) settled.clear();
      if (tickCount % RECONCILE_EVERY_TICKS === 1) {
        const now = Date.now();
        const reconciled = await reconcileOrphanedRuns(deps, { now, startedAtMs: processStartedAtMs(now) });
        if (reconciled.posted || reconciled.released || reconciled.untouched) {
          console.log('[scheduled-posts] orphan reconcile', reconciled);
        }
      }
      const result = await runScheduledPostsTick(deps);
      if (result.posted || result.released || result.failed || result.unknown) {
        console.log('[scheduled-posts] tick', result);
      }
    } catch (error) {
      if (isMissingRelationError(error)) {
        pausedUntil = Date.now() + MISSING_TABLE_PAUSE_MS;
        if (!missingTableWarned) {
          missingTableWarned = true;
          console.warn('[scheduled-posts] tables missing; apply migration 20261220090000_muel_qotd_announcements. Paused 10m.');
        }
      } else {
        console.warn('[scheduled-posts] tick failed', error instanceof Error ? error.message : String(error));
      }
    } finally {
      running = false;
    }
  };

  console.log('[scheduled-posts] started');
  setInterval(() => void tick(), TICK_MS).unref?.();
  setTimeout(() => void tick(), FIRST_TICK_DELAY_MS).unref?.();
};

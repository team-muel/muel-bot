import type { Client } from 'discord.js';
import { commandCard, commandCardJson } from './commandReply.js';
import { ChannelType } from 'discord.js';
import { getSupabaseClient } from './supabase.js';
import { processMemoryJob } from './memoryWorker.js';
import { runYouTubeMonitorTick } from './youtubeMonitor.js';
import { summarizeCommunityFlowJob } from './communityFlow.js';
import {
  processResearchUserDmJob,
  processResearchUserDmPollJob,
  type ResearchUserDmPayload,
  type ResearchUserDmPollPayload,
} from './researchDeliver.js';
import {
  createYouTubeSubscription,
  deleteYouTubeSubscription,
  listYouTubeSubscriptions,
  type YouTubeSubscriptionKind,
} from './youtubeSubscriptionStore.js';
import {
  formatDiscordTarget,
  formatSubscriptionLine,
  formatYouTubeTarget,
  toKindLabel,
} from './subscribePresentation.js';
import { ingestPendingUserMemos } from './userMemoIngest.js';
import { config } from './config.js';
import {
  getSupabaseRestrictionRetryDelay,
  getSupabaseRestrictionStatus,
  isSupabaseDataApiRestricted,
  isSupabaseQuotaRestriction,
  recordSupabaseDataApiSuccess,
  recordSupabaseQuotaRestriction,
  type SupabaseRestrictionStatus,
} from './serviceRestriction.js';
import { mapWithConcurrency } from './utils/concurrency.js';
import { withDeadline } from './utils/deadline.js';
import { isBatchType } from './geminiBatch.js';
import { processGeminiBatchWorkerJob } from './geminiBatchStore.js';
import { getJobDeadlineMs } from './jobDeadlines.js';

type JobRow = {
  id: string;
  type: string;
  payload: unknown;
  attempts: number;
};

type SubscribeInteractionPayload = {
  applicationId: string;
  token: string;
  guildId: string | null;
  channelId: string | null;
  userId: string;
  action: 'list' | 'add' | 'remove';
  kind?: YouTubeSubscriptionKind;
  link?: string;
};

type JobWorkerStatus = {
  running: boolean;
  pollIntervalMs: number;
  currentDelayMs: number;
  concurrency: number;
  lastLoopStartedAt: string | null;
  lastLoopFinishedAt: string | null;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
  lastClaimedJobs: number;
  lastProcessedJobId: string | null;
  restriction: SupabaseRestrictionStatus;
};

const POLL_INTERVAL_MS = 5_000;
// RI-3 (ADR-004): user_memo 인박스 ingest 는 잡 폴링(5s)보다 느린 주기로 — 비싼 embedding 호출 절약.
const USER_MEMO_INGEST_INTERVAL_MS = 60_000;
let lastUserMemoIngestAt = 0;
const INTERACTION_EPHEMERAL_FLAG = 1 << 6;
const DISCORD_LOOKUP_CONCURRENCY = 4;

const workerStatus: JobWorkerStatus = {
  running: false,
  pollIntervalMs: POLL_INTERVAL_MS,
  currentDelayMs: POLL_INTERVAL_MS,
  concurrency: config.jobWorkerConcurrency,
  lastLoopStartedAt: null,
  lastLoopFinishedAt: null,
  lastSuccessAt: null,
  lastErrorAt: null,
  lastError: null,
  lastClaimedJobs: 0,
  lastProcessedJobId: null,
  restriction: getSupabaseRestrictionStatus(),
};

let workerClient: Client | null = null;

const isValidGuildSubscribeChannelType = (t: number): boolean =>
  t === ChannelType.GuildText ||
  t === ChannelType.GuildAnnouncement ||
  t === ChannelType.PublicThread ||
  t === ChannelType.PrivateThread ||
  t === ChannelType.AnnouncementThread;

/**
 * DM semantics shared with the Gateway path (`src/subscribe.ts`): a DM
 * subscription is owner-scoped, so the only valid private destination is the
 * invoking user's own bot DM. Any other private destination is rejected.
 */
export const isAllowedSubscribeDestination = (
  channel: { type: number; recipientId?: string | null } | null | undefined,
  scope: { guildId: string | null; userId: string },
): boolean => {
  if (!channel) return false;
  if (scope.guildId) return isValidGuildSubscribeChannelType(channel.type);
  return channel.type === ChannelType.DM && channel.recipientId === scope.userId;
};

const patchOriginalInteractionResponse = async (
  applicationId: string,
  token: string,
  body: Record<string, unknown>,
) => {
  const response = await fetch(`https://discord.com/api/v10/webhooks/${applicationId}/${token}/messages/@original`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`Discord interaction webhook failed: ${response.status} ${await response.text()}`);
  }
};

const buildSubscribeResponse = (title: string, text: string) => commandCardJson(commandCard(title, text));

const resolveWorkerChannelTarget = async (channelId: string | null | undefined) => {
  if (!channelId || !workerClient) return null;
  try {
    const channel = await workerClient.channels.fetch(channelId);
    if (!channel || !('type' in channel)) return null;
    return {
      id: channel.id,
      name: 'name' in channel && typeof channel.name === 'string' ? channel.name : null,
      type: channel.type,
    };
  } catch {
    return null;
  }
};

const handleSubscribeInteraction = async (payload: SubscribeInteractionPayload) => {
  // Nullable guildId is a Muel DM. The HTTP interaction path must carry the same
  // DM semantics as the Gateway handler in src/subscribe.ts: owner-scoped list,
  // and add/remove only into the invoking user's own bot DM.
  try {
    if (payload.action === 'list') {
      const rows = await listYouTubeSubscriptions({
        guildId: payload.guildId,
        userId: payload.guildId ? undefined : payload.userId,
      });
      const previewRows = rows.slice(0, 20);
      const lines = await mapWithConcurrency(
        previewRows,
        DISCORD_LOOKUP_CONCURRENCY,
        async (row) => formatSubscriptionLine(
          row,
          await resolveWorkerChannelTarget(row.channel_id),
        ),
      );
      const suffix = rows.length > 20 ? `\n...(${rows.length - 20}개 더 있음)` : '';
      const text = rows.length === 0
        ? '아직 받아보는 소식이 없어.'
        : [...lines, suffix].filter(Boolean).join('\n');
      await patchOriginalInteractionResponse(payload.applicationId, payload.token, buildSubscribeResponse('구독 목록', text));
      return;
    }

    if (!payload.channelId || !payload.kind || !payload.link) {
      await patchOriginalInteractionResponse(payload.applicationId, payload.token, buildSubscribeResponse('구독', '종류와 링크를 같이 보내줘.'));
      return;
    }

    if (!workerClient) {
      throw new Error('Discord client is unavailable for subscription jobs');
    }

    const channel = await workerClient.channels.fetch(payload.channelId).catch(() => null);
    const destination = channel && 'type' in channel
      ? { type: channel.type, recipientId: 'recipientId' in channel ? (channel as { recipientId?: string | null }).recipientId ?? null : null }
      : null;
    if (!channel || !destination || !isAllowedSubscribeDestination(destination, { guildId: payload.guildId, userId: payload.userId })) {
      await patchOriginalInteractionResponse(payload.applicationId, payload.token, buildSubscribeResponse('구독', 'Muel DM 또는 서버의 텍스트, 공지, 스레드 채널에서만 사용할 수 있어.'));
      return;
    }

    if (payload.action === 'add') {
      const result = await createYouTubeSubscription({
        userId: payload.userId,
        guildId: payload.guildId,
        discordChannelId: payload.channelId,
        channelInput: payload.link,
        kind: payload.kind,
      });
      await patchOriginalInteractionResponse(
        payload.applicationId,
        payload.token,
        buildSubscribeResponse(
          '구독 추가',
          `${result.created ? '등록했어' : '이미 있어'}: [${toKindLabel(payload.kind)}] ${formatYouTubeTarget(result.row)} -> ${formatDiscordTarget({ id: channel.id, name: 'name' in channel && typeof channel.name === 'string' ? channel.name : null, type: channel.type })}`,
        )
      );
      return;
    }

    const result = await deleteYouTubeSubscription({
      userId: payload.userId,
      guildId: payload.guildId,
      discordChannelId: payload.channelId,
      channelInput: payload.link,
      kind: payload.kind,
    });
    await patchOriginalInteractionResponse(
      payload.applicationId,
      payload.token,
      buildSubscribeResponse(
        '구독 삭제',
        result.deleted
          ? `삭제했어: [${toKindLabel(payload.kind)}] ${formatYouTubeTarget(result.channelId)} -> ${formatDiscordTarget({ id: channel.id, name: 'name' in channel && typeof channel.name === 'string' ? channel.name : null, type: channel.type })}`
          : `지울 구독이 없어: [${toKindLabel(payload.kind)}] ${formatYouTubeTarget(result.channelId)} -> ${formatDiscordTarget({ id: channel.id, name: 'name' in channel && typeof channel.name === 'string' ? channel.name : null, type: channel.type })}`,
      )
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await patchOriginalInteractionResponse(payload.applicationId, payload.token, buildSubscribeResponse('구독 실패', reason));
  }
};

const processJob = async (job: JobRow) => {
  if (isBatchType(job.type)) {
    await processGeminiBatchWorkerJob(getSupabaseClient(), job.type, job.payload);
    return;
  }

  if (job.type === 'extract_memory') {
    await processMemoryJob(job);
    return;
  }

  if (job.type === 'sync_youtube_sources') {
    if (!workerClient) throw new Error('Discord client is unavailable for youtube sync jobs');
    await runYouTubeMonitorTick(workerClient);
    return;
  }

  if (job.type === 'discord_interaction_subscribe') {
    await handleSubscribeInteraction(job.payload as SubscribeInteractionPayload);
    return;
  }

  if (job.type === 'summarize_community_flow') {
    await summarizeCommunityFlowJob(getSupabaseClient(), job.payload as { signalId: string });
    return;
  }

  if (job.type === 'research_user_dm') {
    if (!workerClient) throw new Error('Discord client is unavailable for research_user_dm jobs');
    await processResearchUserDmJob(workerClient, job.payload as ResearchUserDmPayload);
    return;
  }

  if (job.type === 'research_user_dm_poll') {
    if (!workerClient) throw new Error('Discord client is unavailable for research_user_dm_poll jobs');
    await processResearchUserDmPollJob(workerClient, job.payload as ResearchUserDmPollPayload);
    return;
  }

  throw new Error(`Unsupported job type: ${job.type}`);
};

export const configureJobWorker = (client: Client) => {
  workerClient = client;
};

const processClaimedJob = async (
  supabase: ReturnType<typeof getSupabaseClient>,
  job: JobRow,
): Promise<void> => {
  try {
    // The loop awaits the whole claimed batch, so a job that never settles
    // would stall every later job (2026-12-11: 8h+ stall, ~100 jobs queued).
    // On deadline the job goes through the normal fail_job retry path.
    await withDeadline(processJob(job), getJobDeadlineMs(job.type), `job ${job.type} ${job.id}`);
    const { error } = await supabase.rpc('complete_job', { p_job_id: job.id });
    if (error) throw error;
    workerStatus.lastProcessedJobId = job.id;
    workerStatus.lastSuccessAt = new Date().toISOString();
    workerStatus.lastError = null;
  } catch (jobError) {
    workerStatus.lastErrorAt = new Date().toISOString();
    workerStatus.lastError = jobError instanceof Error ? jobError.message : String(jobError);
    console.error(`[jobs] job ${job.id} failed`, jobError);

    if (isSupabaseQuotaRestriction(jobError)) {
      recordSupabaseQuotaRestriction(jobError);
      return;
    }

    const { error: failError } = await supabase.rpc('fail_job', {
      p_job_id: job.id,
      p_error: workerStatus.lastError,
      p_retry_delay_seconds: 60,
      p_max_attempts: 5,
    });
    if (failError) {
      if (isSupabaseQuotaRestriction(failError)) recordSupabaseQuotaRestriction(failError);
      console.error(`[jobs] failed to persist failure for ${job.id}`, failError);
    }
  }
};

export const runJobWorkerLoop = async () => {
  const supabase = getSupabaseClient();
  workerStatus.running = true;
  console.log('[jobs] Worker started');

  while (true) {
    const restrictionDelay = getSupabaseRestrictionRetryDelay();
    if (isSupabaseDataApiRestricted() && restrictionDelay > 0) {
      workerStatus.currentDelayMs = restrictionDelay;
      workerStatus.restriction = getSupabaseRestrictionStatus();
      await new Promise((resolve) => setTimeout(resolve, restrictionDelay));
      continue;
    }

    workerStatus.lastLoopStartedAt = new Date().toISOString();
    try {
      const { data: jobs, error } = await supabase.rpc('claim_pending_jobs', {
        p_worker_id: 'app-worker-node',
        p_limit: 5,
      });

      if (error) {
        workerStatus.lastErrorAt = new Date().toISOString();
        workerStatus.lastError = error.message || String(error);
        workerStatus.lastClaimedJobs = 0;
        if (isSupabaseQuotaRestriction(error)) {
          recordSupabaseQuotaRestriction(error);
        }
      } else if (jobs && jobs.length > 0) {
        recordSupabaseDataApiSuccess();
        workerStatus.lastClaimedJobs = jobs.length;
        await mapWithConcurrency(
          jobs as JobRow[],
          config.jobWorkerConcurrency,
          async (job) => processClaimedJob(supabase, job),
        );
      } else {
        recordSupabaseDataApiSuccess();
        workerStatus.lastClaimedJobs = 0;
        workerStatus.lastSuccessAt = new Date().toISOString();
        workerStatus.lastError = null;
      }
    } catch (error) {
      workerStatus.lastErrorAt = new Date().toISOString();
      workerStatus.lastError = error instanceof Error ? error.message : String(error);
      console.error('[jobs] worker loop error', error);
    } finally {
      workerStatus.lastLoopFinishedAt = new Date().toISOString();
      workerStatus.restriction = getSupabaseRestrictionStatus();
    }

    // RI-3: 미처리 user_memo 인박스를 회수 가능한 장기기억으로 승격(주기 게이트). throw 안 함.
    if (
      !isSupabaseDataApiRestricted()
      && Date.now() - lastUserMemoIngestAt > USER_MEMO_INGEST_INTERVAL_MS
    ) {
      lastUserMemoIngestAt = Date.now();
      const n = await ingestPendingUserMemos(supabase);
      if (n > 0) console.log(`[jobs] user-memo ingest: ${n} promoted to memory_entries`);
    }

    const nextDelay = isSupabaseDataApiRestricted()
      ? Math.max(getSupabaseRestrictionRetryDelay(), POLL_INTERVAL_MS)
      : POLL_INTERVAL_MS;
    workerStatus.currentDelayMs = nextDelay;
    await new Promise((resolve) => setTimeout(resolve, nextDelay));
  }
};

export const getJobWorkerStatus = (): JobWorkerStatus => ({ ...workerStatus });

export const getDeferredEphemeralInteractionResponse = () => ({
  type: 5,
  data: { flags: INTERACTION_EPHEMERAL_FLAG },
});

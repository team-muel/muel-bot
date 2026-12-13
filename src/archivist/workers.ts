import { withDeadline } from '../utils/deadline.js';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import {
  ChannelType,
  type Client,
  type Guild,
  type GuildBasedChannel,
  type GuildTextBasedChannel,
  type Message,
  type ThreadChannel,
} from 'discord.js';
import { config } from '../config.js';
import { mapWithConcurrency } from '../utils/concurrency.js';
import { ArchiveStore } from './store.js';
import {
  parseAttachmentCopyControl,
  readAttachmentWithinBudget,
  type AttachmentCanaryPlan,
  type AttachmentCanaryResult,
  type AttachmentCopyControl,
} from './attachmentCopyControl.js';

type WorkerStatus = {
  running: boolean;
  lastCompletedAt: string | null;
  lastError: string | null;
};

export const backfillStatus: WorkerStatus = {
  running: false,
  lastCompletedAt: null,
  lastError: null,
};

export const attachmentCopyStatus: WorkerStatus & {
  mode: 'disabled' | 'canary' | 'continuous';
  lastBatch: { attempted: number; copied: number; failed: number } | null;
  lastCanary: AttachmentCanaryResult | null;
} = {
  running: false,
  mode: 'disabled',
  lastCompletedAt: null,
  lastError: null,
  lastBatch: null,
  lastCanary: null,
};

export const embedReconcileStatus: WorkerStatus = {
  running: false,
  lastCompletedAt: null,
  lastError: null,
};

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

const canFetchMessages = (channel: GuildBasedChannel): channel is GuildTextBasedChannel =>
  channel.isTextBased() && 'messages' in channel;

const collectArchivedThreads = async (
  guild: Guild,
  baseChannels: Iterable<GuildBasedChannel>,
): Promise<GuildBasedChannel[]> => {
  const threads = new Map<string, GuildBasedChannel>();
  try {
    const active = await guild.channels.fetchActiveThreads(true);
    for (const thread of active.threads.values()) threads.set(thread.id, thread);
  } catch (error) {
    console.warn('[archivist] active thread enumeration failed', { error: errorMessage(error) });
  }

  for (const parent of baseChannels) {
    if (!('threads' in parent)) continue;
    const manager = parent.threads as any;
    const kinds: Array<'public' | 'private'> = parent.type === ChannelType.GuildText
      ? ['public', 'private']
      : ['public'];

    for (const type of kinds) {
      let before: Date | undefined;
      for (;;) {
        try {
          // Discord message hydration resolves guild and channel via the client
          // cache. An uncached archived thread can produce incomplete messages.
          const page = await manager.fetchArchived({ type, limit: 100, before }, true);
          const rows = [...page.threads.values()] as GuildBasedChannel[];
          if (rows.length === 0) break;
          for (const thread of rows) threads.set(thread.id, thread);
          const oldest = rows.reduce((a: any, b: any) =>
            (a.archiveTimestamp ?? a.createdTimestamp ?? Infinity)
              < (b.archiveTimestamp ?? b.createdTimestamp ?? Infinity) ? a : b);
          const oldestAt = (oldest as any).archiveTimestamp ?? (oldest as any).createdTimestamp ?? 0;
          if (!page.hasMore || !Number.isFinite(oldestAt) || oldestAt <= 0) break;
          const nextBefore = new Date(oldestAt);
          if (before && nextBefore.getTime() >= before.getTime()) break;
          before = nextBefore;
        } catch (error) {
          console.warn('[archivist] archived thread enumeration failed', {
            guildId: guild.id,
            parentId: parent.id,
            type,
            error: errorMessage(error),
          });
          break;
        }
      }
    }
  }
  return [...threads.values()];
};

const backfillThreadStarter = async (
  store: ArchiveStore,
  channel: GuildBasedChannel,
): Promise<void> => {
  const isPublicStarterThread = channel.type === ChannelType.GuildPublicThread
    || channel.type === ChannelType.GuildNewsThread;
  if (!isPublicStarterThread) return;

  // Do not depend on BaseChannel#isThread() here. Discord forum posts restored
  // from guild channel cache can carry a concrete GuildPublicThread enum while
  // the convenience predicate is not a reliable repair gate. The enum is the
  // protocol-level channel type and is what we persist in archive.channels.
  const thread = channel as ThreadChannel;

  // Public/news/forum threads all have a starter-message concept. Standard
  // text-channel thread starters are usually already present in the parent
  // channel archive, while forum starters live in the post thread itself.
  // The snowflake identity check makes this repair cheap and idempotent.
  if (await store.hasMessage(thread.id)) return;

  try {
    // discord.js fetchStarterMessage() resolves to GET /channels/:id/messages/:id.
    // A small around-page uses Discord's native Get Channel Messages route
    // instead and avoids one pathological single-message bucket observed on an
    // older forum post. The forum/thread snowflake is still the authoritative
    // starter id, so only an exact id match is accepted.
    let starter = thread.messages.cache.get(thread.id) ?? null;
    if (!starter) {
      const around = await withDeadline(
        thread.messages.fetch({ around: thread.id, limit: 3, cache: true }),
        10_000,
        `Discord thread starter page ${thread.id}`,
      );
      starter = around.get(thread.id) ?? null;
    }

    if (!starter || !starter.inGuild()) {
      console.warn('[archivist] thread starter message unavailable', {
        channelId: thread.id,
        parentId: thread.parentId,
        type: ChannelType[thread.type] ?? String(thread.type),
      });
      return;
    }
    await store.ingestMessage(starter, 'backfill');
    console.log('[archivist] thread starter recovered', {
      channelId: thread.id,
      starterMessageId: starter.id,
      starterChannelId: starter.channelId,
    });
  } catch (error) {
    // A thread can outlive a deleted starter message. Keep the thread registry
    // and historical backfill usable instead of failing the whole guild crawl.
    console.warn('[archivist] thread starter message recovery failed', {
      channelId: thread.id,
      parentId: thread.parentId,
      type: ChannelType[thread.type] ?? String(thread.type),
      error: errorMessage(error),
    });
  }
};

const repairRegisteredThreadStarters = async (
  client: Client<true>,
  store: ArchiveStore,
): Promise<void> => {
  // Keep the startup repair intentionally small and bounded. Successful rows
  // disappear from this query, so subsequent startups continue draining the
  // historical gap set without letting one Discord REST route stall Archivist.
  const missingIds = await store.listMissingPublicThreadStarterIds(12);
  if (missingIds.length === 0) return;

  console.log('[archivist] registered thread starter repair', {
    missing: missingIds.length,
    concurrency: 2,
  });

  await mapWithConcurrency(missingIds, 2, async (channelId) => {
    try {
      console.log('[archivist] registered thread repair attempt', { channelId });
      const fetched = await withDeadline(
        client.channels.fetch(channelId),
        10_000,
        `Discord channel fetch ${channelId}`,
      );
      if (!fetched || !('guildId' in fetched) || fetched.guildId !== store.guildId) {
        console.warn('[archivist] registered thread unavailable', { channelId });
        return;
      }

      const channel = fetched as GuildBasedChannel;
      await store.upsertChannel(channel);
      await withDeadline(
        backfillThreadStarter(store, channel),
        12_000,
        `Discord thread starter fetch ${channelId}`,
      );
    } catch (error) {
      console.warn('[archivist] registered thread starter repair failed', {
        channelId,
        error: errorMessage(error),
      });
    }
  });
};

const reconcileRegisteredThreadHistories = async (
  client: Client<true>,
  store: ArchiveStore,
): Promise<void> => {
  const targets = await store.listThreadsNeedingHistoryReconcile(12);
  if (targets.length === 0) return;

  console.log('[archivist] thread history reconcile', { targets: targets.length, concurrency: 2 });

  await mapWithConcurrency(targets, 2, async ({ channelId, cursor }) => {
    try {
      const fetched = await withDeadline(
        client.channels.fetch(channelId),
        10_000,
        `Discord channel fetch ${channelId}`,
      );
      if (!fetched || !('guildId' in fetched) || fetched.guildId !== store.guildId) return;
      const channel = fetched as GuildBasedChannel;
      const isPublicThread = channel.type === ChannelType.GuildPublicThread
        || channel.type === ChannelType.GuildNewsThread;
      if (!isPublicThread) return;
      const thread = channel as ThreadChannel;
      await store.upsertChannel(channel);

      // Historical Forum posts are anchored by the thread/starter snowflake.
      // The single-message and unbounded latest-page routes have both shown
      // pathological sleeps for some old posts, while Discord's around route
      // is healthy. Reconcile forward from the starter using native around/after
      // pagination so replies are recovered without rediscovering the thread.
      let pageCursor = cursor ?? channelId;
      for (let pageNo = 0; pageNo < 4; pageNo += 1) {
        const page = await withDeadline(
          pageNo === 0 && !cursor
            ? thread.messages.fetch({ around: channelId, limit: 100, cache: true })
            : thread.messages.fetch({ after: pageCursor, limit: 100, cache: true }),
          12_000,
          `Discord thread history page ${channelId}`,
        );
        const rows = [...page.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
        if (rows.length === 0) {
          await store.saveThreadHistoryReconcileState(channelId, pageCursor, true);
          return;
        }

        await store.ingestBackfillPage(rows);
        const newest = rows[rows.length - 1];
        const previousCursor = pageCursor;
        const pageMode = pageNo === 0 && !cursor ? 'around' : 'after';
        pageCursor = newest.id;
        const advanced = pageCursor !== previousCursor;

        // An around-page is a window around the anchor, not an end-of-history
        // signal. Near the first message Discord may return roughly half a
        // page even when many later replies exist. Only an after-page may use
        // a short page as terminal evidence.
        const done = pageMode === 'around'
          ? !advanced
          : (page.size < 100 || !advanced);
        await store.saveThreadHistoryReconcileState(channelId, pageCursor, done);
        console.log('[archivist] thread history page', {
          channelId,
          fetched: page.size,
          cursor: pageCursor,
          done,
          mode: pageMode,
        });
        if (done) return;
      }
    } catch (error) {
      console.warn('[archivist] thread history reconcile failed', {
        channelId,
        error: errorMessage(error),
      });
    }
  });
};

// Require the complete page to belong to this exact source before advancing.
// A cache miss must never be mistaken for a channel with no messages.
export const validateArchivePage = (
  rows: Pick<Message<true>, 'id' | 'guildId' | 'channelId' | 'author'>[],
  guildId: string, channelId: string, before?: string,
): void => {
  for (const row of rows) {
    if (!row || row.guildId !== guildId || row.channelId !== channelId)
      throw new Error('Incomplete or foreign archive page');
    if (!row.author?.id) throw new Error('Missing message author in archive page');
    if (!/^\d+$/.test(row.id) || (before && BigInt(row.id) >= BigInt(before)))
      throw new Error('Archive cursor did not move backwards');
  }
};

const backfillChannel = async (
  store: ArchiveStore,
  channel: GuildTextBasedChannel,
): Promise<void> => {
  await store.upsertChannel(channel);

  const state = await store.getChannelBackfillState(channel.id);
  if (state.done) return;
  let cursor = state.cursor ?? undefined;

  for (;;) {
    // discord.js REST owns the rate-limit buckets and automatically sleeps on
    // 429. The runtime logs its rateLimited event so pauses remain observable.
    const page = await channel.messages.fetch({ limit: 100, ...(cursor ? { before: cursor } : {}) });
    const rows = [...page.values()];
    validateArchivePage(rows, store.guildId, channel.id, cursor);
    rows.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0);
    if (rows.length === 0) {
      await store.saveChannelBackfillState(channel.id, cursor ?? null, true);
      return;
    }

    await store.ingestBackfillPage(rows);

    const oldest = rows[0];
    cursor = oldest.id;
    const done = page.size < 100;
    await store.saveChannelBackfillState(channel.id, cursor, done);
    console.log('[archivist] backfill page', {
      channelId: channel.id,
      fetched: page.size,
      archived: rows.length,
      cursor,
      done,
    });
    if (done) return;
  }
};

export const runArchiveBackfill = async (client: Client<true>, store: ArchiveStore): Promise<void> => {
  if (!config.archiveBackfillEnabled || backfillStatus.running) return;
  backfillStatus.running = true;
  backfillStatus.lastError = null;
  try {
    const guild = client.guilds.cache.get(store.guildId) ?? await client.guilds.fetch(store.guildId);
    await store.markBackfillStarted();

    // Discord's GUILD_CREATE cache already carries the current channel registry.
    // Persist it before any additional REST enumeration so a throttled Discord
    // REST route cannot block categories/forum parents from becoming queryable.
    const baseChannels: GuildBasedChannel[] = [...guild.channels.cache.values()];
    if (baseChannels.length === 0) {
      const fetched = await guild.channels.fetch();
      for (const channel of fetched.values()) {
        if (channel) baseChannels.push(channel);
      }
    }

    console.log('[archivist] backfill registry', {
      guildId: guild.id,
      cachedChannels: baseChannels.length,
    });

    // Registry persistence must not perform Discord REST. Persist every cached
    // channel first so metadata discovery always completes even when a later
    // message/thread route is rate-limited.
    for (const channel of baseChannels) {
      await store.upsertChannel(channel);
    }

    // Historical Forum posts can remain in the database registry while no
    // longer appearing in the ready client's channel cache. Repair those
    // known gaps directly by channel snowflake before broad archived-thread
    // enumeration, which may be slow or throttled.
    await repairRegisteredThreadStarters(client, store);
    await reconcileRegisteredThreadHistories(client, store);

    // Heal cached/active channels first. This lets active forum posts recover
    // their starter message even if archived-thread enumeration is rate-limited.
    const candidates = new Map<string, GuildTextBasedChannel>();
    for (const channel of baseChannels) {
      if (canFetchMessages(channel)) candidates.set(channel.id, channel);
    }

    let failed = 0;
    for (const channel of candidates.values()) {
      try {
        await backfillChannel(store, channel);
      } catch (error) {
        failed += 1;
        console.warn('[archivist] channel backfill failed; cursor remains resumable', {
          channelId: channel.id,
          error: errorMessage(error),
        });
      }
    }

    // Archived threads require REST enumeration, so keep them out of the
    // critical registry/active-thread repair path.
    const threads = await collectArchivedThreads(guild, baseChannels);
    for (const channel of threads) {
      await store.upsertChannel(channel);
      await backfillThreadStarter(store, channel);

      if (!canFetchMessages(channel) || candidates.has(channel.id)) continue;
      candidates.set(channel.id, channel);
      try {
        await backfillChannel(store, channel);
      } catch (error) {
        failed += 1;
        console.warn('[archivist] archived thread backfill failed; cursor remains resumable', {
          channelId: channel.id,
          error: errorMessage(error),
          location: error instanceof Error ? error.stack?.split('\n').find(line => /^    at /.test(line))?.slice(0, 150) : undefined,
        });
      }
    }
    if (failed > 0) throw new Error(`${failed} channel(s) failed backfill.`);
    await store.markBackfillCompleted();
    backfillStatus.lastCompletedAt = new Date().toISOString();
  } catch (error) {
    backfillStatus.lastError = errorMessage(error);
    throw error;
  } finally {
    backfillStatus.running = false;
  }
};

const repairComponentsV2ByMessageId = async (
  channel: GuildTextBasedChannel,
  store: ArchiveStore,
  channelId: string,
): Promise<number> => {
  const missingIds = await store.listMissingComponentsV2MessageIds(channelId, 50);
  if (missingIds.length === 0) return 0;

  let repaired = 0;
  for (const messageId of missingIds) {
    try {
      const message = await withDeadline(
        channel.messages.fetch(messageId),
        30_000,
        `Discord Components V2 direct fetch ${messageId}`,
      );
      const result = await store.ingestEmbedBackfillPage([message]);
      repaired += result.components;
      console.log('[archivist] Components V2 direct repair', {
        channelId,
        messageId,
        components: result.components,
        embeds: result.embeds,
      });
    } catch (error) {
      console.warn('[archivist] Components V2 direct repair failed', {
        channelId,
        messageId,
        error: errorMessage(error),
      });
    }
  }
  return repaired;
};

const reconcileEmbedChannel = async (
  client: Client<true>,
  store: ArchiveStore,
  channelId: string,
  initialCursor: string | null,
): Promise<void> => {
  const fetched = await withDeadline(
    client.channels.fetch(channelId),
    10_000,
    `Discord rich payload reconcile channel fetch ${channelId}`,
  );
  if (!fetched || !canFetchMessages(fetched as GuildBasedChannel)) {
    throw new Error(`rich payload reconcile target is not a message channel: ${channelId}`);
  }

  const channel = fetched as GuildTextBasedChannel;
  const repairedComponents = await repairComponentsV2ByMessageId(channel, store, channelId);
  if (repairedComponents > 0) {
    console.log('[archivist] Components V2 direct repair batch complete', {
      channelId,
      components: repairedComponents,
    });
  }

  let cursor = initialCursor ?? undefined;

  for (let pageNo = 0; pageNo < 10; pageNo += 1) {
    const page = await withDeadline(
      channel.messages.fetch({ limit: 100, ...(cursor ? { before: cursor } : {}), cache: false }),
      120_000,
      `Discord rich payload reconcile page ${channelId}`,
    );
    const rows = [...page.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
    if (rows.length === 0) {
      await store.saveEmbedReconcileState(channelId, cursor ?? null, true);
      return;
    }

    const rich = await store.ingestEmbedBackfillPage(rows);
    cursor = rows[0].id;
    const done = page.size < 100;
    await store.saveEmbedReconcileState(channelId, cursor, done);
    console.log('[archivist] rich payload reconcile page', {
      channelId,
      fetched: page.size,
      embeds: rich.embeds,
      components: rich.components,
      cursor,
      done,
    });
    if (done) return;
  }

  console.log('[archivist] rich payload reconcile slice complete', {
    channelId,
    cursor,
    pages: 10,
  });
};

const runEmbedReconcileTick = async (
  client: Client<true>,
  store: ArchiveStore,
): Promise<void> => {
  const targets = await store.listEmbedReconcileChannels(1);
  if (targets.length === 0) {
    embedReconcileStatus.lastCompletedAt = new Date().toISOString();
    return;
  }

  const target = targets[0];
  console.log('[archivist] rich payload reconcile start', {
    channelId: target.channelId,
    cursor: target.cursor,
  });
  await reconcileEmbedChannel(client, store, target.channelId, target.cursor);
  embedReconcileStatus.lastCompletedAt = new Date().toISOString();
};

export const startEmbedReconcileWorker = (client: Client<true>, store: ArchiveStore): void => {
  if (embedReconcileStatus.running) return;
  embedReconcileStatus.running = true;
  embedReconcileStatus.lastError = null;

  const tick = async () => {
    try {
      await runEmbedReconcileTick(client, store);
      embedReconcileStatus.lastError = null;
    } catch (error) {
      embedReconcileStatus.lastError = errorMessage(error);
      console.warn('[archivist] rich payload reconcile tick failed', {
        error: embedReconcileStatus.lastError,
      });
    } finally {
      setTimeout(tick, 15_000).unref();
    }
  };

  // Let Archivist startup/backfill establish its normal Discord state first.
  setTimeout(() => void tick(), 30_000).unref();
};

const validateDiscordAttachmentUrl = (raw: string): URL => {
  const url = new URL(raw);
  const allowedHosts = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
  if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname)) {
    throw new Error(`refusing non-Discord attachment URL host: ${url.hostname}`);
  }
  return url;
};

const safeFilename = (name: string | null, id: number): string =>
  (name?.trim() || `attachment-${id}`).replace(/[\\/\0]/g, '_');

const getObjectClient = (canary = false): S3Client | null => {
  if (!config.archiveObjectAccessKey || !config.archiveObjectSecretKey) return null;
  return new S3Client({
    ...(config.archiveObjectEndpoint ? { endpoint: config.archiveObjectEndpoint } : {}),
    region: config.archiveObjectRegion,
    forcePathStyle: config.archiveObjectForcePathStyle,
    // A failed canary PUT is not automatically retried by the SDK.
    ...(canary ? { maxAttempts: 1 } : {}),
    credentials: {
      accessKeyId: config.archiveObjectAccessKey,
      secretAccessKey: config.archiveObjectSecretKey,
    },
  });
};

const attachmentIdFromUrl = (url: URL): string | null => {
  const parts = url.pathname.split('/').filter(Boolean);
  const attachmentsAt = parts.indexOf('attachments');
  return attachmentsAt >= 0 && parts.length > attachmentsAt + 2
    ? parts[attachmentsAt + 2]
    : null;
};

export const fetchAttachmentBody = async (
  client: Client<true>,
  scope: { guildId: string; channelId: string },
  row: { message_id: string; discord_url: string; filename: string | null },
  download = (url: URL): Promise<Response> => fetch(url, { signal: AbortSignal.timeout(60_000) }),
): Promise<Response> => {
  const initialUrl = validateDiscordAttachmentUrl(row.discord_url);
  let response = await download(initialUrl);
  if (response.ok) return response;

  // Discord attachment CDN URLs are signed and expire. If the stored URL is
  // stale, refetch the source message to obtain a fresh signed URL before
  // declaring the attachment unrecoverable.
  if (![401, 403, 404].includes(response.status)) {
    throw new Error(`Discord download returned HTTP ${response.status}`);
  }

  const channel = await client.channels.fetch(scope.channelId);
  if (!channel || !channel.isTextBased() || !('messages' in channel)) {
    throw new Error(`cannot refresh attachment URL for non-message channel ${scope.channelId}`);
  }
  if (!('guildId' in channel) || channel.guildId !== scope.guildId) {
    throw new Error('attachment source channel is outside the archived guild');
  }
  // fetch(id) may return an old cached message with the same expired CDN URL.
  // A refresh must reach Discord; do not replace the live client cache either.
  const message = await (channel as GuildTextBasedChannel).messages.fetch({
    message: row.message_id, force: true, cache: false,
  });
  const attachmentId = attachmentIdFromUrl(initialUrl);
  const named = [...message.attachments.values()].filter((attachment) => attachment.name === row.filename);
  // Never replace a deleted attachment with a different object of the same name.
  const refreshedAttachment = attachmentId
    ? message.attachments.get(attachmentId) ?? null
    : named.length === 1 ? named[0] : null;
  if (!refreshedAttachment) {
    throw new Error('attachment no longer exists on the source Discord message');
  }

  const refreshedUrl = validateDiscordAttachmentUrl(refreshedAttachment.url);
  response = await download(refreshedUrl);
  if (!response.ok) throw new Error(`Discord refreshed download returned HTTP ${response.status}`);
  return response;
};

export const copyAttachmentBatch = async (
  client: Client<true>,
  store: ArchiveStore,
  objectClient: S3Client,
): Promise<{ attempted: number; copied: number; failed: number }> => {
  const rows = await store.listUncopiedAttachments();
  let copied = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      const scope = await store.getAttachmentMessageScope(row.message_id);
      if (!scope || scope.guildId !== store.guildId) throw new Error('attachment source message scope is unavailable or outside the archived guild');
      const response = await fetchAttachmentBody(client, scope, row);
      const body = Buffer.from(await response.arrayBuffer());
      const objectKey = `${scope.guildId}/${scope.channelId}/${row.message_id}/${row.id}-${safeFilename(row.filename, row.id)}`;
      await objectClient.send(new PutObjectCommand({
        Bucket: config.archiveObjectBucket,
        Key: objectKey,
        Body: body,
        ContentType: row.content_type ?? response.headers.get('content-type') ?? undefined,
        ContentLength: body.length,
      }));
      await store.markAttachmentCopied(row.id, objectKey);
      copied += 1;
    } catch (error) {
      failed += 1;
      // Persist a bounded delay so a failed first page cannot starve later rows,
      // including after a process restart. A failed checkpoint aborts the tick.
      await store.markAttachmentCopyFailed(row.id, row.copy_attempts, errorMessage(error));
      console.warn('[archivist] attachment copy failed', { attachmentId: row.id, error: errorMessage(error) });
    }
  }
  return { attempted: rows.length, copied, failed };
};

export const runAttachmentCanary = async (
  client: Client<true>,
  store: ArchiveStore,
  objectClient: S3Client,
  plan: AttachmentCanaryPlan,
): Promise<AttachmentCanaryResult> => {
  // Claim before querying/downloading any attachment. Duplicate or uncertain
  // runs never resume, including after a crash or from another process.
  if (!await store.claimAttachmentCanary(plan)) {
    throw new Error(`Canary ${plan.runId} was already claimed; reconcile it before approving a new run ID.`);
  }
  const result: AttachmentCanaryResult = {
    runId: plan.runId, attempted: 0, copied: 0, failed: 0,
    bytesRead: 0, bytesUploaded: 0, skipped: [], error: null,
  };
  const budget = { maxBytes: plan.maxBytes, bytesRead: 0 };
  try {
    const rows = new Map((await store.listCanaryAttachments(plan.attachmentIds)).map(row => [row.id, row]));
    for (const id of plan.attachmentIds) {
      const row = rows.get(id);
      let skip: string | null = null;
      if (!row) skip = 'missing or already copied';
      else if (row.size_bytes === null || !Number.isSafeInteger(row.size_bytes) || row.size_bytes < 0) skip = 'size is unknown or invalid';
      else if (budget.bytesRead >= budget.maxBytes || row.size_bytes > budget.maxBytes - budget.bytesRead) skip = 'size exceeds remaining byte budget';
      else if (result.attempted >= plan.maxFiles) skip = 'file attempt limit reached';
      if (skip || !row) {
        result.skipped.push({ attachmentId: id, reason: skip ?? 'missing' });
        continue;
      }

      // Scope must be established before even a failure checkpoint may write
      // this row. A selected ID from another guild is not authority to mutate it.
      const scope = await store.getAttachmentMessageScope(row.message_id);
      if (!scope || scope.guildId !== store.guildId) {
        result.skipped.push({ attachmentId: id, reason: 'message scope is unavailable or outside the archived guild' });
        continue;
      }
      result.attempted += 1;
      try {
        let body: Buffer = Buffer.alloc(0);
        const response = await fetchAttachmentBody(client, scope, row, async (url) => {
          const controller = new AbortController();
          const response = await fetch(url, {
            redirect: 'error',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
          });
          // Error responses and expired-URL refreshes share the same budget;
          // failures never return their consumed bytes to the allowance.
          body = await readAttachmentWithinBudget(response, budget, controller);
          return response;
        });
        if (body.length !== row.size_bytes) throw new Error('Attachment size differs from the approved metadata; not uploaded.');
        const objectKey = `${scope.guildId}/${scope.channelId}/${row.message_id}/${row.id}-${safeFilename(row.filename, row.id)}`;
        await objectClient.send(new PutObjectCommand({
          Bucket: config.archiveObjectBucket,
          Key: objectKey,
          Body: body,
          ContentType: row.content_type ?? response.headers.get('content-type') ?? undefined,
          ContentLength: body.length,
        }));
        result.bytesUploaded += body.length;
        await store.markAttachmentCopied(row.id, objectKey);
        result.copied += 1;
      } catch (error) {
        result.failed += 1;
        await store.markAttachmentCopyFailed(row.id, row.copy_attempts, errorMessage(error));
        console.warn('[archivist] attachment canary item failed', { runId: plan.runId, attachmentId: row.id, error: errorMessage(error) });
      }
    }
  } catch (error) {
    // A failed metadata/receipt checkpoint stops this run, not just this item.
    result.error = errorMessage(error);
  }
  result.bytesRead = budget.bytesRead;
  await store.completeAttachmentCanary(plan.runId, result);
  return result;
};

export const startAttachmentCopyWorker = (client: Client<true>, store: ArchiveStore): Promise<void> | undefined => {
  if (attachmentCopyStatus.running) return;
  let control: AttachmentCopyControl;
  try {
    control = parseAttachmentCopyControl(config);
  } catch (error) {
    attachmentCopyStatus.mode = 'disabled';
    attachmentCopyStatus.lastError = errorMessage(error);
    console.warn('[archivist] attachment copying disabled', { error: attachmentCopyStatus.lastError });
    return;
  }
  attachmentCopyStatus.mode = control.mode;
  attachmentCopyStatus.lastError = null;
  if (control.mode === 'disabled') return;
  const objectClient = getObjectClient(control.mode === 'canary');
  if (!objectClient) {
    attachmentCopyStatus.lastError = 'Archive object storage credentials are not configured.';
    return;
  }
  attachmentCopyStatus.running = true;
  attachmentCopyStatus.lastError = null;

  const tick = async () => {
    try {
      let batch: { attempted: number; copied: number; failed: number };
      let canaryError: string | null = null;
      if (control.mode === 'canary') {
        const result = await runAttachmentCanary(client, store, objectClient, control);
        attachmentCopyStatus.lastCanary = result;
        canaryError = result.error;
        batch = result;
      } else {
        batch = await copyAttachmentBatch(client, store, objectClient);
      }
      attachmentCopyStatus.lastBatch = batch;
      attachmentCopyStatus.lastCompletedAt = new Date().toISOString();
      attachmentCopyStatus.lastError = canaryError ?? (batch.failed > 0
        ? `${batch.failed} attachment(s) failed; ${control.mode === 'canary' ? 'canary stopped without automatic retry' : 'retries are scheduled'}.` : null);
    } catch (error) {
      attachmentCopyStatus.lastError = errorMessage(error);
      console.warn('[archivist] attachment worker tick failed', { error: attachmentCopyStatus.lastError });
    } finally {
      if (control.mode === 'continuous') {
        setTimeout(tick, Math.max(5_000, config.archiveAttachmentCopyIntervalMs)).unref();
      } else {
        attachmentCopyStatus.running = false;
        objectClient.destroy();
      }
    }
  };
  return tick();
};

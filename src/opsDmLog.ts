import { createHmac } from 'node:crypto';
import { isFakeAiCard } from './fakeAiSecurity.js';
import { createGameModeStore, gameTranscriptGate, type GameModeStore } from './fakeAiModeGate.js';
import { ChannelType, Events, type Client, type Message, type PartialMessage } from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { config } from './config.js';
import { onSafeDiscordEvent } from './discordEventSafety.js';
import { isValidOperatorId } from './opsOutbox.js';
import { isSupabaseDataApiRestricted } from './serviceRestriction.js';
import { fetchWithTimeout } from './utils/network.js';

/**
 * Operator DM transcript (ops_dm_log) and reply notification.
 *
 * Every message in the single DM channel between Muel Bot and the operator is
 * recorded, both directions, from the gateway and — after a restart — from
 * the channel history, so the conversation can be checked against Discord
 * later. Messages in any other channel are ignored before anything is read.
 * When the operator writes in that DM, an optional signed webhook is sent so
 * whoever produced the note being answered can react without polling.
 */

const CONTENT_LIMIT = 4000;
const PAYLOAD_LIMIT = 16_000;
const BACKFILL_PAGES = 5;
const WEBHOOK_TIMEOUT_MS = 10_000;

export type DmLogEntry = {
  discord_message_id: string;
  channel_id: string;
  direction: 'in' | 'out';
  author_id: string;
  content: string;
  payload: Record<string, unknown>;
  reply_to_message_id: string | null;
  sent_at: string;
  edited_at: string | null;
  captured_by: 'live' | 'backfill';
};

type MessageLike = {
  id: string;
  channelId: string;
  author?: { id?: string } | null;
  content?: string | null;
  embeds?: unknown[];
  components?: unknown[];
  attachments?: { values(): Iterable<{ name?: string | null; size?: number; contentType?: string | null }> } | null;
  reference?: { messageId?: string | null } | null;
  createdTimestamp: number;
  editedTimestamp?: number | null;
  channel?: { type?: unknown; recipientId?: unknown } | null;
};

/** True only for the bot's own DM channel with the operator. */
export const isOperatorDm = (
  channel: { type?: unknown; recipientId?: unknown } | null | undefined,
  operatorId: string | null | undefined,
): boolean =>
  isValidOperatorId(operatorId)
  && channel?.type === ChannelType.DM
  && channel.recipientId === operatorId;

// Edited history has no original edit interaction snowflake. Check both ends
// of the edit millisecond; any boundary crossing is private conservatively.
export const editSnowflakeBounds=(ms:number|null|undefined):string[]=>{
  if(ms==null)return [];
  if(!Number.isSafeInteger(ms)||ms<1420070400000)return ['invalid'];
  const lower=(BigInt(ms)-1420070400000n)<<22n;
  return [lower.toString(),(lower+4194303n).toString()];
};
export async function canCaptureOperatorInput(message:Pick<MessageLike,'id'|'editedTimestamp'>,actor:string,store:GameModeStore):Promise<boolean>{
  for(const event of [message.id,...editSnowflakeBounds(message.editedTimestamp)]){
    if(await gameTranscriptGate(actor,event,store)!=='pass')return false;
  }
  return true;
}

const plain = (part: unknown): unknown => {
  const maybe = part as { toJSON?: () => unknown } | null;
  return typeof maybe?.toJSON === 'function' ? maybe.toJSON() : part;
};

export const buildPayload = (message: MessageLike): Record<string, unknown> => {
  const payload: Record<string, unknown> = {};
  const embeds = (message.embeds ?? []).map(plain);
  const components = (message.components ?? []).map(plain);
  const attachments = message.attachments
    ? [...message.attachments.values()].map((a) => ({ name: a.name ?? null, size: a.size ?? null, content_type: a.contentType ?? null }))
    : [];
  if (embeds.length) payload.embeds = embeds;
  if (components.length) payload.components = components;
  if (attachments.length) payload.attachments = attachments;
  const text = JSON.stringify(payload);
  if (text.length > PAYLOAD_LIMIT) {
    return { truncated: true, original_chars: text.length, preview: text.slice(0, PAYLOAD_LIMIT - 200) };
  }
  return payload;
};

/**
 * Map a message to a transcript row, or null when it must not be stored:
 * not the operator DM, or written by anyone other than the operator or the bot.
 */
export const toDmLogEntry = (
  message: MessageLike,
  ids: { botId: string; operatorId: string },
  capturedBy: DmLogEntry['captured_by'] = 'live',
  channel: MessageLike['channel'] = message.channel,
): DmLogEntry | null => {
  if (!isOperatorDm(channel, ids.operatorId)) return null;
  const authorId = message.author?.id;
  const direction = authorId === ids.operatorId ? 'in' : authorId === ids.botId ? 'out' : null;
  if (!direction || !authorId) return null;
  // Game replies are ephemeral; exclude any bot game card surfaced by history.
  if (direction === 'out' && isFakeAiCard(message)) return null;
  return {
    discord_message_id: message.id,
    channel_id: message.channelId,
    direction,
    author_id: authorId,
    content: (message.content ?? '').slice(0, CONTENT_LIMIT),
    payload: buildPayload(message),
    reply_to_message_id: message.reference?.messageId ?? null,
    sent_at: new Date(message.createdTimestamp).toISOString(),
    edited_at: message.editedTimestamp ? new Date(message.editedTimestamp).toISOString() : null,
    captured_by: capturedBy,
  };
};

export type RepliedNote = { outbox_id: string; kind: string; title: string } | null;

export type DmLogStore = {
  /** Insert rows that are not stored yet; returns the ids actually inserted. */
  insert(entries: DmLogEntry[]): Promise<string[]>;
  markEdited(messageId: string, content: string, payload: Record<string, unknown>, editedAt: string): Promise<void>;
  markDeleted(messageId: string): Promise<void>;
  latestMessageId(channelId: string): Promise<string | null>;
  findNoteForMessage(messageId: string): Promise<RepliedNote>;
  setWebhookStatus(messageId: string, status: string): Promise<void>;
};

const fail = (label: string, error: { message?: string } | null): void => {
  if (error) throw new Error(`[ops-dm-log] ${label}: ${error.message ?? String(error)}`);
};

export const createSupabaseDmLogStore = (supabase: SupabaseClient): DmLogStore => ({
  async insert(entries) {
    if (entries.length === 0) return [];
    const { data, error } = await supabase.from('ops_dm_log')
      .upsert(entries, { onConflict: 'discord_message_id', ignoreDuplicates: true })
      .select('discord_message_id');
    fail('insert failed', error);
    return ((data ?? []) as Array<{ discord_message_id: string }>).map((row) => row.discord_message_id);
  },
  async markEdited(messageId, content, payload, editedAt) {
    const { error } = await supabase.from('ops_dm_log')
      .update({ content: content.slice(0, CONTENT_LIMIT), payload, edited_at: editedAt })
      .eq('discord_message_id', messageId);
    fail('edit failed', error);
  },
  async markDeleted(messageId) {
    const { error } = await supabase.from('ops_dm_log')
      .update({ deleted_at: new Date().toISOString() })
      .eq('discord_message_id', messageId)
      .is('deleted_at', null);
    fail('delete mark failed', error);
  },
  async latestMessageId(channelId) {
    const { data, error } = await supabase.from('ops_dm_log')
      .select('discord_message_id').eq('channel_id', channelId)
      .order('sent_at', { ascending: false }).limit(1).maybeSingle();
    fail('latest lookup failed', error);
    return (data as { discord_message_id?: string } | null)?.discord_message_id ?? null;
  },
  async findNoteForMessage(messageId) {
    const { data, error } = await supabase.from('ops_outbox')
      .select('id,kind,title')
      // message_ids is jsonb: pass JSON text, not a Postgres array literal.
      .contains('message_ids', JSON.stringify([messageId])).limit(1).maybeSingle();
    fail('note lookup failed', error);
    const row = data as { id: string; kind: string; title: string } | null;
    return row ? { outbox_id: row.id, kind: row.kind, title: row.title } : null;
  },
  async setWebhookStatus(messageId, status) {
    const { error } = await supabase.from('ops_dm_log')
      .update({ webhook_status: status.slice(0, 200) }).eq('discord_message_id', messageId);
    fail('webhook status failed', error);
  },
});

// --- Reply webhook -------------------------------------------------------------

export type ReplyWebhookConfig = { url: string | null; secret: string | null };

export const buildReplyWebhookBody = (entry: DmLogEntry, note: RepliedNote) => ({
  event: 'operator_dm_message',
  message: {
    id: entry.discord_message_id,
    channel_id: entry.channel_id,
    content: entry.content,
    sent_at: entry.sent_at,
    reply_to_message_id: entry.reply_to_message_id,
    attachments: (entry.payload.attachments as unknown[] | undefined) ?? [],
  },
  in_reply_to: note,
});

/** `sha256=` HMAC of `${timestamp}.${body}`; receivers should reject stale timestamps. */
export const signWebhook = (secret: string, timestamp: string, body: string): string =>
  `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;

export const isAllowedWebhookUrl = (url: string | null | undefined): url is string => {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
};

/** Best effort, never throws. Returns a short status for the transcript row. */
export const sendReplyWebhook = async (
  webhook: ReplyWebhookConfig,
  entry: DmLogEntry,
  note: RepliedNote,
  fetcher: typeof fetchWithTimeout = fetchWithTimeout,
  now = Date.now(),
): Promise<string | null> => {
  if (!isAllowedWebhookUrl(webhook.url) || !webhook.secret) return null;
  const body = JSON.stringify(buildReplyWebhookBody(entry, note));
  const timestamp = String(Math.floor(now / 1000));
  try {
    const response = await fetcher(webhook.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'muel-bot-ops-dm',
        'x-muel-timestamp': timestamp,
        'x-muel-signature': signWebhook(webhook.secret, timestamp, body),
      },
      body,
    }, WEBHOOK_TIMEOUT_MS);
    return `http ${response.status} at ${new Date(now).toISOString()}`;
  } catch (error) {
    return `failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 150)}`;
  }
};

/** Record one live message; for an operator message, notify the webhook once. */
export const recordDmMessage = async (
  store: DmLogStore,
  entry: DmLogEntry,
  webhook: ReplyWebhookConfig,
  fetcher?: typeof fetchWithTimeout,
): Promise<'stored' | 'duplicate'> => {
  const inserted = await store.insert([entry]);
  if (!inserted.includes(entry.discord_message_id)) return 'duplicate';
  // The transcript row is the record; the lookup only enriches the webhook body,
  // so it runs only when a webhook is configured and a failure never drops the call.
  if (entry.direction === 'in' && entry.captured_by === 'live' && isAllowedWebhookUrl(webhook.url) && webhook.secret) {
    const note = entry.reply_to_message_id
      ? await store.findNoteForMessage(entry.reply_to_message_id).catch(() => null)
      : null;
    const status = await sendReplyWebhook(webhook, entry, note, fetcher);
    if (status) await store.setWebhookStatus(entry.discord_message_id, status);
  }
  return 'stored';
};

type HistoryChannel = {
  id: string;
  type?: unknown;
  recipientId?: unknown;
  messages: { fetch(options: { after: string; limit: number }): Promise<{ size: number; values(): Iterable<MessageLike> }> };
};

/**
 * Read DM history newer than the last stored message, so messages sent while
 * the bot was offline still land in the transcript. Backfilled operator
 * messages never fire the webhook (they may be hours old).
 */
export const backfillOperatorDm = async (
  store: DmLogStore,
  channel: HistoryChannel,
  ids: { botId: string; operatorId: string },
  gameStore?: GameModeStore,
): Promise<number> => {
  if (!isOperatorDm(channel, ids.operatorId)) return 0;
  // First run starts from the beginning of the DM (snowflake 0), bounded by
  // BACKFILL_PAGES; later restarts continue after the newest stored message.
  let after = (await store.latestMessageId(channel.id)) ?? '0';
  let stored = 0;
  for (let page = 0; page < BACKFILL_PAGES; page += 1) {
    const batch = await channel.messages.fetch({ after, limit: 100 });
    const entries: DmLogEntry[] = [];
    let newest = after;
    for (const message of batch.values()) {
      if (BigInt(message.id) > BigInt(newest)) newest = message.id;
      // Classify the historical event before reading text/attachments. Even after Off,
      // key loss or cohort removal, previously private message IDs stay suppressed.
      if (message.author?.id === ids.operatorId && gameStore &&
          !await canCaptureOperatorInput(message,ids.operatorId,gameStore)) continue;
      const entry = toDmLogEntry(message, ids, 'backfill', channel);
      if (entry) entries.push(entry);
    }
    stored += (await store.insert(entries)).length;
    if (batch.size < 100 || newest === after) break;
    after = newest;
  }
  return stored;
};

let started = false;

export const startOpsDmLog = (client: Client<true>, supabase: SupabaseClient): void => {
  if (started) return;
  const operatorId = config.opsOperatorDiscordUserId;
  if (!isValidOperatorId(operatorId)) return;
  started = true;
  const store = createSupabaseDmLogStore(supabase);
  const gameStore = createGameModeStore(supabase);
  const webhook: ReplyWebhookConfig = {
    url: config.opsDmWebhookUrl,
    secret: config.opsDmWebhookSecret,
  };
  if (webhook.url && !isAllowedWebhookUrl(webhook.url)) {
    console.warn('[ops-dm-log] OPS_DM_WEBHOOK_URL must be https; reply webhook off');
  }
  const ids = () => ({ botId: client.user.id, operatorId });

  onSafeDiscordEvent(client, Events.MessageCreate, async (message: Message) => {
    if (isSupabaseDataApiRestricted() || !isOperatorDm(message.channel,operatorId)) return;
    if (message.author.id===operatorId && !await canCaptureOperatorInput(message,operatorId,gameStore)) return;
    const entry = toDmLogEntry(message, ids());
    if (!entry) return;
    await recordDmMessage(store, entry, webhook);
  });

  onSafeDiscordEvent(client, Events.MessageUpdate, async (_old, updated: Message | PartialMessage) => {
    if (isSupabaseDataApiRestricted() || !isOperatorDm(updated.channel, operatorId)) return;
    // For unknown authors in a partial update, do not fetch content until the
    // event is classified. Exact bot-originated messages remain unaffected.
    if (updated.author?.id!==client.user.id && (!await canCaptureOperatorInput(updated,operatorId,gameStore) ||
        (updated.partial && updated.editedTimestamp==null))) return;
    const full = updated.partial ? await updated.fetch() : updated;
    if (full.author.id===operatorId && !await canCaptureOperatorInput(full,operatorId,gameStore)) return;
    const entry = toDmLogEntry(full, ids());
    if (!entry || !entry.edited_at) return;
    await store.markEdited(entry.discord_message_id, entry.content, entry.payload, entry.edited_at);
  });

  onSafeDiscordEvent(client, Events.MessageDelete, async (message: Message | PartialMessage) => {
    if (isSupabaseDataApiRestricted() || !isOperatorDm(message.channel, operatorId)) return;
    if (message.author?.id!==client.user.id && await gameTranscriptGate(operatorId,message.id,gameStore)!=='pass') return;
    await store.markDeleted(message.id);
  });

  void (async () => {
    try {
      const user = await client.users.fetch(operatorId);
      const dm = await user.createDM();
      const count = await backfillOperatorDm(store, dm as unknown as HistoryChannel, ids(),gameStore);
      if (count > 0) console.log('[ops-dm-log] backfilled', count);
    } catch (error) {
      console.warn('[ops-dm-log] backfill skipped', error instanceof Error ? error.message : String(error));
    }
  })();
  console.log(`[ops-dm-log] started${isAllowedWebhookUrl(webhook.url) && webhook.secret ? ' (reply webhook on)' : ''}`);
};

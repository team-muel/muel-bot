import type { Client, MessageCreateOptions } from 'discord.js';
import { buildOpsPayloads, type OpsFormat } from './opsOutboxRendering.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { config } from './config.js';
import {
  isSupabaseDataApiRestricted,
  isSupabaseQuotaRestriction,
  recordSupabaseQuotaRestriction,
} from './serviceRestriction.js';

/**
 * Operator outbox: internal notes (Claude Duet reports, runtime alerts) that
 * Muel Bot DMs to exactly one operator.
 *
 * Authority boundary: the recipient comes only from
 * OPS_OPERATOR_DISCORD_USER_ID. Row content can never choose who receives it,
 * and every send disables mention parsing.
 *
 * Delivery is at-most-once. `claim_ops_outbox` stamps claimed_at before the
 * send; a claim is released for retry only when no Discord message went out.
 * Once any chunk is sent, a later failure leaves the row claimed with
 * last_error so a human decides, rather than risking a duplicate DM.
 */

export const OPS_MESSAGE_LIMIT = 1900;
const POLL_BATCH = 5;
const SNOWFLAKE = /^\d{17,20}$/;

export type OpsOutboxRow = {
  id: string;
  kind: string;
  title: string;
  body: string;
  link: string | null;
  attempts: number;
  format?: OpsFormat;
  render_parts?: unknown;
};

export type OpsOutboxStore = {
  claim(limit: number): Promise<OpsOutboxRow[]>;
  markDelivered(id: string, messageIds: string[]): Promise<void>;
  release(id: string, error: string): Promise<void>;
  reject(id: string, error: string): Promise<void>;
  markFailedAfterPartialSend(id: string, messageIds: string[], error: string): Promise<void>;
};

export type OpsDmSender = (payload: MessageCreateOptions) => Promise<string>;

export const isValidOperatorId = (value: string | null | undefined): value is string =>
  typeof value === 'string' && SNOWFLAKE.test(value);

/** Split text into Discord-sized chunks, preferring paragraph, then line breaks. */
export const chunkForDiscord = (text: string, limit = OPS_MESSAGE_LIMIT): string[] => {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf('\n\n');
    if (cut < limit * 0.5) cut = window.lastIndexOf('\n');
    if (cut < limit * 0.5) cut = window.lastIndexOf(' ');
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
};

export const formatOpsMessage = (row: Pick<OpsOutboxRow, 'title' | 'body' | 'link'>): string => {
  const parts = [`**${row.title.trim()}**`];
  if (row.body.trim()) parts.push(row.body.trim());
  // The DB check already requires https; re-check so a bad row cannot smuggle
  // another scheme into the operator's DM.
  if (row.link && /^https:\/\/\S+$/.test(row.link.trim())) parts.push(`<${row.link.trim()}>`);
  return parts.join('\n\n');
};

const errorText = (error: unknown): string => {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.slice(0, 500);
};

/** Deliver one claimed row. Send failures are written back; only a store write failure throws. */
export const deliverOpsOutboxRow = async (
  store: OpsOutboxStore,
  send: OpsDmSender,
  row: OpsOutboxRow,
): Promise<'delivered' | 'released' | 'partial' | 'rejected'> => {
  let payloads: MessageCreateOptions[];
  try {
    payloads = buildOpsPayloads(row, formatOpsMessage(row));
  } catch (error) {
    // Malformed presentation data is deterministic; leave it claimed for inspection.
    await store.reject(row.id, errorText(error));
    return 'rejected';
  }
  const sent: string[] = [];
  try {
    for (const payload of payloads) {
      sent.push(await send(payload));
    }
  } catch (error) {
    const message = errorText(error);
    if (sent.length === 0) {
      await store.release(row.id, message);
      return 'released';
    }
    await store.markFailedAfterPartialSend(row.id, sent, message);
    return 'partial';
  }
  await store.markDelivered(row.id, sent);
  return 'delivered';
};

export const runOpsOutboxTick = async (
  store: OpsOutboxStore,
  send: OpsDmSender,
): Promise<{ delivered: number; released: number; partial: number; rejected: number }> => {
  const result = { delivered: 0, released: 0, partial: 0, rejected: 0 };
  const rows = await store.claim(POLL_BATCH);
  for (const row of rows) {
    const outcome = await deliverOpsOutboxRow(store, send, row);
    result[outcome] += 1;
  }
  return result;
};

const throwIfError = (error: unknown, label: string): void => {
  if (!error) return;
  if (isSupabaseQuotaRestriction(error)) recordSupabaseQuotaRestriction(error);
  const message = (error as { message?: string }).message ?? String(error);
  throw new Error(`[ops-outbox] ${label}: ${message}`);
};

export const createSupabaseOpsOutboxStore = (supabase: SupabaseClient): OpsOutboxStore => ({
  async claim(limit) {
    const { data, error } = await supabase.rpc('claim_ops_outbox', { p_limit: limit });
    throwIfError(error, 'claim failed');
    return (data ?? []) as OpsOutboxRow[];
  },
  async markDelivered(id, messageIds) {
    const { error } = await supabase
      .from('ops_outbox')
      .update({ delivered_at: new Date().toISOString(), message_ids: messageIds, last_error: null })
      .eq('id', id);
    throwIfError(error, 'mark delivered failed');
  },
  async release(id, lastError) {
    const { error } = await supabase
      .from('ops_outbox')
      .update({ claimed_at: null, last_error: lastError })
      .eq('id', id)
      .is('delivered_at', null);
    throwIfError(error, 'release failed');
  },
  async reject(id, lastError) {
    const { error } = await supabase.from('ops_outbox')
      .update({ last_error: `invalid payload: ${lastError}` }).eq('id', id);
    throwIfError(error, 'reject failed');
  },
  async markFailedAfterPartialSend(id, messageIds, lastError) {
    const { error } = await supabase
      .from('ops_outbox')
      .update({ message_ids: messageIds, last_error: `partial send: ${lastError}` })
      .eq('id', id);
    throwIfError(error, 'mark partial failed');
  },
});

export type OpsAlertInput = {
  kind: string;
  title: string;
  body?: string;
  link?: string | null;
  format?: OpsFormat;
  renderParts?: unknown;
  /** Same key → at most one row, so a repeating condition alerts once. */
  dedupeKey?: string | null;
};

/** Queue an internal alert for the operator. Best-effort; never throws. */
export const enqueueOpsAlert = async (supabase: SupabaseClient, input: OpsAlertInput): Promise<boolean> => {
  if (!isValidOperatorId(config.opsOperatorDiscordUserId)) return false;
  if (isSupabaseDataApiRestricted()) return false;
  try {
    const row = {
      kind: input.kind,
      title: input.title.slice(0, 200),
      body: (input.body ?? '').slice(0, 12_000),
      link: input.link ?? null,
      dedupe_key: input.dedupeKey ?? null,
      // Omit new fields for legacy deployments until the additive migration is applied.
      ...(input.format === undefined ? {} : { format: input.format }),
      ...(input.renderParts === undefined ? {} : { render_parts: input.renderParts }),
    };
    const query = input.dedupeKey
      ? supabase.from('ops_outbox').upsert(row, { onConflict: 'dedupe_key', ignoreDuplicates: true })
      : supabase.from('ops_outbox').insert(row);
    const { error } = await query;
    if (error) {
      if (isSupabaseQuotaRestriction(error)) recordSupabaseQuotaRestriction(error);
      console.warn('[ops-outbox] enqueue failed', error.message);
      return false;
    }
    return true;
  } catch (error) {
    console.warn('[ops-outbox] enqueue failed', errorText(error));
    return false;
  }
};

let started = false;

export const startOpsOutbox = (client: Client<true>, supabase: SupabaseClient): void => {
  if (started) return;
  const operatorId = config.opsOperatorDiscordUserId;
  if (!isValidOperatorId(operatorId)) {
    if (operatorId) console.warn('[ops-outbox] OPS_OPERATOR_DISCORD_USER_ID is not a Discord user id; outbox disabled');
    else console.log('[ops-outbox] disabled (OPS_OPERATOR_DISCORD_USER_ID unset)');
    return;
  }
  started = true;
  const store = createSupabaseOpsOutboxStore(supabase);
  const send: OpsDmSender = async (payload) => {
    const user = await client.users.fetch(operatorId);
    const message = await user.send({ ...payload, allowedMentions: { parse: [], repliedUser: false } });
    return message.id;
  };

  let running = false;
  const tick = async (): Promise<void> => {
    if (running || isSupabaseDataApiRestricted()) return;
    running = true;
    try {
      const result = await runOpsOutboxTick(store, send);
      if (result.delivered || result.released || result.partial || result.rejected) console.log('[ops-outbox] tick', result);
    } catch (error) {
      console.warn('[ops-outbox] tick failed', errorText(error));
    } finally {
      running = false;
    }
  };

  console.log('[ops-outbox] started');
  setInterval(() => void tick(), config.opsOutboxPollMs).unref?.();
  void tick();
};

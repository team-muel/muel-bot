import { ChannelType, type RESTPostAPIApplicationCommandsJSONBody, SlashCommandBuilder } from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { commandCard, failCard, type CommandCardPayload } from './commandReply.js';
import { mailboxConnectionPart } from './mailboxDelivery.js';
import { isValidOperatorId } from './opsOutbox.js';
import { isSupabaseDataApiRestricted, isSupabaseQuotaRestriction, recordSupabaseQuotaRestriction } from './serviceRestriction.js';
import { withDeadline } from './utils/deadline.js';

export const MAILBOX_COMMAND = '편지함';
export const MAILBOX_OFF_OPTION = '끄기';
const STORE_TIMEOUT_MS = 1000;
type Scope = { operatorId: string | null | undefined; userId: string | null | undefined; botDm: boolean; uncertainDm?: boolean };
export type MailboxGate = 'pass' | 'block' | 'unavailable';
export type MailboxStore = { get(owner: string): Promise<boolean>; set(owner: string, enabled: boolean, revision: string): Promise<boolean> };
export type StoreFactory = () => MailboxStore;

// No global command mutation, no per-user picker ACL claims: BOT_DM is static.
export const buildMailboxCommand = (): RESTPostAPIApplicationCommandsJSONBody => ({
  ...new SlashCommandBuilder().setName(MAILBOX_COMMAND)
    .setDescription('등록된 운영자 전용 개인 DM 편지함')
    .addBooleanOption(option => option.setName(MAILBOX_OFF_OPTION)
      .setDescription('true면 편지함 끄기 (생략하면 켜기)').setRequired(false)).toJSON(),
  contexts: [1], integration_types: [0, 1],
});

export const gatewayMailboxScope = (operatorId: Scope['operatorId'], userId: Scope['userId'],
  guildId: string | null | undefined,
  channel: { type?: unknown; recipientId?: unknown } | null | undefined,
  context?: unknown): Scope => {
  // Gateway interaction context is authoritative when present. A nullable
  // channel cache alone must not prevent leaving an authenticated BOT_DM.
  // Explicit guild/group/private context, however, never becomes owner DM.
  const excluded = Boolean(guildId) || context === 0 || context === 2
    || (channel?.type != null && channel.type !== ChannelType.DM);
  const knownRecipient = channel?.type === ChannelType.DM ? channel.recipientId : null;
  const recipientMismatch = knownRecipient != null && knownRecipient !== userId;
  const botDm = !excluded && !recipientMismatch
    && (context === 1 || (context == null && channel?.type === ChannelType.DM && knownRecipient === userId));
  return { operatorId, userId, botDm, uncertainDm: !excluded && !botDm && (context === 1 || (context == null && !recipientMismatch)) };
};

// The HTTP adapter must additionally authenticate the Muel application signature.
export const httpMailboxScope = (operatorId: Scope['operatorId'], userId: Scope['userId'],
  guildId: unknown, context: unknown, signedByMuel: boolean, ambiguous = false,
  channel?: { type?: unknown; recipient_id?: unknown } | null): Scope => {
  const excluded = Boolean(guildId) || context === 0 || context === 2
    || (channel?.type != null && channel.type !== ChannelType.DM);
  const mismatch = channel?.recipient_id != null && channel.recipient_id !== userId;
  const botDm = signedByMuel && !excluded && context === 1 && !mismatch;
  return {
    operatorId, userId, botDm,
    uncertainDm: !excluded && !botDm && (signedByMuel || ambiguous)
      && (context === 1 || (context == null && !mismatch)),
  };
};

const configuredOwner = (scope: Scope): string | null =>
  isValidOperatorId(scope.operatorId) && scope.operatorId === scope.userId ? scope.operatorId : null;
export const mailboxOwner = (scope: Scope): string | null => scope.botDm ? configuredOwner(scope) : null;

const checkError = (error: unknown): void => {
  if (!error) return;
  if (isSupabaseQuotaRestriction(error)) recordSupabaseQuotaRestriction(error);
  throw Error('mailbox storage operation failed');
};

export const createSupabaseMailboxStore = (supabase: SupabaseClient): MailboxStore => ({
  async get(owner) {
    if (isSupabaseDataApiRestricted()) throw Error('mailbox storage unavailable');
    const { data, error } = await supabase.from('ops_mailbox_mode').select('enabled')
      .eq('operator_id', owner).maybeSingle();
    checkError(error);
    if (data == null) return false; // absent row = never enabled, not a failed query
    if (typeof data.enabled !== 'boolean') throw Error('invalid mailbox state');
    return data.enabled;
  },
  async set(owner, enabled, revision) {
    if (isSupabaseDataApiRestricted()) throw Error('mailbox storage unavailable');
    const { data, error } = await supabase.rpc('set_ops_mailbox_mode', {
      p_operator_id: owner, p_enabled: enabled, p_revision: revision,
    });
    checkError(error);
    if (typeof data !== 'boolean') throw Error('mailbox state confirmation failed');
    return data;
  },
});

/** Non-operator DM/guild requests never open the operator state store. */
export const mailboxGate = async (scope: Scope, store: StoreFactory): Promise<MailboxGate> => {
  const owner = scope.botDm || scope.uncertainDm ? configuredOwner(scope) : null;
  if (!owner) return 'pass';
  try { return await withDeadline(store().get(owner), STORE_TIMEOUT_MS, 'mailbox read') ? 'block' : 'pass'; }
  catch { return 'unavailable'; }
};

export const mailboxBlockedCard = (state: Exclude<MailboxGate, 'pass'>): CommandCardPayload =>
  state === 'block'
    ? commandCard('개인 편지함 모드', '편지함을 쓰고 있어. 다른 명령은 실행하지 않아. 끄려면 `/편지함 끄기:true`를 입력해 줘.')
    : failCard('편지함 상태 미확인', '저장소 상태를 확인하지 못했어. 다른 명령은 실행하지 않았어. 잠시 뒤 `/편지함 끄기:true`로 다시 시도해 줘.');

export const updateMailboxMode = async (scope: Scope, off: boolean, revision: unknown, store: StoreFactory): Promise<CommandCardPayload> => {
  const owner = mailboxOwner(scope);
  if (!owner) return failCard('편지함', '개인 편지함은 등록된 운영자와 Muel의 1:1 DM에서만 쓸 수 있어.');
  if (typeof revision !== 'string' || !/^[1-9][0-9]{16,19}$/.test(revision)) {
    return failCard('편지함 상태 미확인', '유효한 명령 식별자를 확인하지 못했어.');
  }
  if (!off) {
    const gate = await mailboxGate(scope, store);
    if (gate !== 'pass') return mailboxBlockedCard(gate);
  }
  try {
    const applied = await withDeadline(store().set(owner, !off, revision), STORE_TIMEOUT_MS, 'mailbox state write');
    if (!applied) return commandCard('편지함 상태 유지', '이미 처리했거나 더 최신 설정이 있어. 이 명령으로 상태를 바꾸지 않았어.');
  } catch {
    // The request might settle later after the deadline; never assert a state we did not verify.
    return failCard('편지함 상태 미확인', '설정 저장을 확인하지 못했어. 같은 명령으로 다시 확인해 줘.');
  }
  if (off) return commandCard('개인 편지함 꺼짐', '이 DM에서 원래 명령과 대화를 다시 사용할 수 있어. 개인정보 제한 모드는 그대로야.');
  const part = mailboxConnectionPart('muel');
  return commandCard(part.title, part.body, { fields: part.fields, footer: part.footer });
};

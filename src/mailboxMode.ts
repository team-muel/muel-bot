import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, type RESTPostAPIApplicationCommandsJSONBody, SlashCommandBuilder } from 'discord.js';
import type { SupabaseClient } from '@supabase/supabase-js';
import { commandCard, failCard, type CommandCardPayload } from './commandReply.js';
import { mailboxConnectionPart } from './mailboxDelivery.js';
import { isValidOperatorId } from './opsOutbox.js';
import { isSupabaseDataApiRestricted, isSupabaseQuotaRestriction, recordSupabaseQuotaRestriction } from './serviceRestriction.js';
import { withDeadline } from './utils/deadline.js';

export const MAILBOX_COMMAND = '편지함';
export const MAILBOX_ACTION_OPTION = '동작';
export const MAILBOX_OFF_OPTION = '끄기'; // cached legacy manifest: only true can write (off)
export const MAILBOX_OFF_CONTROL = 'muel-mailbox:off';
export const MAILBOX_ON_CONTROL_PREFIX = 'muel-mailbox:on:';
export const MAILBOX_ACTION_CHOICES = [
  { name: '보기', value: 'view' },
  { name: '켜기', value: 'enable' },
  { name: '끄기', value: 'disable' },
] as const;
export type MailboxAction = 'view' | 'enable' | 'disable' | 'invalid';

/** The old omitted/false boolean must never enable after the contract change. */
export const parseMailboxAction = (options: unknown): MailboxAction => {
  if (options === undefined || options === null) return 'view';
  if (!Array.isArray(options) || options.length > 1) return 'invalid';
  if (options.length === 0) return 'view';
  const option = options[0];
  if (!option || typeof option !== 'object') return 'invalid';
  if (option.name === MAILBOX_ACTION_OPTION && option.type === 3) {
    return MAILBOX_ACTION_CHOICES.some(choice => choice.value === option.value) ? option.value : 'invalid';
  }
  if (option.name === MAILBOX_OFF_OPTION && option.type === 5) {
    return option.value === true ? 'disable' : option.value === false ? 'view' : 'invalid';
  }
  return 'invalid';
};

export const isMailboxOffControl = (id: unknown): boolean => id === MAILBOX_OFF_CONTROL;
export const isMailboxOnControl = (id: unknown): id is string =>
  typeof id === 'string' && id.startsWith(MAILBOX_ON_CONTROL_PREFIX);
const validRevision = (revision: unknown): revision is string =>
  typeof revision === 'string' && /^[1-9][0-9]{16,19}$/.test(revision);
const onControls = (revision: string) => [new ActionRowBuilder<ButtonBuilder>().addComponents(
  new ButtonBuilder().setCustomId(MAILBOX_ON_CONTROL_PREFIX + revision).setLabel('켜기').setStyle(ButtonStyle.Primary),
)];
const offControls = () => [new ActionRowBuilder<ButtonBuilder>().addComponents(
  new ButtonBuilder().setCustomId(MAILBOX_OFF_CONTROL).setLabel('끄기').setStyle(ButtonStyle.Secondary),
)];
const STORE_TIMEOUT_MS = 1000;
type Scope = { operatorId: string | null | undefined; userId: string | null | undefined; botDm: boolean; uncertainDm?: boolean };
export type MailboxGate = 'pass' | 'block' | 'unavailable';
export type MailboxStore = { get(owner: string): Promise<boolean>; set(owner: string, enabled: boolean, revision: string): Promise<boolean> };
export type StoreFactory = () => MailboxStore;

// No global command mutation, no per-user picker ACL claims: BOT_DM is static.
export const buildMailboxCommand = (): RESTPostAPIApplicationCommandsJSONBody => ({
  ...new SlashCommandBuilder().setName(MAILBOX_COMMAND)
    .setDescription('등록된 운영자 전용 개인 DM 편지함')
    .addStringOption(option => option.setName(MAILBOX_ACTION_OPTION)
      .setDescription('보기(기본), 켜기, 끄기').setRequired(false)
      .addChoices(...MAILBOX_ACTION_CHOICES)).toJSON(),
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
    ? commandCard('개인 편지함 모드', '편지함을 쓰고 있어. 다른 명령은 실행하지 않아. 아래 끄기 또는 `/편지함 동작:끄기`를 사용해 줘.', { components: offControls() })
    : failCard('편지함 상태 미확인', '저장소 상태를 확인하지 못했어. 다른 명령은 실행하지 않았어. 잠시 뒤 `/편지함 동작:끄기`로 다시 시도해 줘.', { components: offControls() });

/** Shared gateway/HTTP entry point. Status and misuse never call the writer. */
export const handleMailboxAction = async (scope: Scope, action: MailboxAction, revision: unknown, store: StoreFactory): Promise<CommandCardPayload> => {
  if (!mailboxOwner(scope)) return failCard('편지함', '개인 편지함은 등록된 운영자와 Muel의 1:1 DM에서만 쓸 수 있어.');
  if (action === 'invalid') return failCard('편지함', '동작은 보기, 켜기, 끄기 중 하나만 골라 줘.');
  if (action === 'view') {
    const gate = await mailboxGate(scope, store);
    if (gate !== 'pass') return mailboxBlockedCard(gate);
    // A cached legacy picker may lack the new action option. Only the explicit
    // button may enable, and it is bound to this read-only interaction's revision.
    return commandCard('개인 편지함 꺼짐', '상태를 바꾸지 않았어. 켜려면 아래 켜기 또는 `/편지함 동작:켜기`를 선택해 줘.',
      { components: validRevision(revision) ? onControls(revision) : [] });
  }
  if (action === 'enable') return updateMailboxMode(scope, false, revision, store);
  if (action === 'disable') return updateMailboxMode(scope, true, revision, store);
  return failCard('편지함', '동작을 확인하지 못했어. 상태는 바꾸지 않았어.');
};

/** A signed button click is explicit consent, but its old offer must never
 * overwrite a later confirmed toggle. The existing atomic upsert compares
 * the offered revision, not the new click revision, with the stored version.
 */
export const handleMailboxOnControl = async (
  scope: Scope, customId: unknown, clickRevision: unknown, store: StoreFactory,
): Promise<CommandCardPayload> => {
  if (!mailboxOwner(scope)) return failCard('편지함', '개인 편지함은 등록된 운영자와 Muel의 1:1 DM에서만 쓸 수 있어.');
  const offer = isMailboxOnControl(customId) ? customId.slice(MAILBOX_ON_CONTROL_PREFIX.length) : null;
  if (!validRevision(offer) || !validRevision(clickRevision) || BigInt(offer) >= BigInt(clickRevision)) {
    return failCard('편지함 상태 미확인', '유효한 켜기 버튼을 확인하지 못했어. 편지함 상태를 다시 조회해 줘.');
  }
  // updateMailboxMode first rechecks the current state and then writes only
  // if this read-only offer is strictly newer than the durable toggle revision.
  return updateMailboxMode(scope, false, offer, store);
};

export const updateMailboxMode = async (scope: Scope, off: boolean, revision: unknown, store: StoreFactory): Promise<CommandCardPayload> => {
  const owner = mailboxOwner(scope);
  if (!owner) return failCard('편지함', '개인 편지함은 등록된 운영자와 Muel의 1:1 DM에서만 쓸 수 있어.');
  if (!validRevision(revision)) {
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
  return commandCard(part.title, part.body, { fields: part.fields, footer: part.footer, components: offControls() });
};

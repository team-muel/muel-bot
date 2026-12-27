import type { SupabaseClient } from '@supabase/supabase-js';

const SNOWFLAKE = /^\d{17,20}$/;
// A narrowly scoped request for this alert's status/reason, not a general
// conversation continuation. Never look up an implicit "latest" message.
export const isDeliveryAlertQuestion = (text: string): boolean =>
  text.length <= 160
    && /(?:상태|정지|막혔|풀렸|해결|재시도|재발송|왜|이유|status|why|retry)/i.test(text)
    // Require an explicit alert referent, not any ordinary "why?" reply.
    && /(?:(?:이|그|해당|방금|아까|직전|위의)\s*(?:(?:유튜브|youtube)\s*)?알림|(?:유튜브|youtube)\s*(?:전달|발송)\s*(?:알림|오류|정지|상태|큐)|(?:this|that)\s+(?:youtube\s+)?(?:delivery\s+)?alert)/i.test(text);

export type DeliveryAlertReference = {
  owner: boolean;
  channelId: string;
  referenceChannelId?: string | null;
  referenceMessageId?: string | null;
  text: string;
};
export const isOperatorDeliveryAlertQuestion = (input: DeliveryAlertReference): boolean =>
  input.owner && isDeliveryAlertQuestion(input.text);

export const DELIVERY_ALERT_NOT_FOUND = '그 YouTube 전달 알림을 정확히 확인하지 못했어. 해당 전달 알림에 직접 답장으로 상태를 물어봐줘. 확인되지 않은 내용은 추측하거나 다시 보내지 않았어.';

export const deliveryAlertReferenceId = (input: DeliveryAlertReference): string | null =>
  isOperatorDeliveryAlertQuestion(input) && input.channelId === input.referenceChannelId
    && SNOWFLAKE.test(input.referenceMessageId ?? '')
    ? input.referenceMessageId! : null;

const safeStatus: Record<string, string> = {
  pending: '예약은 남았지만 전달 완료 영수증이 아직 확인되지 않았어. 중복을 막으려고 해당 소스의 후속 전송을 기다리고 있어.',
  uncertain: '전송 결과가 불확실해. 이미 전송됐을 수 있어 자동 재발송하지 않아.',
  legacy_claimed: '이전 코드의 예약 기록이라 전달 여부를 확정할 수 없어. 재발송하지 않아.',
  delivered: '현재 장부에서는 전달이 완료됐어. 실제 화면 표시까지 다시 확인한 건 아니야.',
  skipped: '전송하지 않기로 정리된 건이야. 전달 완료로 보지는 않아.',
  released: '재예약 가능한 상태야. 아직 전달 완료는 아니야.',
};

/** Exact outbox receipt → exact ledger metadata, never stored content/AI memory.
 * Read-only, no history replay, no channel fetch, no mutation or external AI. */
export async function explainDeliveryAlert(supabase: SupabaseClient, id: string): Promise<string | null> {
  if (!SNOWFLAKE.test(id)) return null;
  const alert = await supabase.from('ops_outbox').select('kind,dedupe_key')
    .eq('kind', 'youtube_stale_delivery').contains('message_ids', JSON.stringify([id]))
    .not('delivered_at', 'is', null).limit(2);
  if (alert.error) throw Error('delivery alert lookup unavailable');
  if (!Array.isArray(alert.data) || alert.data.length !== 1) return null;
  const match = /^youtube-stale:(\d{1,12}):([A-Za-z0-9_-]{1,100})$/.exec(alert.data[0]?.dedupe_key ?? '');
  if (!match) return '이 알림과 현재 전달 장부의 연결을 확인하지 못했어. 자동 재발송은 하지 않았어.';
  const source = Number(match[1]);
  if (!Number.isSafeInteger(source) || source < 1) return null;
  const item = match[2]!;
  const ledger = await supabase.from('muel_youtube_deliveries').select('status')
    .eq('source_id', source).eq('youtube_id', item).maybeSingle();
  if (ledger.error) throw Error('delivery ledger lookup unavailable');
  const status = ledger.data?.status;
  const explanation = typeof status === 'string' && Object.hasOwn(safeStatus, status)
    ? safeStatus[status] : '현재 상태를 확인하지 못했어. 자동 재발송은 하지 않았어.';
  return `네가 답장한 YouTube 알림(소스 ${source} · ${item})의 현재 장부를 확인했어.\n${explanation}\n이 답변은 해당 알림 번호와 전달 상태만 확인한 거야. 과거 대화나 알림 본문을 AI에 전달하지 않았어.`;
}

/** Null means ordinary conversation, not a failed lookup. Explicit alert
 * requests fail closed locally even if the reference is absent or ambiguous. */
export async function operatorDeliveryAlertResponse(input: DeliveryAlertReference,
  lookup: (id: string) => Promise<string | null>): Promise<string | null> {
  if (!isOperatorDeliveryAlertQuestion(input)) return null;
  const id = deliveryAlertReferenceId(input);
  if (!id) return DELIVERY_ALERT_NOT_FOUND;
  try {
    return await lookup(id) ?? DELIVERY_ALERT_NOT_FOUND;
  } catch {
    return '지금은 알림의 전달 상태를 확인할 수 없어. 자동 재발송은 하지 않았어.';
  }
}

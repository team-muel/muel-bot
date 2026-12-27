import { withDeadline } from './utils/deadline.js';

export const BATCH_MODEL = 'gemini-3.5-flash-lite' as const;
export const BATCH_TYPES = ['gemini_batch_submit', 'gemini_batch_poll', 'gemini_batch_apply'] as const;
export type BatchType = typeof BATCH_TYPES[number];
export const isBatchType = (type: string): type is BatchType => BATCH_TYPES.some(x => x === type);
const FIXTURES = {
  arithmetic: { prompt: 'Return only the digit for two plus two.', expected: '4' },
  alphabet: { prompt: 'Return only the letter after A in the English alphabet.', expected: 'B' },
} as const;
export type Fixture = keyof typeof FIXTURES;
export const syntheticPromptForFixture = (key: unknown): string | null => typeof key === 'string' && Object.hasOwn(FIXTURES,key) ? FIXTURES[key as Fixture].prompt : null;
type Outcome = { key: Fixture; status: 'success' | 'failed'; passed?: boolean; reason?: 'provider_error' | 'missing_result' | 'invalid_result' };
type Phase = 'reserved' | 'submitting' | 'submitted' | 'ready' | 'applied' | 'failed' | 'quarantined' | 'canceling' | 'cancel_requested';
export type BatchState = {
  id: string;
  revision: number;
  phase: Phase;
  model: typeof BATCH_MODEL;
  fixtures: Fixture[];
  deadline: number;
  tries: number;
  providerName?: string;
  outcomes?: Outcome[];
  reason?: string;
};
export type BatchMatch = { name: string; displayName: string; model: string; keys: string[] };
export type BatchResult = { key: string; text?: string; failed?: boolean };
export type BatchIdentity = { displayName: string; keys: readonly Fixture[] };
export type BatchProvider = {
  submit(input: { model: typeof BATCH_MODEL; displayName: string; items: { key: Fixture; prompt: string }[] }, signal: AbortSignal): Promise<BatchMatch>;
  // Complete, exact-match lookup only. If pagination/metadata is incomplete, throw.
  reconcile(displayName: string, signal: AbortSignal): Promise<BatchMatch[]>;
  poll(name: string, expected: BatchIdentity, signal: AbortSignal): Promise<{ phase: 'pending' | 'success' | 'failed' | 'canceled'; items?: BatchResult[] }>;
  cancel(name: string, expected: BatchIdentity, signal: AbortSignal): Promise<void>;
};
export type BatchStore = {
  reserve(row: BatchState): Promise<BatchState>;
  read(id: string): Promise<BatchState | null>;
  // Atomically persist the next state only if the previous revision still matches.
  cas(previous: BatchState, next: BatchState): Promise<boolean>;
  enqueue(type: BatchType, id: string, revision: number, dedupeKey: string, runAfter: string): Promise<void>;
};
export const BATCH_DISABLED = 'Gemini Batch disabled: trusted provider/authorization not connected';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isFixture = (x: unknown): x is Fixture => typeof x === 'string' && Object.hasOwn(FIXTURES, x);
const validFixtures = (a: unknown): a is Fixture[] => Array.isArray(a) && a.length > 0 && a.length <= Object.keys(FIXTURES).length && a.every(isFixture) && new Set(a).size === a.length;
const providerName = (x: unknown): x is string => typeof x === 'string' && /^batches\/[A-Za-z0-9_-]{1,128}$/.test(x);
const display = (id: string) => `muel-synthetic-${id}`;
const matches = (row: BatchState, m: BatchMatch): boolean => providerName(m.name) && m.displayName === display(row.id) && m.model.replace(/^models\//, '') === BATCH_MODEL && m.keys.length === row.fixtures.length && new Set(m.keys).size === m.keys.length && row.fixtures.every(k => m.keys.includes(k));
const MAX_POLLS = 48;
const MAX_AGE_MS = 24 * 60 * 60_000;
const delay = (tries: number) => Math.min(60 * 60_000, 60_000 * 2 ** Math.min(tries, 6));
type Deps = { enabled: boolean; provider?: BatchProvider; store: BatchStore; authorize(row: BatchState): Promise<boolean>; now?: () => number };
const terminal = (phase: Phase) => ['applied', 'failed', 'quarantined', 'cancel_requested'].includes(phase);
const reasons = ['scope_denied','reservation_expired','submit_unresolved','ambiguous_match','invalid_provider_name','poll_budget_exhausted','cancel_unresolved','provider_failed','provider_canceled','invalid_outcomes','unexpected_result_key'];
const validOutcome = (x: unknown): x is Outcome => {
  if (!x || typeof x !== 'object') return false;
  const v = x as Outcome;
  if (!isFixture(v.key)) return false;
  const keys = Object.keys(v).sort().join(',');
  return v.status === 'success' ? keys === 'key,passed,status' && typeof v.passed === 'boolean'
    : v.status === 'failed' && keys === 'key,reason,status' && ['provider_error','missing_result','invalid_result'].includes(v.reason ?? '');
};
const validPhase = (row: BatchState): boolean => {
  const hasProvider = row.providerName !== undefined, hasOutcomes = row.outcomes !== undefined, hasReason = row.reason !== undefined;
  switch (row.phase) {
    case 'reserved': return row.tries === 0 && !hasProvider && !hasOutcomes && !hasReason;
    case 'submitting': return !hasProvider && !hasOutcomes && !hasReason;
    case 'submitted': return hasProvider && !hasOutcomes && !hasReason;
    case 'ready': case 'applied': return hasProvider && row.outcomes?.length === row.fixtures.length && !hasReason;
    case 'canceling': case 'cancel_requested': return hasProvider && !hasOutcomes && row.reason === 'poll_budget_exhausted';
    case 'failed': return row.reason === 'reservation_expired' ? !hasProvider && !hasOutcomes : hasProvider
      && (row.reason === 'provider_failed' || row.reason === 'provider_canceled')
      && row.outcomes !== undefined && row.outcomes.length === row.fixtures.length && row.outcomes.every(x => x.status === 'failed' && x.reason === 'provider_error');
    case 'quarantined': return hasReason;
    default: return false;
  }
};
const validRow = (row: BatchState | null, id: string): row is BatchState => Boolean(row && row.id === id && row.model === BATCH_MODEL && validFixtures(row.fixtures)
  && Object.keys(row).every(k => ['id','revision','phase','model','fixtures','deadline','tries','providerName','outcomes','reason'].includes(k))
  && Number.isSafeInteger(row.revision) && row.revision >= 0 && Number.isSafeInteger(row.tries) && row.tries >= 0
  && Number.isSafeInteger(row.deadline) && row.deadline > 0
  && ['reserved','submitting','submitted','ready','applied','failed','quarantined','canceling','cancel_requested'].includes(row.phase)
  && (row.providerName === undefined || providerName(row.providerName))
  && (row.reason === undefined || reasons.includes(row.reason))
  && (row.outcomes === undefined || Array.isArray(row.outcomes) && row.outcomes.every(validOutcome)
    && (row.outcomes.length === 0 || row.outcomes.length === row.fixtures.length && row.outcomes.every((x,i) => x.key === row.fixtures[i])))
  && validPhase(row));

// Only code-owned synthetic fixtures are accepted, never caller-supplied prompts.
// Even an asserted 'public' source is rejected until an independent provenance adapter exists.
export async function reserveSyntheticBatch(deps: Deps, id: string, fixtures: unknown): Promise<void> {
  if (!deps.enabled || !deps.provider) throw new Error(BATCH_DISABLED);
  if (!UUID.test(id) || !validFixtures(fixtures)) throw new Error('Invalid synthetic batch reservation');
  const now = deps.now?.() ?? Date.now();
  const row: BatchState = { id, revision: 0, phase: 'reserved', model: BATCH_MODEL, fixtures: [...fixtures], deadline: now + MAX_AGE_MS, tries: 0 };
  if (!await deps.authorize(row)) throw new Error('Batch scope denied');
  const saved = await deps.store.reserve(row);
  if (!validRow(saved,id) || saved.fixtures.join(',') !== row.fixtures.join(',')) throw new Error('Batch reservation conflict');
  await schedule(deps.store, saved, now);
}
async function schedule(store: BatchStore, row: BatchState, now: number): Promise<void> {
  if (terminal(row.phase)) return;
  const type: BatchType = row.phase === 'reserved' ? 'gemini_batch_submit' : row.phase === 'ready' ? 'gemini_batch_apply' : 'gemini_batch_poll';
  const runAfter = row.phase === 'reserved' || row.phase === 'ready' ? now : Math.min(now + delay(row.tries), row.deadline);
  await store.enqueue(type, row.id, row.revision, `${row.id}:${row.revision}`, new Date(runAfter).toISOString());
}
function outcomes(row: BatchState, items: BatchResult[]): Outcome[] {
  return row.fixtures.map(key => {
    const hit = items.filter(x => x.key === key);
    if (!hit.length) return { key, status: 'failed', reason: 'missing_result' };
    if (hit.length !== 1 || typeof hit[0]?.text !== 'string' && !hit[0]?.failed) return { key, status: 'failed', reason: 'invalid_result' };
    if (hit[0]?.failed) return { key, status: 'failed', reason: 'provider_error' };
    return { key, status: 'success', passed: hit[0]!.text!.trim() === FIXTURES[key].expected };
  });
}
export async function processGeminiBatchJob(deps: Deps, type: BatchType, payload: unknown): Promise<void> {
  if (!deps.enabled || !deps.provider) throw new Error(BATCH_DISABLED);
  if (!payload || typeof payload !== 'object' || Object.keys(payload).sort().join(',') !== 'batchId,revision' || typeof (payload as {batchId?: unknown}).batchId !== 'string' || !Number.isInteger((payload as {revision?: unknown}).revision)) throw new Error('Invalid batch job payload');
  const { batchId: id, revision } = payload as { batchId: string; revision: number };
  if (!UUID.test(id)) throw new Error('Invalid batch job id');
  const store = deps.store, provider = deps.provider, now = () => deps.now?.() ?? Date.now();
  let row = await store.read(id);
  if (!validRow(row,id)) throw new Error('Invalid stored synthetic batch scope');
  if (terminal(row.phase)) return;
  if (revision !== row.revision) { await schedule(store, row, now()); return; }
  const advance = async (changes: Partial<BatchState>): Promise<boolean> => {
    const next = { ...row!, ...changes, revision: row!.revision + 1 };
    const ok = await store.cas(row!, next);
    const latest = ok ? next : await store.read(id);
    if (!validRow(latest,id)) throw new Error('Batch state missing or invalid after compare-and-set');
    row = latest;
    return ok;
  };
  const finish = async () => schedule(store, row!, now());
  // Re-read scope, including just before every paid action and result application.
  const allowed = async () => deps.authorize(row!);
  if (!await allowed()) { await advance({ phase: 'quarantined', reason: 'scope_denied', outcomes: [] }); return; }
  const call = <T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> => withDeadline(fn(AbortSignal.timeout(15_000)), 16_000, 'Gemini batch operation');
  if (row.phase === 'reserved') {
    if (type !== 'gemini_batch_submit') return finish();
    if (now() >= row.deadline) { await advance({ phase: 'failed', reason: 'reservation_expired' }); return; }
    if (!await advance({ phase: 'submitting' })) return finish();
    if (!await allowed()) { await advance({ phase: 'quarantined', reason: 'scope_denied' }); return; }
    // The durable submitting claim precedes POST. Every ambiguous error is
    // reconciliation-only: never POST again even if list returns no match.
    try {
      const response = await call(signal => provider.submit({ model: BATCH_MODEL, displayName: display(id), items: row!.fixtures.map(key => ({ key, prompt: FIXTURES[key].prompt })) }, signal));
      if (matches(row, response)) await advance({ phase: 'submitted', providerName: response.name, tries: 0 });
    } catch { /* unknown acceptance, do not log provider data or retry submit */ }
    return finish();
  }
  if (row.phase === 'submitting') {
    if (type !== 'gemini_batch_poll') return finish();
    if (now() >= row.deadline || row.tries >= MAX_POLLS) { await advance({ phase: 'quarantined', reason: 'submit_unresolved' }); return; }
    let found: BatchMatch[] = [];
    try { found = await call(signal => provider.reconcile(display(id), signal)); }
    catch { /* read failure, retry only reconciliation */ }
    if (found.length === 1 && matches(row, found[0]!)) await advance({ phase: 'submitted', providerName: found[0]!.name, tries: 0 });
    else if (found.length > 0) await advance({ phase: 'quarantined', reason: 'ambiguous_match' });
    else await advance({ tries: row.tries + 1 });
    return finish();
  }
  if (!providerName(row.providerName)) { await advance({ phase: 'quarantined', reason: 'invalid_provider_name' }); return; }
  if (row.phase === 'submitted') {
    if (type !== 'gemini_batch_poll') return finish();
    if (now() >= row.deadline || row.tries >= MAX_POLLS) {
      if (!await advance({ phase: 'canceling', reason: 'poll_budget_exhausted' })) return finish();
      if (!await allowed()) { await advance({ phase: 'quarantined', reason: 'scope_denied' }); return; }
      try { await call(signal => provider.cancel(row!.providerName!, { displayName: display(id), keys: row!.fixtures }, signal)); await advance({ phase: 'cancel_requested' }); }
      catch { await advance({ phase: 'quarantined', reason: 'cancel_unresolved' }); }
      // Async cancellation is not proof of provider termination.
      return;
    }
    try {
      const result = await call(signal => provider.poll(row!.providerName!, { displayName: display(id), keys: row!.fixtures }, signal));
      if (result.phase === 'success') {
        if (!await allowed()) { await advance({ phase: 'quarantined', reason: 'scope_denied' }); return; }
        if (result.items?.some(x => !row!.fixtures.some(key => key === x.key))) {
          await advance({ phase: 'quarantined', reason: 'unexpected_result_key', outcomes: [] }); return;
        }
        await advance({ phase: 'ready', outcomes: outcomes(row, result.items ?? []) });
      } else if (result.phase === 'failed' || result.phase === 'canceled') await advance({ phase: 'failed', reason: `provider_${result.phase}`, outcomes: row.fixtures.map(key => ({key, status:'failed', reason:'provider_error'})) });
      else await advance({ tries: row.tries + 1 });
    } catch { await advance({ tries: row.tries + 1 }); }
    return finish();
  }
  if (row.phase === 'canceling') { await advance({ phase: 'quarantined', reason: 'cancel_unresolved' }); return; }
  if (row.phase === 'ready') {
    if (type !== 'gemini_batch_apply') return finish();
    if (!await allowed()) { await advance({ phase: 'quarantined', reason: 'scope_denied', outcomes: [] }); return; }
    // Atomic local application of sanitized per-item evaluator outcomes, not
    // publishing to Discord, user memory, Tree, or any external result sink.
    if (!row.outcomes || row.outcomes.length !== row.fixtures.length || row.outcomes.some((x,i) => x.key !== row!.fixtures[i])) {
      await advance({ phase: 'quarantined', reason: 'invalid_outcomes', outcomes: [] }); return;
    }
    await advance({ phase: 'applied' });
  }
}

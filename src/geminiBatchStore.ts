import type { SupabaseClient } from '@supabase/supabase-js';
import { processGeminiBatchJob, type BatchState, type BatchStore, type BatchType } from './geminiBatch.js';

// Service-role-only ledger; no provider prompt, output text, DM or user identity.
export const createGeminiBatchStore = (supabase: SupabaseClient): BatchStore => {
  const table = () => supabase.from('muel_gemini_batch_runs');
  const read = async (id: string): Promise<BatchState | null> => {
    const { data, error } = await table().select('id,revision,state').eq('id', id).maybeSingle();
    if (error) throw new Error('Gemini batch ledger read failed');
    if (!data) return null;
    // Keep original persisted JSON intact for runtime schema validation; check
    // scalar columns match rather than masking a mismatched/corrupt state.
    if (data.state?.id !== data.id || data.state?.revision !== data.revision) throw new Error('Gemini batch ledger identity mismatch');
    return data.state as BatchState;
  };
  return {
    read,
    reserve: async (row) => {
      const { data, error } = await supabase.rpc('muel_batch_reserve', { p_id: row.id, p_state: row });
      if (error || !data) throw new Error('Gemini batch reservation failed');
      return data as BatchState;
    },
    cas: async (previous, next) => {
      if (previous.id !== next.id || next.revision !== previous.revision + 1) throw new Error('Invalid batch revision');
      const { data, error } = await supabase.rpc('muel_batch_transition', { p_id: previous.id, p_revision: previous.revision, p_state: next });
      if (error || typeof data !== 'boolean') throw new Error('Gemini batch ledger compare-and-set failed');
      return data;
    },
    enqueue: async (_type, id, revision, _dedupeKey, _runAfter) => {
      // RPC derives queue values from locked current state. Replays are safe;
      // existing dead/done is NOT revived. Manual recovery is required.
      const { data, error } = await supabase.rpc('muel_batch_schedule', { p_id: id, p_revision: revision });
      if (error || !['pending','running','failed','stale','terminal'].includes(data)) throw new Error('Gemini batch follow-up requires recovery');
    },
  };
};

// This scaffold has no production provider adapter or authorization resolver.
// Keep hard-disabled until independent provenance, cancellation/reconciliation,
// migration, cost controls, and operational approval are reviewed. No env bypass.
export async function processGeminiBatchWorkerJob(supabase: SupabaseClient, type: BatchType, payload: unknown): Promise<void> {
  await processGeminiBatchJob({
    enabled: false, authorize: async () => false, store: createGeminiBatchStore(supabase),
  }, type, payload);
}

import type { SupabaseClient } from '@supabase/supabase-js';
import { enqueueJob } from './muelJobs.js';
import { processGeminiBatchJob, type BatchState, type BatchStore, type BatchType } from './geminiBatch.js';

// Service-role-only ledger; no provider prompt, output text, DM or user identity.
export const createGeminiBatchStore = (supabase: SupabaseClient): BatchStore => {
  const table = () => supabase.from('muel_gemini_batch_runs');
  const read = async (id: string): Promise<BatchState | null> => {
    const { data, error } = await table().select('id,revision,state').eq('id', id).maybeSingle();
    if (error) throw new Error('Gemini batch ledger read failed');
    if (!data) return null;
    return { ...data.state, id: data.id, revision: data.revision } as BatchState;
  };
  return {
    read,
    reserve: async (row) => {
      const { error } = await table().insert({ id: row.id, revision: row.revision, state: row });
      if (error && error.code !== '23505') throw new Error('Gemini batch reservation failed');
      const saved = await read(row.id);
      if (!saved) throw new Error('Gemini batch reservation missing');
      return saved;
    },
    cas: async (previous, next) => {
      if (previous.id !== next.id || next.revision !== previous.revision + 1) throw new Error('Invalid batch revision');
      const { data, error } = await table().update({ revision: next.revision, state: next })
        .eq('id', previous.id).eq('revision', previous.revision).select('id').maybeSingle();
      if (error) throw new Error('Gemini batch ledger compare-and-set failed');
      return Boolean(data);
    },
    enqueue: async (type, id, revision, dedupeKey, runAfter) => {
      const queued = await enqueueJob(supabase, type, { batchId: id, revision }, dedupeKey, runAfter);
      if (!queued) throw new Error('Gemini batch follow-up queue failed');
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

-- Proposed P1 synthetic batch ledger. Do not apply in production before activation review.
-- No existing data change, no grants to user-facing roles.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE public.muel_gemini_batch_runs (
  id uuid PRIMARY KEY,
  revision integer NOT NULL CHECK (revision >= 0),
  state jsonb NOT NULL CHECK (
    jsonb_typeof(state) = 'object'
    AND (state->>'model' = 'gemini-3.5-flash-lite') IS TRUE
    AND (state->>'id' = id::text) IS TRUE
    AND (state->>'revision' = revision::text) IS TRUE
    AND (jsonb_typeof(state->'fixtures') = 'array') IS TRUE
    AND (state->>'phase' IN ('reserved','submitting','submitted','ready','applied','failed','quarantined','canceling','cancel_requested')) IS TRUE
  ),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.muel_gemini_batch_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.muel_gemini_batch_runs FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.muel_gemini_batch_runs TO service_role;
ALTER TABLE public.muel_jobs DROP CONSTRAINT IF EXISTS muel_jobs_type_check;
ALTER TABLE public.muel_jobs ADD CONSTRAINT muel_jobs_type_check CHECK (type IN (
  'extract_memory','embed_memory','summarize_chat','sync_youtube_sources',
  'discord_interaction_subscribe','summarize_community_flow','research_user_dm','research_user_dm_poll',
  'gemini_batch_submit','gemini_batch_poll','gemini_batch_apply'
));
COMMIT;

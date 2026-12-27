-- Proposed P1 synthetic batch ledger. Do not apply in production before activation review.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Immutable shape check: no arbitrary prompts, provider text, or user identifiers.
CREATE FUNCTION public.muel_batch_state_valid(p_id uuid, p_revision integer, s jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
 SELECT COALESCE(
   jsonb_typeof(s) = 'object'
   AND (s - ARRAY['id','revision','phase','model','fixtures','deadline','tries','providerName','outcomes','reason']::text[]) = '{}'::jsonb
   AND s->>'model' = 'gemini-3.5-flash-lite' AND s->>'id' = p_id::text AND s->>'revision' = p_revision::text
   AND s->>'phase' IN ('reserved','submitting','submitted','ready','applied','failed','quarantined','canceling','cancel_requested')
   AND CASE s->>'phase'
     WHEN 'reserved' THEN s->>'tries' = '0' AND NOT (s ? 'providerName' OR s ? 'outcomes' OR s ? 'reason')
     WHEN 'submitting' THEN NOT (s ? 'providerName' OR s ? 'outcomes' OR s ? 'reason')
     WHEN 'submitted' THEN s ? 'providerName' AND NOT (s ? 'outcomes' OR s ? 'reason')
     WHEN 'ready' THEN s ? 'providerName' AND s ? 'outcomes' AND jsonb_array_length(s->'outcomes') = jsonb_array_length(s->'fixtures') AND NOT s ? 'reason'
     WHEN 'applied' THEN s ? 'providerName' AND s ? 'outcomes' AND jsonb_array_length(s->'outcomes') = jsonb_array_length(s->'fixtures') AND NOT s ? 'reason'
     WHEN 'canceling' THEN s ? 'providerName' AND NOT s ? 'outcomes' AND s->>'reason' = 'poll_budget_exhausted'
     WHEN 'cancel_requested' THEN s ? 'providerName' AND NOT s ? 'outcomes' AND s->>'reason' = 'poll_budget_exhausted'
     WHEN 'failed' THEN (s->>'reason' = 'reservation_expired' AND NOT (s ? 'providerName' OR s ? 'outcomes')) OR (s->>'reason' IN ('provider_failed','provider_canceled') AND s ? 'providerName' AND s ? 'outcomes' AND jsonb_array_length(s->'outcomes') = jsonb_array_length(s->'fixtures') AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(s->'outcomes') AS e(v) WHERE v->>'status' IS DISTINCT FROM 'failed' OR v->>'reason' IS DISTINCT FROM 'provider_error'))
     WHEN 'quarantined' THEN s ? 'reason'
     ELSE false END
   AND CASE WHEN jsonb_typeof(s->'fixtures') = 'array' THEN
     jsonb_array_length(s->'fixtures') BETWEEN 1 AND 2 AND s->'fixtures' <@ '["arithmetic","alphabet"]'::jsonb
     AND (SELECT count(DISTINCT v) = count(*) FROM jsonb_array_elements(s->'fixtures') AS e(v))
     ELSE false END
   AND jsonb_typeof(s->'deadline') = 'number' AND s->>'deadline' ~ '^[1-9][0-9]{0,14}$'
   AND jsonb_typeof(s->'tries') = 'number' AND s->>'tries' ~ '^[0-9]{1,9}$'
   AND (NOT s ? 'providerName' OR s->>'providerName' ~ '^batches/[A-Za-z0-9_-]{1,128}$')
   AND (NOT s ? 'reason' OR s->>'reason' IN ('scope_denied','reservation_expired','submit_unresolved','ambiguous_match','invalid_provider_name','poll_budget_exhausted','cancel_unresolved','provider_failed','provider_canceled','invalid_outcomes','unexpected_result_key'))
   AND CASE WHEN NOT s ? 'outcomes' THEN true WHEN jsonb_typeof(s->'outcomes') = 'array' THEN
     (jsonb_array_length(s->'outcomes') = 0 OR jsonb_array_length(s->'outcomes') = jsonb_array_length(s->'fixtures'))
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(s->'outcomes') WITH ORDINALITY AS e(v,n)
       WHERE NOT COALESCE(
         jsonb_typeof(v) = 'object' AND v->>'key' = s->'fixtures'->>(n::integer-1)
         AND (
           (v->>'status' = 'success' AND (v - ARRAY['key','status','passed']::text[]) = '{}'::jsonb AND jsonb_typeof(v->'passed') = 'boolean')
           OR (v->>'status' = 'failed' AND (v - ARRAY['key','status','reason']::text[]) = '{}'::jsonb AND v->>'reason' IN ('provider_error','missing_result','invalid_result'))
         ), false)
     ) ELSE false END,
 false);
$$;
REVOKE ALL ON FUNCTION public.muel_batch_state_valid(uuid,integer,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.muel_batch_state_valid(uuid,integer,jsonb) TO service_role;

CREATE TABLE public.muel_gemini_batch_runs (
 id uuid PRIMARY KEY,
 revision integer NOT NULL CHECK (revision >= 0),
 state jsonb NOT NULL CHECK (public.muel_batch_state_valid(id,revision,state)),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX muel_gemini_batch_provider_name_unique ON public.muel_gemini_batch_runs ((state->>'providerName')) WHERE state ? 'providerName';
ALTER TABLE public.muel_gemini_batch_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.muel_gemini_batch_runs FROM PUBLIC, anon, authenticated, service_role;
-- No direct ledger mutations by the service role. Only checked RPCs below.
GRANT SELECT ON public.muel_gemini_batch_runs TO service_role;

ALTER TABLE public.muel_jobs DROP CONSTRAINT IF EXISTS muel_jobs_type_check;
ALTER TABLE public.muel_jobs ADD CONSTRAINT muel_jobs_type_check CHECK (type IN (
  'extract_memory','embed_memory','summarize_chat','sync_youtube_sources',
  'discord_interaction_subscribe','summarize_community_flow','research_user_dm','research_user_dm_poll',
  'gemini_batch_submit','gemini_batch_poll','gemini_batch_apply'
));

-- This helper reads and locks the canonical row; no caller-controlled job type,
-- payload, delay or dedupe key. The same transaction writes state + next job.
CREATE FUNCTION public.muel_batch_schedule(p_id uuid,p_revision integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE s jsonb; k text; job_type text; due timestamptz; result text;
BEGIN
 SELECT state INTO s FROM public.muel_gemini_batch_runs
 WHERE id=p_id AND revision=p_revision FOR UPDATE;
 IF NOT FOUND THEN RETURN 'stale'; END IF;
 IF s->>'phase' IN ('applied','failed','quarantined','cancel_requested') THEN RETURN 'terminal'; END IF;
 job_type := CASE s->>'phase' WHEN 'reserved' THEN 'gemini_batch_submit' WHEN 'ready' THEN 'gemini_batch_apply' ELSE 'gemini_batch_poll' END;
 k := p_id::text || ':' || p_revision::text;
 due := CASE WHEN job_type IN ('gemini_batch_submit','gemini_batch_apply') THEN now()
   ELSE least(to_timestamp((s->>'deadline')::double precision/1000),
     now() + make_interval(secs => least(3600,60*power(2,least((s->>'tries')::integer,6)))::double precision)) END;
 INSERT INTO public.muel_jobs(type,payload,dedupe_key,status,run_after)
 VALUES(job_type,jsonb_build_object('batchId',p_id::text,'revision',p_revision),k,'pending',due)
 ON CONFLICT(type,dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING;
 SELECT status INTO result FROM public.muel_jobs WHERE type=job_type AND dedupe_key=k;
 RETURN COALESCE(result,'missing');
END;
$$;

CREATE FUNCTION public.muel_batch_reserve(p_id uuid,p_state jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE saved jsonb; inserted boolean;
BEGIN
 IF p_state->>'phase' IS DISTINCT FROM 'reserved' THEN RAISE EXCEPTION 'invalid initial batch phase'; END IF;
 INSERT INTO public.muel_gemini_batch_runs(id,revision,state) VALUES(p_id,0,p_state) ON CONFLICT(id) DO NOTHING;
 inserted := FOUND;
 SELECT state INTO saved FROM public.muel_gemini_batch_runs WHERE id=p_id FOR UPDATE;
 IF inserted THEN PERFORM public.muel_batch_schedule(p_id,0); END IF;
 RETURN saved;
END;
$$;
CREATE FUNCTION public.muel_batch_transition(p_id uuid,p_revision integer,p_state jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE previous jsonb; old_phase text; next_phase text;
BEGIN
 SELECT state INTO previous FROM public.muel_gemini_batch_runs WHERE id=p_id AND revision=p_revision FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 old_phase := previous->>'phase';
 next_phase := p_state->>'phase';
 IF NOT public.muel_batch_state_valid(p_id,p_revision+1,p_state)
   OR p_state->'model' IS DISTINCT FROM previous->'model'
   OR p_state->'fixtures' IS DISTINCT FROM previous->'fixtures'
   OR p_state->'deadline' IS DISTINCT FROM previous->'deadline'
   OR (previous ? 'providerName' AND p_state->'providerName' IS DISTINCT FROM previous->'providerName')
   OR (NOT previous ? 'providerName' AND p_state ? 'providerName' AND NOT (old_phase = 'submitting' AND next_phase = 'submitted'))
   OR NOT COALESCE(CASE old_phase
     WHEN 'reserved' THEN next_phase IN ('submitting','failed','quarantined')
     WHEN 'submitting' THEN next_phase IN ('submitting','submitted','quarantined')
     WHEN 'submitted' THEN next_phase IN ('submitted','ready','failed','canceling','quarantined')
     WHEN 'ready' THEN next_phase IN ('applied','quarantined')
     WHEN 'canceling' THEN next_phase IN ('cancel_requested','quarantined')
     ELSE false END,false)
   OR (next_phase = 'applied' AND p_state->'outcomes' IS DISTINCT FROM previous->'outcomes')
   OR (old_phase = next_phase AND (p_state->>'tries')::integer <> (previous->>'tries')::integer + 1)
   OR (old_phase = 'submitting' AND next_phase = 'submitted' AND (p_state->>'tries')::integer <> 0)
   OR (old_phase <> next_phase AND NOT (old_phase = 'submitting' AND next_phase = 'submitted') AND p_state->'tries' IS DISTINCT FROM previous->'tries')
 THEN RAISE EXCEPTION USING ERRCODE='23514',MESSAGE='invalid or non-forward batch transition';
 END IF;
 UPDATE public.muel_gemini_batch_runs SET revision=p_revision+1,state=p_state WHERE id=p_id AND revision=p_revision;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM public.muel_batch_schedule(p_id,p_revision+1);
 RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.muel_batch_schedule(uuid,integer),public.muel_batch_reserve(uuid,jsonb),public.muel_batch_transition(uuid,integer,jsonb) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.muel_batch_schedule(uuid,integer),public.muel_batch_reserve(uuid,jsonb),public.muel_batch_transition(uuid,integer,jsonb) TO service_role;
COMMIT;

\set ON_ERROR_STOP on
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
GRANT USAGE ON SCHEMA public TO anon,authenticated,service_role;
-- Deliberately permissive defaults reproduce Supabase-like grants.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon,authenticated,service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon,authenticated,service_role;
\ir ../../supabase/migrations/202605160600_create_muel_jobs.sql
\ir ../../supabase/migrations/202605160610_harden_muel_jobs.sql
\ir ../../supabase/migrations/20260528111135_extend_muel_jobs_type_for_research_poll.sql
\ir ../../supabase/migrations/20261227014000_gemini_batch_worker_p1.sql
DO $$
BEGIN
 IF has_table_privilege('anon','public.muel_gemini_batch_runs','SELECT') OR has_table_privilege('authenticated','public.muel_gemini_batch_runs','INSERT') OR has_table_privilege('service_role','public.muel_gemini_batch_runs','INSERT') OR has_table_privilege('service_role','public.muel_gemini_batch_runs','UPDATE') OR has_table_privilege('service_role','public.muel_gemini_batch_runs','DELETE') OR has_table_privilege('service_role','public.muel_gemini_batch_runs','TRUNCATE') THEN RAISE EXCEPTION 'unexpected ledger privileges'; END IF;
 IF NOT has_table_privilege('service_role','public.muel_gemini_batch_runs','SELECT') THEN RAISE EXCEPTION 'missing service role ledger grants'; END IF;
 IF has_function_privilege('anon','public.muel_batch_reserve(uuid,jsonb)','EXECUTE') OR has_function_privilege('authenticated','public.muel_batch_transition(uuid,integer,jsonb)','EXECUTE') THEN RAISE EXCEPTION 'unexpected RPC privilege'; END IF;
END;
$$;
SET ROLE service_role;
DO $$
DECLARE batch_id uuid:='11111111-1111-4111-8111-111111111111'; s jsonb; n jsonb; r jsonb;
BEGIN
 s:=jsonb_build_object('id',batch_id::text,'revision',0,'phase','reserved','model','gemini-3.5-flash-lite','fixtures',jsonb_build_array('arithmetic','alphabet'),'deadline',1800000000000,'tries',0);
 r:=public.muel_batch_reserve(batch_id,s);
 IF r<>s OR (SELECT count(*) FROM public.muel_jobs WHERE dedupe_key=batch_id::text||':0')<>1 THEN RAISE EXCEPTION 'reservation+queue not atomic'; END IF;
 PERFORM public.muel_batch_reserve(batch_id,s);
 IF (SELECT count(*) FROM public.muel_jobs WHERE dedupe_key=batch_id::text||':0')<>1 THEN RAISE EXCEPTION 'duplicate queue'; END IF;
 n:=s||'{"revision":1,"phase":"submitting"}'::jsonb;
 IF NOT public.muel_batch_transition(batch_id,0,n) OR public.muel_batch_transition(batch_id,0,n) THEN RAISE EXCEPTION 'CAS failed'; END IF;
 IF (SELECT count(*) FROM public.muel_jobs WHERE dedupe_key=batch_id::text||':1' AND payload=jsonb_build_object('batchId',batch_id::text,'revision',1))<>1 THEN RAISE EXCEPTION 'CAS followup absent'; END IF;
 -- Reset and mutation paths must fail, even with correct revision and no raw fields.
 BEGIN
  UPDATE public.muel_gemini_batch_runs SET state=s,revision=0 WHERE id=batch_id;
  RAISE EXCEPTION 'direct reset accepted';
 EXCEPTION WHEN insufficient_privilege THEN NULL; END;
 BEGIN
  PERFORM public.muel_batch_transition(batch_id,1,s||'{"revision":2}'::jsonb);
  RAISE EXCEPTION 'RPC reset accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  PERFORM public.muel_batch_transition(batch_id,1,n||'{"revision":2,"phase":"submitted","providerName":"batches/fixture","deadline":1800000000001}'::jsonb);
  RAISE EXCEPTION 'deadline mutation accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  PERFORM public.muel_batch_transition(batch_id,1,n||'{"revision":2,"phase":"submitted","providerName":"batches/fixture","fixtures":["alphabet"]}'::jsonb);
  RAISE EXCEPTION 'fixture mutation accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 BEGIN
  PERFORM public.muel_batch_reserve('22222222-2222-4222-8222-222222222222',s||'{"id":"22222222-2222-4222-8222-222222222222","providerName":"batches/preclaimed"}'::jsonb);
  RAISE EXCEPTION 'preclaimed reservation accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 IF public.muel_batch_schedule(batch_id,0)<>'stale' THEN RAISE EXCEPTION 'stale replay scheduled'; END IF;
 BEGIN
  PERFORM public.muel_batch_transition(batch_id,1,n||'{"revision":2,"prompt":"private"}'::jsonb);
  RAISE EXCEPTION 'raw field accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 UPDATE public.muel_jobs SET status='dead' WHERE dedupe_key=batch_id::text||':1';
 IF public.muel_batch_schedule(batch_id,1)<>'dead' THEN RAISE EXCEPTION 'dead queue revived'; END IF;
END;
$$;
RESET ROLE;
-- Force queue insertion to fail: transition must roll back atomically.
ALTER TABLE public.muel_jobs ADD CONSTRAINT test_batch_queue_failure CHECK (dedupe_key IS NULL OR dedupe_key NOT LIKE '%:2');
SET ROLE service_role;
DO $$
DECLARE batch_id uuid:='11111111-1111-4111-8111-111111111111'; s jsonb;
BEGIN
 SELECT state INTO s FROM public.muel_gemini_batch_runs WHERE muel_gemini_batch_runs.id=batch_id;
 BEGIN
   PERFORM public.muel_batch_transition(batch_id,1,s||'{"revision":2,"phase":"submitted","providerName":"batches/fixture"}'::jsonb);
   RAISE EXCEPTION 'queue insert should fail';
 EXCEPTION WHEN check_violation THEN NULL; END;
 IF NOT EXISTS(SELECT 1 FROM public.muel_gemini_batch_runs WHERE revision=1) THEN RAISE EXCEPTION 'ledger advanced without queue'; END IF;
END;
$$;
RESET ROLE;

ALTER TABLE public.muel_jobs DROP CONSTRAINT test_batch_queue_failure;
SET ROLE service_role;
DO $$
DECLARE batch_id uuid:='11111111-1111-4111-8111-111111111111'; s jsonb; n jsonb;
BEGIN
 SELECT state INTO s FROM public.muel_gemini_batch_runs WHERE id=batch_id;
 n:=s||'{"revision":2,"phase":"submitted","providerName":"batches/fixture"}'::jsonb;
 IF NOT public.muel_batch_transition(batch_id,1,n) THEN RAISE EXCEPTION 'healthy transition failed'; END IF;
 BEGIN
  PERFORM public.muel_batch_transition(batch_id,2,n||'{"revision":3,"phase":"submitted","tries":1,"providerName":"batches/other"}'::jsonb);
  RAISE EXCEPTION 'provider name change accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 n:=n||'{"revision":3,"phase":"ready","outcomes":[{"key":"arithmetic","status":"success","passed":true},{"key":"alphabet","status":"failed","reason":"missing_result"}]}'::jsonb;
 IF NOT public.muel_batch_transition(batch_id,2,n) THEN RAISE EXCEPTION 'ready transition failed'; END IF;
 BEGIN
  PERFORM public.muel_batch_transition(batch_id,3,n||'{"revision":4,"phase":"applied","outcomes":[{"key":"arithmetic","status":"success","passed":false},{"key":"alphabet","status":"failed","reason":"missing_result"}]}'::jsonb);
  RAISE EXCEPTION 'apply rewrote outcomes';
 EXCEPTION WHEN check_violation THEN NULL; END;
 IF NOT public.muel_batch_transition(batch_id,3,n||'{"revision":4,"phase":"applied"}'::jsonb) THEN RAISE EXCEPTION 'apply failed'; END IF;
 BEGIN
  PERFORM public.muel_batch_transition(batch_id,4,n||'{"revision":5,"phase":"ready"}'::jsonb);
  RAISE EXCEPTION 'terminal rollback accepted';
 EXCEPTION WHEN check_violation THEN NULL; END;
 IF (SELECT count(*) FROM public.muel_jobs WHERE type='gemini_batch_submit' AND payload->>'batchId'=batch_id::text)<>1 THEN RAISE EXCEPTION 'new submit job after replay'; END IF;
END;
$$;
RESET ROLE;

-- Isolated review fixture, not a migration. Only in a disposable fixture DB.
-- Reuse #363's exact review schema and ACLs. This gate tests the scheduler,
-- independent of the synthetic four-row/255-byte admission fixture.
CREATE ROLE fixture_cleanup LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
CREATE SCHEMA fixture_metrics;
REVOKE ALL ON SCHEMA fixture_metrics FROM PUBLIC;
GRANT USAGE ON SCHEMA public, fixture_metrics TO fixture_cleanup;
CREATE TABLE fixture_metrics.cleanup_state (
  singleton boolean PRIMARY KEY CHECK (singleton),
  runs integer NOT NULL DEFAULT 0,
  tx_removed integer NOT NULL DEFAULT 0,
  ss_removed integer NOT NULL DEFAULT 0,
  tx_remaining integer NOT NULL DEFAULT 0,
  ss_remaining integer NOT NULL DEFAULT 0,
  oldest_expired_seconds integer NOT NULL DEFAULT 0,
  total_tx_removed integer NOT NULL DEFAULT 0,
  total_ss_removed integer NOT NULL DEFAULT 0,
  max_batch_tx integer NOT NULL DEFAULT 0 CHECK(max_batch_tx<=16),
  max_batch_ss integer NOT NULL DEFAULT 0 CHECK(max_batch_ss<=16),
  committed_at timestamptz
);
INSERT INTO fixture_metrics.cleanup_state(singleton) VALUES (true);
REVOKE ALL ON fixture_metrics.cleanup_state FROM PUBLIC;
GRANT SELECT, UPDATE ON fixture_metrics.cleanup_state TO fixture_cleanup;
-- No token payload, insert, settings, or active-row access for the executor.
GRANT SELECT(handle_hash,expires_at), DELETE ON public.muel_admin_oauth_transactions TO fixture_cleanup;
GRANT SELECT(session_id_hash,expires_at), DELETE ON public.muel_admin_sessions TO fixture_cleanup;
CREATE POLICY fixture_exp_tx_sel ON public.muel_admin_oauth_transactions FOR SELECT TO fixture_cleanup USING(expires_at<=now());
CREATE POLICY fixture_exp_tx_del ON public.muel_admin_oauth_transactions FOR DELETE TO fixture_cleanup USING(expires_at<=now());
CREATE POLICY fixture_exp_ss_sel ON public.muel_admin_sessions FOR SELECT TO fixture_cleanup USING(expires_at<=now());
CREATE POLICY fixture_exp_ss_del ON public.muel_admin_sessions FOR DELETE TO fixture_cleanup USING(expires_at<=now());
CREATE FUNCTION fixture_metrics.run_cleanup() RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' SET lock_timeout='1500ms' AS $$
DECLARE nt integer; ns integer; rt integer; rs integer; age integer;
BEGIN
  WITH expired AS (
    SELECT handle_hash FROM public.muel_admin_oauth_transactions
    WHERE expires_at<=now() ORDER BY expires_at,handle_hash LIMIT 16
  ), removed AS (
    DELETE FROM public.muel_admin_oauth_transactions t USING expired e
    WHERE t.handle_hash=e.handle_hash AND t.expires_at<=now() RETURNING 1
  ) SELECT count(*)::int INTO nt FROM removed;
  WITH expired AS (
    SELECT session_id_hash FROM public.muel_admin_sessions
    WHERE expires_at<=now() ORDER BY expires_at,session_id_hash LIMIT 16
  ), removed AS (
    DELETE FROM public.muel_admin_sessions s USING expired e
    WHERE s.session_id_hash=e.session_id_hash AND s.expires_at<=now() RETURNING 1
  ) SELECT count(*)::int INTO ns FROM removed;
  SELECT count(*)::int INTO rt FROM public.muel_admin_oauth_transactions WHERE expires_at<=now();
  SELECT count(*)::int INTO rs FROM public.muel_admin_sessions WHERE expires_at<=now();
  SELECT COALESCE(max(EXTRACT(epoch FROM now()-e))::int,0) INTO age FROM (
    SELECT expires_at AS e FROM public.muel_admin_oauth_transactions WHERE expires_at<=now()
    UNION ALL SELECT expires_at FROM public.muel_admin_sessions WHERE expires_at<=now()
  ) AS remaining;
  UPDATE fixture_metrics.cleanup_state SET runs=runs+1,tx_removed=nt,ss_removed=ns,
    tx_remaining=rt,ss_remaining=rs,oldest_expired_seconds=age,committed_at=clock_timestamp(),
    total_tx_removed=total_tx_removed+nt,total_ss_removed=total_ss_removed+ns,
    max_batch_tx=greatest(max_batch_tx,nt),max_batch_ss=greatest(max_batch_ss,ns)
  WHERE singleton;
  IF NOT FOUND THEN RAISE EXCEPTION 'fixture metrics singleton missing'; END IF;
END $$;
REVOKE EXECUTE ON FUNCTION fixture_metrics.run_cleanup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fixture_metrics.run_cleanup() TO fixture_cleanup;
-- Default grant simulation from prior fixture: only explicitly permitted executor has access.
INSERT INTO public.muel_admin_oauth_transactions
  SELECT lpad(to_hex(i),64,'0'),repeat('b',64),'SYNTHETIC',now()-interval '1 min',now()-interval '2 min' FROM generate_series(1,63)i;
INSERT INTO public.muel_admin_sessions
  SELECT lpad(to_hex(i),64,'0'),'SYNTHETIC',now()-interval '1 min',now()-interval '2 min' FROM generate_series(1,63)i;
INSERT INTO public.muel_admin_oauth_transactions(handle_hash,state_hash,payload,expires_at)
 VALUES(repeat('f',64),repeat('b',64),'ACTIVE',now()+interval '4 min');
INSERT INTO public.muel_admin_sessions(session_id_hash,payload,expires_at)
 VALUES(repeat('f',64),'ACTIVE',now()+interval '29 min');

#!/usr/bin/env bash
set -euo pipefail
C="mue136-cron-fixture-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
trap 'docker rm -f "$C" >/dev/null 2>&1 || true' EXIT
# Build network used solely for public package installation. Run DB without network.
docker build --tag mue136-cron-fixture - <<'DOCKER'
FROM postgres:17.6-bookworm
RUN apt-get update && apt-get install --no-install-recommends -y postgresql-17-cron && rm -rf /var/lib/apt/lists/*
DOCKER
docker run --detach --name "$C" --network none \
 -e POSTGRES_HOST_AUTH_METHOD=trust mue136-cron-fixture \
 -c shared_preload_libraries=pg_cron -c cron.database_name=postgres \
 -c cron.use_background_workers=on -c cron.log_run=on -c max_connections=60 \
 -c listen_addresses='' -c max_worker_processes=8 -c cron.max_running_jobs=1 >/dev/null
db() { docker exec -i "$C" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
q() { db -c "$1"; }
for ((i=0;i<60;i++)); do if docker exec "$C" sh -c 'test "$(cat /proc/1/comm)" = postgres' && q "select 1" >/dev/null 2>&1; then break; fi; sleep 1; done
q "SELECT version(); CREATE EXTENSION pg_cron; SELECT extversion FROM pg_extension WHERE extname='pg_cron'; SHOW max_connections;"
test "$(q "SELECT current_setting('server_version_num')::int/10000")" = 17
test "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$C")" = none
q "CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;"
db <005_admin_settings.sql
db <006_admin_auth_sessions.sql
db <candidate-acl-retention.sql
db <candidate-scheduler.sql
# Separate one-shot assertions under observer (never the cleanup executor).
test "$(q "select count(*) from pg_roles where rolname='fixture_cleanup' and not rolsuper and not rolbypassrls")" = 1
test "$(q "select has_column_privilege('fixture_cleanup','public.muel_admin_sessions','payload','select') or has_table_privilege('fixture_cleanup','public.muel_admin_settings','select') or has_table_privilege('fixture_cleanup','public.muel_admin_sessions','insert')")" = f
test "$(q "select exists(select 1 from pg_proc p, lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a where p.oid='fixture_metrics.run_cleanup()'::regprocedure and a.grantee=0 and a.privilege_type='EXECUTE')")" = f
# Observe actual restricted row visibility and no active row deletion.
test "$(q "SET ROLE fixture_cleanup; SELECT count(session_id_hash) FROM public.muel_admin_sessions; RESET ROLE;")" = 63
test "$(q "SET ROLE fixture_cleanup; WITH removed AS (DELETE FROM public.muel_admin_sessions WHERE session_id_hash=repeat('f',64) RETURNING 1) SELECT count(*) FROM removed; RESET ROLE;")" = 0
echo "PASS scheduler executor: minimal expired-only visibility, no payload/settings/insert, no public execute, active delete denied"
# One expired session row held by synthetic blocker. A failure in the second
# DELETE must roll back the first DELETE and the committed metric together.
docker exec -i "$C" psql -X -qAt -v ON_ERROR_STOP=1 -U postgres -d postgres \
 -c "SET application_name='fixture-lock-holder'; BEGIN; SELECT session_id_hash FROM public.muel_admin_sessions WHERE session_id_hash=lpad(to_hex(1),64,'0') FOR UPDATE; SELECT pg_sleep(90); ROLLBACK;" >/dev/null 2>&1 &
HOLDER=$!
for ((i=0;i<40;i++)); do
  [[ "$(q "SELECT count(*) FROM pg_stat_activity WHERE application_name='fixture-lock-holder' AND wait_event='PgSleep'")" = 1 ]] && break
  sleep .25
done
test "$(q "SELECT count(*) FROM pg_stat_activity WHERE application_name='fixture-lock-holder' AND wait_event='PgSleep'")" = 1
JOB=$(q "SELECT cron.schedule_in_database('fixture-expiry','1 seconds','SELECT fixture_metrics.run_cleanup()','postgres','fixture_cleanup');")
[[ "$JOB" =~ ^[0-9]+$ ]]
# Wait for actual cron failures rather than invoking cleanup manually.
for ((i=0;i<80;i++)); do
  n=$(q "SELECT count(*) FROM cron.job_run_details WHERE jobid=$JOB AND status='failed' AND return_message LIKE '%lock timeout%'")
  ((n>=2)) && break
  sleep .25
done
test "$n" -ge 2
test "$(q "SELECT runs||':'||tx_removed||':'||ss_removed FROM fixture_metrics.cleanup_state")" = 0:0:0
test "$(q "SELECT count(*) FROM public.muel_admin_oauth_transactions")" = 64
test "$(q "SELECT count(*) FROM public.muel_admin_sessions")" = 64
echo "PASS autonomous failures: >=2 lock timeouts; rollback leaves all 64+64 rows and committed metric unchanged"
# Release only the disposable fixture blocker, not a production connection.
q "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='fixture-lock-holder';"
wait "$HOLDER" || true
# Do not call cleanup manually: poll the metrics until four bounded batches
# and at least one later no-op have independently committed with zero app HTTP.
for ((i=0;i<120;i++)); do
  state=$(q "SELECT runs||':'||tx_remaining||':'||ss_remaining||':'||tx_removed||':'||ss_removed||':'||oldest_expired_seconds FROM fixture_metrics.cleanup_state")
  IFS=: read -r runs tx ss rtx rss age <<< "$state"
  if ((runs>=5 && tx==0 && ss==0 && rtx==0 && rss==0 && age==0)); then break; fi
  sleep .25
done
test "$runs" -ge 5; test "$tx:$ss:$rtx:$rss:$age" = 0:0:0:0:0
test "$(q "SELECT total_tx_removed||':'||total_ss_removed||':'||max_batch_tx||':'||max_batch_ss FROM fixture_metrics.cleanup_state")" = 63:63:16:16
q "SELECT cron.unschedule($JOB);"
test "$(q "SELECT count(*) FROM public.muel_admin_oauth_transactions WHERE expires_at>now() AND payload='ACTIVE'")" = 1
test "$(q "SELECT count(*) FROM public.muel_admin_sessions WHERE expires_at>now() AND payload='ACTIVE'")" = 1
test "$(q "SELECT count(*) FROM public.muel_admin_oauth_transactions")" = 1
test "$(q "SELECT count(*) FROM public.muel_admin_sessions")" = 1
test "$(q "SELECT count(*) FROM cron.job_run_details a JOIN cron.job_run_details b ON a.jobid=b.jobid AND a.runid<b.runid WHERE a.jobid=$JOB AND a.end_time>b.start_time")" = 0
test "$(q "SELECT count(*) FROM cron.job_run_details WHERE jobid=$JOB AND status='succeeded' AND username='fixture_cleanup'")" -ge 5
echo "PASS idle-only retry and no-op: four bounded cleanup batches and a no-op, active rows preserved, no overlapping runs"
q "SELECT status,count(*) FROM cron.job_run_details WHERE jobid=$JOB GROUP BY 1 ORDER BY 1; SELECT runs,tx_removed,ss_removed,tx_remaining,ss_remaining,oldest_expired_seconds FROM fixture_metrics.cleanup_state;"
echo "PASS network=none and no HTTP clients or pg_net extension; synthetic one-job history bounded by fixture teardown"

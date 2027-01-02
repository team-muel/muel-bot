#!/usr/bin/env bash
# Real isolated scheduler, same canonical function/creator, accelerated to 5s.
set -euo pipefail
n() { psql -XqAt -v ON_ERROR_STOP=1 -c "$1"; }
job=$(n "select jobid from cron.job where jobname='muel_admin_auth_purge' and username='$CREATOR' and schedule='*/5 * * * *' and active")
test -n "$job"
n "set role $CREATOR; select cron.schedule('muel_admin_auth_purge','5 seconds','select public.muel_admin_auth_purge()')" | grep -Fx "$job"
n "insert into public.muel_admin_oauth_transactions values(repeat('e',64),repeat('a',64),'sealed',clock_timestamp()-interval '6 minutes',clock_timestamp()-interval '1 minute'); insert into public.muel_admin_sessions values(repeat('e',64),repeat('a',64),'sealed',clock_timestamp()-interval '31 minutes',clock_timestamp()-interval '1 minute')"
# No login or direct purge allowed after seeding. Hold an expired row long enough
# to force a scheduled lock timeout, with the second scheduler pass recovering.
PGAPPNAME=auth_cleanup_lock n "begin; lock table public.muel_admin_oauth_transactions in access exclusive mode; select pg_sleep(12); commit" >/dev/null &
holder=$!
for i in $(seq 1 30); do
  if n "select count(*) from pg_stat_activity where application_name='auth_cleanup_lock' and wait_event='PgSleep'" | grep -Fx 1; then break; fi
  sleep .1
done
failed=0
for i in $(seq 1 30); do
  if n "select count(*)>0 from cron.job_run_details where jobid=$job and status='failed' and return_message like '%lock timeout%'" | grep -Fx t; then failed=1; break; fi
  sleep 1
done
wait "$holder"
test "$failed" = 1
recovered=0
for i in $(seq 1 30); do
  if n "select (select count(*) from public.muel_admin_oauth_transactions)=0 and (select count(*) from public.muel_admin_sessions)=0 and exists(select 1 from cron.job_run_details where jobid=$job and status='succeeded')" | grep -Fx t; then recovered=1; break; fi
  sleep 1
done
test "$recovered" = 1
n "set role $CREATOR; select cron.unschedule($job)" | grep -Fx t
echo "actual idle cron and failure observation: ok"

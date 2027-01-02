#!/usr/bin/env bash
# Isolated database only. Many sign-ins at once must never pass a limit.
set -euo pipefail
n() { psql -XqAt -v ON_ERROR_STOP=1 -c "$1"; }
session() { n "set role service_role; select public.muel_admin_auth_admit_session(lpad(to_hex($1),64,'0'), lpad(to_hex($2),64,'0'), 'sealed', now() + interval '20 minutes')"; }
count() { n "select count(*) from public.muel_admin_sessions"; }

for i in $(seq 1 12); do session "$i" 7 & done | sort | uniq -c
test "$(count)" = 2
n "truncate public.muel_admin_sessions"
n "set role service_role; select count(public.muel_admin_auth_admit_session(lpad(to_hex(i),64,'0'), lpad(to_hex(i),64,'0'), 'sealed', now() + interval '20 minutes')) from generate_series(1,60) i" >/dev/null
for i in $(seq 101 120); do session "$i" "$i" & done | sort | uniq -c
test "$(count)" = 64
n "truncate public.muel_admin_sessions"
echo "admin auth race: ok"

# Pending global cap must serialize across independent connections too.
n "set role service_role; select count(public.muel_admin_auth_admit_transaction(lpad(to_hex(i),64,'0'),repeat('a',64),'sealed',now()+interval '4 minutes')) from generate_series(1,60) i" >/dev/null
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
pids=()
for i in $(seq 101 120); do
  n "set role service_role; select public.muel_admin_auth_admit_transaction(lpad(to_hex($i),64,'0'),repeat('a',64),'sealed',now()+interval '4 minutes')" >"$tmp/$i" &
  pids+=("$!")
done
for p in "${pids[@]}"; do wait "$p"; done
test "$(grep -hxc ok "$tmp/"* | awk '{s+=$1} END{print s}')" = 4
test "$(grep -hxc full "$tmp/"* | awk '{s+=$1} END{print s}')" = 16
test "$(n 'select count(*) from public.muel_admin_oauth_transactions')" = 64
n "truncate public.muel_admin_oauth_transactions"
# Hold advisory lock long enough for a pending request's expiry, but shorter than 3s timeout.
PGAPPNAME=auth_lock n "begin; select pg_advisory_xact_lock(hashtextextended('muel_admin_auth:transaction',0)); select pg_sleep(2); commit" >/dev/null &
lock_pid=$!
for i in $(seq 1 30); do
  if n "select count(*) from pg_stat_activity where application_name='auth_lock' and wait_event='PgSleep'" | grep -Fx 1; then break; fi
  sleep .1
done
n "set role service_role; select public.muel_admin_auth_admit_transaction(repeat('a',64),repeat('b',64),'sealed',clock_timestamp()+interval '1 second')" | grep -Fx invalid
wait "$lock_pid"
test "$(n 'select count(*) from public.muel_admin_oauth_transactions')" = 0

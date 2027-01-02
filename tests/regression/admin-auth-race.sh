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

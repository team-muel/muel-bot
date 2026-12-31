#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
ROOT="$PWD"
NATIVE=${PG_NATIVE_DIR:-$ROOT/package/native}
export LD_LIBRARY_PATH="$NATIVE/lib:${LD_LIBRARY_PATH:-}"
DIR=$(mktemp -d /tmp/hr286-pg17.XXXXXX)
chmod 700 "$DIR"
mkdir "$DIR/socket"
cleanup(){ "$NATIVE/bin/pg_ctl" -D "$DIR/db" -m fast -w stop >/dev/null 2>&1 || true; rm -rf "$DIR"; }
trap cleanup EXIT
"$NATIVE/bin/initdb" -D "$DIR/db" -U supabase_admin --auth-local=trust --auth-host=reject --no-locale -E UTF8 >/dev/null
"$NATIVE/bin/pg_ctl" -D "$DIR/db" -l "$DIR/server.log" -o "-c listen_addresses='' -c unix_socket_directories=$DIR/socket -c max_connections=60 -c log_lock_waits=on -c deadlock_timeout=100ms" -w start >/dev/null
export FIXTURE_SOCKET="$DIR/socket"
node run-scoped.mjs

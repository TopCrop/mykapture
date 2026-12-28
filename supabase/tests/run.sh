#!/usr/bin/env bash
# Builds a throwaway Postgres, replays every migration and runs the access-rule tests.
# Holds only made-up data and is deleted on exit. Never touches the live database.
# Needs initdb, pg_ctl and psql:  nix shell nixpkgs#postgresql -c bash supabase/tests/run.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
work="$(mktemp -d /tmp/kapture-db.XXXXXX)"

# Make sure nothing here can reach the live database.
unset PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE PGSSLMODE DATABASE_URL SUPABASE_DB_URL

# Postgres refuses to run as root.
as_pg() { if [ "$(id -u)" = 0 ]; then setpriv --reuid=65534 --regid=65534 --clear-groups "$@"; else "$@"; fi; }
[ "$(id -u)" = 0 ] && chown 65534:65534 "$work"
cd "$work"
cleanup() { as_pg pg_ctl -D "$work/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT

as_pg initdb -D "$work/data" -U postgres -A trust >/dev/null
as_pg pg_ctl -D "$work/data" -l "$work/log" -o "-k $work -c listen_addresses=''" -w start >/dev/null

run() { psql -h "$work" -U postgres -d postgres -v ON_ERROR_STOP=1 -q -o /dev/null -f "$1"; }

run "$here/bootstrap.sql"
for f in "$root"/supabase/migrations/*.sql; do run "$f"; done
run "$here/live_only.sql"
for f in "$root"/drizzle/migrations/*.sql; do [ -e "$f" ] && run "$f"; done
run "$here/access_rules.sql"
echo "All access-rule tests passed."

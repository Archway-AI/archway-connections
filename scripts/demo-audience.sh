#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != "--delivery" && "$1" != "--crash" ) ]]; then
  echo "Usage: ./scripts/demo-audience.sh [--delivery | --crash]" >&2
  exit 2
fi

if [[ -z "${PG_BIN:-}" ]]; then
  for dir in /usr/lib/postgresql/18/bin /opt/homebrew/opt/postgresql@18/bin /usr/local/opt/postgresql@18/bin; do
    if [[ -x "$dir/initdb" ]]; then PG_BIN=$dir; break; fi
  done
fi
if [[ -n "${PG_BIN:-}" ]]; then export PATH="$PG_BIN:$PATH"; fi
if ! command -v node >/dev/null || ! node_version=$(node --version) || ! bash scripts/demo-version.sh node "$node_version"; then
  echo "Use Node.js 24.11 or later in the 24.x series, or Node.js 26. Then rerun the demo." >&2
  exit 1
fi
if [[ $(id -u) == 0 || $(initdb --version 2>/dev/null || true) != *" 18."* ]]; then
  echo "Run as a non-root user with PostgreSQL 18 installed. Set PG_BIN to its bin directory." >&2
  exit 1
fi
if [[ ! -d packages/server/node_modules/pg ]]; then
  if ! command -v pnpm >/dev/null || ! pnpm_version=$(pnpm --version) || ! bash scripts/demo-version.sh pnpm "$pnpm_version"; then
    echo "Install pnpm 11 first, then rerun this command." >&2
    exit 1
  fi
  echo "Installing locked workspace dependencies with pnpm."
  pnpm install --frozen-lockfile --ignore-scripts
fi

umask 077
work=$(mktemp -d /tmp/connections-audience.XXXXXXXX)
data="$work/data"
pg() { env -i PATH="$PATH" LC_ALL=C HOME="$work" "$@"; }
cleanup() {
  if [[ -f "$data/postmaster.pid" ]]; then
    pg pg_ctl -D "$data" -w -m fast stop >/dev/null || return 1
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

pg initdb -D "$data" -U postgres --encoding=UTF8 --auth-local=trust --auth-host=reject >/dev/null
pg pg_ctl -D "$data" -l "$work/server.log" -w -o "-k $work -c listen_addresses='' -c unix_socket_permissions=0700" start >/dev/null
cluster=$(pg pg_controldata "$data" | awk '/Database system identifier/ {print $NF}')
info=$(pg psql -XAtqw -h "$work" -U postgres -d postgres -c "
  SELECT system_identifier, current_setting('data_directory'),
         EXISTS (SELECT FROM pg_collation WHERE collprovider = 'i')
  FROM pg_control_system()")
IFS='|' read -r server directory icu <<< "$info"
[[ -n "$cluster" && "$cluster" == "$server" && "$directory" -ef "$data" ]] || { echo "Unexpected PostgreSQL cluster." >&2; exit 1; }

if [[ "$icu" != t ]]; then
  echo "This PostgreSQL build lacks ICU collations. Set PG_BIN to a PostgreSQL 18 build with ICU." >&2
  exit 1
fi

if [[ ${1:-} == "--crash" ]]; then
  echo "The receiver has the page view. The worker has stopped. What should the next worker do?"
  checks=(packages/server/test/delivery-interruption.test.ts)
  expected_tests=1
  expected_steps=3
elif [[ ${1:-} == "--delivery" ]]; then
  echo "One page view. Two destinations. Which requests should you retry?"
  checks=(packages/server/test/delivery-recovery.test.ts)
  expected_tests=2
  expected_steps=3
else
  echo "Same audience size. Different people."
  checks=(--test-name-pattern='refreshes the review' packages/server/test/cdp-audience-revision.test.ts)
  expected_tests=1
  expected_steps=4
fi
unset PGHOST PGPORT PGUSER PGPASSWORD PGSERVICE PGDATABASE PGSSLMODE PGOPTIONS DATABASE_URL TEST_DB_PREFIX
if ! TEST_DATABASE_ADMIN_URL="postgresql://postgres@localhost/postgres?host=$work" \
    node --test --test-reporter=tap "${checks[@]}" >"$work/result" 2>&1 ||
    ! grep -qx "# pass $expected_tests" "$work/result"; then
  cat "$work/result" >&2
  exit 1
fi
sed -n 's/^ *# Demo: //p' "$work/result" >"$work/steps"
[[ $(wc -l <"$work/steps") -eq $expected_steps ]] || { echo "Incomplete demo output." >&2; exit 1; }
cat "$work/steps"

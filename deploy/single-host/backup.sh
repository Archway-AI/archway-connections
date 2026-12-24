#!/bin/sh
# Nightly backup: a custom-format Postgres dump of the connections database and an optional ClickHouse BACKUP of its database, 14 days kept.
# Needs: pg_dump on PATH, DATABASE_URL in the environment (and curl + CLICKHOUSE_URL when ClickHouse is enabled). Writes under BACKUP_DIR (default /var/backups/connections).
# ClickHouse writes its own backups to the `backups` disk (clickhouse-backups.xml), which maps to CLICKHOUSE_BACKUP_DIR (default /var/backups/clickhouse). That directory must be
# writable by the user running this script, or the 14 day prune below fails (see deploy/single-host/README.md).
# Exit status: 0 only when the dump, optional ClickHouse backup and prunes succeeded. A failed prune is reported on stderr and fails the unit, so it shows in `systemctl status`.
set -eu
umask 077   # a dump holds every event's personal data: owner-only files and folder
BACKUP_DIR="${BACKUP_DIR:-/var/backups/connections}"
CH_BACKUP_DIR="${CLICKHOUSE_BACKUP_DIR:-/var/backups/clickhouse}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

# Keep the Postgres password off pg_dump's argv (visible in ps / /proc/<pid>/cmdline):
# percent-decode any embedded :password@ segment (matching libpq URI semantics) into PGPASSWORD before calling pg_dump.
uri_decode() {
  str="$1"
  out=""
  while [ -n "$str" ]; do
    case "$str" in
      %[0-9A-Fa-f][0-9A-Fa-f]*)
        hex="${str#%}"
        hex="${hex%"${hex#??}"}"
        oct="$(printf '%o' "0x$hex")"
        out="${out}$(printf "\\$oct")"
        str="${str#???}"
        ;;
      *)
        ch="${str%"${str#?}"}"
        out="${out}${ch}"
        str="${str#?}"
        ;;
    esac
  done
  printf '%s' "$out"
}
PG_DSN="$DATABASE_URL"
case "$PG_DSN" in
  *://*)
    scheme="${PG_DSN%%://*}"
    rest="${PG_DSN#*://}"
    # Extract authority strictly before '/' or '?' so '@' or ':' in query params (e.g. ?application_name=ops@prod) never misparses.
    authority="${rest%%[/?]*}"
    suffix="${rest#"$authority"}"
    case "$authority" in
      *@*)
        userinfo="${authority%@*}"
        hostport="${authority##*@}"
        case "$userinfo" in
          *:*)
            pg_user="${userinfo%%:*}"
            pg_pass="$(uri_decode "${userinfo#*:}")"
            export PGPASSWORD="$pg_pass"
            PG_DSN="${scheme}://${pg_user}@${hostport}${suffix}"
            ;;
        esac
        ;;
    esac
    ;;
esac

PGOPTIONS="${PGOPTIONS:+${PGOPTIONS} }-c archway.system_scope=1" pg_dump --enable-row-security --format=custom --file="$BACKUP_DIR/postgres-$STAMP.dump" "$PG_DSN"

status=0
find "$BACKUP_DIR" -name 'postgres-*.dump' -mtime +14 -delete || { echo "backup: could not prune $BACKUP_DIR" >&2; status=1; }

if [ -n "${CLICKHOUSE_URL:-}" ]; then
  DB="${CLICKHOUSE_DATABASE:-connections}"
  case "$DB" in
    ""|*[!A-Za-z0-9_]*|[0-9]*)
      echo "backup: invalid CLICKHOUSE_DATABASE identifier" >&2
      exit 1
      ;;
  esac
  # Reject newline injection into curl's stdin config.
  case "${CLICKHOUSE_USER:-}${CLICKHOUSE_PASSWORD:-}" in
    *"
"*)
      echo "backup: ClickHouse credentials must not contain newlines" >&2
      exit 1
      ;;
  esac
  # The ClickHouse login goes to curl on stdin as a config file, never as an argument: arguments are readable by other users in `ps` and /proc.
  ch_config() {
    if [ -n "${CLICKHOUSE_USER:-}" ]; then
      esc() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
      printf 'user = "%s:%s"\n' "$(esc "$CLICKHOUSE_USER")" "$(esc "${CLICKHOUSE_PASSWORD:-}")"
    fi
  }
  ch_config | curl --fail --silent --show-error --max-time 600 --config - --data-binary "BACKUP DATABASE \`$DB\` TO Disk('backups', 'connections-$STAMP.zip')" "$CLICKHOUSE_URL/"
  find "$CH_BACKUP_DIR" -name 'connections-*.zip' -mtime +14 -delete || { echo "backup: could not prune $CH_BACKUP_DIR" >&2; status=1; }
fi

if [ "$status" -eq 0 ]; then echo "backup $STAMP done"; fi
exit "$status"

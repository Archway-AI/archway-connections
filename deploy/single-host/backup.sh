#!/bin/sh
# Nightly backup: a custom-format Postgres dump of the connections database and an optional ClickHouse BACKUP of its database, 14 days kept.
# Needs: pg_dump and pg_restore on PATH, DATABASE_URL in the environment (and curl + CLICKHOUSE_URL when ClickHouse is enabled). Writes under BACKUP_DIR (default /var/backups/connections).
# ClickHouse writes its own backups to the `backups` disk (clickhouse-backups.xml), which maps to CLICKHOUSE_BACKUP_DIR (default /var/backups/clickhouse). That directory must be
# writable by the user running this script, or the 14 day prune below fails (see deploy/single-host/README.md).
# Exit status: 0 only when the dump, archive verification, optional ClickHouse backup and prunes succeeded. A failed prune is reported on stderr and fails the unit, so it shows in `systemctl status`.
set -eu
umask 077   # a dump holds every event's personal data: owner-only files and folder
BACKUP_DIR="${BACKUP_DIR:-/var/backups/connections}"
CH_BACKUP_DIR="${CLICKHOUSE_BACKUP_DIR:-/var/backups/clickhouse}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TMP_PGPASS=""
TMP_DUMP=""
cleanup() {
  if [ -n "$TMP_PGPASS" ] && [ -f "$TMP_PGPASS" ]; then
    rm -f "$TMP_PGPASS"
  fi
  if [ -n "$TMP_DUMP" ] && [ -f "$TMP_DUMP" ]; then
    rm -f "$TMP_DUMP"
  fi
}
trap cleanup EXIT INT TERM

# Percent-decode a URI component (matching libpq URI semantics).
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

# Escape backslashes and colons for PostgreSQL pgpass files.
pgpass_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/:/\\:/g'
}

PG_DSN="${DATABASE_URL:-}"
if [ -z "$PG_DSN" ]; then
  echo "backup: DATABASE_URL is required" >&2
  exit 1
fi

# Reject control characters (newlines / carriage returns) in DATABASE_URL before parsing.
CR="$(printf '\r')"
case "$PG_DSN" in
  *"
"*|*"$CR"*)
    echo "backup: DATABASE_URL must not contain control characters" >&2
    exit 1
    ;;
esac

# Reject keyword/value connection strings (e.g. "host=... password=...") so credentials never reach pg_dump's argv.
case "$PG_DSN" in
  postgresql://* | postgres://*) ;;
  *)
    echo "backup: DATABASE_URL must be a postgres:// or postgresql:// URI" >&2
    exit 1
    ;;
esac

scheme="${PG_DSN%%://*}"
rest="${PG_DSN#*://}"
# Extract authority strictly before '/' or '?' so '@' or ':' in query params (e.g. ?application_name=ops@prod) never misparses.
authority="${rest%%[/?]*}"
suffix="${rest#"$authority"}"

# Validate query parameters against a strict allowlist of safe, non-secret, non-scope-overriding libpq parameters.
# This blocks credential-bearing query params (password, passfile, sslpassword, sslkey, oauth_client_secret, etc.)
# as well as `options` overrides that could disable archway.system_scope=1.
case "$suffix" in
  *\?*)
    query="${suffix#*\?}"
    query="${query%%#*}"
    rem="$query"
    while [ -n "$rem" ]; do
      case "$rem" in
        *"&"*)
          pair="${rem%%"&"*}"
          rem="${rem#*"&"}"
          ;;
        *)
          pair="$rem"
          rem=""
          ;;
      esac
      [ -z "$pair" ] && continue
      raw_key="${pair%%=*}"
      dec_key="$(uri_decode "$raw_key" | tr '[:upper:]' '[:lower:]')"
      case "$dec_key" in
        sslmode|sslrootcert|sslcert|sslnegotiation|sslcompression|sslminprotocolversion|sslmaxprotocolversion|sslsni|channel_binding|connect_timeout|application_name|target_session_attrs|keepalives|keepalives_idle|keepalives_interval|keepalives_count|tcp_user_timeout)
          ;;
        *)
          echo "backup: unsupported or credential-bearing DATABASE_URL query parameter" >&2
          exit 1
          ;;
      esac
    done
    ;;
esac

# Strip any embedded URI password into a private 0600 temporary PGPASSFILE and keep PGPASSWORD unset.
unset PGPASSWORD
case "$authority" in
  *@*)
    userinfo="${authority%@*}"
    hostport="${authority##*@}"
    case "$userinfo" in
      *:*)
        raw_user="${userinfo%%:*}"
        pg_user="$(uri_decode "$raw_user")"
        pg_pass="$(uri_decode "${userinfo#*:}")"
        case "${pg_user}${pg_pass}" in
          *"
"*|*"$CR"*)
            echo "backup: decoded Postgres credentials must not contain newlines" >&2
            exit 1
            ;;
        esac
        TMP_PGPASS="$(mktemp "${TMPDIR:-/tmp}/connections-backup-pgpass.XXXXXX")"
        chmod 600 "$TMP_PGPASS"
        if [ -n "$pg_user" ]; then
          esc_user="$(pgpass_escape "$pg_user")"
        else
          esc_user="*"
        fi
        esc_pass="$(pgpass_escape "$pg_pass")"
        printf '*:*:*:%s:%s\n' "$esc_user" "$esc_pass" > "$TMP_PGPASS"
        PG_DSN="${scheme}://${raw_user}@${hostport}${suffix}"
        ;;
    esac
    ;;
esac

# Write to a unique same-directory 0600 temp file (XXXXXX suffix for POSIX/BSD/GNU mktemp compatibility),
# verify archive readability, and rename atomically before pruning.
TMP_DUMP="$(mktemp "$BACKUP_DIR/.postgres-$STAMP.tmp.XXXXXX")"
chmod 600 "$TMP_DUMP"
FINAL_DUMP="$BACKUP_DIR/postgres-$STAMP-$$.dump"

if [ -n "$TMP_PGPASS" ]; then
  PGPASSFILE="$TMP_PGPASS" PGOPTIONS="${PGOPTIONS:+${PGOPTIONS} }-c archway.system_scope=1" \
    pg_dump --enable-row-security --format=custom --file="$TMP_DUMP" "$PG_DSN"
else
  PGOPTIONS="${PGOPTIONS:+${PGOPTIONS} }-c archway.system_scope=1" \
    pg_dump --enable-row-security --format=custom --file="$TMP_DUMP" "$PG_DSN"
fi

# Validate the completed custom-format archive before atomic publication.
pg_restore --list "$TMP_DUMP" >/dev/null
chmod 600 "$TMP_DUMP"
mv "$TMP_DUMP" "$FINAL_DUMP"
TMP_DUMP=""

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

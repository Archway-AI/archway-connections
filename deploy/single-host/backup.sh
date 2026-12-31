#!/bin/sh
# Nightly backup: a custom-format Postgres dump of the connections database and an optional ClickHouse BACKUP of its database, 14 days kept.
# Needs: psql, pg_dump and pg_restore on PATH, DATABASE_URL in the environment (and curl + CLICKHOUSE_URL when ClickHouse is enabled). Writes under BACKUP_DIR (default /var/backups/connections).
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
# shellcheck disable=SC2329 # invoked via EXIT/INT/TERM traps below
cleanup() {
  if [ -n "$TMP_PGPASS" ] && [ -f "$TMP_PGPASS" ]; then
    rm -f "$TMP_PGPASS"
  fi
  TMP_PGPASS=""
  if [ -n "$TMP_DUMP" ] && [ -f "$TMP_DUMP" ]; then
    rm -f "$TMP_DUMP"
  fi
  TMP_DUMP=""
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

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
        out="${out}$(printf '%b' "\\0$oct")"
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

# A libpq service can replace PGOPTIONS, including our system scope.
if [ -n "${PGSERVICE:-}" ] || [ -n "${PGSERVICEFILE:-}" ]; then
  echo "backup: unset PGSERVICE and PGSERVICEFILE before backing up" >&2
  exit 1
fi

# A URI or inherited option that narrows scope can silently produce a partial dump.
case "$(printf '%s' "${PGOPTIONS:-}" | tr -d '\\' | tr '[:upper:]-' '[:lower:]_')" in
  *app.system_scope=*|*archway.system_scope=*|*app.workspace_id=*|*archway.workspace_id=*)
    echo "backup: PGOPTIONS must not set workspace or system scope" >&2
    exit 1
    ;;
esac

PG_DSN="${DATABASE_URL:-}"
if [ -z "$PG_DSN" ]; then
  echo "backup: DATABASE_URL is required" >&2
  exit 1
fi

# Reject fragments ('#'), raw ASCII control characters (0x00-0x1F, 0x7F including tab/CR/LF), and percent-encoded
# control characters (%00-%1F, %7F) anywhere in the raw DATABASE_URL BEFORE parsing so no ambiguous delimiter or
# hidden suffix can bypass query allowlisting or inject control bytes into libpq/pgpass.
case "$PG_DSN" in
  *"#"*)
    echo "backup: DATABASE_URL must not contain '#' fragments" >&2
    exit 1
    ;;
  *"
"*)
    echo "backup: DATABASE_URL must not contain control characters" >&2
    exit 1
    ;;
esac
if LC_ALL=C printf '%s' "$PG_DSN" | LC_ALL=C grep -q '[[:cntrl:]]'; then
  echo "backup: DATABASE_URL must not contain control characters" >&2
  exit 1
fi
case "$PG_DSN" in
  *%0[0-9A-Fa-f]*|*%1[0-9A-Fa-f]*|*%7[Ff]*)
    echo "backup: DATABASE_URL must not contain percent-encoded control characters" >&2
    exit 1
    ;;
esac
pct_stripped="$(LC_ALL=C printf '%s' "$PG_DSN" | LC_ALL=C sed 's/%[0-9A-Fa-f][0-9A-Fa-f]//g')"
case "$pct_stripped" in
  *%*)
    echo "backup: DATABASE_URL contains malformed percent-encoding" >&2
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

# Split path and query strictly, validate EVERY query parameter against a strict allowlist of non-secret,
# non-scope-overriding libpq parameters, and rebuild the query string exclusively from validated entries.
clean_query=""
case "$suffix" in
  *\?*)
    db_path="${suffix%%\?*}"
    query="${suffix#*\?}"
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
      case "$pair" in
        *=*) ;;
        *)
          echo "backup: malformed DATABASE_URL query parameter" >&2
          exit 1
          ;;
      esac
      raw_key="${pair%%=*}"
      raw_val="${pair#*=}"
      dec_key="$(uri_decode "$raw_key" | tr '[:upper:]' '[:lower:]')"
      dec_val="$(uri_decode "$raw_val")"
      if [ -z "$dec_val" ]; then
        echo "backup: empty DATABASE_URL query parameter value" >&2
        exit 1
      fi
      case "$raw_val" in
        *=*) echo "backup: invalid '=' in DATABASE_URL query parameter value" >&2; exit 1 ;;
      esac
      case "$dec_val" in
        *=*) echo "backup: invalid '=' in DATABASE_URL query parameter value" >&2; exit 1 ;;
      esac
      case "$dec_key" in
        sslmode)
          case "$dec_val" in
            disable|allow|prefer|require|verify-ca|verify-full) ;;
            *) echo "backup: invalid DATABASE_URL sslmode parameter value" >&2; exit 1 ;;
          esac
          ;;
        sslnegotiation)
          case "$dec_val" in
            postgres|direct) ;;
            *) echo "backup: invalid DATABASE_URL sslnegotiation parameter value" >&2; exit 1 ;;
          esac
          ;;
        sslcompression|sslsni|keepalives)
          case "$dec_val" in
            0|1) ;;
            *) echo "backup: invalid DATABASE_URL boolean parameter value" >&2; exit 1 ;;
          esac
          ;;
        ssl_min_protocol_version|ssl_max_protocol_version)
          case "$dec_val" in
            TLSv1|TLSv1.1|TLSv1.2|TLSv1.3) ;;
            *) echo "backup: invalid DATABASE_URL TLS protocol parameter value" >&2; exit 1 ;;
          esac
          ;;
        channel_binding)
          case "$dec_val" in
            disable|prefer|require) ;;
            *) echo "backup: invalid DATABASE_URL channel_binding parameter value" >&2; exit 1 ;;
          esac
          ;;
        target_session_attrs)
          case "$dec_val" in
            any|read-write|read-only|primary|standby|prefer-standby) ;;
            *) echo "backup: invalid DATABASE_URL target_session_attrs parameter value" >&2; exit 1 ;;
          esac
          ;;
        connect_timeout|keepalives_idle|keepalives_interval|keepalives_count|tcp_user_timeout)
          case "$dec_val" in
            *[!0-9]*) echo "backup: invalid DATABASE_URL numeric parameter value" >&2; exit 1 ;;
          esac
          num_norm="$(printf '%s' "$dec_val" | sed 's/^0*//')"
          if [ "${#num_norm}" -gt 9 ]; then
            echo "backup: DATABASE_URL numeric parameter value out of range" >&2
            exit 1
          fi
          ;;
        sslrootcert|sslcert|application_name)
          ;;
        *)
          echo "backup: unsupported or credential-bearing DATABASE_URL query parameter" >&2
          exit 1
          ;;
      esac
      clean_query="${clean_query:+${clean_query}&}${dec_key}=${raw_val}"
    done
    ;;
  *)
    db_path="$suffix"
    ;;
esac

# Strip any embedded URI password into a private 0600 temporary PGPASSFILE and keep PGPASSWORD unset.
unset PGPASSWORD
clean_authority="$authority"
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
"*)
            echo "backup: decoded Postgres credentials must not contain control characters" >&2
            exit 1
            ;;
        esac
        if LC_ALL=C printf '%s%s' "$pg_user" "$pg_pass" | LC_ALL=C grep -q '[[:cntrl:]]'; then
          echo "backup: decoded Postgres credentials must not contain control characters" >&2
          exit 1
        fi
        TMP_PGPASS="$(mktemp "${TMPDIR:-/tmp}/connections-backup-pgpass.XXXXXX")"
        chmod 600 "$TMP_PGPASS"
        if [ -n "$pg_user" ]; then
          esc_user="$(pgpass_escape "$pg_user")"
        else
          esc_user="*"
        fi
        esc_pass="$(pgpass_escape "$pg_pass")"
        printf '*:*:*:%s:%s\n' "$esc_user" "$esc_pass" > "$TMP_PGPASS"
        clean_authority="${raw_user}@${hostport}"
        ;;
    esac
    ;;
esac

# Reconstruct the passwordless connection URI strictly from validated components.
PG_DSN="${scheme}://${clean_authority}${db_path}"
if [ -n "$clean_query" ]; then
  PG_DSN="${PG_DSN}?${clean_query}"
fi

# Write to a unique same-directory 0600 temp file (XXXXXX suffix for POSIX/BSD/GNU mktemp compatibility),
# verify archive readability, and rename atomically before pruning.
TMP_DUMP="$(mktemp "$BACKUP_DIR/.postgres-$STAMP.tmp.XXXXXX")"
chmod 600 "$TMP_DUMP"
FINAL_DUMP="$BACKUP_DIR/postgres-$STAMP-$$.dump"

(
  if [ -n "$TMP_PGPASS" ]; then
    export PGPASSFILE="$TMP_PGPASS"
  fi
  export PGOPTIONS="${PGOPTIONS:+${PGOPTIONS} }-c app.system_scope=1"
  # The helper can survive a stale CDP replay. Check both 0047 policy shapes.
  # The catalog-only search path forces pg_get_expr to qualify public helpers.
  if ! scope="$(psql -XqAtw -v ON_ERROR_STOP=1 --dbname "$PG_DSN" \
    -c 'SET search_path = pg_catalog' \
    -c "SELECT pg_catalog.current_setting('app.system_scope', true) = '1' AND public.archway_is_system_scope()
        AND NOT EXISTS (
          SELECT 1
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          LEFT JOIN pg_catalog.pg_policy p ON p.polrelid = c.oid
          WHERE c.relrowsecurity
            AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
            AND (p.polcmd IS DISTINCT FROM '*' OR NOT p.polpermissive
              OR 0 <> ALL(p.polroles)
              OR NOT EXISTS (
                SELECT 1 FROM pg_catalog.pg_depend d
                WHERE d.classid = 'pg_policy'::regclass AND d.objid = p.oid
                  AND d.refclassid = 'pg_proc'::regclass
                  AND d.refobjid = 'public.archway_is_system_scope()'::regprocedure
              )
              OR EXISTS (
                SELECT 1 FROM (VALUES (pg_catalog.pg_get_expr(p.polqual, c.oid)),
                                      (pg_catalog.pg_get_expr(p.polwithcheck, c.oid))) AS predicates(expr)
                WHERE expr IS NULL OR expr LIKE '%current_setting(%'
                  OR NOT (starts_with(expr, '(( SELECT public.archway_is_system_scope() AS archway_is_system_scope) OR ')
                       OR expr LIKE '% OR ( SELECT public.archway_is_system_scope() AS archway_is_system_scope))')
              ))
        )")" || [ "$scope" != t ]; then
    echo "backup: source requires 0047 or later and effective system scope in every RLS policy" >&2
    exit 1
  fi
  pg_dump --enable-row-security --format=custom --file="$TMP_DUMP" "$PG_DSN"
)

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

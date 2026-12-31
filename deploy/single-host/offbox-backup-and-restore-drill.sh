#!/bin/sh
# Encrypted off-box PostgreSQL backup and automated restore verification drill.
#
# Features:
#   - Supports backing up one database (DATABASE_URL) or multiple databases on a shared host
#     (BACKUP_DATABASE_URLS: newline-separated `name=postgresql://...` entries).
#   - Keeps database passwords off process argv by extracting and percent-decoding URI passwords
#     into PGPASSWORD only for the duration of each libpq command (never printed to stdout/stderr).
#   - Encrypts every dump with `age` using a public key only (AGE_RECIPIENT or AGE_RECIPIENTS_FILE);
#     keep the decryption private key strictly off-box.
#   - Writes a SHA256SUMS manifest per backup stamp and uploads encrypted artifacts + manifest to
#     S3-compatible off-box storage via `aws s3 cp` or `rclone copyto`.
#   - Supports `--verify-restore` to validate every custom-format dump with `pg_restore --list`
#     and optionally restore into an ephemeral RESTORE_TEST_DATABASE_URL, verify non-empty tables,
#     and clean up immediately.
#   - Supports `--dry-run` to validate configuration, identifiers, and redacted command plans
#     without touching storage or executing backups.
#   - Prunes local encrypted backup stamps older than RETENTION_DAYS (default 14).

set -eu
umask 077

DRY_RUN=0
VERIFY_RESTORE=0

usage() {
  cat <<'EOF'
Usage: offbox-backup-and-restore-drill.sh [--dry-run] [--verify-restore] [--help]

Environment variables:
  BACKUP_DATABASE_URLS       Newline-separated `name=postgresql://...` entries (optional; overrides DATABASE_URL)
  DATABASE_URL               Single PostgreSQL URI when BACKUP_DATABASE_URLS is unset
  BACKUP_DATABASE_NAME       Logical name for DATABASE_URL (default: connections)
  AGE_RECIPIENT              Public age recipient key (e.g. age1... or ssh-ed25519 ...; never a private key)
  AGE_RECIPIENTS_FILE        Alternative path to an age public recipients file
  OFFBOX_S3_URI              Target bucket/prefix (s3://bucket/prefix or rclone remote:bucket/prefix)
  OFFBOX_S3_ENDPOINT         Optional custom S3-compatible endpoint URL (https://...)
  OFFBOX_UPLOADER            Upload tool: auto (default), aws, or rclone
  BACKUP_DIR                 Local encrypted backup root (default: /var/backups/connections/offbox)
  RETENTION_DAYS             Local encrypted retention in days (default: 14)
  RESTORE_TEST_DATABASE_URL  Optional ephemeral Postgres URI for live restore verification in --verify-restore mode
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      ;;
    --verify-restore)
      VERIFY_RESTORE=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'offbox-backup: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

TMP_DIR=""
cleanup() {
  unset PGPASSWORD || true
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}
trap cleanup EXIT HUP INT TERM

BACKUP_DIR="${BACKUP_DIR:-/var/backups/connections/offbox}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
OFFBOX_UPLOADER="${OFFBOX_UPLOADER:-auto}"
BACKUP_DATABASE_NAME="${BACKUP_DATABASE_NAME:-connections}"
STAMP="${BACKUP_STAMP:-$(date -u +%Y%m%dT%H%M%SZ)}"

# Validate RETENTION_DAYS as a positive integer.
case "$RETENTION_DAYS" in
  ""|*[!0-9]*)
    echo "offbox-backup: RETENTION_DAYS must be a positive integer" >&2
    exit 1
    ;;
esac
if [ "$RETENTION_DAYS" -lt 1 ]; then
  echo "offbox-backup: RETENTION_DAYS must be >= 1" >&2
  exit 1
fi

# Validate STAMP format so directory pruning and remote prefixes stay strictly bounded.
case "$STAMP" in
  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z)
    ;;
  *)
    echo "offbox-backup: BACKUP_STAMP must match YYYYMMDDTHHMMSSZ" >&2
    exit 1
    ;;
esac

contains_newline() {
  case "$1" in
    *"
"*) return 0 ;;
    *) return 1 ;;
  esac
}

contains_whitespace() {
  case "$1" in
    *[[:space:]]*) return 0 ;;
    *) return 1 ;;
  esac
}

validate_db_name() {
  v_name="$1"
  case "$v_name" in
    ""|[!A-Za-z]*|*[!A-Za-z0-9_-]*)
      printf 'offbox-backup: invalid database identifier "%s" (must match ^[A-Za-z][A-Za-z0-9_-]{0,63}$)\n' "$v_name" >&2
      return 1
      ;;
  esac
  if [ "${#v_name}" -gt 64 ]; then
    printf 'offbox-backup: database identifier "%s" exceeds 64 characters\n' "$v_name" >&2
    return 1
  fi
  return 0
}

# Percent-decode libpq URI password segments without invoking external tools on secrets.
uri_decode() {
  ud_str="$1"
  ud_out=""
  while [ -n "$ud_str" ]; do
    case "$ud_str" in
      %[0-9A-Fa-f][0-9A-Fa-f]*)
        ud_hex="${ud_str#%}"
        ud_hex="${ud_hex%"${ud_hex#??}"}"
        ud_oct="$(printf '%o' "0x$ud_hex")"
        ud_out="${ud_out}$(printf "\\$ud_oct")"
        ud_str="${ud_str#???}"
        ;;
      *)
        ud_ch="${ud_str%"${ud_str#?}"}"
        ud_out="${ud_out}${ud_ch}"
        ud_str="${ud_str#?}"
        ;;
    esac
  done
  printf '%s' "$ud_out"
}

# Parse a PostgreSQL URI into:
#   PARSED_PG_DSN       (password-stripped URI safe for argv and dry-run plans)
#   PARSED_PG_PASS      (decoded password, kept strictly out of argv and logs)
#   PARSED_PG_HAS_PASS  (1 if a password was extracted from userinfo, else 0)
parse_pg_dsn() {
  p_raw="$1"
  p_label="$2"
  PARSED_PG_DSN=""
  PARSED_PG_PASS=""
  PARSED_PG_HAS_PASS=0

  if [ -z "$p_raw" ]; then
    printf 'offbox-backup: empty DSN for %s\n' "$p_label" >&2
    return 1
  fi
  if contains_newline "$p_raw"; then
    printf 'offbox-backup: DSN for %s must not contain newlines\n' "$p_label" >&2
    return 1
  fi
  case "$p_raw" in
    -*)
      printf 'offbox-backup: DSN for %s must not start with "-"\n' "$p_label" >&2
      return 1
      ;;
    postgres://*|postgresql://*)
      ;;
    *)
      printf 'offbox-backup: DSN for %s must use postgres:// or postgresql:// URI scheme\n' "$p_label" >&2
      return 1
      ;;
  esac

  p_scheme="${p_raw%%://*}"
  p_rest="${p_raw#*://}"
  # Extract authority strictly before '/' or '?' so '@' or ':' in query params never misparses.
  p_authority="${p_rest%%[/?]*}"
  p_suffix="${p_rest#"$p_authority"}"

  case "$p_suffix" in
    *\?*)
      p_query="${p_suffix#*\?}"
      while [ -n "$p_query" ]; do
        p_pair="${p_query%%&*}"
        case "$p_query" in
          *'&'*) p_query="${p_query#*&}" ;;
          *) p_query="" ;;
        esac
        case "$(uri_decode "${p_pair%%=*}" | tr '[:upper:]' '[:lower:]')" in
          password)
            printf 'offbox-backup: DSN for %s must not pass password in query parameters (use user:pass@host or ~/.pgpass)\n' "$p_label" >&2
            return 1
            ;;
          options|service)
            printf 'offbox-backup: DSN for %s must not override dump options\n' "$p_label" >&2
            return 1
            ;;
        esac
      done
      ;;
  esac

  case "$p_authority" in
    *@*)
      p_userinfo="${p_authority%@*}"
      p_hostport="${p_authority##*@}"
      if [ -z "$p_hostport" ]; then
        printf 'offbox-backup: DSN for %s is missing host\n' "$p_label" >&2
        return 1
      fi
      case "$p_userinfo" in
        *:*)
          p_user="${p_userinfo%%:*}"
          PARSED_PG_PASS="$(uri_decode "${p_userinfo#*:}")"
          PARSED_PG_HAS_PASS=1
          PARSED_PG_DSN="${p_scheme}://${p_user}@${p_hostport}${p_suffix}"
          ;;
        *)
          PARSED_PG_DSN="$p_raw"
          ;;
      esac
      ;;
    *)
      if [ -z "$p_authority" ]; then
        printf 'offbox-backup: DSN for %s is missing host\n' "$p_label" >&2
        return 1
      fi
      PARSED_PG_DSN="$p_raw"
      ;;
  esac
  return 0
}

# Validate age public key configuration (never accept private keys on host).
AGE_MODE=""
if [ -n "${AGE_RECIPIENT:-}" ] && [ -n "${AGE_RECIPIENTS_FILE:-}" ]; then
  echo "offbox-backup: set either AGE_RECIPIENT or AGE_RECIPIENTS_FILE, not both" >&2
  exit 1
elif [ -n "${AGE_RECIPIENT:-}" ]; then
  if contains_newline "$AGE_RECIPIENT"; then
    echo "offbox-backup: AGE_RECIPIENT must be a single line" >&2
    exit 1
  fi
  case "$AGE_RECIPIENT" in
    -*)
      echo "offbox-backup: AGE_RECIPIENT must not start with '-'" >&2
      exit 1
      ;;
    AGE-SECRET-KEY-*|"-----BEGIN"*)
      echo "offbox-backup: AGE_RECIPIENT must be a public recipient key, never a private key" >&2
      exit 1
      ;;
    age1[a-z0-9]*|"ssh-ed25519 "*|"ssh-rsa "*)
      AGE_MODE="recipient"
      ;;
    *)
      echo "offbox-backup: AGE_RECIPIENT must be a valid age1... or ssh-* public recipient" >&2
      exit 1
      ;;
  esac
elif [ -n "${AGE_RECIPIENTS_FILE:-}" ]; then
  if contains_newline "$AGE_RECIPIENTS_FILE"; then
    echo "offbox-backup: AGE_RECIPIENTS_FILE must not contain newlines" >&2
    exit 1
  fi
  case "$AGE_RECIPIENTS_FILE" in
    -*)
      echo "offbox-backup: AGE_RECIPIENTS_FILE must not start with '-'" >&2
      exit 1
      ;;
  esac
  if [ ! -f "$AGE_RECIPIENTS_FILE" ] || [ ! -r "$AGE_RECIPIENTS_FILE" ]; then
    printf 'offbox-backup: AGE_RECIPIENTS_FILE is not readable: %s\n' "$AGE_RECIPIENTS_FILE" >&2
    exit 1
  fi
  if grep -q 'AGE-SECRET-KEY-' "$AGE_RECIPIENTS_FILE"; then
    echo "offbox-backup: AGE_RECIPIENTS_FILE must never contain private AGE-SECRET-KEY material" >&2
    exit 1
  fi
  AGE_MODE="file"
else
  echo "offbox-backup: AGE_RECIPIENT or AGE_RECIPIENTS_FILE is required" >&2
  exit 1
fi

# Validate off-box S3 URI, optional endpoint, and uploader selection.
if [ -z "${OFFBOX_S3_URI:-}" ]; then
  echo "offbox-backup: OFFBOX_S3_URI is required" >&2
  exit 1
fi
if contains_newline "$OFFBOX_S3_URI" || contains_whitespace "$OFFBOX_S3_URI"; then
  echo "offbox-backup: OFFBOX_S3_URI must not contain whitespace or newlines" >&2
  exit 1
fi
case "$OFFBOX_S3_URI" in
  -*)
    echo "offbox-backup: OFFBOX_S3_URI must not start with '-'" >&2
    exit 1
    ;;
esac
OFFBOX_S3_BASE="${OFFBOX_S3_URI%/}"

if [ -n "${OFFBOX_S3_ENDPOINT:-}" ]; then
  if contains_newline "$OFFBOX_S3_ENDPOINT" || contains_whitespace "$OFFBOX_S3_ENDPOINT"; then
    echo "offbox-backup: OFFBOX_S3_ENDPOINT must not contain whitespace or newlines" >&2
    exit 1
  fi
  case "$OFFBOX_S3_ENDPOINT" in
    https://?*|http://?*)
      ;;
    *)
      echo "offbox-backup: OFFBOX_S3_ENDPOINT must start with https:// or http://" >&2
      exit 1
      ;;
  esac
fi

RESOLVED_UPLOADER=""
case "$OFFBOX_UPLOADER" in
  auto)
    case "$OFFBOX_S3_BASE" in
      s3://?*)
        if command -v aws >/dev/null 2>&1; then
          RESOLVED_UPLOADER="aws"
        elif command -v rclone >/dev/null 2>&1; then
          RESOLVED_UPLOADER="rclone"
        elif [ "$DRY_RUN" -eq 1 ]; then
          RESOLVED_UPLOADER="aws"
        else
          echo "offbox-backup: neither aws nor rclone found on PATH for s3:// upload" >&2
          exit 1
        fi
        ;;
      [A-Za-z0-9_.-]*:?*)
        RESOLVED_UPLOADER="rclone"
        ;;
      *)
        echo "offbox-backup: OFFBOX_S3_URI must be s3://bucket[/prefix] or rclone remote:bucket[/prefix]" >&2
        exit 1
        ;;
    esac
    ;;
  aws)
    case "$OFFBOX_S3_BASE" in
      s3://?*) RESOLVED_UPLOADER="aws" ;;
      *)
        echo "offbox-backup: OFFBOX_UPLOADER=aws requires an s3://bucket[/prefix] OFFBOX_S3_URI" >&2
        exit 1
        ;;
    esac
    ;;
  rclone)
    case "$OFFBOX_S3_BASE" in
      s3://?*|*:?*) RESOLVED_UPLOADER="rclone" ;;
      *)
        echo "offbox-backup: OFFBOX_UPLOADER=rclone requires s3://bucket[/prefix] or remote:bucket[/prefix]" >&2
        exit 1
        ;;
    esac
    ;;
  *)
    printf 'offbox-backup: invalid OFFBOX_UPLOADER "%s" (expected auto, aws, or rclone)\n' "$OFFBOX_UPLOADER" >&2
    exit 1
    ;;
esac

if [ "$RESOLVED_UPLOADER" = "rclone" ]; then
  case "$OFFBOX_S3_BASE" in
    s3://*) REMOTE_BASE=":s3:${OFFBOX_S3_BASE#s3://}" ;;
    *) REMOTE_BASE="$OFFBOX_S3_BASE" ;;
  esac
else
  REMOTE_BASE="$OFFBOX_S3_BASE"
fi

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

# Validate optional RESTORE_TEST_DATABASE_URL upfront when --verify-restore is enabled.
VERIFY_DB_DSN=""
VERIFY_DB_PASS=""
VERIFY_DB_HAS_PASS=0
if [ "$VERIFY_RESTORE" -eq 1 ] && [ -n "${RESTORE_TEST_DATABASE_URL:-}" ]; then
  parse_pg_dsn "$RESTORE_TEST_DATABASE_URL" "RESTORE_TEST_DATABASE_URL"
  VERIFY_DB_DSN="$PARSED_PG_DSN"
  VERIFY_DB_PASS="$PARSED_PG_PASS"
  VERIFY_DB_HAS_PASS="$PARSED_PG_HAS_PASS"
fi

# Build and validate the list of database targets in a private temporary file (0600 via umask 077).
TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/offbox-backup.XXXXXX")"
chmod 700 "$TMP_DIR"
TARGETS_FILE="$TMP_DIR/targets.tsv"
: > "$TARGETS_FILE"

SEEN_NAMES=" "
DB_COUNT=0
CR_CHAR="$(printf '\r')"

if [ -n "${BACKUP_DATABASE_URLS:-}" ]; then
  while IFS= read -r raw_line || [ -n "$raw_line" ]; do
    line="${raw_line%"$CR_CHAR"}"
    case "$line" in
      ""|\#*) continue ;;
    esac
    case "$line" in
      *=*)
        db_name="${line%%=*}"
        db_dsn="${line#*=}"
        ;;
      *)
        echo "offbox-backup: each BACKUP_DATABASE_URLS line must be formatted as name=postgresql://..." >&2
        exit 1
        ;;
    esac
    validate_db_name "$db_name"
    case "$SEEN_NAMES" in
      *" $db_name "*)
        printf 'offbox-backup: duplicate database identifier "%s" in BACKUP_DATABASE_URLS\n' "$db_name" >&2
        exit 1
        ;;
    esac
    parse_pg_dsn "$db_dsn" "$db_name"
    SEEN_NAMES="${SEEN_NAMES}${db_name} "
    DB_COUNT=$((DB_COUNT + 1))
    printf '%s\t%s\n' "$db_name" "$db_dsn" >> "$TARGETS_FILE"
  done <<EOF
$BACKUP_DATABASE_URLS
EOF
elif [ -n "${DATABASE_URL:-}" ]; then
  validate_db_name "$BACKUP_DATABASE_NAME"
  parse_pg_dsn "$DATABASE_URL" "$BACKUP_DATABASE_NAME"
  DB_COUNT=1
  printf '%s\t%s\n' "$BACKUP_DATABASE_NAME" "$DATABASE_URL" >> "$TARGETS_FILE"
else
  echo "offbox-backup: set BACKUP_DATABASE_URLS or DATABASE_URL" >&2
  exit 1
fi

if [ "$DB_COUNT" -lt 1 ]; then
  echo "offbox-backup: no database targets configured" >&2
  exit 1
fi

# Dry-run mode: print redacted configuration and execution plan without writing artifacts or calling tools.
if [ "$DRY_RUN" -eq 1 ]; then
  verify_label="false"
  if [ "$VERIFY_RESTORE" -eq 1 ]; then verify_label="true"; fi
  printf 'mode=dry-run\n'
  printf 'stamp=%s\n' "$STAMP"
  printf 'backup_dir=%s\n' "$BACKUP_DIR"
  printf 'retention_days=%s\n' "$RETENTION_DAYS"
  printf 'verify_restore=%s\n' "$verify_label"
  printf 'uploader=%s\n' "$RESOLVED_UPLOADER"
  printf 'offbox_uri=%s/%s\n' "$REMOTE_BASE" "$STAMP"
  if [ -n "${OFFBOX_S3_ENDPOINT:-}" ]; then
    printf 'offbox_endpoint=%s\n' "$OFFBOX_S3_ENDPOINT"
  fi
  if [ "$AGE_MODE" = "recipient" ]; then
    printf 'age_target=recipient:%s\n' "$AGE_RECIPIENT"
  else
    printf 'age_target=recipients_file:%s\n' "$AGE_RECIPIENTS_FILE"
  fi
  while IFS="$(printf '\t')" read -r db_name db_dsn; do
    parse_pg_dsn "$db_dsn" "$db_name"
    printf 'plan db=%s dsn=%s artifact=%s/%s/%s.dump.age remote=%s/%s/%s.dump.age\n' \
      "$db_name" "$PARSED_PG_DSN" "$BACKUP_DIR" "$STAMP" "$db_name" "$REMOTE_BASE" "$STAMP" "$db_name"
    if [ "$VERIFY_RESTORE" -eq 1 ]; then
      printf 'plan verify-list db=%s\n' "$db_name"
      if [ -n "$VERIFY_DB_DSN" ]; then
        printf 'plan verify-restore db=%s target_dsn=%s\n' "$db_name" "$VERIFY_DB_DSN"
      fi
    fi
  done < "$TARGETS_FILE"
  printf 'plan manifest=%s/%s/SHA256SUMS remote=%s/%s/SHA256SUMS\n' \
    "$BACKUP_DIR" "$STAMP" "$REMOTE_BASE" "$STAMP"
  printf 'plan prune dir=%s older_than_days=%s\n' "$BACKUP_DIR" "$RETENTION_DAYS"
  exit 0
fi

# Verify required tools before creating any persistent files.
require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    printf 'offbox-backup: required command not found on PATH: %s\n' "$1" >&2
    exit 1
  fi
}

require_cmd pg_dump
require_cmd psql
require_cmd age
require_cmd "$RESOLVED_UPLOADER"
if [ "$VERIFY_RESTORE" -eq 1 ]; then
  require_cmd pg_restore
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sf_out="$(sha256sum "$1")" || return 1
    printf '%s' "${sf_out%% *}"
  elif command -v shasum >/dev/null 2>&1; then
    sf_out="$(shasum -a 256 "$1")" || return 1
    printf '%s' "${sf_out%% *}"
  elif command -v openssl >/dev/null 2>&1; then
    sf_out="$(openssl dgst -sha256 "$1")" || return 1
    printf '%s' "${sf_out##* }"
  else
    echo "offbox-backup: no sha256 tool found on PATH (need sha256sum, shasum, or openssl)" >&2
    return 1
  fi
}

upload_file() {
  up_src="$1"
  up_name="$2"
  up_dest="${REMOTE_BASE}/${STAMP}/${up_name}"
  if [ "$RESOLVED_UPLOADER" = "aws" ]; then
    if [ -n "${OFFBOX_S3_ENDPOINT:-}" ]; then
      aws --endpoint-url "$OFFBOX_S3_ENDPOINT" s3 cp "$up_src" "$up_dest" --only-show-errors
    else
      aws s3 cp "$up_src" "$up_dest" --only-show-errors
    fi
  else
    if [ -n "${OFFBOX_S3_ENDPOINT:-}" ]; then
      rclone copyto --s3-endpoint "$OFFBOX_S3_ENDPOINT" "$up_src" "$up_dest"
    else
      rclone copyto "$up_src" "$up_dest"
    fi
  fi
}

reset_verify_db() {
  unset PGPASSWORD || true
  if [ "$VERIFY_DB_HAS_PASS" -eq 1 ]; then
    export PGPASSWORD="$VERIFY_DB_PASS"
  fi
  psql --no-psqlrc --set=ON_ERROR_STOP=1 --dbname "$VERIFY_DB_DSN" <<'SQL' >/dev/null
DO $$
DECLARE
  s text;
BEGIN
  FOR s IN
    SELECT schema_name
    FROM information_schema.schemata
    WHERE schema_name NOT IN ('pg_catalog', 'information_schema')
      AND schema_name NOT LIKE 'pg_toast%'
      AND schema_name NOT LIKE 'pg_temp%'
  LOOP
    EXECUTE format('DROP SCHEMA IF EXISTS %I CASCADE', s);
  END LOOP;
  CREATE SCHEMA public;
END $$;
SQL
  rv_rc=$?
  unset PGPASSWORD || true
  return "$rv_rc"
}

verify_dump_restore() {
  vd_name="$1"
  vd_dump="$2"

  if ! pg_restore --list "$vd_dump" >/dev/null; then
    printf 'offbox-backup: pg_restore --list failed for database "%s"\n' "$vd_name" >&2
    return 1
  fi

  if [ -n "$VERIFY_DB_DSN" ]; then
    vd_status=0
    if ! reset_verify_db; then
      printf 'offbox-backup: failed to reset RESTORE_TEST_DATABASE_URL before restoring "%s"\n' "$vd_name" >&2
      return 1
    fi

    unset PGPASSWORD || true
    if [ "$VERIFY_DB_HAS_PASS" -eq 1 ]; then
      export PGPASSWORD="$VERIFY_DB_PASS"
    fi
    if ! pg_restore --no-owner --no-privileges --exit-on-error --dbname "$VERIFY_DB_DSN" "$vd_dump"; then
      printf 'offbox-backup: pg_restore failed into RESTORE_TEST_DATABASE_URL for "%s"\n' "$vd_name" >&2
      vd_status=1
    else
      vd_raw="$(psql --no-psqlrc --tuples-only --no-align --set=ON_ERROR_STOP=1 --dbname "$VERIFY_DB_DSN" \
        -c "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_type = 'BASE TABLE';")" || vd_status=1
      vd_count="$(printf '%s' "$vd_raw" | tr -d '[:space:]')"
      if [ "$vd_status" -eq 0 ]; then
        case "$vd_count" in
          ""|*[!0-9]*)
            printf 'offbox-backup: restore drill for "%s" returned invalid table count\n' "$vd_name" >&2
            vd_status=1
            ;;
          *)
            if [ "$vd_count" -lt 1 ]; then
              printf 'offbox-backup: restore drill for "%s" restored 0 user tables\n' "$vd_name" >&2
              vd_status=1
            fi
            ;;
        esac
      fi
    fi
    unset PGPASSWORD || true

    # Always clean up the ephemeral verification database even if verification failed.
    if ! reset_verify_db; then
      printf 'offbox-backup: failed to clean up RESTORE_TEST_DATABASE_URL after "%s"\n' "$vd_name" >&2
      vd_status=1
    fi
    return "$vd_status"
  fi
  return 0
}

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
STAMP_DIR="$BACKUP_DIR/$STAMP"
mkdir -p "$STAMP_DIR"
chmod 700 "$STAMP_DIR"
MANIFEST_PATH="$STAMP_DIR/SHA256SUMS"
: > "$MANIFEST_PATH"

while IFS="$(printf '\t')" read -r db_name db_dsn; do
  parse_pg_dsn "$db_dsn" "$db_name"
  tmp_dump="$TMP_DIR/${db_name}.dump"
  enc_name="${db_name}.dump.age"
  enc_path="$STAMP_DIR/$enc_name"

  unset PGPASSWORD || true
  if [ "$PARSED_PG_HAS_PASS" -eq 1 ]; then
    export PGPASSWORD="$PARSED_PG_PASS"
  fi
  dump_options="${PGOPTIONS:+${PGOPTIONS} }-c app.system_scope=1"
  # The helper can survive a stale CDP replay. Check both 0047 policy shapes.
  # The catalog-only search path forces pg_get_expr to qualify public helpers.
  if ! scope="$(PGOPTIONS="$dump_options" psql -XqAtw -v ON_ERROR_STOP=1 --dbname "$PARSED_PG_DSN" \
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
    echo "offbox-backup: database $db_name requires 0047 or later and effective system scope in every RLS policy" >&2
    exit 1
  fi
  dump_rc=0
  PGOPTIONS="$dump_options" pg_dump --enable-row-security --format=custom --file="$tmp_dump" "$PARSED_PG_DSN" || dump_rc=$?
  unset PGPASSWORD || true
  if [ "$dump_rc" -ne 0 ]; then
    printf 'offbox-backup: pg_dump failed for database "%s"\n' "$db_name" >&2
    exit "$dump_rc"
  fi

  if [ "$VERIFY_RESTORE" -eq 1 ]; then
    verify_dump_restore "$db_name" "$tmp_dump"
  fi

  if [ "$AGE_MODE" = "recipient" ]; then
    age -r "$AGE_RECIPIENT" -o "$enc_path" "$tmp_dump"
  else
    age -R "$AGE_RECIPIENTS_FILE" -o "$enc_path" "$tmp_dump"
  fi
  rm -f "$tmp_dump"

  digest="$(sha256_file "$enc_path")"
  printf '%s  %s\n' "$digest" "$enc_name" >> "$MANIFEST_PATH"
done < "$TARGETS_FILE"

# Upload encrypted database dumps first, then upload SHA256SUMS last as the commit marker.
while IFS="$(printf '\t')" read -r db_name _unused_dsn; do
  enc_name="${db_name}.dump.age"
  upload_file "$STAMP_DIR/$enc_name" "$enc_name"
done < "$TARGETS_FILE"
upload_file "$MANIFEST_PATH" "SHA256SUMS"

# Prune local encrypted backup stamps older than RETENTION_DAYS with strict error reporting.
status=0
if ! find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '????????T??????Z' -mtime "+$RETENTION_DAYS" -exec rm -rf {} +; then
  printf 'offbox-backup: could not prune %s\n' "$BACKUP_DIR" >&2
  status=1
fi

verify_label="false"
if [ "$VERIFY_RESTORE" -eq 1 ]; then verify_label="true"; fi
if [ "$status" -eq 0 ]; then
  printf 'offbox-backup %s done (databases=%s, verify_restore=%s)\n' "$STAMP" "$DB_COUNT" "$verify_label"
fi
exit "$status"

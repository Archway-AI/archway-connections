#!/bin/sh
# Single-source-of-truth bare-metal release helper for Archway Connections.
#
# Owns the four recurring single-host release invariants so operators and agents never write ad-hoc deploy scripts:
#   1. Owner-vs-runtime DB credential separation (`DATABASE_OWNER_URL` for migrations, `connections_runtime` for API,
#      `connections_worker` for workers — never sharing credentials or migrating from runtime units).
#   2. Automatic `deploy/single-host/setup-app-role.sql` re-assertion immediately after migrations (reconciling
#      SECURITY DEFINER pre-auth functions and deferred CDP views on every release).
#   3. Next.js standalone Studio build guard against leaked `NEXT_PUBLIC_*` build-time env vars (Studio resolves
#      `CONSOLE_OIDC_*` / `APP_ORIGIN` dynamically at server request time via `apps/studio/src/lib/oidc-server.ts`).
#   4. Complete Next.js standalone staging: copies `apps/studio/.next/static` (and `apps/studio/public` when present)
#      into `apps/studio/.next/standalone/apps/studio/` and verifies the staged bundle before restart.
set -eu

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname "$0")" && pwd)"
REPO_ROOT="${CONNECTIONS_REPO_ROOT:-$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd)}"
NODE_BIN="${NODE_BIN:-node}"
PNPM_BIN="${PNPM_BIN:-pnpm}"
PSQL_BIN="${PSQL_BIN:-psql}"

DO_MIGRATE=0
DO_VERIFY_PRIVILEGES=0
DO_STAGE_STUDIO=0
DO_VERIFY_STUDIO=0
DO_CHECK_ENV=0
SKIP_BUILD=0
ALLOW_NEXT_PUBLIC=0
DRY_RUN=0

MIGRATIONS_ENV_FILE=""
API_ENV_FILE=""
WORKER_ENV_FILE=""
STUDIO_ENV_FILE=""

usage() {
  cat <<'EOF'
Usage: deploy-release.sh [options]

Actions (combine as needed):
  --migrate                    Run migrations using DATABASE_OWNER_URL (via scripts/migrate-only.mjs),
                               then unconditionally re-assert deploy/single-host/setup-app-role.sql.
  --verify-privileges          With --migrate, run scripts/db-privileges.mjs --check after role setup.
  --stage-studio               Verify no NEXT_PUBLIC_* build leaks, build apps/studio (unless --skip-build),
                               copy .next/static (and public/ if present) into .next/standalone/apps/studio/,
                               and verify the staged standalone bundle.
  --verify-studio              Verify an already-staged apps/studio/.next/standalone bundle without modifying files.
  --check-env                  Validate single-host env separation across any provided --*-env files.

Options:
  --repo-root DIR              Repository root (default: two levels above this script)
  --migrations-env FILE        Owner migration env file (e.g. /etc/connections/migrations.env)
  --api-env FILE               API runtime env file (e.g. /etc/connections/connections.env)
  --worker-env FILE            Worker env file (e.g. /etc/connections/worker.env)
  --studio-env FILE            Studio runtime env file (e.g. /etc/connections/studio.env)
  --skip-build                 With --stage-studio, stage an already-built apps/studio/.next directory
  --allow-next-public-build-env  With --stage-studio, allow non-empty NEXT_PUBLIC_* vars during build
  --dry-run                    Validate preconditions and print planned steps without mutating DB or disk
  -h, --help                   Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --migrate) DO_MIGRATE=1 ;;
    --verify-privileges) DO_VERIFY_PRIVILEGES=1 ;;
    --stage-studio) DO_STAGE_STUDIO=1 ;;
    --verify-studio) DO_VERIFY_STUDIO=1 ;;
    --check-env) DO_CHECK_ENV=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --allow-next-public-build-env) ALLOW_NEXT_PUBLIC=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --repo-root)
      [ "$#" -ge 2 ] || { echo "deploy-release: --repo-root requires a directory" >&2; exit 2; }
      REPO_ROOT="$2"
      shift
      ;;
    --migrations-env)
      [ "$#" -ge 2 ] || { echo "deploy-release: --migrations-env requires a file path" >&2; exit 2; }
      MIGRATIONS_ENV_FILE="$2"
      shift
      ;;
    --api-env)
      [ "$#" -ge 2 ] || { echo "deploy-release: --api-env requires a file path" >&2; exit 2; }
      API_ENV_FILE="$2"
      shift
      ;;
    --worker-env)
      [ "$#" -ge 2 ] || { echo "deploy-release: --worker-env requires a file path" >&2; exit 2; }
      WORKER_ENV_FILE="$2"
      shift
      ;;
    --studio-env)
      [ "$#" -ge 2 ] || { echo "deploy-release: --studio-env requires a file path" >&2; exit 2; }
      STUDIO_ENV_FILE="$2"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'deploy-release: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

if [ "$DO_MIGRATE" -eq 0 ] && [ "$DO_STAGE_STUDIO" -eq 0 ] && [ "$DO_VERIFY_STUDIO" -eq 0 ] && [ "$DO_CHECK_ENV" -eq 0 ]; then
  echo "deploy-release: specify at least one action (--migrate, --stage-studio, --verify-studio, or --check-env)" >&2
  usage >&2
  exit 2
fi

if [ "$DO_VERIFY_PRIVILEGES" -eq 1 ] && [ "$DO_MIGRATE" -eq 0 ]; then
  echo "deploy-release: --verify-privileges requires --migrate" >&2
  exit 2
fi

TMP_PGPASS=""
# shellcheck disable=SC2329 # invoked via EXIT/INT/TERM traps below
cleanup() {
  if [ -n "$TMP_PGPASS" ] && [ -f "$TMP_PGPASS" ]; then
    rm -f "$TMP_PGPASS"
  fi
  TMP_PGPASS=""
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

# Percent-decode a URI component (matching libpq URI semantics).
uri_decode() {
  ud_str="$1"
  ud_out=""
  while [ -n "$ud_str" ]; do
    case "$ud_str" in
      %[0-9A-Fa-f][0-9A-Fa-f]*)
        ud_hex="${ud_str#%}"
        ud_hex="${ud_hex%"${ud_hex#??}"}"
        ud_oct="$(printf '%o' "0x$ud_hex")"
        ud_out="${ud_out}$(printf '%b' "\\0$ud_oct")"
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

pgpass_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/:/\\:/g'
}

# Read a single KEY=VALUE entry from an env file without executing shell code.
read_env_key() {
  rek_file="$1"
  rek_key="$2"
  rek_val=""
  rek_found=0
  while IFS= read -r rek_line || [ -n "$rek_line" ]; do
    rek_line="$(printf '%s' "$rek_line" | tr -d '\r' | sed -e 's/^[[:space:]]*//')"
    case "$rek_line" in
      ""|\#*) continue ;;
      "export "*|"export	"*) rek_line="$(printf '%s' "$rek_line" | sed -e 's/^export[[:space:]][[:space:]]*//')" ;;
    esac
    case "$rek_line" in
      "${rek_key}="*)
        rek_raw="${rek_line#*=}"
        rek_raw="$(printf '%s' "$rek_raw" | sed -e 's/[[:space:]]*$//')"
        case "$rek_raw" in
          \"*\")
            rek_raw="${rek_raw#\"}"
            rek_raw="${rek_raw%\"}"
            ;;
          \'*\')
            rek_raw="${rek_raw#\'}"
            rek_raw="${rek_raw%\'}"
            ;;
        esac
        rek_val="$rek_raw"
        rek_found=1
        ;;
    esac
  done < "$rek_file"
  if [ "$rek_found" -eq 1 ]; then
    printf '%s' "$rek_val"
  fi
}

# Parse a PostgreSQL URI into:
#   PARSED_USER       (decoded username, empty if omitted)
#   PARSED_CLEAN_DSN  (URI without embedded password, safe for argv/logging)
#   PARSED_PASS       (decoded password, empty if omitted)
#   PARSED_HAS_PASS   (1 if password present, else 0)
parse_pg_uri() {
  pp_raw="$1"
  pp_label="$2"
  PARSED_USER=""
  PARSED_CLEAN_DSN=""
  PARSED_PASS=""
  PARSED_HAS_PASS=0

  if [ -z "$pp_raw" ]; then
    printf 'deploy-release: %s is required\n' "$pp_label" >&2
    return 1
  fi
  case "$pp_raw" in
    *"#"*)
      printf 'deploy-release: %s must not contain "#" fragments\n' "$pp_label" >&2
      return 1
      ;;
    *"
"*)
      printf 'deploy-release: %s must not contain control characters\n' "$pp_label" >&2
      return 1
      ;;
  esac
  if LC_ALL=C printf '%s' "$pp_raw" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    printf 'deploy-release: %s must not contain control characters\n' "$pp_label" >&2
    return 1
  fi
  case "$pp_raw" in
    postgres://*|postgresql://*) ;;
    *)
      printf 'deploy-release: %s must be a postgres:// or postgresql:// URI\n' "$pp_label" >&2
      return 1
      ;;
  esac

  pp_scheme="${pp_raw%%://*}"
  pp_rest="${pp_raw#*://}"
  pp_authority="${pp_rest%%[/?]*}"
  pp_suffix="${pp_rest#"$pp_authority"}"
  pp_clean_auth="$pp_authority"

  case "$pp_authority" in
    *@*)
      pp_userinfo="${pp_authority%@*}"
      pp_hostport="${pp_authority##*@}"
      if [ -z "$pp_hostport" ]; then
        printf 'deploy-release: %s is missing host\n' "$pp_label" >&2
        return 1
      fi
      case "$pp_userinfo" in
        *:*)
          pp_raw_user="${pp_userinfo%%:*}"
          PARSED_USER="$(uri_decode "$pp_raw_user")"
          PARSED_PASS="$(uri_decode "${pp_userinfo#*:}")"
          PARSED_HAS_PASS=1
          pp_clean_auth="${pp_raw_user}@${pp_hostport}"
          ;;
        *)
          PARSED_USER="$(uri_decode "$pp_userinfo")"
          ;;
      esac
      ;;
    *)
      if [ -z "$pp_authority" ]; then
        printf 'deploy-release: %s is missing host\n' "$pp_label" >&2
        return 1
      fi
      ;;
  esac

  PARSED_CLEAN_DSN="${pp_scheme}://${pp_clean_auth}${pp_suffix}"
  return 0
}

write_temp_pgpass() {
  wtp_user="$1"
  wtp_pass="$2"
  cleanup
  old_umask="$(umask)"
  umask 077
  TMP_PGPASS="$(mktemp "${TMPDIR:-/tmp}/connections-deploy-pgpass.XXXXXX")"
  chmod 600 "$TMP_PGPASS"
  if [ -n "$wtp_user" ]; then
    wtp_esc_user="$(pgpass_escape "$wtp_user")"
  else
    wtp_esc_user="*"
  fi
  wtp_esc_pass="$(pgpass_escape "$wtp_pass")"
  printf '*:*:*:%s:%s\n' "$wtp_esc_user" "$wtp_esc_pass" > "$TMP_PGPASS"
  umask "$old_umask"
}

check_env_files() {
  if [ -z "$MIGRATIONS_ENV_FILE" ] && [ -z "$API_ENV_FILE" ] && [ -z "$WORKER_ENV_FILE" ] && [ -z "$STUDIO_ENV_FILE" ]; then
    echo "deploy-release: --check-env requires at least one of --migrations-env, --api-env, --worker-env, or --studio-env" >&2
    exit 2
  fi

  ce_owner_user=""
  ce_api_user=""
  ce_worker_user=""

  if [ -n "$MIGRATIONS_ENV_FILE" ]; then
    [ -f "$MIGRATIONS_ENV_FILE" ] || { printf 'deploy-release: migrations env file not found: %s\n' "$MIGRATIONS_ENV_FILE" >&2; exit 1; }
    ce_owner_dsn="$(read_env_key "$MIGRATIONS_ENV_FILE" DATABASE_OWNER_URL)"
    parse_pg_uri "$ce_owner_dsn" "$MIGRATIONS_ENV_FILE:DATABASE_OWNER_URL"
    ce_owner_user="$PARSED_USER"
    if [ "$ce_owner_user" = "connections_runtime" ] || [ "$ce_owner_user" = "connections_worker" ]; then
      printf 'deploy-release: %s DATABASE_OWNER_URL must use the database owner role, not "%s"\n' "$MIGRATIONS_ENV_FILE" "$ce_owner_user" >&2
      exit 1
    fi
    ce_admin_dsn="$(read_env_key "$MIGRATIONS_ENV_FILE" DATABASE_ADMIN_URL)"
    if [ -n "$ce_admin_dsn" ]; then
      parse_pg_uri "$ce_admin_dsn" "$MIGRATIONS_ENV_FILE:DATABASE_ADMIN_URL"
      if [ "$PARSED_USER" = "connections_runtime" ] || [ "$PARSED_USER" = "connections_worker" ]; then
        printf 'deploy-release: %s DATABASE_ADMIN_URL must use a superuser/provisioning role, not "%s"\n' "$MIGRATIONS_ENV_FILE" "$PARSED_USER" >&2
        exit 1
      fi
    fi
  fi

  if [ -n "$API_ENV_FILE" ]; then
    [ -f "$API_ENV_FILE" ] || { printf 'deploy-release: API env file not found: %s\n' "$API_ENV_FILE" >&2; exit 1; }
    ce_api_dsn="$(read_env_key "$API_ENV_FILE" DATABASE_URL)"
    parse_pg_uri "$ce_api_dsn" "$API_ENV_FILE:DATABASE_URL"
    ce_api_user="$PARSED_USER"
    if [ "$ce_api_user" != "connections_runtime" ]; then
      printf 'deploy-release: %s DATABASE_URL must connect as least-privilege role "connections_runtime" (got "%s"); keep owner credentials in migrations.env and worker credentials in worker.env\n' "$API_ENV_FILE" "$ce_api_user" >&2
      exit 1
    fi
    ce_api_migrate="$(read_env_key "$API_ENV_FILE" CONNECTIONS_MIGRATE)"
    if [ "$ce_api_migrate" != "0" ]; then
      printf 'deploy-release: %s must set CONNECTIONS_MIGRATE=0 (run migrations via deploy-release.sh --migrate instead)\n' "$API_ENV_FILE" >&2
      exit 1
    fi
    ce_api_run_worker="$(read_env_key "$API_ENV_FILE" RUN_WORKER)"
    case "$ce_api_run_worker" in
      ""|0|false|FALSE) ;;
      *)
        printf 'deploy-release: %s must not enable RUN_WORKER on the API service (connections_runtime is denied system scope; use connections-worker@.service)\n' "$API_ENV_FILE" >&2
        exit 1
        ;;
    esac
    if [ -n "$(read_env_key "$API_ENV_FILE" DATABASE_OWNER_URL)" ] || [ -n "$(read_env_key "$API_ENV_FILE" DATABASE_ADMIN_URL)" ]; then
      printf 'deploy-release: %s must not contain DATABASE_OWNER_URL or DATABASE_ADMIN_URL (keep owner/admin DSNs in root-only migrations.env)\n' "$API_ENV_FILE" >&2
      exit 1
    fi
  fi

  if [ -n "$WORKER_ENV_FILE" ]; then
    [ -f "$WORKER_ENV_FILE" ] || { printf 'deploy-release: worker env file not found: %s\n' "$WORKER_ENV_FILE" >&2; exit 1; }
    ce_worker_dsn="$(read_env_key "$WORKER_ENV_FILE" DATABASE_URL)"
    parse_pg_uri "$ce_worker_dsn" "$WORKER_ENV_FILE:DATABASE_URL"
    ce_worker_user="$PARSED_USER"
    if [ "$ce_worker_user" != "connections_worker" ]; then
      printf 'deploy-release: %s DATABASE_URL must connect as least-privilege role "connections_worker" (got "%s"); keep API on connections_runtime and owner in migrations.env\n' "$WORKER_ENV_FILE" "$ce_worker_user" >&2
      exit 1
    fi
    ce_worker_migrate="$(read_env_key "$WORKER_ENV_FILE" CONNECTIONS_MIGRATE)"
    if [ "$ce_worker_migrate" != "0" ]; then
      printf 'deploy-release: %s must set CONNECTIONS_MIGRATE=0\n' "$WORKER_ENV_FILE" >&2
      exit 1
    fi
    if [ -n "$(read_env_key "$WORKER_ENV_FILE" DATABASE_OWNER_URL)" ] || [ -n "$(read_env_key "$WORKER_ENV_FILE" DATABASE_ADMIN_URL)" ]; then
      printf 'deploy-release: %s must not contain DATABASE_OWNER_URL or DATABASE_ADMIN_URL\n' "$WORKER_ENV_FILE" >&2
      exit 1
    fi
  fi

  if [ -n "$API_ENV_FILE" ] && [ -n "$WORKER_ENV_FILE" ] && [ "$API_ENV_FILE" = "$WORKER_ENV_FILE" ]; then
    echo "deploy-release: --api-env and --worker-env must be distinct files so API (connections_runtime) and worker (connections_worker) never share credentials" >&2
    exit 1
  fi

  if [ -n "$STUDIO_ENV_FILE" ]; then
    [ -f "$STUDIO_ENV_FILE" ] || { printf 'deploy-release: Studio env file not found: %s\n' "$STUDIO_ENV_FILE" >&2; exit 1; }
    ce_app_origin="$(read_env_key "$STUDIO_ENV_FILE" APP_ORIGIN)"
    case "$ce_app_origin" in
      https://*|http://127.0.0.1*|http://localhost*|http://\[::1\]*) ;;
      *)
        printf 'deploy-release: %s must set APP_ORIGIN to an https:// origin (or loopback http:// for local testing)\n' "$STUDIO_ENV_FILE" >&2
        exit 1
        ;;
    esac
    ce_api_url="$(read_env_key "$STUDIO_ENV_FILE" CONNECTIONS_API_URL)"
    if [ -z "$ce_api_url" ]; then
      printf 'deploy-release: %s must set CONNECTIONS_API_URL\n' "$STUDIO_ENV_FILE" >&2
      exit 1
    fi
    if grep -Eq '^[[:space:]]*(export[[:space:]]+)?NEXT_PUBLIC_[A-Za-z0-9_]*=.+$' "$STUDIO_ENV_FILE"; then
      printf 'deploy-release: %s must not set NEXT_PUBLIC_* variables; configure server-runtime CONSOLE_OIDC_* / OIDC_* variables instead so Studio standalone builds remain environment-portable\n' "$STUDIO_ENV_FILE" >&2
      exit 1
    fi
  fi

  echo "deploy-release: env separation contract OK"
}

run_migrate_and_roles() {
  rm_owner_dsn="${DATABASE_OWNER_URL:-}"
  rm_admin_dsn="${DATABASE_ADMIN_URL:-}"
  rm_cdp_enabled="${CONNECTIONS_CDP_ENABLED:-0}"

  if [ -n "$MIGRATIONS_ENV_FILE" ]; then
    [ -f "$MIGRATIONS_ENV_FILE" ] || { printf 'deploy-release: migrations env file not found: %s\n' "$MIGRATIONS_ENV_FILE" >&2; exit 1; }
    file_owner="$(read_env_key "$MIGRATIONS_ENV_FILE" DATABASE_OWNER_URL)"
    file_admin="$(read_env_key "$MIGRATIONS_ENV_FILE" DATABASE_ADMIN_URL)"
    file_cdp="$(read_env_key "$MIGRATIONS_ENV_FILE" CONNECTIONS_CDP_ENABLED)"
    [ -n "$file_owner" ] && rm_owner_dsn="$file_owner"
    [ -n "$file_admin" ] && rm_admin_dsn="$file_admin"
    [ -n "$file_cdp" ] && rm_cdp_enabled="$file_cdp"
  fi

  if [ -z "$rm_owner_dsn" ]; then
    echo "deploy-release: DATABASE_OWNER_URL is required for --migrate (never use runtime DATABASE_URL; keep owner credentials in migrations.env)" >&2
    exit 1
  fi
  parse_pg_uri "$rm_owner_dsn" "DATABASE_OWNER_URL"
  rm_owner_user="$PARSED_USER"
  rm_owner_clean="$PARSED_CLEAN_DSN"
  if [ "$rm_owner_user" = "connections_runtime" ] || [ "$rm_owner_user" = "connections_worker" ]; then
    printf 'deploy-release: refusing to run migrations as least-privilege role "%s"; provide the database owner DSN in DATABASE_OWNER_URL\n' "$rm_owner_user" >&2
    exit 1
  fi

  rm_role_dsn="$rm_admin_dsn"
  if [ -z "$rm_role_dsn" ]; then
    rm_role_dsn="$rm_owner_dsn"
  fi
  parse_pg_uri "$rm_role_dsn" "DATABASE_ADMIN_URL/DATABASE_OWNER_URL"
  rm_setup_user="$PARSED_USER"
  rm_setup_clean="$PARSED_CLEAN_DSN"
  rm_setup_pass="$PARSED_PASS"
  rm_setup_has_pass="$PARSED_HAS_PASS"
  if [ "$rm_setup_user" = "connections_runtime" ] || [ "$rm_setup_user" = "connections_worker" ]; then
    printf 'deploy-release: refusing to run setup-app-role.sql as least-privilege role "%s"\n' "$rm_setup_user" >&2
    exit 1
  fi

  rm_migrate_script="$REPO_ROOT/scripts/migrate-only.mjs"
  rm_setup_sql="$REPO_ROOT/deploy/single-host/setup-app-role.sql"
  [ -f "$rm_migrate_script" ] || { printf 'deploy-release: missing %s\n' "$rm_migrate_script" >&2; exit 1; }
  [ -f "$rm_setup_sql" ] || { printf 'deploy-release: missing %s\n' "$rm_setup_sql" >&2; exit 1; }

  rm_profile="core"
  case "$(printf '%s' "$rm_cdp_enabled" | tr '[:upper:]' '[:lower:]')" in
    1|true) rm_profile="cdp" ;;
  esac

  if [ "$DRY_RUN" -eq 1 ]; then
    printf 'deploy-release [dry-run]: step 1 migrate (%s) as %s via %s\n' "$rm_profile" "$rm_owner_clean" "$rm_migrate_script"
    printf 'deploy-release [dry-run]: step 2 re-assert roles via %s against %s\n' "$rm_setup_sql" "$rm_setup_clean"
    if [ "$DO_VERIFY_PRIVILEGES" -eq 1 ]; then
      printf 'deploy-release [dry-run]: step 3 verify privileges (--profile %s --owner %s --setup %s)\n' "$rm_profile" "${rm_owner_user:-<owner>}" "${rm_setup_user:-<setup>}"
    fi
    return 0
  fi

  # Step 1: Run forward-only migrations as owner (explicitly without runtime DATABASE_URL).
  env -u DATABASE_URL \
    DATABASE_OWNER_URL="$rm_owner_dsn" \
    CONNECTIONS_CDP_ENABLED="$rm_cdp_enabled" \
    "$NODE_BIN" "$rm_migrate_script"

  # Step 2: Unconditionally re-assert least-privilege role grants, SECURITY DEFINER execute grants,
  # and security_invoker view privileges after migrations.
  (
    unset PGPASSWORD
    if [ "$rm_setup_has_pass" -eq 1 ]; then
      write_temp_pgpass "$rm_setup_user" "$rm_setup_pass"
      export PGPASSFILE="$TMP_PGPASS"
    fi
    "$PSQL_BIN" -v ON_ERROR_STOP=1 --dbname "$rm_setup_clean" -f "$rm_setup_sql"
    cleanup
  )

  # Step 3 (optional): Verify live privilege manifest matches checked-in contract.
  if [ "$DO_VERIFY_PRIVILEGES" -eq 1 ]; then
    if [ -z "$rm_owner_user" ] || [ -z "$rm_setup_user" ]; then
      echo "deploy-release: --verify-privileges requires explicit usernames in DATABASE_OWNER_URL and DATABASE_ADMIN_URL" >&2
      exit 1
    fi
    PRIVILEGE_TARGET_URL="$rm_role_dsn" \
      "$NODE_BIN" "$REPO_ROOT/scripts/db-privileges.mjs" \
      --check \
      --profile "$rm_profile" \
      --owner "$rm_owner_user" \
      --setup "$rm_setup_user"
  fi
}

check_no_next_public_env() {
  if [ "$ALLOW_NEXT_PUBLIC" -eq 1 ]; then
    return 0
  fi
  leaked_vars="$(env | awk -F= '/^NEXT_PUBLIC_[A-Za-z0-9_]*=.+$/ { print $1 }' | tr '\n' ' ' | sed -e 's/[[:space:]]*$//')"
  if [ -n "$leaked_vars" ]; then
    printf 'deploy-release: refusing to build Studio with non-empty NEXT_PUBLIC_* build-time env vars (%s). Connections Studio resolves CONSOLE_OIDC_* and APP_ORIGIN dynamically at server request time (apps/studio/src/lib/oidc-server.ts); unset NEXT_PUBLIC_* or pass --allow-next-public-build-env.\n' "$leaked_vars" >&2
    exit 1
  fi
}

verify_studio_stage() {
  vs_studio_dir="$REPO_ROOT/apps/studio"
  vs_standalone_root="$vs_studio_dir/.next/standalone"
  vs_standalone_app="$vs_standalone_root/apps/studio"
  vs_server_js="$vs_standalone_root/apps/studio/server.js"
  vs_build_id="$vs_standalone_app/.next/BUILD_ID"
  vs_static_dir="$vs_standalone_app/.next/static"

  if [ ! -s "$vs_server_js" ]; then
    printf 'deploy-release: missing staged Studio standalone server entrypoint: %s (run deploy-release.sh --stage-studio)\n' "$vs_server_js" >&2
    exit 1
  fi
  if [ ! -s "$vs_build_id" ]; then
    printf 'deploy-release: missing staged Studio BUILD_ID: %s (run deploy-release.sh --stage-studio)\n' "$vs_build_id" >&2
    exit 1
  fi
  if [ ! -d "$vs_static_dir" ]; then
    printf 'deploy-release: missing staged Studio static assets directory: %s (Next.js standalone does not copy .next/static automatically; run deploy-release.sh --stage-studio)\n' "$vs_static_dir" >&2
    exit 1
  fi
  vs_asset_count="$(find "$vs_static_dir" -type f \( -name '*.js' -o -name '*.css' \) | wc -l | tr -d '[:space:]')"
  if [ "${vs_asset_count:-0}" -lt 1 ]; then
    printf 'deploy-release: staged Studio static directory %s contains 0 .js/.css assets\n' "$vs_static_dir" >&2
    exit 1
  fi
  if [ -d "$vs_studio_dir/public" ]; then
    vs_pub_files="$(find "$vs_studio_dir/public" -type f | wc -l | tr -d '[:space:]')"
    if [ "${vs_pub_files:-0}" -gt 0 ] && [ ! -d "$vs_standalone_app/public" ]; then
      printf 'deploy-release: apps/studio/public has %s file(s) but %s is missing (run deploy-release.sh --stage-studio)\n' "$vs_pub_files" "$vs_standalone_app/public" >&2
      exit 1
    fi
  fi
  printf 'deploy-release: Studio standalone stage OK (%s static assets at %s)\n' "$vs_asset_count" "$vs_static_dir"
}

stage_studio() {
  ss_studio_dir="$REPO_ROOT/apps/studio"
  ss_next_static="$ss_studio_dir/.next/static"
  ss_standalone_app="$ss_studio_dir/.next/standalone/apps/studio"

  check_no_next_public_env

  if [ "$DRY_RUN" -eq 1 ]; then
    if [ "$SKIP_BUILD" -eq 0 ]; then
      printf 'deploy-release [dry-run]: step 1 build Studio via %s --dir %s build (NEXT_TELEMETRY_DISABLED=1)\n' "$PNPM_BIN" "$ss_studio_dir"
    fi
    printf 'deploy-release [dry-run]: step 2 copy %s -> %s/.next/static\n' "$ss_next_static" "$ss_standalone_app"
    if [ -d "$ss_studio_dir/public" ]; then
      printf 'deploy-release [dry-run]: step 3 copy %s/public -> %s/public\n' "$ss_studio_dir" "$ss_standalone_app"
    fi
    printf 'deploy-release [dry-run]: step 4 verify %s/server.js and static chunks\n' "$ss_standalone_app"
    return 0
  fi

  if [ "$SKIP_BUILD" -eq 0 ]; then
    NEXT_TELEMETRY_DISABLED=1 "$PNPM_BIN" --dir "$ss_studio_dir" build
  fi

  if [ ! -s "$ss_standalone_app/server.js" ]; then
    printf 'deploy-release: Studio standalone server missing at %s (ensure output: "standalone" in apps/studio/next.config.ts)\n' "$ss_standalone_app/server.js" >&2
    exit 1
  fi
  if [ ! -d "$ss_next_static" ]; then
    printf 'deploy-release: Studio build static assets missing at %s\n' "$ss_next_static" >&2
    exit 1
  fi

  rm -rf "$ss_standalone_app/.next/static"
  mkdir -p "$ss_standalone_app/.next"
  cp -R "$ss_next_static" "$ss_standalone_app/.next/static"

  if [ -d "$ss_studio_dir/public" ]; then
    rm -rf "$ss_standalone_app/public"
    cp -R "$ss_studio_dir/public" "$ss_standalone_app/public"
  fi

  verify_studio_stage
}

if [ "$DO_CHECK_ENV" -eq 1 ]; then
  check_env_files
fi
if [ "$DO_MIGRATE" -eq 1 ]; then
  run_migrate_and_roles
fi
if [ "$DO_STAGE_STUDIO" -eq 1 ]; then
  stage_studio
elif [ "$DO_VERIFY_STUDIO" -eq 1 ]; then
  verify_studio_stage
fi

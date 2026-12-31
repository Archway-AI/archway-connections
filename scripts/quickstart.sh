#!/usr/bin/env bash
set -euo pipefail

# Local 1-command quickstart for Archway Connections (Postgres 18 + db-init + API + Worker).
# Generates missing .env secrets with umask 077 (mode 0600) so compose.quickstart.yml and
# local `pnpm start` / `pnpm worker` run without manual shell exports.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ROOT_DIR}/.env"
EXAMPLE_FILE="${ROOT_DIR}/.env.example"

usage() {
  cat <<'EOF'
Usage: ./scripts/quickstart.sh [options] [-- docker-compose-up-args...]

Options:
  --init-only    Create or populate .env (mode 0600) with random secrets and exit.
  --cdp          Enable optional Composable CDP, JourneyEngine, and Bell Inbox (CONNECTIONS_CDP_ENABLED=1).
  --clickhouse   Enable optional ClickHouse OSS analytics profile (implies --cdp).
  -h, --help     Show this help message.

Any other flags (for example `-d`, `--wait`, `--no-build`) are passed to `docker compose up --build`.
EOF
}

rand_base64_32() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 32 | tr -d '\r\n'
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64"))'
  else
    echo "quickstart: openssl or node is required to generate random secrets" >&2
    exit 1
  fi
}

rand_hex_24() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 24 | tr -d '\r\n'
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))'
  else
    echo "quickstart: openssl or node is required to generate random secrets" >&2
    exit 1
  fi
}

ensure_env_file() {
  umask 077

  local source_file="${ENV_FILE}"
  local created=0
  if [[ ! -f "${ENV_FILE}" ]]; then
    if [[ ! -f "${EXAMPLE_FILE}" ]]; then
      echo "quickstart: missing ${EXAMPLE_FILE}" >&2
      exit 1
    fi
    source_file="${EXAMPLE_FILE}"
    created=1
  fi

  local tmp_file
  tmp_file="$(mktemp "${ROOT_DIR}/.env.quickstart.XXXXXX")"
  trap 'rm -f "${tmp_file:-}"' EXIT

  local has_secret=0
  local has_admin=0
  local has_cron=0
  local updated=0

  local val
  while IFS= read -r line || [[ -n "${line}" ]]; do
    case "${line}" in
      CONNECTIONS_SECRET_KEY=*)
        has_secret=1
        val="${line#CONNECTIONS_SECRET_KEY=}"
        if [[ -z "${val//[[:space:]]/}" ]]; then
          printf 'CONNECTIONS_SECRET_KEY=%s\n' "$(rand_base64_32)" >> "${tmp_file}"
          updated=1
        else
          printf '%s\n' "${line}" >> "${tmp_file}"
        fi
        ;;
      CONNECTIONS_ADMIN_KEY=*)
        has_admin=1
        val="${line#CONNECTIONS_ADMIN_KEY=}"
        if [[ -z "${val//[[:space:]]/}" ]]; then
          printf 'CONNECTIONS_ADMIN_KEY=%s\n' "$(rand_hex_24)" >> "${tmp_file}"
          updated=1
        else
          printf '%s\n' "${line}" >> "${tmp_file}"
        fi
        ;;
      CRON_SECRET=*)
        has_cron=1
        val="${line#CRON_SECRET=}"
        if [[ -z "${val//[[:space:]]/}" ]]; then
          printf 'CRON_SECRET=%s\n' "$(rand_hex_24)" >> "${tmp_file}"
          updated=1
        else
          printf '%s\n' "${line}" >> "${tmp_file}"
        fi
        ;;
      *)
        printf '%s\n' "${line}" >> "${tmp_file}"
        ;;
    esac
  done < "${source_file}"

  if [[ "${has_secret}" -eq 0 ]]; then
    printf 'CONNECTIONS_SECRET_KEY=%s\n' "$(rand_base64_32)" >> "${tmp_file}"
    updated=1
  fi
  if [[ "${has_admin}" -eq 0 ]]; then
    printf 'CONNECTIONS_ADMIN_KEY=%s\n' "$(rand_hex_24)" >> "${tmp_file}"
    updated=1
  fi
  if [[ "${has_cron}" -eq 0 ]]; then
    printf 'CRON_SECRET=%s\n' "$(rand_hex_24)" >> "${tmp_file}"
    updated=1
  fi

  chmod 600 "${tmp_file}"
  if [[ "${created}" -eq 1 || "${updated}" -eq 1 ]]; then
    mv "${tmp_file}" "${ENV_FILE}"
    chmod 600 "${ENV_FILE}"
    if [[ "${created}" -eq 1 ]]; then
      echo "Created ${ENV_FILE} (mode 0600) with generated local secrets."
    else
      echo "Updated ${ENV_FILE} (mode 0600) with missing local secrets."
    fi
  else
    rm -f "${tmp_file}"
  fi
  trap - EXIT
}

INIT_ONLY=0
ENABLE_CDP=0
ENABLE_CLICKHOUSE=0
COMPOSE_UP_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --init-only)
      INIT_ONLY=1
      shift
      ;;
    --cdp)
      ENABLE_CDP=1
      shift
      ;;
    --clickhouse)
      ENABLE_CLICKHOUSE=1
      ENABLE_CDP=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      COMPOSE_UP_ARGS+=("$@")
      break
      ;;
    *)
      COMPOSE_UP_ARGS+=("$1")
      shift
      ;;
  esac
done

ensure_env_file

if [[ "${INIT_ONLY}" -eq 1 ]]; then
  echo "Quickstart .env is ready. Run ./scripts/quickstart.sh or pnpm start."
  exit 0
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "quickstart: docker is required to run compose.quickstart.yml (use --init-only for local Node)" >&2
  exit 1
fi

COMPOSE_ARGS=(-f "${ROOT_DIR}/compose.quickstart.yml" --env-file "${ENV_FILE}")
if [[ "${ENABLE_CLICKHOUSE}" -eq 1 ]]; then
  export CLICKHOUSE_URL="${CLICKHOUSE_URL:-http://clickhouse:8123}"
  COMPOSE_ARGS+=(--profile clickhouse)
fi
if [[ "${ENABLE_CDP}" -eq 1 ]]; then
  export CONNECTIONS_CDP_ENABLED=1
fi

echo "Starting Archway Connections on http://127.0.0.1:${PORT:-8787} (secrets stored in .env, mode 0600)."
exec docker compose "${COMPOSE_ARGS[@]}" up --build "${COMPOSE_UP_ARGS[@]}"

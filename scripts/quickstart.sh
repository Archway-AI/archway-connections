#!/usr/bin/env bash
set -euo pipefail

# Local 1-command quickstart for Archway Connections (Postgres 18 + db-init + API + Worker).
# Generates missing .env secrets with umask 077 (mode 0600) so compose.quickstart.yml,
# docker-compose.prebuilt.yml, and local `pnpm start` / `pnpm worker` run without manual exports.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ROOT_DIR}/.env"
EXAMPLE_FILE="${ROOT_DIR}/.env.example"
TMP_ENV_FILE=""

cleanup() {
  if [[ -n "${TMP_ENV_FILE}" ]]; then
    rm -f "${TMP_ENV_FILE}"
  fi
}
trap cleanup EXIT

usage() {
  cat <<'EOF'
Usage: ./scripts/quickstart.sh [options] [-- docker-compose-up-args...]

Options:
  --init-only    Create or populate .env (mode 0600) with random secrets and exit.
  --prebuilt     Pull and run prebuilt GHCR images via docker-compose.prebuilt.yml
                 (requires public or authenticated GHCR image access for CONNECTIONS_IMAGE_TAG).
  --studio       Enable the optional Operator Studio profile (requires --prebuilt).
  --cdp          Enable optional Composable CDP, JourneyEngine, and Bell Inbox (CONNECTIONS_CDP_ENABLED=1).
  --clickhouse   Enable optional ClickHouse OSS analytics profile (implies --cdp).
  -h, --help     Show this help message.

Any other flags (for example `-d`, `--wait`, `--no-build`) are passed to `docker compose up`.
By default, images are built locally via compose.quickstart.yml (`docker compose up --build`).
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

rand_hex_32() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32 | tr -d '\r\n'
  elif command -v node >/dev/null 2>&1; then
    node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))'
  else
    echo "quickstart: openssl or node is required to generate random secrets" >&2
    exit 1
  fi
}

is_blank_env_value() {
  local v="${1//[$' \t\r\n']/}"
  [[ -z "${v}" || "${v}" == '""' || "${v}" == "''" ]]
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

  TMP_ENV_FILE="$(mktemp "${ROOT_DIR}/.env.quickstart.XXXXXX")"

  local has_secret=0
  local has_admin=0
  local has_cron=0
  local has_studio_csrf=0
  local updated=0

  local line val
  while IFS= read -r line || [[ -n "${line}" ]]; do
    case "${line}" in
      CONNECTIONS_SECRET_KEY=*)
        has_secret=1
        val="${line#CONNECTIONS_SECRET_KEY=}"
        if is_blank_env_value "${val}"; then
          printf 'CONNECTIONS_SECRET_KEY=%s\n' "$(rand_base64_32)" >> "${TMP_ENV_FILE}"
          updated=1
        else
          printf '%s\n' "${line}" >> "${TMP_ENV_FILE}"
        fi
        ;;
      CONNECTIONS_ADMIN_KEY=*)
        has_admin=1
        val="${line#CONNECTIONS_ADMIN_KEY=}"
        if is_blank_env_value "${val}"; then
          printf 'CONNECTIONS_ADMIN_KEY=%s\n' "$(rand_hex_24)" >> "${TMP_ENV_FILE}"
          updated=1
        else
          printf '%s\n' "${line}" >> "${TMP_ENV_FILE}"
        fi
        ;;
      CRON_SECRET=*)
        has_cron=1
        val="${line#CRON_SECRET=}"
        if is_blank_env_value "${val}"; then
          printf 'CRON_SECRET=%s\n' "$(rand_hex_24)" >> "${TMP_ENV_FILE}"
          updated=1
        else
          printf '%s\n' "${line}" >> "${TMP_ENV_FILE}"
        fi
        ;;
      STUDIO_CSRF_SECRET=*)
        has_studio_csrf=1
        val="${line#STUDIO_CSRF_SECRET=}"
        if is_blank_env_value "${val}"; then
          printf 'STUDIO_CSRF_SECRET=%s\n' "$(rand_hex_32)" >> "${TMP_ENV_FILE}"
          updated=1
        else
          printf '%s\n' "${line}" >> "${TMP_ENV_FILE}"
        fi
        ;;
      *)
        printf '%s\n' "${line}" >> "${TMP_ENV_FILE}"
        ;;
    esac
  done < "${source_file}"

  if [[ "${has_secret}" -eq 0 ]]; then
    printf 'CONNECTIONS_SECRET_KEY=%s\n' "$(rand_base64_32)" >> "${TMP_ENV_FILE}"
    updated=1
  fi
  if [[ "${has_admin}" -eq 0 ]]; then
    printf 'CONNECTIONS_ADMIN_KEY=%s\n' "$(rand_hex_24)" >> "${TMP_ENV_FILE}"
    updated=1
  fi
  if [[ "${has_cron}" -eq 0 ]]; then
    printf 'CRON_SECRET=%s\n' "$(rand_hex_24)" >> "${TMP_ENV_FILE}"
    updated=1
  fi

  if [[ "${has_studio_csrf}" -eq 0 ]]; then
    printf 'STUDIO_CSRF_SECRET=%s\n' "$(rand_hex_32)" >> "${TMP_ENV_FILE}"
    updated=1
  fi

  chmod 600 "${TMP_ENV_FILE}"
  if [[ "${created}" -eq 1 || "${updated}" -eq 1 ]]; then
    mv "${TMP_ENV_FILE}" "${ENV_FILE}"
    TMP_ENV_FILE=""
    if [[ "${created}" -eq 1 ]]; then
      echo "Created ${ENV_FILE} (mode 0600) with generated local secrets."
    else
      echo "Updated ${ENV_FILE} (mode 0600) with missing local secrets."
    fi
  else
    rm -f "${TMP_ENV_FILE}"
    TMP_ENV_FILE=""
  fi
}

read_env_port() {
  local key val env_port=""
  while IFS='=' read -r key val || [[ -n "${key}${val}" ]]; do
    val="${val%$'\r'}"
    val="${val%\"}"
    val="${val#\"}"
    val="${val%\'}"
    val="${val#\'}"
    if [[ "${key}" == "PORT" && -n "${val}" ]]; then
      env_port="${val}"
    fi
  done < "${ENV_FILE}"
  printf '%s' "${env_port}"
}

INIT_ONLY=0
PREBUILT=0
ENABLE_STUDIO=0
ENABLE_CDP=0
ENABLE_CLICKHOUSE=0
COMPOSE_UP_ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --init-only)
      INIT_ONLY=1
      shift
      ;;
    --prebuilt)
      PREBUILT=1
      shift
      ;;
    --studio)
      ENABLE_STUDIO=1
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

if [[ "${ENABLE_STUDIO}" -eq 1 && "${PREBUILT}" -ne 1 ]]; then
  echo "quickstart: --studio is only available with --prebuilt (uses docker-compose.prebuilt.yml)" >&2
  exit 2
fi

ensure_env_file

if [[ "${INIT_ONLY}" -eq 1 ]]; then
  echo "Quickstart .env is ready. Run ./scripts/quickstart.sh or pnpm start."
  exit 0
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "quickstart: docker is required to run Docker Compose (use --init-only for local Node)" >&2
  exit 1
fi

if [[ "${PREBUILT}" -eq 1 ]]; then
  COMPOSE_FILE="${ROOT_DIR}/docker-compose.prebuilt.yml"
else
  COMPOSE_FILE="${ROOT_DIR}/compose.quickstart.yml"
fi

COMPOSE_ARGS=(-f "${COMPOSE_FILE}" --env-file "${ENV_FILE}")
if [[ "${ENABLE_STUDIO}" -eq 1 ]]; then
  COMPOSE_ARGS+=(--profile studio)
fi
if [[ "${ENABLE_CLICKHOUSE}" -eq 1 ]]; then
  export CLICKHOUSE_URL="${CLICKHOUSE_URL:-http://clickhouse:8123}"
  COMPOSE_ARGS+=(--profile clickhouse)
fi
if [[ "${ENABLE_CDP}" -eq 1 ]]; then
  export CONNECTIONS_CDP_ENABLED=1
fi

ENV_PORT="$(read_env_port)"
EFFECTIVE_PORT="${PORT:-${ENV_PORT:-8787}}"

if [[ "${PREBUILT}" -eq 1 ]]; then
  echo "Pulling prebuilt Archway Connections images from GHCR (docker-compose.prebuilt.yml)..."
  docker compose "${COMPOSE_ARGS[@]}" pull
  echo "Starting Archway Connections (prebuilt) on http://127.0.0.1:${EFFECTIVE_PORT} (secrets stored in .env, mode 0600)."
  if [[ ${#COMPOSE_UP_ARGS[@]} -gt 0 ]]; then
    exec docker compose "${COMPOSE_ARGS[@]}" up --no-build "${COMPOSE_UP_ARGS[@]}"
  else
    exec docker compose "${COMPOSE_ARGS[@]}" up --no-build
  fi
fi

echo "Starting Archway Connections on http://127.0.0.1:${EFFECTIVE_PORT} (secrets stored in .env, mode 0600)."
if [[ ${#COMPOSE_UP_ARGS[@]} -gt 0 ]]; then
  exec docker compose "${COMPOSE_ARGS[@]}" up --build "${COMPOSE_UP_ARGS[@]}"
else
  exec docker compose "${COMPOSE_ARGS[@]}" up --build
fi

# Local Quickstart & Dogfood Verification

This guide walks through starting Archway Connections locally with Docker Compose and verifying the full progression from a standalone routing install (**Monday**) to optional Composable CDP + Bell Inbox + Campaigns integration (**Month 2 / Month 6**) on the same PostgreSQL 18 database.

## 1. Turnkey Docker Compose Quickstart (Postgres 18 + API + Worker)

```sh
export CONNECTIONS_SECRET_KEY="$(openssl rand -base64 32)"
export CONNECTIONS_ADMIN_KEY="$(openssl rand -hex 24)"

# Monday: routing-only install (zero CDP tables created; /v1/inbox and /admin/.../cdp/* return 404)
docker compose -f compose.quickstart.yml up --build -d
```

The database role setup, privilege manifest commands, and open full-stack startup measurements are described in [Database Architecture](database.md#6-role-setup-and-privilege-manifests).

To enable the optional **Composable CDP, Unified JourneyEngine, and Signed-Token Bell Inbox** on the same database with zero data loss or re-tracking:

```sh
CONNECTIONS_CDP_ENABLED=1 docker compose -f compose.quickstart.yml up -d
```

To add optional **ClickHouse OSS** native analytics & funnel acceleration:

```sh
CLICKHOUSE_URL=http://clickhouse:8123 \
CONNECTIONS_CDP_ENABLED=1 \
docker compose -f compose.quickstart.yml --profile clickhouse up -d
```

### Bounded Compose role smoke

Use an isolated Quickstart project on a Docker host with Node 24+, GNU `timeout`, and the workspace dependencies installed. Run these commands from the repository root with the same exported settings used for startup. Repeat with `CONNECTIONS_CDP_ENABLED=1` for Core+CDP.

```sh
set -e
timeout 300s docker compose -f compose.quickstart.yml up --build -d --wait --wait-timeout 180
timeout 90s node scripts/privilege-smoke.mjs
```

The smoke resolves the API and worker database URLs from Compose and connects through the published PostgreSQL port. It checks each login and active row security before creating two workspaces and committing one API source in each. It verifies scoped reads, cross-workspace isolation, rollback of denied inserts and TEMP denial. Both services see zero probe rows without scope. Only the worker sees both rows with system scope. Each run leaves its two workspaces and sources in this disposable database.

For warm runs, stop the services, keep the images and volumes, and repeat the same commands. Time from the first build or pull through smoke success. Cold and warm Docker timings remain open.

## 2. Automated Dogfood Smoke Check

Against a running Connections server:

```sh
CONNECTIONS_URL="http://127.0.0.1:8787" \
CONNECTIONS_ADMIN_KEY="$CONNECTIONS_ADMIN_KEY" \
pnpm dogfood:smoke
```

Self-contained Monday (`CONNECTIONS_CDP_ENABLED=0`) → Month 2/Month 6 (`CONNECTIONS_CDP_ENABLED=1`) upgrade proof against a fresh PostgreSQL 18 database (spawns real Connections HTTP processes and verifies zero data loss across upgrade):

```sh
DATABASE_URL="postgresql://connections:connections_dev@127.0.0.1:54418/connections" \
pnpm dogfood:smoke -- --spawn
```

What the smoke harness verifies end-to-end over real HTTP:

1. **Paired purchase accuracy:** Browser `purchase_observed` ($24) is held cleanly while signed Commerce `orders/paid` ($25) wins and is delivered once.
2. **Refund accuracy & idempotency:** Two partial refunds ($5 + $7) plus a duplicate retry total $12.00 (`refund_total_minor = 1200`), leaving $13.00 net.
3. **PII-safe explainability:** `GET /admin/v1/workspaces/:slug/orders/:orderId/trace` returns exact amounts and hold reasons with zero raw email/phone/name leakage.
4. **Optional CDP upgrade:** Restarting with `CONNECTIONS_CDP_ENABLED=1` preserves Monday's order trace while unlocking Privacy Firewall enforcement, 30-day Journey dry-run simulation, Signed-Token Bell Inbox (including `action_url` XSS refusal and 401/403/404 tenant isolation), and Campaigns HTTP audience/recipient resolution.

## 3. Optional Live Vendor Sandbox Verification (`test-send`)

With sandbox credentials in the smoke runner environment, `pnpm dogfood:smoke --spawn` binds them to the newly created workspace and exercises real vendor `test-send` endpoints on disabled sandbox destinations (`enabled: false`) so `RUN_WORKER=1` never sends synthetic traffic to live production pixels:

- **Meta Conversions API Test Events:** set `DOGFOOD_META_PIXEL_ID`, `DOGFOOD_META_TEST_EVENT_CODE` (required by Meta CAPI test mode), and `CONNECTIONS_DOGFOOD_META_ACCESS_TOKEN`.
- **GA4 Measurement Protocol DebugView:** set `DOGFOOD_GA4_MEASUREMENT_ID` and `CONNECTIONS_DOGFOOD_GA4_API_SECRET`.
- **Vendor-specific standalone scripts:** `node scripts/verify-meta.ts`, `node scripts/verify-ga4.ts`, `node scripts/verify-google-ads-data-manager.ts`, `node scripts/verify-klaviyo.ts`.

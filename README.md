# archway-connections

[![CI](https://github.com/Archway-AI/archway-connections/actions/workflows/ci.yml/badge.svg)](https://github.com/Archway-AI/archway-connections/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![npm @archwayai/connections-spec](https://img.shields.io/npm/v/%40archwayai%2Fconnections-spec.svg?label=%40archwayai%2Fconnections-spec)](https://www.npmjs.com/package/@archwayai/connections-spec)
![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18-336791.svg)

Open-source Apache-2.0 alternative to Segment and RudderStack. A source sends an event once. The router validates the event, enforces consent and retroactive consent withdrawal, maps payloads, and delivers them to 26 first-party destinations with a delivery log, event inspector, and replay.

![Archway Connections Operator Studio live event inspector](docs/assets/connections-studio.png)

- **Segment protocol compatible.** Collects traffic from Analytics.js, Analytics-Node, Analytics-Swift, and Analytics-Kotlin on `/v1/t`, `/v1/b`, `/v1/i`, `/v1/p`, `/v1/s`, `/v1/g`, and `/v1/a`, plus a temporary Segment cloud relay for zero-downtime migration ([migration guide](docs/migrate-from-segment.md)).
- **Forced PostgreSQL 18 tenant isolation.** Every workspace table runs with `ENABLE` and `FORCE ROW LEVEL SECURITY` and separated least-privilege `connections_runtime` (API) and `connections_worker` (delivery worker) database roles ([database architecture](docs/database.md)).
- **Agent-ready MCP server and CLI.** `@archwayai/connections-mcp` ships 133 tools with read-only and dry-run defaults and two-key Decision Card approval gates for mutations.
- **Optional Composable CDP on the same database.** Flip `CONNECTIONS_CDP_ENABLED=1` to enable profiles, identity resolution, computed traits, audience syncs, journeys, and Bell Inbox with zero data loss, plus optional ClickHouse OSS analytics acceleration.

Apache-2.0. Node 24 LTS or Node 26, pnpm, Hono, Drizzle, PostgreSQL 18.

## Try a change that should be rejected

You reviewed an audience of one. Ada leaves and Bea joins before you save. The count still says one. Should the old review count?

On macOS or Linux, use Node.js 24.11+ (24.x) or 26, pnpm 11 and PostgreSQL 18 with ICU. From the source root, run as a regular user.

```sh
./scripts/demo-audience.sh
```

The [example](packages/server/test/cdp-audience-revision.test.ts) calls the real Connections API in process. It first removes Ada and puts her back, then repeats the same two writes with Bea taking her place. Watch the count stay at one both times. Only the substitution changes the review ID. The demo compares the IDs without printing them.

| Action | Outcome |
| --- | --- |
| Remove Ada and add Ada back | The count and review ID stay the same. |
| Swap Ada for Bea and apply the original review | HTTP 409 `review_changed`. The definition stays unchanged. |
| Review again and save | HTTP 200. The new revision matches only Bea. |
| Repeat the same save | HTTP 409 `revision_conflict`. The saved revision is unchanged. |

The script installs locked dependencies if needed, starts a temporary database on a private Unix socket, then stops it and removes its temporary files. No running database, Docker, Console account or destination is required. If PostgreSQL is outside the usual locations, set `PG_BIN` to its `bin` directory. This example protects a saved audience edit. It sends no messages.

## Try a delivery with a lost reply

You sent a page view to two destinations. Both received it. Neither reply reached your worker. Would you retry both?

```sh
./scripts/demo-audience.sh --delivery
```

Use the same prerequisites as above. The [delivery example](packages/server/test/delivery-recovery.test.ts) runs the worker, Meta and GA4 adapters, Studio counts and settlement API against a temporary database. Synthetic receivers run in memory. No provider credentials or external delivery are involved.

- **One outage.** Meta returns HTTP 503. Only Meta retries after backoff.
- **Two lost replies.** Meta retries with the original event ID. A GA4 page view stays uncertain until the operator matches a receipt. Settling that delivery twice records one decision and sends no further request.

These checks verify local retry decisions. A provider still controls deduplication. Without a matching receipt, leave an uncertain delivery unresolved.

## Stop the worker after receipt

What happens if the worker dies before it can record success?

```sh
./scripts/demo-audience.sh --crash
```

The [interruption test](packages/server/test/delivery-interruption.test.ts) runs with the same prerequisites. A synthetic GA4 receiver records a page view, then stops the child worker before it can acknowledge delivery. The database still says `in_flight`.

The test advances the clock past the lease deadline. A new worker marks the delivery `maybe_delivered` and sends nothing. Match the receipt and the first settlement changes one row. Repeat it and zero rows change. A third worker leaves the receiver at **one request**.

Only the child worker stops. The test keeps the receiver and temporary PostgreSQL instance running. It makes no external requests to GA4.

## Architecture

```mermaid
flowchart LR
    subgraph Sources["Sources"]
        S1["Browser, Mobile, and Server SDKs"]
        S2["Segment SDKs (/v1/t, /v1/b, /v1/i, /v1/p, /v1/s, /v1/g, /v1/a)"]
        S3["Signed Webhooks and Shopify"]
    end

    API["Hono API + Consent Gate (connections_runtime)"]
    PG["PostgreSQL 18 (FORCE RLS, events, deliveries, delivery_log)"]
    WRK["Delivery Worker (connections_worker, SKIP LOCKED, LISTEN/NOTIFY)"]
    OPS["Admin API, Studio, and MCP Server"]

    subgraph Destinations["26 First-Party Destinations"]
        D1["Ad Platforms (10)"]
        D2["Analytics and Product (4)"]
        D3["Messaging, CRM, and Alerts (5)"]
        D4["Warehouses and S3 / Iceberg (5)"]
        D5["Signed Webhooks and Segment Relay (2)"]
    end

    S1 --> API
    S2 --> API
    S3 --> API
    API --> PG
    PG --> WRK
    WRK --> D1
    WRK --> D2
    WRK --> D3
    WRK --> D4
    WRK --> D5
    OPS --> PG
```

## Quickstart

### Docker Compose quickstart

Install Docker with Compose, Bash and OpenSSL. Run the first command below from a clean checkout. It generates local `.env` secrets with `umask 077` (mode `0600`), provisions PostgreSQL 18 with least-privilege roles, and starts the API on `http://127.0.0.1:8787` alongside the background worker.

```sh
./scripts/quickstart.sh               # Postgres 18 + db-init + API + Worker (default CONNECTIONS_CDP_ENABLED=0)
# ./scripts/quickstart.sh --cdp       # Enable optional Composable CDP, JourneyEngine, and Bell Inbox
# ./scripts/quickstart.sh --clickhouse # Add optional ClickHouse OSS analytics acceleration
```

### Send a test event and inspect deliveries

Leave Compose running. In a second terminal at the repository root, use Node.js 24 or 26 and curl to create a workspace and source, then track a page view. The event inspector should show `evt_quickstart_1`. On a fresh workspace the delivery list is empty until you connect a destination.

```sh
set -a && . ./.env && set +a
curl -sf -H "Authorization: Bearer $CONNECTIONS_ADMIN_KEY" -H "Content-Type: application/json" -d '{"slug":"demo","name":"Demo"}' http://127.0.0.1:8787/admin/v1/workspaces
WRITE_KEY="$(curl -sf -H "Authorization: Bearer $CONNECTIONS_ADMIN_KEY" -H "Content-Type: application/json" -d '{"kind":"http","name":"demo-server","default_consent_scope":"analytics"}' http://127.0.0.1:8787/admin/v1/workspaces/demo/sources | node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(0,"utf8")).write_key)')"
curl -sf -H "Authorization: Bearer $WRITE_KEY" -H "Content-Type: application/json" -d "{\"event_id\":\"evt_quickstart_1\",\"event_name\":\"page_view\",\"occurred_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"identity\":{\"instance_id\":\"vis_1\"},\"consent\":{\"scope\":\"analytics\"}}" http://127.0.0.1:8787/v1/track
curl -sf -H "Authorization: Bearer $CONNECTIONS_ADMIN_KEY" "http://127.0.0.1:8787/admin/v1/workspaces/demo/events?limit=5" && curl -sf -H "Authorization: Bearer $CONNECTIONS_ADMIN_KEY" "http://127.0.0.1:8787/admin/v1/workspaces/demo/deliveries?limit=5"
```

### Local Node process

`pnpm start`, `pnpm dev`, `pnpm worker`, and `pnpm prune` load `.env` automatically via Node's `--env-file-if-exists=.env`.

```sh
./scripts/quickstart.sh --init-only   # creates .env (mode 0600) with random secrets; set DATABASE_URL for your Postgres 18 DB
pnpm install
pnpm start                            # API on 127.0.0.1:8787 (RUN_WORKER=1 runs the delivery loop; CONNECTIONS_CDP_ENABLED=1 enables CDP)
pnpm worker                           # long-lived worker: /healthz, /readyz, /metrics (Prometheus) on WORKER_METRICS_PORT
pnpm prune                            # one retention pass (RETENTION_EVENTS_DAYS, RETENTION_DELIVERIES_DAYS, RETENTION_LOG_DAYS)
pnpm dogfood:smoke                    # end-to-end routing-only to Composable CDP upgrade smoke check over HTTP (see docs/dogfood.md)
pnpm chaos -- --events 100000         # chaos and load verification against local Postgres 18 (see docs/load.md)
```

## First-party destinations

`@archwayai/connections-destinations` ships 26 first-party destination adapters registered in `ADAPTERS` (`packages/destinations/src/index.ts`, `packages/destinations/src/growth-wave1.ts`, and `packages/destinations/src/warehouse-sinks/index.ts`). Every adapter includes recorded-response contract fixtures tied to vendor documentation ([adapter reference](docs/destinations.md)).

| Category | Count | Adapters (`type`) |
| --- | ---: | --- |
| Ad platforms | 10 | `meta` (Meta CAPI), `google_ads_data_manager` (Google Ads Data Manager API), `google_ads` (Google Ads `uploadClickConversions`, allowlisted projects), `tiktok` (TikTok Events API 2.0), `reddit_ads` (Reddit CAPI v3), `x_ads` (X Ads CAPI v12), `pinterest_ads` (Pinterest CAPI v5), `snapchat_ads` (Snapchat CAPI v3), `linkedin_ads` (LinkedIn CAPI), `microsoft_ads` (Microsoft Ads UET CAPI) |
| Analytics and product | 4 | `ga4` (GA4 Measurement Protocol), `posthog` (PostHog US, EU, or self-hosted), `amplitude` (Amplitude HTTP V2 US/EU), `mixpanel` (Mixpanel Ingestion and Profiles US/EU) |
| Messaging, CRM, and alerts | 5 | `klaviyo` (Klaviyo Events and Profiles), `braze` (Braze `/users/track` US/EU), `customer_io` (Customer.io Track API v2 US/EU), `hubspot` (HubSpot CRM v3), `slack` (Slack Block Kit) |
| Warehouses and object storage | 5 | `clickhouse` (ClickHouse OSS with bundled DDL), `bigquery_sink` (Google BigQuery), `snowflake_sink` (Snowflake SQL API `MERGE`), `databricks_sink` (Databricks Unity Catalog Delta and Iceberg), `object_storage_sink` (S3, Cloudflare R2, and GCS with NDJSON, Parquet, Iceberg v2, and Delta commits) |
| Webhooks and Segment relay | 2 | `webhook` (Signed HTTP Webhook with HMAC-SHA256 and SSRF guard), `segment` (Temporary Segment cloud forwarding relay) |

Verify the live adapter count directly from source:

```sh
node -e 'import("./packages/destinations/src/index.ts").then(m => console.log(Object.keys(m.ADAPTERS).length))'
```

## Polyglot SDKs

Connections ships TypeScript browser and Node.js packages in `packages/` alongside 6 standalone polyglot SDKs across server and mobile runtimes.

| Runtime | Package / artifact | Path | Highlights |
| --- | --- | --- | --- |
| TypeScript (Browser) | `@archwayai/connections-web` | [`packages/web`](packages/web) | Under 8 KB gzipped, ITP-resilient first-party storage, CMP adapters, edge proxy handler |
| TypeScript (Node.js) | `@archwayai/connections-node` | [`packages/node`](packages/node) | Server client, batching, `Retry-After` backoff, HMAC webhook verification |
| Rust (Server) | `archway-connections-sdk` | [`crates/archway-connections-sdk`](crates/archway-connections-sdk) | Rust 2024 client, typed events, SHA-256 idempotency keys, bounded queue and custom transport |
| Python (Server) | `archway-connections` | [`sdks/python`](sdks/python) | Python 3.11+, zero runtime dependencies, per-request socket deadlines, bounded retries |
| Go (Server) | `sdks/go` | [`sdks/go`](sdks/go) | Go standard library only, bounded queue, context-aware `Flush` and `Close`, redirect refusal |
| React Native (Mobile) | `@archwayai/connections-react-native` | [`sdks/react-native`](sdks/react-native) | ESM and CommonJS, SQLite-ready storage adapter, Bell Inbox, Archway Links |
| Swift (iOS) | `ArchwayConnections` | [`sdks/ios`](sdks/ios) | Swift Package Manager actor client, persistent file queue, APNs registration, Bell Inbox, Links |
| Kotlin (Android) | `sdks/android` | [`sdks/android`](sdks/android) | Android API 26+, `org.json` and file queue, FCM registration, Play Install Referrer, Bell Inbox, Links |

## Public packages

| Package | Path | Distribution | Role |
| --- | --- | --- | --- |
| `@archwayai/connections-spec` | `packages/spec` | Published on npm (`0.3.0`) | Event envelope (`zod` + `./schema.json`), consent gate, Shopify/Pixel/Segment normalizer, person keys, 5-level `ColumnPrivacy` |
| `@archwayai/connections-sdk` | `packages/sdk` | Published on npm (`0.3.0`) | Destination adapter contract (`map`, `send`, `classify`), declarative Actions, Filter AST/DSL, read-only SQL guard, SSRF guard, credential sources, bounded HTTP helper, contract-test kit (`./testing`) |
| `@archwayai/connections-destinations` | `packages/destinations` | Published on npm (`0.3.0`) | All 26 first-party destination adapters, recorded vendor fixtures, ClickHouse DDL, and Parquet/Iceberg/Delta encoders |
| `@archwayai/connections-node` | `packages/node` | Published on npm (`0.2.0`) | Server-side Node.js SDK (`ConnectionsClient`, batching, retries, HMAC webhook verification) |
| `@archwayai/connections-web` | `packages/web` | Published on npm (`0.1.0`) | Zero-dependency browser SDK, CMP adapters (OneTrust, Cookiebot, Consent Mode v2, Shopify), and first-party edge proxy |
| `@archwayai/connections-mcp` | `packages/mcp` | Published on npm (`0.2.0`) | 133-tool MCP stdio server (`io.github.Archway-AI/connections-mcp`) and operator CLI with two-key Decision Card write gates |
| `@archwayai/connections-cdp` | `packages/cdp` | Published on npm (`0.1.1`) | Optional Composable CDP core: dual Postgres 18 / ClickHouse `WarehouseDriver`, `AudienceIR`, 5-level Privacy Firewall, Profiles/IDR, Unified `JourneyEngine`, Rust/WASM scoring, and Bell Inbox |
| `@archwayai/connections-links` | `packages/links` | Published on npm (`0.1.0`) | Owned Universal Links (AASA), Android App Links, branded short URLs, SVG QR codes, and deterministic deferred deep links |
| `@archwayai/connections-studio` | `packages/studio` | Published on npm (`0.1.0`) | Self-contained operator Studio served as one CSP-nonce HTML document for inspection, replay, governance, audiences, and journeys |

- `packages/spec`: the event envelope (`zod`; JSON Schema generated by `pnpm spec:schema`), the consent gate, and the Shopify/Segment normalizer. Differences from other specs live in `docs/spec-alignment.md`.
- `packages/sdk`: the destination adapter contract (`map`, `send`, `classify`), credential sources, HTTP helper, and contract-test kit.
- `packages/destinations`: all 26 first-party adapters, their recorded-response fixtures (each naming the vendor doc it came from), and tests.
- `packages/server`: Hono app, Drizzle schema and migrations, router, worker, and admin API.

## How consent and delivery work

Consent is enforced twice. Before storage, the consent gate strips fields that the event's scope does not permit (marketing identifiers require `marketing`; identity links require `marketing` or `analytics`; `unknown` and `denied` keep neither). At routing time, each destination enforces its own category on top. An event that fails a destination's category is recorded as `blocked_consent` and never sent.

Consent can also drop after an event is queued. An event or batch stating a lower scope records a withdrawal for that person from its `occurred_at` onward. Queued, retrying, and claimed-but-unsent deliveries for destinations the new scope no longer satisfies are stopped with `blocked_consent` ("consent withdrawn") in `delivery_log`. Withdrawals persist per person key so late-arriving events and replays are blocked as well. An event that states no consent (filled by the source default) never withdraws. A send already in flight cannot be recalled, and later events are judged by their own consent.

When a server copy of a purchase arrives before the browser copy and is blocked because consent is `unknown`, a consenting browser copy replaces the blocked delivery and delivers the purchase once with the same `event_id` so the vendor deduplicates it. Fields stripped from the server copy at ingest are not recovered.

The worker claims rows with `FOR UPDATE SKIP LOCKED`, wakes via PostgreSQL `LISTEN`/`NOTIFY`, and renews its lease while slow sends run. Each destination runs its own loop with independent concurrency limits, token-bucket rate limits, `429` / `Retry-After` pauses, and circuit breakers coordinated in PostgreSQL, so one failing vendor pauses only itself. Deliveries to one person at one destination stay ordered (Klaviyo profile before event), with no global ordering bottleneck. `SIGTERM` stops new sends, releases unsent claims, and lets in-flight sends finish. The worker can [route redacted incidents and recoveries to each workspace owner](deploy/single-host/README.md#workspace-alerts) or send shared alerts to `SLACK_WEBHOOK_URL`. Erasure runs via `POST /admin/v1/workspaces/<slug>/erasures`. Single-host systemd deployment files live in `deploy/single-host/`.

On Vercel, schedule `GET /internal/cron/deliver` with `Authorization: Bearer $CRON_SECRET`; it drains the queue for up to 25 seconds per run.

## Verify

```sh
pnpm test:unit                 # spec, sdk, and 26 destination adapter contract fixtures (no database required)
pnpm check                     # typecheck, lint, build, full tests (needs Postgres 18; set TEST_DATABASE_ADMIN_URL), and tarball pack:check
node scripts/verify-meta.ts    # also verify-ga4, verify-google-ads, verify-google-ads-data-manager, verify-klaviyo: uses vendor test mode when credentials exist, else prints "skipped: no credentials"
```

## Docs

- [Migrating from Segment SDKs](docs/migrate-from-segment.md) covers drop-in Segment endpoints, larger server batches, temporary forwarding, and direct handoff.
- [Database architecture (PostgreSQL 18)](docs/database.md) covers UUIDv7 keys, forced tenant RLS, least-privilege roles, migrations, and privilege manifests.
- [Rehearse a worker rollback](docs/recovery-outage.md) runs two local PostgreSQL clusters with independent receipt checks.
- [Rehearse a Klaviyo migration in Studio](docs/studio-klaviyo.md) covers website handoff, warehouse profile changes, consent, recovery, and rollback in an isolated test workspace.
- [Destination amounts](docs/destination-money.md) covers choosing and previewing revenue, order total, and individual refunds for each destination.
- [Creator credit from discount codes](docs/creator-credit.md) covers creators, their codes, and the net-of-refunds attribution report.
- [Signed webhook sources](docs/webhook-sources.md) covers Shopify, Stripe, Zendesk, Gorgias, and paid mobile attribution postbacks.
- [Read-only warehouses](docs/warehouses.md) covers BigQuery, Snowflake, and Databricks connections, Reverse ETL, and audience previews.
- [Computed traits](docs/computed-traits.md) and [scoring](docs/scoring.md) describe how to build and query profile features.
- [Cohort destinations](docs/cohort-destinations.md) covers audience syncs, consent changes, and removal delivery.
- [Workspace contracts, Data Graph, and identity resolution](docs/composable-core.md) covers configuration, privacy, and profile splits.
- [Custom metrics](docs/custom-metrics.md) covers client and server retries, batch collection, and historical imports.
- [Static lists and portable assets](docs/cdp-lists-and-assets.md) covers list membership, mixed audience resolution, and JSON exchange for segments, lists, and journeys.
- `docs/engine-source.md`: connecting the commerce engine and handling server-event consent gaps.
- `docs/spec-alignment.md`: where the event spec differs from other Archway specs.
- `docs/destinations.md`: what each destination maps and the vendor documentation behind it.
- `docs/load.md`: chaos and load proof method, numbers, and limits.
- `deploy/single-host/README.md`: running on one host with systemd, PostgreSQL 18, and ClickHouse over Tailscale, plus backup and restore.
- `docs/dogfood.md`: Docker Compose quickstart, routing-only to Composable CDP upgrade smoke check, and live vendor sandbox `test-send`.
- `docs/clickhouse.md`: ClickHouse analytics copy, tables, deduplication, backfill, delivery-log export, and erasure.

## Design

[DESIGN.md](DESIGN.md) describes how Connections uses the shared Archway frame, sign-in, and design rules. Read it before changing a Studio screen.

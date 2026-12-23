# Changelog

All notable changes to `@archwayai/connections-spec`, `@archwayai/connections-sdk`, `@archwayai/connections-destinations`, `@archwayai/connections-node`, and `@archwayai/connections-mcp` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and all published packages adhere to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- **Profiles (server):** events from the public Shopify app's stores no longer build CDP profiles, also with `CONNECTIONS_CDP_ENABLED=1`. See "Profiles" in `docs/shopify-app-bridge.md`.

### Added
- **Shopify app bridge (server, migration `0015_shopify_shops`):** signed routes under `/v1/host/shopify/shell/` give each Shopify store its own workspace and take its paid orders and refunds. Off until `CONNECTIONS_SHOPIFY_SHELL_SECRET` is set. See `docs/shopify-app-bridge.md`.

## [0.2.0] - 2026-12-13 (`spec`, `sdk`, `destinations` `0.2.0`; `node`, `mcp` `0.1.0`)

### Added
- **Event Spec v1 Convergence (`@archwayai/connections-spec@0.2.0`):** Expanded to 61 canonical events across 9 families (`page`, `commerce`, `lifecycle`, `content`, `system`, `messaging`, `experiment`, `reviews`, `support`), `reconcileEffectiveAt()` clock-skew reconciliation, poison-ID sentinel guards, 5-level Privacy Firewall (`ColumnPrivacy`), and verified paired-shop purchase/refund handling.
- **Server-side Node SDK (`@archwayai/connections-node@0.1.0`):** Batching Fetch/Node.js client with retries, consent-first helpers, Segment-compatible ergonomics, and HMAC webhook signature verification.
- **Agent-first MCP Server & CLI (`@archwayai/connections-mcp@0.1.0`):** 18-tool MCP JSON-RPC 2.0 `stdio` server (`io.github.Archway-AI/connections-mcp`) and `archway-connections` CLI sharing offline filter/SQL validators, read-only inspection, dry-run previews, and two-key Decision Card write gates.
- **Declarative Destinations (`@archwayai/connections-destinations@0.2.0`):** Added Slack, PostHog, HubSpot, and signed Generic HTTP Webhook destinations alongside Meta CAPI, GA4 Measurement Protocol, Google Ads Data Manager & ClickConversions, Klaviyo, and ClickHouse.
- **Subscription Filter AST & DSL (`@archwayai/connections-sdk`):** Added zero-eval, ReDoS-free `FilterNode`, `parseFilterExpression`, `evaluateFilter`, `formatFilterExpression`, and `FilterInputSchema` with prototype-traversal blocking and depth/node bounds; wired `event_filter.when` into destination routing (evaluated post-consent-gate so predicates never branch on unconsented PII).
- **Declarative Action Kit & Destination Manifests (`@archwayai/connections-sdk`):** Added `defineActionDestination`, `describeAdapter`, action-level consent enforcement, per-action grouping, and `dynamicFields` resolvers; upgraded `GET /admin/v1/destinations/catalog` to emit full JSON Schema + action manifests and added `POST /admin/v1/workspaces/:ws/destinations/:id/dynamic-fields/:action/:field`.
- **Reverse ETL SQL Diff Engine (`packages/server/src/retl/`, migration `0007_reverse_etl.sql`):** Added read-only SQL validation (`validateReadOnlySql`), Postgres (`BEGIN TRANSACTION READ ONLY`) and ClickHouse (`readonly=1`) query drivers, zero-PII SHA-256 diff state (`retl_sync_state` with monotonic `removed` tombstones), lease locking, `dry_run` previews, and `/admin/v1/workspaces/:ws/retl/syncs` CRUD + `/run` endpoints feeding the existing consent gate and delivery worker.
- **Universal Ingestion & Segment HTTP Tracking API compatibility:** Added `/v1/page`, `/v1/screen`, `/v1/group`, `/v1/alias`, and `/v1/consent` alongside Segment 1-letter shorthands (`/v1/t`, `/v1/b`, `/v1/i`, `/v1/p`, `/v1/s`, `/v1/g`, `/v1/a`), `{ batch: [...] }` support in `BatchBody`, browser `body.writeKey` fallback, Segment display-name / camelCase-trait / `context.page` / `context.consent.categoryPreferences` normalization, and iOS/Android/Node source inference.
- **`@archwayai/pixel@3.0.0` + `@archwayai/cmp@1.0.0` wire compatibility:** Added `protocol_version: "archway.event.v1"`, `consent.consent_scope`, AppLovin `aleid`/`alart` click IDs, `context.page_title`, `properties.product`/`products` → `items`, `identify`/`group` `properties.traits` extraction into consent-gated `traits`, and live end-to-end Postgres + worker integration tests.
- **Signed Generic HTTP Webhook destination (`webhook`):** Added `webhookAdapter`, `webhookConfig`, `webhookUrlProblem` (HTTPS + private/loopback/metadata/IPv6 SSRF guard + optional allowlist), `signWebhookBody`, and `verifyWebhookSignature` (`t=<unix>,v1=<hex>` with constant-time verification and key rotation support) to `@archwayai/connections-destinations`.

## [0.1.0] - 2026-12-11

### Added
- Prepared `@archwayai/connections-spec@0.1.0`, `@archwayai/connections-sdk@0.1.0`, and `@archwayai/connections-destinations@0.1.0` for public Apache-2.0 distribution on `npmjs.org`.
- Added TypeScript ESM + `.d.ts` build pipeline (`pnpm build`), bundled ClickHouse SQL schema assets in `@archwayai/connections-destinations`, and `@archwayai/connections-spec/schema.json` export.
- Added automated tarball verification (`pnpm pack:check`) validating manifests, rewritten `workspace:` dependencies, OSS hygiene, runtime ESM imports, and `.d.ts` consumer compilation.
- Added SHA-pinned GitHub Actions CI matrix (Node 24 LTS + Node 26 with Postgres 18 service), operator-gated `release.yml`, `.nvmrc`, `NOTICE`, `SECURITY.md`, `CONTRIBUTING.md`, and per-package READMEs.

### Changed
- Standardized public package scopes to `@archwayai/connections-{spec,sdk,destinations}` (keeping `@archwayai/connections-server` private in the workspace).
- Aligned Node engine support to `>=24.0.0` (verified on Node 24 LTS and Node 26).

# Archway Connections — Contributor & Agent Instructions

This file defines contributor and coding-agent engineering rules for the `Archway-AI/archway-connections` repository.
It is separate from [`agent-pack/AGENTS.md`](agent-pack/AGENTS.md), which is the portable merchant/operator MCP agent pack for declarative `archway.connections.config.v1` config management.

Read [`CONTRIBUTING.md`](CONTRIBUTING.md), [`docs/database.md`](docs/database.md), [`SECURITY.md`](SECURITY.md), and [`DESIGN.md`](DESIGN.md) (for Studio UI changes) before modifying those surfaces.

## Local Verification (Matches CI)

Run the fast zero-database checks locally before opening a pull request:

```sh
pnpm typecheck
pnpm lint
pnpm deploy:check && node --test scripts/check-single-host-deploy.test.mjs
pnpm db:static:check && node --test scripts/check-db-contracts.test.mjs
pnpm test:source-grep-ratchet && node --test scripts/check-source-grep-tests.test.mjs
pnpm test:unit
pnpm build && pnpm pack:check && pnpm pack:verify
pnpm --dir apps/studio typecheck && pnpm --dir apps/studio test && pnpm --dir apps/studio build
node scripts/check-single-host-deploy.mjs --verify-studio-stage
```

When PostgreSQL 18 is available (`TEST_DATABASE_ADMIN_URL`):

```sh
pnpm db:schema:check
pnpm test
PRIVILEGE_DISPOSABLE=1 node --test scripts/db-privileges.test.mjs
```

## Rule Table

Every enforced repository rule is paired below with the highest enforcement level that catches violations locally and in `.github/workflows/ci.yml`. Exceptions must sit inline on the offending line with a reason, an expiry date, and human approval. Drop a rule once architecture makes the mistake impossible.

| Rule | Level | Enforced by (file, command, CI job) |
| --- | --- | --- |
| Single-host releases must separate owner (`DATABASE_OWNER_URL`), API (`connections_runtime`, `CONNECTIONS_MIGRATE=0`, `RUN_WORKER=0`), worker (`connections_worker`, `worker.env`, `CONNECTIONS_MIGRATE=0`), and Studio (`studio.env`) credentials, re-assert `setup-app-role.sql` after migrations, stage `.next/static` + `public` into `.next/standalone/apps/studio/`, and never bake `NEXT_PUBLIC_*` into Studio builds | L1 Architecture + L2 CI Gate + L3 Test | `deploy/single-host/deploy-release.sh`, `scripts/migrate-only.mjs`, `scripts/check-single-host-deploy.mjs`, `scripts/check-single-host-deploy.test.mjs` — `pnpm deploy:check`, `node scripts/check-single-host-deploy.mjs --verify-studio-stage` (`static` & `studio` jobs) |
| Core migrations (`packages/server/migrations/*.sql`) must match `meta/_journal.json` 1-to-1 with contiguous `idx`, strictly increasing `when`, zero duplicate 4-digit prefixes, and pure optional-CDP migrations isolated in `packages/server/migrations/cdp/` and registered in `client.ts` | L2 CI Gate + L3 Test | `scripts/check-db-contracts.mjs`, `scripts/check-db-contracts.test.mjs`, `packages/server/test/migration-order.test.ts` — `pnpm db:static:check` (`static` job) & `pnpm test` (`test` job) |
| Every `SECURITY DEFINER` SQL function must pin `SET search_path = pg_catalog`, revoke `PUBLIC` execute in the same migration, and stay 1-to-1 synchronized across `migrations/`, `packages/server/db/schema.sql`, `deploy/single-host/setup-app-role.sql`, and `scripts/privilege-contract.mjs` | L2 CI Gate + L3 Test | `scripts/check-db-contracts.mjs`, `scripts/privilege-contract.mjs`, `packages/server/test/pg-contract-gate.test.ts` — `pnpm db:static:check` (`static` job), `pnpm test` (`test` job), `node --test scripts/db-privileges.test.mjs` (`privileges` job) |
| Every public table must carry `COMMENT ON TABLE`, `ENABLE` + `FORCE ROW LEVEL SECURITY`, and canonical `archway_workspace_isolation` helper policies (no raw `current_setting()`); every view must set `security_invoker = true`; `schema.sql` and `privileges-{core,cdp}.json` must not drift | L1 Architecture + L2 CI Gate + L3 Test | `scripts/db-schema.mjs` (sole dump owner), `scripts/check-db-contracts.mjs`, `packages/server/test/schema-snapshot.test.ts`, `scripts/db-privileges.mjs` — `pnpm db:static:check` (`static`), `pnpm db:schema:check` / `pnpm test` (`test`), `node --test scripts/db-privileges.test.mjs` (`privileges`) |
| Never split `event_id` on `_` directly or omit `refundId` when matching commerce order IDs across TypeScript, PostgreSQL, and ClickHouse; use the single-owner helpers in `packages/server/src/erasure-order-match.ts` | L1 Architecture + L2 Types + L2 Lint + L3 Test | `packages/server/src/erasure-order-match.ts` (`OrderIdRow` requires `refundId`), `eslint.config.js` (`no-restricted-syntax`), `packages/server/src/erasure-order-match.test.ts` — `pnpm typecheck`, `pnpm lint`, `pnpm test:unit` (`static` & `test` jobs) |
| Tests must exercise behavior rather than reading or grepping implementation source files (monotonic ratchet: existing grandfathered count may only decrease) | L2 CI Gate + L3 Test | `scripts/check-source-grep-tests.mjs`, `scripts/source-grep-ratchet-baseline.json`, `scripts/check-source-grep-tests.test.mjs` — `pnpm test:source-grep-ratchet` (`static` job) |
| Published packages (`@archwayai/connections-*`) must ship built ESM + `.d.ts`, `LICENSE`, `NOTICE`, `README.md`, zero `workspace:` specifiers, and zero private scopes or local paths | L2 CI Gate | `scripts/pack-check.mjs`, `scripts/build-packages.mjs` — `pnpm build && pnpm pack:check` (`static` job) |
| Canonical TypeScript hygiene: strict `tsc`, `consistent-type-imports`, no unused vars, and no `console.*` outside CLI/script/test entrypoints | L2 Types + L2 Lint | `tsconfig.json`, `eslint.config.js` — `pnpm typecheck`, `pnpm lint` (`static` job) |
| Least-privilege PG18 role posture (`connections_runtime` denied system scope, `connections_worker` authorized, `TEMP` revoked from `PUBLIC`, `compose.quickstart.yml` split) | L3 Test | `scripts/db-privileges.test.mjs`, `packages/server/test/pg-contract-gate.test.ts`, `packages/server/test/privilege-smoke.ts` — `privileges` & `test` jobs |
| Backup scripts keep PostgreSQL and ClickHouse credentials off process `argv`, enforce `0600`/`0700` permissions, verify archives with `pg_restore --list`, and reject stale pre-`0047` RLS policies | L3 Test | `packages/server/test/backup-script.test.ts`, `packages/server/test/offbox-backup-script.test.ts` — `pnpm test` (`test` job) |
| Studio BFF security headers, CSP, `APP_ORIGIN` fail-closed production check, CSRF write gating (`shouldShowReadOnlyBanner`), and App Router build | L2 Types + L3 Test | `apps/studio/test/security-hardening.test.ts`, `apps/studio/test/studio-ui-logic.test.ts` — `pnpm --dir apps/studio typecheck && pnpm --dir apps/studio test && pnpm --dir apps/studio build` (`studio` job) |
| Keep `DESIGN.md` updated in the same PR when changing Studio screens, and respect Step 5/Step 6 DB rollout windows in `docs/database.md` before retiring legacy RLS readers | L4 Judgment | Operator / PR review (judgment call — no mechanical check) |

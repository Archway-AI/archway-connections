# Database Architecture (PostgreSQL 18)

Archway Connections uses **PostgreSQL 18** as its transactional control plane, delivery queue, privacy ledger, and optional composable CDP store.

## Core Design Principles

### 1. PostgreSQL 18 Native `uuidv7()` Primary Keys
- Primary keys use PostgreSQL 18's built-in `DEFAULT uuidv7()` (`packages/server/src/db/schema.ts` and `packages/server/src/db/cdp-schema.ts`).
- Time-ordered UUIDv7 keys keep B-tree primary-key inserts right-growing, eliminating random UUIDv4 page splits on high-churn tables such as `events`, `deliveries`, `cdp_events`, and `journey_runs` while remaining globally unique and safe to generate without sequence contention.
- All timestamps are stored as `timestamptz` in UTC.

### 2. Fail-Closed `FORCE ROW LEVEL SECURITY`
Every workspace-scoped core and optional CDP table has `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and an `archway_workspace_isolation` policy enforced even against the table owner (`0024_workspace_force_rls.sql`, `0025_enable_force_rls.sql`):

- **Workspace scope (`archway.workspace_id`):** Request handlers bind `SELECT set_config('archway.workspace_id', '<uuid>', true)` and `archway.system_scope = '0'` transaction-locally via `withWorkspaceScope` or `runWithWorkspaceScope` in `packages/server/src/db/client.ts`.
- **System scope (`archway.system_scope = '1'`):** Cross-workspace background workers, migrations, and backup jobs explicitly opt into transaction-local system scope via `withSystemScope` or `runWithSystemScope`.
- **Fail-closed default:** When neither GUC is set, `SELECT`/`UPDATE`/`DELETE` return zero rows and `INSERT` fails with SQLSTATE `42501`. Because `client.ts` carries scope via `AsyncLocalStorage` and issues `BEGIN; SELECT set_config(..., true)` per transaction, session-level GUCs never leak across pooled connections.
- **Security-invoker views:** Views (`consent_withdrawal_times`, `order_attribution_readable`, `cdp_effective_consent`, `cdp_consent_transitions`, `cdp_related.account`, `cdp_related.household`) run with `security_invoker = true` so RLS always evaluates as the calling runtime role.
- **Least-privilege runtime role:** Production deployments apply migrations as the database owner role and run API/worker processes as `connections_runtime` (`NOSUPERUSER NOBYPASSRLS`), provisioned idempotently by `deploy/single-host/setup-app-role.sql`. `connections_runtime` has DML access only on application tables and no access to `drizzle.*`, `public.cdp_schema_migrations`, or RLS/comment administration functions.

### 3. Forward-Only Migrations
All schema evolution is strictly **forward-only** and additive:

- Never edit an already-applied migration or reorder journal timestamps.
- `runMigrations()` invokes `assertNoneSkipped()` before calling Drizzle's migrator: if a build contains an older journal entry (`when < newest_applied`) that never ran on the target database, startup halts immediately instead of silently skipping DDL.
- Destructive changes are staged across releases (add new structure -> dual-write/backfill -> switch readers -> retire in a later migration).
- For large production tables, pre-create indexes `CONCURRENTLY` before running a transactional migration containing `CREATE INDEX IF NOT EXISTS`.

### 4. Core vs. Optional CDP Migration Runners
Connections ships two separate, idempotent migration paths so routing-only deployments never create unused CDP tables:

| Runner | Location | Bookkeeping Table | Scope |
| --- | --- | --- | --- |
| `runMigrations(db)` | `packages/server/migrations/*.sql` + `meta/_journal.json` | `drizzle.__drizzle_migrations` | Core routing, delivery queue, privacy tombstones, compliance certificates, rETL, tracking plans, links, order attribution, creators, and Shopify bridge. |
| `runCdpMigrations(db)` | `packages/server/migrations/cdp/*.sql` (plus guarded dual-run files `0027`–`0029` in `migrations/`) | `public.cdp_schema_migrations` | Optional composable CDP, IDR graphs, computed traits, cohort activation, journeys, in-app inbox, lists, custom objects, and frequency caps (enabled when `CONNECTIONS_CDP_ENABLED=1`). |

Key invariants enforced by `packages/server/test/migration-order.test.ts`:
- `packages/server/migrations/*.sql` maps **1-to-1** with `packages/server/migrations/meta/_journal.json` with **zero duplicate 4-digit numeric prefixes**.
- Pure optional-CDP migrations live under `packages/server/migrations/cdp/` so they never collide with core migration numbers.
- **Backward compatibility:** `cdp_schema_migrations.name` stores the bare historical filename (e.g. `0011_cdp_v1_1a_composable_core.sql`, `0031_cdp_object_feeds.sql`, `0038_cdp_klaviyo_test_jobs.sql`) so existing deployed databases never re-run already-applied CDP migrations.
- Dual-run migrations (`0027`, `0028`, `0029`) guard CDP DDL behind `IF to_regclass('public.cdp_profiles') IS NOT NULL` so they are safe on core-only installs and apply cleanly when CDP is enabled later. After any new CDP migration applies, `runCdpMigrations()` re-invokes `archway_apply_workspace_rls()`, `archway_force_workspace_rls()` (when `workspaces` is forced), and `archway_apply_table_comments()`.

### 5. Catalog Comments & Verified `schema.sql` Snapshot
Every public table carries a `COMMENT ON TABLE` description (managed by `0045_table_comments.sql` and `public.archway_apply_table_comments()`), and the complete schema for a freshly migrated core + CDP PostgreSQL 18 database is checked into **`packages/server/db/schema.sql`**.

Regenerate or verify the snapshot against a local PostgreSQL 18 instance:

```sh
# Regenerate packages/server/db/schema.sql after adding a migration
pnpm db:schema:dump

# Fail if packages/server/db/schema.sql has drifted from migrations
pnpm db:schema:check
```

`scripts/db-schema.mjs` creates a disposable UTC scratch database, runs `runMigrations()` + `runCdpMigrations()`, dumps `--schema-only --no-owner --no-privileges --exclude-schema=drizzle` with PostgreSQL 18 `pg_dump`, and strips volatile `pg_dump` version headers, `\restrict`/`\unrestrict` tokens, and cross-minor `pg_attver` lines for deterministic diffs.

`packages/server/test/schema-snapshot.test.ts` runs in CI on PostgreSQL 18 to enforce both **zero snapshot drift** and **100% `COMMENT ON TABLE` coverage**.

# Database Architecture (PostgreSQL 18)

Archway Connections uses **PostgreSQL 18** as its transactional control plane, delivery queue, privacy ledger, and optional composable CDP store.

## Core Design Principles

### 1. PostgreSQL 18 Native `uuidv7()` Primary Keys
- Primary keys use PostgreSQL 18's built-in `DEFAULT uuidv7()` (`packages/server/src/db/schema.ts` and `packages/server/src/db/cdp-schema.ts`).
- Time-ordered UUIDv7 keys keep B-tree primary-key inserts right-growing, eliminating random UUIDv4 page splits on high-churn tables such as `events`, `deliveries`, `cdp_events`, and `journey_runs` while remaining globally unique and safe to generate without sequence contention.
- All timestamps are stored as `timestamptz` in UTC.

### 2. Fail-Closed `FORCE ROW LEVEL SECURITY` & Role-Gated System Scope
Every workspace-scoped core and optional CDP table has `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and an `archway_workspace_isolation` policy evaluated via canonical scalar-subquery helpers `(SELECT public.archway_workspace_id())` and `(SELECT public.archway_is_system_scope())` (`0024_workspace_force_rls.sql`, `0025_enable_force_rls.sql`, `0047_rls_helpers_and_worker_role.sql`):

- **Canonical scope writers (`0048_canonical_scope_writers.sql`).** Request handlers set only `app.workspace_id` to the workspace UUID and `app.system_scope` to `0`. Authorized system jobs clear `app.workspace_id` and set `app.system_scope` to `1`. Both settings are transaction-local. The core migration runner also sets the historical system flag locally while applying the `0026` backfill under older forced policies. The server and CDP journey runner reject nonblank legacy `archway.*` settings.
- **Canonical-only readers (`0049_retire_legacy_guc_readers.sql`).** Both helper functions and warehouse history policies read only `app.workspace_id` and `app.system_scope` and ignore `archway.workspace_id` and `archway.system_scope`, including malformed values. `public.archway_workspace_id()` trims `app.workspace_id`, returns `NULL` for missing or blank input, and raises `22P02` for an invalid UUID.
- **Database-authorized system scope.** `public.archway_is_system_scope()` trims `app.system_scope`. Missing, blank and `0` return false. Invalid values raise `22023`. A value of `1` returns true only for a member of `connections_worker`, the database owner, an owner of a public table, a superuser or a role with `BYPASSRLS`. The runtime role cannot enable system scope.
- **Safe nested-transaction scoping:** `withWorkspaceScope` and `withSystemScope` reuse an active transaction for identical scope, reject unsafe cross-workspace switching or workspace-to-system escalation on an active transaction, and on savepoint transitions read both prior canonical settings in a dedicated `SELECT` before binding and restore both settings (including empty strings `''`) before `RELEASE SAVEPOINT`.
- **Fail-closed default:** When unscoped, `SELECT`/`UPDATE`/`DELETE` return zero rows and `INSERT` fails with SQLSTATE `42501`. After `BEGIN`, the root transaction in `packages/server/src/db/client.ts` uses a guarded `SELECT` to bind transaction-local settings. The CDP journey runner uses a guarded `DO` block.
- **Narrow `SECURITY DEFINER` pre-auth lookups:** Pre-authentication HTTP lookups (workspace ref resolution, write-key hash auth, shop/webhook source auth, public short links) run through narrow `SECURITY DEFINER` functions (`SET search_path = pg_catalog, pg_temp` + explicit save and restore of canonical scope, revoked from `PUBLIC`, granted only to `connections_runtime` and `connections_worker`), so the HTTP API server never needs `connections_worker` membership.
- **Security-invoker views:** Views (`consent_withdrawal_times`, `order_attribution_readable`, `cdp_effective_consent`, `cdp_consent_transitions`, `cdp_related.account`, `cdp_related.household`) run with `security_invoker = true` so RLS always evaluates as the calling runtime role.
- **Least-privilege role separation (`connections_runtime` vs `connections_worker`):** Both production deployments (`deploy/single-host/setup-app-role.sql`) and `compose.quickstart.yml` (`db-init` -> `connections` + `worker`) run migrations as the database owner role, serve HTTP API traffic as `connections_runtime` (`NOSUPERUSER NOBYPASSRLS`, denied system scope), and run background workers (`pnpm worker`) as `connections_worker` (`NOSUPERUSER NOBYPASSRLS`, authorized for `archway_is_system_scope()`). Neither role has access to `drizzle.*`, `public.cdp_schema_migrations`, `TRUNCATE`, DDL, or RLS/comment administration functions.

The exported `rlsScopeSql` returns a complete guarded `DO` statement for use after `BEGIN`. Callers that previously added a `SELECT` prefix must remove that prefix. A mixed transaction fails with SQLSTATE `22023`.

#### Deployment and rollback

1. Apply primary database migrations through `0049_retire_legacy_guc_readers.sql` as the database owner (`deploy/single-host/deploy-release.sh --migrate`), then re-assert `deploy/single-host/setup-app-role.sql`.
2. Upgrade any remote PostgreSQL warehouse history destinations separately by running `WAREHOUSE_HISTORY_V1_SQL` per [upgrading existing warehouses](warehouse-history.md#upgrade-existing-warehouses-to-canonical-scope-policies), since primary database migrations do not modify remote databases. Verify that legacy `archway.*` settings alone expose zero rows on each target.
3. Verify runtime, journey, backup, and recovery jobs. Use the canonical backup scripts only on databases at `0047` or later so forced RLS does not filter rows during `pg_dump --enable-row-security`. Compare per-workspace counts and content after restore.
4. If rolling back to an older release that still reads legacy `archway.*` settings, apply a forward migration restoring dual readers on every primary and warehouse target before reverting writers, and verify reads and writes on both paths before resuming jobs.

### 3. Forward-Only Migrations
All schema evolution is strictly **forward-only** and additive:

- Never edit an already-applied migration or reorder journal timestamps.
- `runMigrations()` checks the journal before calling Drizzle's migrator: if a build contains an older journal entry (`when < newest_applied`) that never ran on the target database, startup halts immediately instead of silently skipping DDL.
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

Deferred CDP installation runs under the migration advisory lock. For databases with core `0047` or later recorded in the Drizzle ledger, the runner preserves the installed policy functions across historical `0027` and `0028`. It refreshes canonical policies before the `0031` backfill and leaves the readers and pre-auth functions in place. Run core first and use the target release runner for startup, recovery and schema generation.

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

### 6. Role setup and privilege manifests

Role setup revokes database `TEMP` from `PUBLIC`, `connections_runtime`, and `connections_worker`. Revoking it from `PUBLIC` affects every user of a shared database. Grant `TEMP` explicitly to other roles that need temporary tables.

After enabling CDP on a Core database, run `deploy/single-host/setup-app-role.sql` again. Default table grants also apply to views created later; setup removes their write grants and restores `SELECT` access. The default grants for future tables remain in place.

Check a provisioned PostgreSQL 18 database after migrations and role setup. Supply its URL through `PRIVILEGE_TARGET_URL` or `--url`. Set `--owner` to the database owner that ran the migrations and owns the application objects. Quickstart uses the same role for setup. On a single host, add `--setup` for the administrator that ran `setup-app-role.sql`.

```sh
PRIVILEGE_TARGET_URL="$CORE_URL" pnpm db:privileges:check --profile core --owner "$DB_OWNER"
PRIVILEGE_TARGET_URL="$CDP_URL" pnpm db:privileges:check --profile cdp --owner "$DB_OWNER"
PRIVILEGE_TARGET_URL="$SINGLE_HOST_URL" pnpm db:privileges:check --profile core --owner connections --setup postgres
```

The check uses one repeatable-read, read-only snapshot and compares it with `packages/server/db/privileges-core.json` or `packages/server/db/privileges-cdp.json`. When setup runs as a separate administrator, the check requires default privileges for both creators. The database owner still owns Drizzle, application tables, routines and the optional `cdp_related` schema. The reader needs catalog visibility for both logins. A missing role, empty database, contract violation or byte mismatch fails the command.

For regeneration and CI use a disposable PostgreSQL 18 cluster with neither Connections login present. Set `TEST_DATABASE_ADMIN_URL` to its superuser connection and export `PRIVILEGE_DISPOSABLE=1`. Run `pnpm db:privileges:write` for intentional regeneration and review both JSON diffs. Run `node --test scripts/db-privileges.test.mjs` for fresh installs, replay, deferred activation, target checks, drift and service smoke. Each initializer has a 60-second limit.

On a Docker host follow the [bounded Compose role smoke](dogfood.md#bounded-compose-role-smoke).

```sh
timeout 300s docker compose -f compose.quickstart.yml up --build -d --wait --wait-timeout 180
timeout 90s node scripts/privilege-smoke.mjs
```

See [the quickstart guide](dogfood.md) for the launch procedure and smoke verification.

# Receipt: connections RC reconcile with upstream-main and Step 2 FORCE RLS for W0-D

| | |
|---|---|
| Host | `mac-mini.local` |
| Worktree | `/Users/archwayai/Projects/worktrees/connections-rc-rebased` |
| Branch | `feat/connections-cdp-campaigns-parity-rc` (not pushed) |
| Start | `af5b0a0` |
| Upstream merged | `upstream-main` = `38123e15` (11 commits since merge base `597ce43`) |
| Commits added | `cb58fa0` merge commit, `e10d4a1` feat(cdp) |
| Database | PostgreSQL 18.7 (Homebrew), native, `127.0.0.1:54418`. Server `TimeZone` = `America/Chicago` |
| Tooling | node v26.15.0, pnpm 11.6.0 |

Not done, as instructed: no push, no merge into `main`, `base-main` untouched, no nested agents.

## 1. Reconcile with upstream-main

`git merge --no-ff --no-commit upstream-main` reported conflicts in six files. Resolutions:

| File | Resolution |
|---|---|
| `src/db/client.ts` | Upstream's `runCdpMigrations` (system scope, re-applies RLS after a CDP migration), with `0026_cdp_campaigns_parity.sql` replacing `0019` in its list |
| `src/cdp/campaigns-channel-port.ts` | Kept W0-D SMS and push dispatch, and dropped upstream's "email only" refusal. Upstream's `CONNECTIONS_DRY_RUN_ALL` fence now sits in front of every external channel |
| `src/cdp/materializer.ts` | Upstream's `withScopedClient`. W0-D journey enrollment stays in the same transaction (`drizzle(client)` on the scoped client) |
| `src/lifecycle.ts` | Upstream's `runWithWorkspaceScope` around `erasePerson`, keeping the W0-D legacy bare 10-digit phone keys |
| `src/worker-process.ts` | Both sides: W0-D schedules plus upstream's system scope |
| `test/cdp-consent-cte.test.ts` | Both sides: upstream's superuser `t.db` plus the W0-D `v1_consent` source |

These are byte-identical to `38123e15`: `0023_order_attribution.sql`, `0024_workspace_force_rls.sql`, `0025_enable_force_rls.sql`, `canonical-import.ts` (including the #51 `cdp_identities` primary-key lookup), `shadow-fence.ts`, `sources/shopify-shell-bridge.ts`, `Dockerfile` and `.github/workflows/ci.yml`. `lifecycle.ts` keeps all of #51 and adds only the two legacy-phone lines. All five W0-D deliverables are kept: consent/endpoints/profiles, catalog and custom objects, AudienceIR parity, scoring, and the journey runtime.

Migration move: `git mv 0019_cdp_campaigns_parity.sql 0026_cdp_campaigns_parity.sql`. Entry `idx 21 / when 1798171200000 / 0026_cdp_campaigns_parity` was added to `meta/_journal.json` after `0025_enable_force_rls`. References were updated in `client.ts`, `consent-channels.ts` and `cdp-optional-upgrade.test.ts`. `0019` no longer exists. The older `RECEIPT.md` still says 0019; it is a historical record and was left alone.

## 2. Step 2 FORCE ROW LEVEL SECURITY

### 0026 runs from two paths, both safe

- **Core journal** (after 0025): a core-only database has no CDP tables. All CDP DDL in 0026 is inside one `DO $cdp_parity$` block guarded by `to_regclass('public.cdp_profiles') IS NOT NULL`, so on a core-only database 0026 only refreshes the RLS functions. On an upgrade from a 0025 database that has CDP, the block creates the W0-D tables.
- **`runCdpMigrations`** (after 0014): on a fresh install the journal runs before the CDP tables exist, so the W0-D DDL first applies here. Every statement is idempotent.
- `archway_apply_workspace_rls()` and `archway_force_workspace_rls()` are redefined with every 0024 table plus the four tables W0-D creates: `commerce_products`, `commerce_product_variants`, `cdp_custom_object_types` and `cdp_custom_object_records`. (The brief's `custom_object_schemas` is `cdp_custom_object_types` here.) W0-D adds no views. `REVOKE ALL ... FROM PUBLIC` is repeated.
- The file ends with `SELECT public.archway_apply_workspace_rls();` and `SELECT public.archway_force_workspace_rls();`.

### Runtime audit (every query must run in workspace or system scope)

| Path | Finding | Action |
|---|---|---|
| Admin routes: catalog upsert/list, Custom Objects CRUD, batch profile upsert, paged timeline, DOI confirm | All under `/workspaces/:ws/*`. Upstream's `guardWorkspaceRequest` runs them in `runWithWorkspaceScope` | OK |
| `POST /cdp/audiences/count` | **Bug.** Raw `pool.connect()` with no scope, so it counted 0 under FORCE RLS | `withScopedClient` (workspace) with the same REPEATABLE READ READ ONLY and timeouts |
| `runDateJourneySweep` (date-property sweep) | **Bug.** Listed workspaces with no scope, found none, and enrolled nothing | List in `runWithSystemScope`, then read and enroll per `runWithWorkspaceScope` |
| `refreshWorkspaceScores` (scheduled chunked scoring) | **Bug.** Default workspace list had no scope | `runWithSystemScope`. `computeScores` was already workspace-scoped |
| `JourneyEngine`: `runJourneyWorkerCycle`, SMS/push/in-app, coupon, `update_profile`, re-entry, webhook retries | Each run already went through `runWithWorkspaceScope(item.workspaceId, processRun)`. Step flush and pending scan use system scope. `PostgresJourneyRunner` scopes each transaction | OK |
| Audience-trigger enrollment | Runs inside the materializer's scoped client | OK |
| Scheduled cohort syncs | Upstream's `runDueCohortSyncs` / `runCohortSync` are scoped | OK |
| `erasePerson` legacy 10-digit phone erasure | Inside upstream's workspace scope | OK |
| Batch and single-event `finishEvent` withdrawals (legacy keys) | Use the caller's scoped `tx`. Engine single-event goes through scoped `storeEngineEvent` | OK |
| Order attribution vs legacy keys | **Merge interaction.** Upstream checks that the step links every key ingest guards. W0-D made ingest guard the legacy phone key | `guardKeysOf` includes the legacy phone key, so an erasure under the legacy hash also hides the order |

### Shadow fence (`CONNECTIONS_DRY_RUN_ALL`) for JourneyEngine dispatch

| Channel | Before | Now |
|---|---|---|
| Email | Fenced (upstream) | Fenced |
| SMS, push | Upstream refused them as `skipped`. W0-D sent them | Sent live. Fenced in dry run (shadow summary, `dry_run:` send id) |
| Retract | Fenced (upstream) | Fenced |
| Coupon (`allocateCoupon`) | **Not fenced** | Fenced: no request to Campaigns, `dry_run:<key>` placeholder code, id-only shadow summary |
| Journey webhook tile | **Not fenced** | Fenced: no DNS lookup and no call. Logs `webhook_dry_run` and posts ids only (no URL or context) to `/webhook/connections/journey_webhook` |
| In-app feed/modal | Local DB write, no egress | Unchanged |

## 3. Tests

New file: `packages/server/test/w0d-rls-isolation.test.ts` (17 tests). Each isolation and runtime test runs twice: as the table owner (NOBYPASSRLS, bound by FORCE) and as a separate non-owner NOBYPASSRLS role with `setup-app-role.sql` grants.

- Every W0-D table has ENABLE + FORCE + `archway_workspace_isolation`. Drift guard: every public table with a `workspace_id`/`shop_workspace_id` column is forced.
- On a core-only database, 0026 creates no CDP tables, the functions list the W0-D tables, and `runCdpMigrations` then forces them.
- Upgrade from a CDP database at 0025: the core journal applies 0026 and forces the W0-D tables. Two later `runCdpMigrations` calls change nothing.
- With `archway.workspace_id` unset, reads return 0 rows and inserts fail with 42501 on all four tables. Inside workspace A's scope, only A's rows are visible. Cross-workspace inserts get 42501, and cross-workspace updates and deletes touch 0 rows. System scope sees both workspaces.
- JourneyEngine in-app + SMS runs across two workspaces: each Campaigns call, `in_app_messages` row and step log belongs to its own workspace.
- The date-property sweep enrolls each workspace's profiles only into its own journeys. Before the fix, this check failed under FORCE RLS.
- Legacy bare 10-digit phone erasure in A removes A's profile, identity, endpoint and withdrawal and tombstones the legacy hash. B's identical rows stay.
- A legacy-phone withdrawal in A blocks A's late batch event and A's single-event engine order (`blocked_consent`). The same events in B stay `pending`.
- Under the dry-run fence, email, SMS, push and coupon requests reach only the shadow sink, with no message content. A live journey webhook only reaches the shadow sink.

Changes to existing tests:
- `cdp-campaigns-parity.test.ts`: one fixture insert moved to the superuser pool, and the replay `projectEventToCdpAndJourneys` call wrapped in the workspace scope. This is the same pattern upstream used.
- `cdp-optional-upgrade.test.ts`: expects `0026`.
- `helpers.ts`: each throwaway test database gets `ALTER DATABASE ... SET timezone TO 'UTC'`. CI's `postgres:18` image runs in UTC. This host's server runs in `America/Chicago`, which made `main-parity.test.ts` (1 test) and `order-attribution-time-range-backfill.test.ts` (2 tests) fail: they rendered the same instants at `-06`, and Chicago LMT in year 0001. Those tests are upstream's and were not changed by the merge.

## Verification (final head `e10d4a1`, clean tree)

| Command | Result |
|---|---|
| `pnpm typecheck` | `$ tsc -p tsconfig.json`, exit 0, no diagnostics |
| `pnpm lint` | `$ eslint .`, exit 0, no findings |
| `pnpm test` | exit 0: `ℹ tests 3116` · `ℹ suites 386` · `ℹ pass 3115` · `ℹ fail 0` · `ℹ cancelled 0` · `ℹ skipped 1` · `ℹ todo 0` · `ℹ duration_ms 407755` |

The W0-D suite ran in that full run: `✔ W0-D tables under Step 2 FORCE ROW LEVEL SECURITY (PostgreSQL 18)`.

The first diagnostic run, mid-reconcile, had 34 failures: 4 W0-D RLS/fixture failures, 27 guard-keys failures from the legacy-key merge interaction, and 3 timezone failures. All were fixed as described above.

**How the database was reached.** The command ran as `pnpm test`, not `TEST_DATABASE_URL="$TEST_DATABASE_URL" pnpm test`. This session's shell policy needs approval for env-prefixed commands, and the harness does not read `TEST_DATABASE_URL`. `test/helpers.ts` reads `TEST_DATABASE_ADMIN_URL` and defaults to `postgresql://postgres:dev@127.0.0.1:54418/postgres`, which is the native PG18 above. Runtime code runs as the harness's non-superuser NOBYPASSRLS owner role `connections_test_owner`.

### The skipped test

- **File:** `packages/server/test/event-fields.test.ts:20`
- **Test:** `keeps one visitor key and currency-scoped amounts through collection, Postgres and ClickHouse replay`
- **Reason:** the test runs its Postgres half, then calls `ctx.skip(SKIP_MESSAGE)` at line 41 because ClickHouse is not reachable at `http://127.0.0.1:18123` on this host.
- **Same cause, not counted:** node does not count skipped suites as skipped tests. Three whole suites are skipped for the same reason: `clickhouse against a real server` (`packages/destinations/src/clickhouse/adapter.test.ts:229`), `clickhouse sinks` (`packages/server/test/clickhouse-sink.test.ts:23`) and `Shopify customer redaction sweep` (`packages/server/test/shopify-erasure-sweep.test.ts:26`). CI runs them with its ClickHouse service.

## Blockers

None for this scope.

## Remaining owner actions

1. Review and push `feat/connections-cdp-campaigns-parity-rc` (`e10d4a1`) and open or refresh the PR from the Studio under the devex-pr-run / cmux workflow. This host does no GitHub PR operations.
2. Optional: run the suite with ClickHouse up (`docker compose up -d clickhouse`) or let CI run it, to exercise the one skipped test and three skipped suites.
3. Deploy note: on a live upgrade, the core migrator applies 0026 and forces RLS on the four W0-D tables right away. Runtime code needs no other change. `setup-app-role.sql` should be re-run after migrating so `connections_runtime` gets DML grants on the new tables (it loops over `pg_tables`).

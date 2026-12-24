# Receipt: connections RC reconcile with upstream-main and Step 2 FORCE RLS for W0-D

| | |
|---|---|
| Host | `mac-mini.local` |
| Worktree | `/Users/archwayai/Projects/worktrees/connections-rc-rebased` |
| Branch | `feat/connections-cdp-campaigns-parity-rc` (not pushed) |
| Start | `af5b0a0` |
| Upstream merged | `upstream-main` = `38123e15` (11 commits since merge base `597ce43`), then `c6458d30` (#52, #53; see the final section) |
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

## Joint E2E Wire Contract Fix (Defect C)

**Commit:** `edb6794` `fix(cdp): send SMS body and push title+body to Campaigns /internal/channels/send`, on top of `fbc37dc`.

**Cause.** The live 3-repo Joint E2E against `archway-campaigns` `df17818` showed JourneyEngine SMS sends failing with `400 invalid_body`. `HttpCampaignsChannelActionPort` sent `{ channel: "sms" }` with no `body`, and Campaigns' `JourneyChannelSendBodySchema` (`packages/runtime/src/http-api.ts`) requires a non-empty `body` for sms, `title` plus `body` for push, and refuses push-only fields on sms and `media_urls` on push.

**Fix** (`packages/server/src/cdp/campaigns-channel-port.ts`):
- SMS sends `body` = `contextVars.body`, else `contextVars.message`, else `"Update from your store"`, cut to 1600 characters. `media_urls` passes through only as a non-empty array of http(s) URL strings (at most 10, invalid entries dropped). No `title`, `deep_link` or other push field is ever added.
- Push sends `title` (default `"Update from your store"`, at most 200) and `body` (`body`, then `message`, then the default, at most 2000), plus `deep_link` when present. It never sends `media_urls`.

**Engine check (`packages/cdp/src/journey.ts`, `packages/server/src/cdp/journey-worker.ts`).** No code change needed there. A `send_message` node carries only `channel` and `templateVersionId`, so there is no node-level `body`, `message`, `title`, `deep_link` or `media_urls` to forward. The worker already passes the run's personalization-scoped context vars (`graphView("personalization").attributes(contextVars)`) into `ChannelActionPort.send(...).contextVars`, so a rendered `body`, `message`, `title`, `deep_link` or `media_urls` set on the run (for example by a `set_variable` node) reaches the port. No `{{...}}` interpolation exists in the engine, and I did not add any. Without a rendered body the SMS goes out with the default text rather than failing. Whether Campaigns should render the template text itself from `template_version_id` is a Campaigns-side question.

**Tests** (`packages/server/test/cdp-journey-runtime.test.ts`, suite `Campaigns channel port`): the existing wire test now expects SMS `body`. A new test, `meets Campaigns' JourneyChannelSendBodySchema: SMS always carries a non-empty body, push always carries title and body`, covers the body/message/default fallbacks, whitespace-only `body`, `media_urls` filtering and omission when empty, the 1600-character cap, no push-only fields on SMS, and push `title` + `body` defaults with no `media_urls`.

**Fresh verification (head `edb6794`, native PG18):**

| Command | Result |
|---|---|
| `pnpm typecheck` | `$ tsc -p tsconfig.json`, exit 0, no diagnostics |
| `pnpm lint` | `$ eslint .`, exit 0, no findings |
| `pnpm test` | exit 0: `ℹ tests 3117` · `ℹ suites 386` · `ℹ pass 3116` · `ℹ fail 0` · `ℹ cancelled 0` · `ℹ skipped 1` · `ℹ todo 0` · `ℹ duration_ms 393634` |

The skipped test is the same ClickHouse one described above. Not re-run live against Campaigns from this session: the wire shape is checked against the schema in a Campaigns worktree (`campaigns-rc-rebased`), not by a live POST.

## Final RC convergence with upstream-main `c6458d30` (#52 Connections 10x, #53 UNNEST NDJSON)

Start `d78ae1b`. `git merge --no-ff upstream-main` (`c6458d30`, merge base `38123e15`) conflicted in six files.

| File | Resolution |
|---|---|
| `crates/cdp-scoring/src/wasm.rs`, `packages/cdp/wasm/archway_cdp_scoring.wasm` | Upstream's, byte-identical (250k cohort session, `compute_holdout_lift`, 36-wide output frame). See "WASM not rebuilt" below |
| `packages/cdp/src/scoring.ts` | Upstream's base (`createCohortScorer`, exact `RankSketch` quintiles already clamped to 1-5, stratified calibration sample, holdout lift re-export). Added W0-D: `predicted_aov` in `SCORE_KEYS` and `ProfileScore`, a shared `expectedSpend` used by the TS path and derived on the WASM path from the model the kernel returns, and the W0-D reference API (`buildScoringReference`, `scoreProfilesWithReference`, `quintileAmong` with its `[1, 5]` clamp) on upstream's key functions |
| `packages/cdp/src/scoring.test.ts` | Union of both import lists. Both sides' tests run unchanged |
| `packages/server/src/cdp/scores.ts` | Upstream's two-pass exact chunked scorer (keyset chunks, `chunkSize`/`maxProfiles`/`incrementalSince`, currency resolved once per workspace), plus the `predicted_aov` trait |
| `packages/server/migrations/meta/_journal.json` | Upstream `0026_compliance_certificates` kept at `idx 21 / 1798171200000`. Added `0027_cdp_campaigns_parity` at `idx 22 / 1798257600000` |

`admin-crud.ts`, `cohort-sync.ts`, `ingest.ts` and `lifecycle.ts` auto-merged. Typecheck found one merge interaction: upstream's new `lift-routes.ts` narrows `Recipient` on `"not_found"` and then `"erased"`, and W0-D's single `"erased" | "not_found"` variant could not narrow that way. W0-D's `Recipient` now has the two as separate variants. Upstream's code is unchanged.

**Chunked scoring.** W0-D's server chunking (calibrate on the 20,000 profiles with the smallest md5, rank chunks against that sample) is replaced by upstream's exact cohort scorer. Upstream ranks every chunk against the whole cohort, so scores do not depend on the chunk size. The two W0-D server tests were rewritten for upstream's `chunkSize` option and now assert chunk-size invariance and `predicted_aov` on every chunk. **Tradeoff:** a workspace above 250,000 eligible profiles now gets `scoring_cohort_too_large`, as on upstream-main. The W0-D sample path had no limit. The sample-reference functions stay exported from `@archwayai/connections-cdp` for any caller that needs unbounded size.

**WASM not rebuilt.** This session could not run `cargo` (the command needed an approval prompt, and this run is non-interactive). So the binary is upstream's, and `wasm.rs` matches it. `predicted_aov` stays in the Rust crate (`clv.rs` and its tests). The Node wrapper computes it with the crate's exact expression from the kernel's returned model, because AOV depends only on the model and the row's CLV inputs. WASM/TS parity tests pass (max deviation 4.4e-16, and 3.6e-12 on the 25,000-profile chunked cohort). The Rust crate tests were not run.

**Migration `0027_cdp_campaigns_parity.sql`** (was `0026_cdp_campaigns_parity.sql`, `git mv`). References updated in `client.ts`, `consent-channels.ts`, `cdp-optional-upgrade.test.ts` and `w0d-rls-isolation.test.ts`. `0026_compliance_certificates.sql` is byte-identical to upstream.
- `archway_apply_workspace_rls()`: every 0024 table, plus `compliance_erasure_certificates`, `compliance_erasure_fanout`, `commerce_products`, `commerce_product_variants`, `cdp_custom_object_types` and `cdp_custom_object_records`.
- `archway_force_workspace_rls()`: 0026's generic `pg_class` loop over every `relrowsecurity = true` table in `public`, with the same body. No hardcoded array.
- The file still ends with `SELECT public.archway_apply_workspace_rls();` and `SELECT public.archway_force_workspace_rls();`.
- `w0d-rls-isolation.test.ts` now checks that the force function is the catalog loop (no `ARRAY[`). The upgrade test starts from an upstream-main 0026 database (0024 then 0026 replayed, 0027 unrecorded), and checks that both W0-D and compliance tables come out forced. Two other tests had hardcoded counts: `compliance-certificates.test.ts` hardcoded 22 journal entries and now reads the journal, and `scoring-lift.test.ts` hardcoded 13 score keys and now uses `SCORE_KEYS.length`.

### No placeholder SMS or push text (`campaigns-channel-port.ts`)

Checked against Campaigns' current `JourneyChannelSendBodySchema` (`campaigns-rc-rebased`, `packages/runtime/src/http-api.ts:318`). It now accepts an SMS without `body`, or a push without `title`/`body`, when `template_version_id` (a UUID) is given. It renders the stored template with `trigger_props`.

- `"Update from your store"` is gone from SMS and push.
- SMS: `body` = trimmed `body`, else `message`, at most 1600, sent only when present. `media_urls` as before (at most 10 http(s) URLs of at most 2048).
- Push: `title` (at most 200), `body`/`message` (at most 2000) and `deep_link` (at most 2048), each sent only when present. **Choice:** a `deep_link` over 2048 is dropped, not cut, because a truncated link opens the wrong place.
- `trigger_props` = the context vars without `__`-prefixed engine keys, on SMS and push when non-empty.
- Fail closed (`{ sendId: idempotencyKey, status: "skipped" }`, no Campaigns call, also under dry run and when unconfigured):
  - SMS with no body and no UUID `templateVersionId`.
  - Push with no UUID template and not both title and body. **Choice:** stricter than "no text at all" because Campaigns rejects a template-less push missing either field.
- **Choice:** a non-UUID `templateVersionId` is no longer sent on SMS or push, because Campaigns returns 400 for it even when a body is present. Email is unchanged.
- Not changed: the email `subject` fallback `"Update from your store"` (outside this task's SMS/push scope).

Tests (`cdp-journey-runtime.test.ts`, suite `Campaigns channel port`):
1. Explicit `body`/`message` sent, trimmed and capped. Media filtering, including the 10-URL and 2048-character limits.
2. No body plus UUID template: no `body`/`title`, `template_version_id` and `trigger_props` (`coupon_code`) sent, no `__` keys, no placeholder anywhere.
3. No text and no UUID template: `skipped`, zero fetches. Also covers half a push, link-only, dry run and unconfigured.
4. Push `title` 200, `body` 2000, a 2048-character `deep_link` kept, a 2049-character one dropped.

`w0d-rls-isolation.test.ts`: the SMS journey node now uses a UUID template, and the dry-run push carries a title.

### Verification (final tree, native PG18 `127.0.0.1:54418`)

| Command | Result |
|---|---|
| `pnpm typecheck` | `$ tsc -p tsconfig.json`, exit 0, no diagnostics |
| `pnpm lint` | `$ eslint .`, exit 0, no findings |
| `pnpm test` | exit 0: `ℹ tests 3546` · `ℹ suites 486` · `ℹ pass 3545` · `ℹ fail 0` · `ℹ cancelled 0` · `ℹ skipped 1` · `ℹ todo 0` · `ℹ duration_ms 572905` |
| `node --test packages/cdp/src/scoring.test.ts packages/cdp/src/holdout-lift.test.ts` | 13/13 pass |

The skipped test is the same ClickHouse one (`event-fields.test.ts`), and the same three ClickHouse suites are skipped. An earlier full run, made while I ran other PG suites in parallel, had one failure: `worker-ops.test.ts` circuit breaker, "a probe is one row" (9 !== 1). That file and `worker.ts` are byte-identical to upstream. It passed 12/12 alone and passed in the clean final run above. This looks like a timing flake under load.

## Blockers

None for this scope.

## Remaining owner actions

1. Rebuild the WASM with the documented `cargo` commands (`docs/scoring.md`) and run `cargo test` for `crates/cdp-scoring`. This host's session could not run cargo. Expected: the binary is unchanged in behavior, because the frame stays 36 wide.
2. Review and push `feat/connections-cdp-campaigns-parity-rc` and open or refresh the PR from the Studio under the devex-pr-run / cmux workflow. This host does no GitHub PR operations.
3. Optional: run the suite with ClickHouse up, or let CI run it, for the one skipped test and three skipped suites.
4. Deploy note: the core migrator applies `0027` on upgrade. A database that ran this branch's old `0026_cdp_campaigns_parity.sql` re-runs the idempotent `0027` once, under its new name, in `runCdpMigrations`. Re-run `setup-app-role.sql` after migrating.
5. Decide whether workspaces above 250,000 profiles need the sample-reference scoring path wired back in as a fallback.

# Wave 0 Lane D: completion receipt

## Goal

Finish Wave 0 Lane D on `feat/w0d-cdp-campaigns-parity` (base `597ce43509972dc7f83be0522e4d5d2f86386628`):
merge Deliverable 4, fix what the merge and the first PG18 run showed, build Deliverable 5 (the journey runtime),
and verify the whole lane on Postgres 18.

## Result

- Deliverable 4 is merged. Deliverable 5 is built. Both are verified on Postgres 18.
- `pnpm typecheck`, `pnpm lint` and `pnpm test:unit` pass.
- `pnpm test` did **not** finish clean, because the test database stopped during the run. 1,473 tests passed, 14 failed and 150 were cancelled. Every one of the 30 errors is a lost or refused connection to `127.0.0.1:54528`; none is an assertion. The server stopped during `shopify-pixel.test.ts` ("Connection terminated unexpectedly"), and no postgres process listens on 54528 now. I could not start a replacement cluster: it needs a permission I may not grant myself. The suites after that point (shopify-*, skipped-delivery-log, source-*, tracking-plans, warehouse-integration, webhooks, worker*) are therefore not verified at this head. See the owner action below.
- Nothing was pushed or merged upstream. `.wt/` is not staged.

## Commits (this run, on `feat/w0d-cdp-campaigns-parity`)

| SHA | What |
| --- | --- |
| `fd55ff6` | Merge `w0d-d4` (`60fd9a7`): product catalog, custom objects data plane, AudienceIR extensions, exact audience count. No conflicts. |
| `a61516d` | Fix: catalog events kept their product and image links; six PG tests aligned with the merged lane (details below). |
| `9704475` | Deliverable 5: journey runtime. |
| (next commit) | This receipt. |

Earlier lane commits (Deliverables 1 to 3, base to `0265e68`) are unchanged.

## What the first PG18 run found, and what I did

The PG18 suite had not run on this branch before (commit `ec0bb22` says the PG server was down). Six tests failed.

| Test | Cause | Fix |
| --- | --- | --- |
| `cdp-catalog`: price_dropped items | D4 defect. The spec's `Item` schema keeps only the keys it names, so `url` and `image_url` were dropped from stored catalog events. | `catalog-model.ts` now puts `product_url` and `image_url` beside the item. The unit test now checks what `parseEvent` keeps. |
| `cdp-profile-resolve`: key list | D4 added `objects` to the payload. | Added `objects` to the expected keys. |
| `cdp-engine-v1`: cookie withdrawal | `ec0bb22` changed the rule on purpose: a cookie withdrawal no longer ends an explicit email opt-in. The test still expected the old rule. | Assertion follows the rule (email stays `subscribed`, analytics ends). |
| `cdp-activation`: CRM email recheck | Same rule, through `cdp_sync_candidates`. | Last assertion expects the contact to stay (`add`). |
| `cdp-campaigns-parity`: timeline paging | D3 fixture used event ids shorter than the spec's 8-character minimum. | Longer ids, same order. |
| `cdp-scores`: chunk currency | Flaky (2 of 4 runs failed). The one-profile calibration sample is the smallest md5 of two random ids. | The test makes the EUR buyer the sample. 5 of 5 runs pass. |

Proof of origin: at base `597ce43` the activation, engine-v1 and scores files pass. At `0265e68` the activation, engine-v1 and timeline failures already exist.

## Deliverable 5: what changed

- **SMS and push dispatch** (`campaigns-channel-port.ts`). SMS and push go to Campaigns `/internal/channels/send`. SMS adds `channel: "sms"`. Push adds `channel: "push"` and `title`, `body` and `deep_link` from context when set. The email body keeps exactly its old keys. One table holds each channel's fields.
- **Coupon allocation** (`campaigns-channel-port.ts`, `ChannelActionPort.allocateCoupon`). It posts `/internal/coupons/allocate`. A 200 with `{ code }` is allocated, 404 or 409 is an empty pool, and 429, 5xx, a timeout or no configuration defer the tile.
- **One enrollment path** (`journey-enroll.ts`, `enrollJourneyRuns`). Events (bridge), audience changes (materializer) and dates (sweep) all use it. It is one set-based statement per 1,000 profiles:
  - Re-entry unset: once ever per journey and correlation key (as before).
  - `allowReentry: true` or `reentryCooldownSeconds: n`: the profile enters again once its last run has ended and `n` seconds have passed since its last entry. `entry_seq` counts up.
  - `enrollment_key` (new column in 0019, with a partial unique index): a date occurrence enrolls once, even when the journey has no re-entry setting.
  - A race between two enrollments loses on a unique index and is dropped.
- **audience_enter / audience_exit**. The materializer enrolls the profiles of each audience diff into the journeys that start on that audience, inside its own transaction. The result has a new `journeys_enrolled` count.
- **date_property** (`runDateJourneySweep`). The entry tile names `dateProperty: { source: "profile" | "object", field, objectType?, recurrence: "yearly" | "once" }`. The sweep matches the UTC day by text, so a malformed value never matches and never breaks the query. On Feb 28 of a common year, a Feb 29 date matches. Keys are `date:profile.<field>:<day>` and `date:<type>.<field>:<record>:<day>`.
- **assign_coupon tile**. It acts only when the tile is live, and it skips a suppressed profile. A deferred allocation parks the run and retries with the same idempotency key. The code goes into the run context, never into the step log.
- **update_profile tile** (`set: { key: value | null }`). It sets or clears 1 to 50 plain attributes. Identities and secrets (`email`, `phone`, `password` and others) and nested values are refused by the schema. The write takes the erasure locks, checks the tombstone, and commits only while the worker holds the lease. Later splits in the same claim see the new values.
- **Webhook retries**. On 429, 5xx or a network error the run parks and the tile runs again: 30 s doubling to 1 h, never sooner than `Retry-After`, 5 attempts in all. Every attempt carries the same `x-archway-idempotency-key`. After the last attempt the step is `webhook_failed` and the journey goes on.
- **Schedules** (`worker-process.ts`). `CDP_COHORT_SYNC_INTERVAL_MS` runs `runDueCohortSyncs`. `CDP_JOURNEY_DATE_SWEEP_INTERVAL_MS` runs the date sweep. Both are opt-in, need CDP on, and have a floor (10 s and 60 s).
- **Profile merge**. Both merge paths now also leave behind a run whose `enrollment_key` the surviving profile already has. Without this, a merge could fail on the new index.

## Tests added

- `packages/cdp/src/journey-runtime.test.ts` (unit, 8 tests): schema rules for re-entry, audience and date triggers and `update_profile`; `journeyReentryPolicy`; `dateTriggerMatch` including Feb 29; webhook backoff; simulator with `update_profile`.
- `packages/server/test/cdp-journey-runtime.test.ts` (PG18, 10 tests): SMS, push and email payloads; SMS defers; coupon allocate outcomes; event re-entry with a cooldown; audience enter and exit from the materializer; profile and object date sweeps over two years; coupon, profile update and SMS through the worker; erasure during a coupon call; webhook retries with backoff and give-up; schedules.
- I mutated three code paths (re-entry, audience enrollment, 429 retry). Each turned its own test red. Then I reverted them.

## Verification output

Run on PG18 at `127.0.0.1:54528` (`TEST_DATABASE_URL`), at commit `9704475`.

```
$ pnpm typecheck
$ tsc -p tsconfig.json          (no errors)

$ pnpm lint
$ eslint .                      (no findings)

$ pnpm test:unit
ℹ tests 861
ℹ pass 861
ℹ fail 0

$ node --test --test-concurrency=1 packages/server/test/cdp-*.test.ts packages/server/test/security-hardening.test.ts
ℹ tests 203
ℹ pass 203
ℹ fail 0

$ pnpm test                     (the database stopped partway through)
ℹ tests 1638
ℹ suites 223
ℹ pass 1473
ℹ fail 14
ℹ cancelled 150
ℹ skipped 1
ℹ duration_ms 425197
first error:  Test hook "before" at packages/server/test/shopify-pixel.test.ts:33:3 ... "Error: Connection terminated unexpectedly"
then, 29x:    Error: connect ECONNREFUSED 127.0.0.1:54528
assertion failures: 0
```

The full log is `.verify-pnpm-test.log` in the worktree (untracked).

The `cdp-*` run covers migration 0019, scoring, events, consent and profiles, catalog, custom objects, AudienceIR, the journey worker and the journey runtime.

## Follow-ups and owner actions

0. **Operator: rerun `pnpm test` with PG18 up.** Start the PG18 server for `TEST_DATABASE_ADMIN_URL` again, or point that variable at a fresh cluster. Then rerun `pnpm test` at this head, or at least the suites listed under Result. This is the one check this receipt does not close.
1. **Campaigns owner: confirm the contract.** I found no Campaigns contract for these calls in this repo, so the shapes are mine. Confirm `/internal/channels/send` accepts `channel: "sms" | "push"` (no `channel` means email) and push `title`, `body`, `deep_link`. Confirm `/internal/coupons/allocate`: body `{ workspace_id, pool_id, profile_id, flow_id, journey_run_id, node_id, idempotency_key }`, 200 `{ code }`, 404 or 409 for an empty pool, the same code for the same key.
2. **Deploy owner: set the new variables** where wanted: `CDP_COHORT_SYNC_INTERVAL_MS`, `CDP_JOURNEY_DATE_SWEEP_INTERVAL_MS`. I did not touch `deploy/**`.
3. **Behavior change: coupon tiles now need a live status.** Before, `assign_coupon` did nothing and logged `advanced`. A journey that relied on that now logs `skipped_draft` until the tile is set live.
4. **Consent rule split (from `ec0bb22`).** A cookie downgrade keeps an explicit email opt-in for recipient lookup and CRM sync, but the audience compiler and `traits_cache` still drop it. The two updated tests encode this split. Someone should decide whether the compiler should follow.
5. **Scoring (`33e2fbc`).** `predicted_aov` is 0 for a one-order buyer when the calibration sample has no spend in the chosen currency. A null might be better.
6. **Date sweep limits.** It uses the UTC day. A day with no sweep is not made up. It scans the profiles of each date journey (no index on the attribute). When one profile has two records due on the same day, the second enrolls only if the first run has ended.
7. **Manual enrollment.** `PostgresJourneyRunner.enroll` (admin enroll route) still writes `entry_seq = 1` with no re-entry. A second manual enroll of the same profile fails on the unique key, as before.
8. **Naming.** There is one profile tile, `update_profile`. I did not add a second type named `set_profile_attribute`.
9. **Webhook redirects** are refused by the transport and then retried like a network error until the last attempt.

## Not checked

- The non-CDP server suites that run after `shopify-pixel.test.ts` in `pnpm test` (the database outage). Every `cdp-*` suite and security-hardening passed at this head in a separate run (203 of 203).
- No call against a real Campaigns service. All port tests use a recording fetch.
- No load test of the date sweep or of audience enrollment on large workspaces.

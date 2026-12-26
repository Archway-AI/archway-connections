# Evaluate 90-day order forecasts

`POST /admin/v1/workspaces/:ws/cdp/scores/evaluate` replays one journey split in a single read-only PostgreSQL snapshot. Enable CDP and use a workspace admin identity. The route does not write scores, select recipients for delivery, enroll profiles or authorize activation.

```json
{
  "journeyId": "fc9305fe-69d1-4cfa-99dc-f3b7bfaa5346",
  "journeyVersionId": "48bdc6c9-39b8-41b5-91b6-4179466bc916",
  "splitNodeId": "split",
  "forecastAt": "2026-04-01T00:00:00Z",
  "ordersCompleteThrough": "2026-08-01T00:00:00Z",
  "currency": "USD",
  "budgetProfiles": 40,
  "minPredictedOrders": 0.5,
  "minRevenueLiftMinor": 10,
  "maxConversionLoss": 0.02,
  "dry_run": true
}
```

Use a single buyer cohort randomized within 24 hours from the forecast time. Each profile needs exactly one assignment and a prior paid order in the given currency. The route requires a known allocation without a detected sample-ratio mismatch, at least 100 profiles in each arm, at most 20,000 total, and no suppressed or erased participants. A blocked Data Graph returns 403. Missing or invalid cohort evidence returns 409.

Supply `ordersCompleteThrough` only after reconciling the source. This is the caller's assertion of completeness. The API rejects future watermarks, incomplete 90-day windows, and a wholly empty outcome feed. It cannot detect partially missing records or reconstruct the original ingestion times. Late or corrected records can change a replay.

## Read the result

Compare the three replay choices on a fixed snapshot. `policy.no_action` contacts nobody and reports the historical eligible holdout. `policy.randomized` draws without replacement from the same consent and score threshold pool as `policy.selected`. It matches the ranked count in each historical arm. For a repeatable draw, order the cohort by profile ID, assign zero-based positions before filtering and sort by the SHA-256 bytes of `order-replay-v1/<position>`. Changing a future outcome cannot change the draw. Changing the cohort can. The response contains aggregate counts only.

Use the holdout slices to compare how many historical orders the two rules capture at equal budgets. A single simulated draw cannot measure causal lift. The full eligible holdout has a different denominator. Compare its per-profile rate, or use the uniform expected count below. No contacts are sent.

- The count model refits the existing BG/NBD scorer on this cohort's paid purchases strictly before `forecastAt`. The response includes its parameters, engine, revision, Data Graph version and assigned journey revision. This is a retrospective fit on current order records. The stored production model may have trained on a different population.
- `calibration.holdout` compares expected counts with paid orders in the following 2,160 hours, including the forecast instant and excluding the end. The four holdout bands include their lower bounds and exclude their upper bounds. Use mean absolute error to inspect individual forecast error. Treatment counts remain separate because the intervention may have changed them.
- `policy.selected` ranks currently sendable marketing email profiles by forecast, then by profile ID. Both arms use the same rule and share one profile budget. The held-out slice measures order concentration. `uniform_holdout_expected_orders` gives the expected observed count for a uniformly sampled set of the same size from eligible controls. Current consent can change membership. The ranking is descriptive.
- `experiment` applies the existing verified purchase and refund lift check to the **entire** assigned split. Its time window starts at assignment. The thresholds above require a revenue gain above 10 minor currency units per profile and allow up to two percentage points of conversion loss. The split cannot establish the incremental impact of the replayed selection rule. Even a positive review leaves `action` set to `no_action`, exploration at zero and `activation_allowed` false. A prospective randomized test remains necessary.

Run `node --test packages/server/test/score-evaluation.test.ts` with the repository's disposable test database setup.

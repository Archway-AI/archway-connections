# Holdout lift and predictive triggers

Both endpoints are admin routes on a CDP-enabled deployment. Neither sends a message, enrolls a profile or writes data. `mountLiftRoutes(admin, deps, workspaceOf)` in `packages/server/src/cdp/lift-routes.ts` registers them.

## Journey holdout lift

`GET /admin/v1/workspaces/{workspace}/cdp/journeys/{journeyId}/lift?currency=USD&windowDays=30`

| Parameter | Default | Meaning |
| --- | --- | --- |
| `currency` | required | Three uppercase letters. Only verified purchases and refunds in this currency count. |
| `windowDays` | `30` | Days after enrollment that revenue counts, from 1 to 365. |
| `minProfilesPerArm` | `100` | Smallest arm that can report a significant result, at least 2. |
| `asOf` | now | UTC timestamp that ends every observation window. |
| `splitNodeId` | auto | Optional `random_split` node ID. Required when a journey has executed more than one `random_split` node; omitting it on a multi-split journey returns `409 ambiguous_split_node` with `split_node_ids`. |

**Arms.** A profile's arm is its first `random_split` assignment at the selected split node in the journey's `journey_runs`, from the step's `is_holdout` flag. The assignment time is the enrollment time. Later re-entries keep the first arm. Profiles that are now suppressed or erased are left out, and the report counts them under `excluded_profiles`. When a journey contains multiple distinct `random_split` nodes, callers must pass `splitNodeId` so separate experiments are never pooled.

**Verified net revenue.** Only `cdp_events` with `source_trust >= 2` count, so browser and pixel duplicates at trust 1 never add revenue. Each order counts once, at its earliest verified `purchase` event, with `value_minor` as its gross amount. An order counts when that purchase falls between enrollment and the end of the window. Verified `refund` events for the order in the window are subtracted once per `refund_id`, using `refund_minor` when present and `value_minor` otherwise. A cumulative refund snapshot replaces individual refunds when it is larger. An order's net amount never falls below zero. A converter is a profile with positive net revenue.

**Statistics.** Conversion uses a two-proportion z test with a pooled standard error and a Wald 95% interval. Net revenue per user uses Welch's t test with Welch–Satterthwaite degrees of freedom and a Student t 95% interval. P-values are two-sided. They come from closed-form regularized incomplete gamma and beta functions, with no bootstrap or random number generation. A metric is `statistically_significant` when its p-value is below 0.05 and both arms have at least `minProfilesPerArm` profiles. Otherwise the report sets `insufficient_sample` and adds the `insufficient_sample` warning. The primary metric, which sets the top-level `statistically_significant`, is net revenue per user. `incremental_net_revenue_minor` is the per-user lift multiplied by the treatment arm's size, with the same scaling for its interval.

The Rust kernel (`compute_holdout_lift`) and the TypeScript fallback (`computeHoldoutLiftReference`) agree within `1e-9`. The report has per-arm aggregates only: profile counts, converters, gross revenue, refunds, net revenue, revenue per user, lift, intervals and p-values. It contains no profile IDs or attributes.

Unknown journeys and workspaces return `404`. Invalid parameters return `400` with `invalid_lift_options`.

## Predictive triggers

`POST /admin/v1/workspaces/{workspace}/cdp/triggers/evaluate`

The endpoint reads the scores saved by [scoring](scoring.md) and matches them against these thresholds:

| Trigger | Condition | Defaults |
| --- | --- | --- |
| `churn_risk` | `p_alive <= maxPAlive`, `rfm_monetary >= minMonetaryQuintile`, and `engagement_status` in `engagementStatuses` | `0.35`, `3`, `["cooling", "sunset_candidate"]` |
| `reorder_window` | `expected_next_order_days <= windowDays` and `p_alive >= minPAlive` | `7`, `0.5` |

```json
{
  "triggers": {
    "churn_risk": { "maxPAlive": 0.35, "minMonetaryQuintile": 3 },
    "reorder_window": { "windowDays": 7, "minPAlive": 0.5 }
  },
  "channel": "email",
  "limit": 1000
}
```

Every field is optional. Set a trigger's `enabled` to `false` to skip it. `channel` is `email`, `sms`, `push` or `in_app`. `limit` caps matched profiles per page, from 1 to 5000. Pass the response's `next_cursor` as `cursor` to read the next page. `asOf` sets the consent cutoff. `dry_run` is always `true`. A request with `dry_run: false` returns `400`.

Matched profiles then pass the recipient lookup used for delivery: the profile must exist, must not be erased or suppressed, and must hold a current `subscribed` marketing consent on the channel. The response counts the rest under `excluded`. Each candidate has its `profile_id`, `trigger`, a readable `reason`, the scores that matched (`signals`), `recommended_send_hour` (the profile's `best_send_hour`, a local hour), `send_time_confidence`, and `consent_status`. A profile that meets both conditions appears once per trigger. Candidates include no contact details or profile attributes.

Profiles without a paid order have no `p_alive` or `expected_next_order_days`, so they never match. When the workspace Data Graph does not allow every score above for segmentation, the endpoint returns `403` with `scores_blocked_by_data_graph`. Invalid bodies, and bodies that disable both triggers, return `400` with `invalid_trigger_options`.

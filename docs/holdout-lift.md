# Holdout Lift, CUPED, Sequential Testing (mSPRT), and SRM

Connections computes incremental holdout lift inside the Rust/WASM kernel (`crates/cdp-scoring/src/lift.rs`, mirrored in `packages/cdp/src/holdout-lift.ts` within `1e-9` parity) and serves profile-free reports from `GET /admin/v1/workspaces/:ws/cdp/journeys/:journeyId/lift`.

## Query Parameters

| Parameter | Default | Description |
| --- | --- | --- |
| `currency` | required | ISO 4217 3-letter currency code (`USD`, `EUR`, etc.). |
| `windowDays` | `30` | Post-enrollment attribution window (`1..365` days). |
| `minProfilesPerArm` | `100` | Minimum profiles per arm required for statistical significance. |
| `asOf` | server now | ISO 8601 timestamp upper bound for enrollment and purchases. |
| `splitNodeId` | auto | Required when a journey has multiple `random_split` nodes (`409 ambiguous_split_node` otherwise). |
| `cupedLookbackDays` | omitted | Optional pre-enrollment covariate window (`1..365` days) in `[enrolled_at - lookback, enrolled_at)` enabling CUPED variance reduction. |
| `expectedHoldoutShare` | derived from journey graph | Expected holdout traffic fraction in `(0, 1)` for Sample-Ratio Mismatch detection. Automatically derived from the latest `journey_versions.graph_json` split arm weights when omitted. |
| `sequentialAlpha` | `0.05` | Significance threshold (`0.001..0.25`) for always-valid sequential confidence sequences. |

## Statistical Methods

1. **Base Fixed-Horizon Inference:** Pooled two-proportion z-test on conversion rate and Welch's unequal-variance t-test on verified net revenue per user (`source_trust >= 2`, verified refunds deducted, floored at zero per order).
2. **CUPED Variance Reduction (Deng et al.):** Uses pre-enrollment verified net revenue per profile (`X`) as the covariate with pooled regression slope `theta = cov_pooled(Y, X) / var_pooled(X)` (Cauchy-Schwarz clamped so adjusted variance is never negative). Reports `theta`, `variance_reduction_pct`, adjusted lift, adjusted Welch's t/df/p-value/95% CI, and adjusted incremental net revenue.
3. **Sequential Always-Valid Testing (mSPRT, Johari et al.):** Normal-mixture sequential probability ratio test computed in log space (immune to `exp()` overflow) providing an anytime-valid `always_valid_p_value` and matching `(1 - alpha)` `confidence_sequence` for both conversion rate and net revenue per user (using CUPED-adjusted variance when CUPED is active).
4. **Sample-Ratio Mismatch (SRM):** 1-df Pearson chi-squared goodness-of-fit test comparing observed `(treatment, holdout)` enrollment counts against `expected_holdout_share` (`p < 0.001` with `total >= 20`). When SRM fires, `warnings` includes `"srm_detected"` and significance flags are suppressed fail-closed.

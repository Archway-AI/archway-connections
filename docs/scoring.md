# CDP scoring

Send `POST /admin/v1/workspaces/{workspace}/cdp/scores/compute` with an admin key on a CDP-enabled deployment. Omit the body or supply `asOf` (UTC timestamp), `timezone` (IANA timezone), and `currency` (three uppercase letters) as needed. The default cutoff is the database clock and the default timezone is UTC. A valid profile `timezone` attribute overrides that default for the profile's histogram. Scores reflect the latest successful run, including when a historical cutoff is requested.

If the paid-order cohort contains multiple currencies, supply one currency for the RFM and purchase forecasts. Scores use its minor units. Purchases in other currencies still contribute to activity and local-time signals. The response reports the cohort size, number of saved traits, cutoff, write time, currency, engine, and fitted model parameters.

Postgres aggregates the verified order and projected event histories into one feature row per profile. It excludes suppressed profiles, future events, and profiles created after the cutoff. An eligible workspace may have up to 20,000 profiles. The built-in commerce Data Graph defines the source columns for scoring. Requests for custom graphs return `unsupported_scoring_graph` until scoring can honor their source-column policies.

| Scores | Interpretation |
| --- | --- |
| `rfm_recency`, `rfm_frequency`, `rfm_monetary`, `rfm_segment` | Cohort quintiles from 1 to 5, with 5 indicating more recent, more frequent, or higher net spend. Equal inputs share a quintile. Segment labels are `champions`, `loyal`, `potential_loyalist`, `at_risk`, `hibernating`, and `new`. |
| `p_alive`, `predicted_orders_90d`, `predicted_clv_365d`, `expected_next_order_days` | BG/NBD purchase forecasts with Gamma-Gamma spend. CLV is undiscounted. The next-order delay is conditional on the buyer still being active. Profiles with no paid order have null purchase forecasts. A divergent expected delay also produces null. |
| `engagement_score`, `engagement_status` | Saturating score from 0 to 100 based on decayed activity. A score of at least 60 is `active`, a score of at least 20 is `cooling`, and a lower score is `sunset_candidate`. |
| `best_send_hour`, `send_time_confidence`, `send_time_distribution` | Integer local hour, confidence from 0 to 1, and 24 hourly probabilities. Workspace hourly counts form a smoothed prior with the weight of 12 profile observations. Confidence is the fraction of posterior weight drawn from the profile's own observations. The earliest hour wins ties. |

Net spend uses paid orders and matching verified refunds projected into the CDP. Scoring takes source provenance from the stored CDP event so routine router retention does not change the score for the same inputs and cutoff. A verified event can supersede an unverified projection with the same name and ID using the verified event's own profile and properties. An existing projection with a different event name keeps its ID. Refund amounts are applied once per order and refund ID, and an order's net value has a floor of zero. BG/NBD measures repeat purchases after each buyer's first order. Gamma-Gamma fits buyers with positive mean repeat-order spend, with first-order spend supplying the prior when the cohort has no positive repeat spend. Calibration uses deterministic, bounded likelihood searches and falls back to default transaction parameters for sparse cohorts.

Activity uses the last 365 days. Email `message_opened` and `message_clicked` events require the boolean property `verified_human: true` from a trusted source. CDP records trust for refunds and human-email signals from signed commerce engine and internal reverse ETL sources. Public tracking write keys cannot establish that trust. Projections created before provenance was captured remain unverified for scoring. Apple Mail Privacy Protection and bot-marked events are excluded. Site activity uses `session_start` and `session_started`. The half-lives for opens, clicks, sessions, and purchases are 14, 30, 30, and 60 days, with respective weights of 0.1, 0.3, 0.4, and 0.8. These scores describe behavior, and destination consent rules still govern activation.

The run writes the derived values to `cdp_profile_computed_traits` and refreshes the profile trait cache in the same transaction. Scalar scores can be queried with AudienceIR trait conditions under the Data Graph's access policies.

## Build and verify

With Rust and the `wasm32-unknown-unknown` target already installed, run these commands from the repository root.

```sh
cargo test --offline --manifest-path crates/cdp-scoring/Cargo.toml
RUSTFLAGS="--remap-path-prefix=$PWD=. --remap-path-prefix=$HOME=/local -C link-arg=--max-memory=134217728" \
  cargo build --offline --release --target wasm32-unknown-unknown --manifest-path crates/cdp-scoring/Cargo.toml
install -m 644 crates/cdp-scoring/target/wasm32-unknown-unknown/release/archway_cdp_scoring.wasm packages/cdp/wasm/archway_cdp_scoring.wasm
node --test packages/cdp/src/scoring.test.ts
```

The Node package uses the bundled WASM with a TypeScript fallback if the module is unavailable. The parity test requires a real WebAssembly instance, checks discrete values exactly, and compares numeric outputs within an absolute tolerance of `1e-9`.

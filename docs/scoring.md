# CDP scoring

Send `POST /admin/v1/workspaces/{workspace}/cdp/scores/compute` with an admin key on a CDP-enabled deployment. Omit the body or supply `asOf` (UTC timestamp), `timezone` (IANA timezone), and `currency` (three uppercase letters) as needed. The default cutoff is the database clock and the default timezone is UTC. A valid profile `timezone` attribute overrides that default for the profile's histogram. Scores reflect the latest successful run, including when a historical cutoff is requested.

If the paid-order cohort contains multiple currencies, supply one currency for the RFM and purchase forecasts. Scores use its minor units. Purchases in other currencies still contribute to activity and local-time signals. The response reports the cohort size (`scanned`), rescored profiles (`scored`), number of saved traits, cutoff, write time, currency, engine, fitted model parameters, calibration rows, and chunk count.

Postgres aggregates the verified order and projected event histories into one feature row per profile. It excludes suppressed profiles, future events, and profiles created after the cutoff.

## Large cohorts

A workspace may have up to 250,000 eligible profiles. Scoring runs in two passes over keyset-paginated chunks of `chunkSize` profiles (default 10,000, maximum 20,000), so no statement reads or locks more than one chunk. Pass one aggregates every chunk and records the cohort's exact RFM value distributions, its hourly send-time prior and its fitting rows. The model is then fitted once. Pass two scores each chunk against those cohort-wide statistics and saves it. Any chunking of a cohort produces the same scores as one batch: the Rust tests check this bit for bit, and the Node tests check it within `1e-9` of the TypeScript reference.

Up to 20,000 buyers, calibration uses every buyer. Above that, it uses a deterministic stratified sample of 20,000: the buyers sorted by repeat orders, age, recency and spend, taking row `floor(i * n / 20000)` for each `i`. The sample does not depend on row or chunk order. The response's `calibrationRows` reports the rows used. Supply `maxProfiles` (up to 250,000) to refuse larger cohorts with `scoring_cohort_too_large`. Pass one keeps about 280 bytes per profile between passes. The WASM module stays within 128 MiB, and each run uses its own module instance.

`incrementalSince` (UTC timestamp) rescores only profiles with a profile update, order or projected event recorded after that time, plus profiles without saved scores. Pass one still covers the whole cohort, so a rescored profile receives exactly the values a full run would give it. Other profiles keep their saved values, which do not reflect later shifts in cohort ranks or activity decay. Run a full computation periodically.

## Data Graph policy

Scoring honors the workspace Data Graph. The parent model must map `cdp_profiles` and allow `profile_id` for segmentation. The models that map `commerce_orders` and `cdp_events` must allow these fields for segmentation:

- Orders: `order_id`, `profile_id`, `total_minor`, `currency`, `status`, `created_at`.
- Events: `event_id`, `profile_id`, `event_name`, `effective_at`, `properties`.
- Event properties: `order_id`, `refund_id`, `refund_minor`, `value_minor`, `cumulative_refund_minor`, `currency`, `presentment_currency`, `presentment_total_minor`, `channel`, `verified_human`, `is_bot`, `apple_mpp`, `is_mpp`.

Scoring returns `unsupported_scoring_graph` when a graph leaves out any of these fields, blocks it, marks it `secret`, or omits `segmentation` from its allowed uses. A graph that classifies `events.properties` must register each listed property under `eventProperties`. When the parent model omits `timezone`, local hours use the request timezone. Missing or unrecognized profile zones also fall back to the request timezone. UTC and the already validated request zone need no further catalog lookup. PostgreSQL still checks other IANA names, including their daylight saving rules for each event. The built-in commerce graph allows every field.

| Scores | Interpretation |
| --- | --- |
| `rfm_recency`, `rfm_frequency`, `rfm_monetary`, `rfm_segment` | Cohort quintiles from 1 to 5, with 5 indicating more recent, more frequent, or higher net spend. Equal inputs share a quintile. Segment labels are `champions`, `loyal`, `potential_loyalist`, `at_risk`, `hibernating`, and `new`. |
| `p_alive`, `predicted_orders_90d`, `predicted_clv_365d`, `predicted_aov`, `expected_next_order_days` | BG/NBD purchase forecasts with Gamma-Gamma spend. CLV is undiscounted. `predicted_aov` is the Gamma-Gamma expected spend per order; the WASM frame does not carry it, so the Node package derives it from the kernel's model. The next-order delay is conditional on the buyer still being active. Profiles with no paid order have null purchase forecasts. A divergent expected delay also produces null. |
| `engagement_score`, `engagement_status` | Saturating score from 0 to 100 based on decayed activity. A score of at least 60 is `active`, a score of at least 20 is `cooling`, and a lower score is `sunset_candidate`. |
| `best_send_hour`, `send_time_confidence`, `send_time_distribution` | Integer local hour, confidence from 0 to 1, and 24 hourly probabilities. Workspace hourly counts form a smoothed prior with the weight of 12 profile observations. Confidence is the fraction of posterior weight drawn from the profile's own observations. The earliest hour wins ties. |

Net spend uses paid orders and matching verified refunds projected into the CDP. Scoring takes source provenance from the stored CDP event so routine router retention does not change the score for the same inputs and cutoff. A verified event can supersede an unverified projection with the same name and ID using the verified event's own profile and properties. An existing projection with a different event name keeps its ID. Refund amounts are applied once per order and refund ID, and an order's net value has a floor of zero.

For a refund in the buyer's currency, the engine uses the latest trusted purchase with a valid presentment total for that profile and order through `asOf`. A later purchase cannot change that historical conversion. The engine sums refunds in each currency before converting at the order's own two totals. If it cannot match the currency, it reports the refund in `unconvertedRefunds` and leaves net spend unchanged for that refund. Same-currency refunds need no conversion.

BG/NBD measures repeat purchases after each buyer's first order. Gamma-Gamma fits buyers with positive mean repeat-order spend, with first-order spend supplying the prior when the cohort has no positive repeat spend. Calibration uses deterministic, bounded likelihood searches and falls back to default transaction parameters for sparse cohorts.

Activity uses the last 365 days. Email `message_opened` and `message_clicked` events require the boolean property `verified_human: true` from a trusted source. CDP records trust for refunds and human-email signals from signed commerce engine and internal reverse ETL sources. Public tracking write keys cannot establish that trust. Projections created before provenance was captured remain unverified for scoring. Apple Mail Privacy Protection and bot-marked events are excluded. Site activity uses `session_start` and `session_started`. The half-lives for opens, clicks, sessions, and purchases are 14, 30, 30, and 60 days, with respective weights of 0.1, 0.3, 0.4, and 0.8. These scores describe behavior, and destination consent rules still govern activation.

The run writes the derived values to `cdp_profile_computed_traits` and refreshes the profile trait cache in the same transaction. Scalar scores can be queried with AudienceIR trait conditions under the Data Graph's access policies.

## Build and verify

With Rust and the `wasm32-unknown-unknown` target already installed, run these commands from the repository root.

```sh
cargo test --offline --manifest-path crates/cdp-scoring/Cargo.toml
RUSTFLAGS="--remap-path-prefix=$PWD=. --remap-path-prefix=$HOME=/local -C link-arg=--max-memory=134217728" \
  cargo build --offline --release --target wasm32-unknown-unknown --manifest-path crates/cdp-scoring/Cargo.toml
install -m 644 crates/cdp-scoring/target/wasm32-unknown-unknown/release/archway_cdp_scoring.wasm packages/cdp/wasm/archway_cdp_scoring.wasm
node --test packages/cdp/src/scoring.test.ts packages/cdp/src/holdout-lift.test.ts
```

The Node package uses the bundled WASM with a TypeScript fallback if the module is unavailable. The parity tests require a real WebAssembly instance. They check discrete values exactly and compare numeric outputs within an absolute tolerance of `1e-9`, for single batches and for a 25,000-profile cohort scored in 10,000-profile chunks. The lift tests compare WASM and TypeScript within `1e-9`, as an absolute difference up to 1 and a relative difference above it.

## Reproduce a scoring comparison

Each Rust batch constructs a 1,024-point integration grid per repeat frequency. It skips only weights that round to zero and evaluates the integral once per distinct pair of frequency and exact age. Blocks of eight grid points group independent logarithms and exponentials together. Both horizons still accumulate in grid order, including any partial block. Recency and spend still apply to individual rows.

The Rust scorer appends normalized recency, frequency and monetary keys during the first pass. At calibration it sorts each column once, resolves ties at the four quintile boundaries by midrank and releases the keys. A boundary that excludes its tied value starts at the next representable number. This also preserves ranks for values between observed points. The TypeScript fallback sorts each column once and finds the same ranks by binary search.

When a cohort spans pages, Wasm keeps up to 2,048 forecasts keyed by normalized repeat frequency and exact age. When the cache fills, it records up to 2,048 missed keys (32 KiB), counting each key once per page. For each distinct key missed on multiple pages in that sample, it frees one unused slot if available. This lets later pages reuse forecasts even when the first pages contain only unique ages. It keeps every forecast used during the sample.

Wasm also retains the first 32 integration grids by frequency, up to 512 KiB of grid nodes. This saves setup work on short pages even when every purchase age is distinct. The integral still runs for each new age. Further frequencies use a temporary grid. Starting a new calibration clears both caches. Single-page scoring bypasses them.

The score writer also decodes each profile's JSON once for both the trait rows and profile cache.

Use three independent source trees with their own frozen dependency installs. Keep the pre-change build intact, use this checkout as the candidate and make a disposable copy of the candidate with just `packages/cdp/wasm/archway_cdp_scoring.wasm` moved outside the tree. From the candidate, set `TEST_DATABASE_ADMIN_URL` to a disposable PostgreSQL database at `127.0.0.1` with database name `postgres`. Run `node scripts/scoring-benchmark.mjs /path/to/original /path/to/fallback`.

The script checks the server package resolution, binary hashes, active engine, calibrations, persisted scores and profile caches. Round zero warms all three variants. Compare elapsed times for rounds one through six, one per execution order. The API measurements cover the in-process HTTP handler and local database. Cohort measurements include frame conversion, calibration and reading every score. The mixed 10,000-row cohort uses 8,000 whole-day ages and 2,000 fractional ages, evenly distributed across five repeat frequencies. Compare it with the repeated and fractional controls to see how the distribution affects performance. Node CPU excludes PostgreSQL and RSS is shared across variants. Synthetic timings cannot predict throughput for a customer workspace.

To roll back, restore the previous package and matching server revision together and restart the process. Node caches its module choice. Verify the returned engine and compare a fixed cohort and its cached traits with the prior run. A missing binary at startup exercises the TypeScript fallback only.

The module embeds standard-library paths that include the rustc commit hash, so its bytes depend on the Rust toolchain. The crate's own source paths are relative. See [holdout lift](holdout-lift.md) for the experiment and trigger APIs that read these scores.

# Dual-run parity diff and one-command cutover

Run the incumbent (Segment, RudderStack or Elevar) and Archway side by side on live traffic. Diff the two event streams event by event. When the diff is ready, synthesize one cutover bundle: an ordered plan, a fail-fast bash script and an instant rollback.

Both steps are pure, deterministic and offline. Neither one changes a workspace. The shadow parity report (`computeShadowParityReport`) compares samples. The dual-run diff compares live streams joined event by event.

## `diffDualRunEvents(incumbentStream, archwayStream, options?)`

Source: `packages/sdk/src/migration/dual-run-diff.ts`.

### Input

A stream is a list of events or `{ events: [...] }`, at most 100,000 events. `DualRunEventSchema` is the shadow parity event shape plus four fields:

| Field | Type |
| --- | --- |
| `occurred_at`, `received_at` | ISO 8601 datetime with offset |
| `destination` | string |
| `properties` | JSON object, at most 4 levels deep and 200 keys per object |

The schema is strict. An unknown key makes the stream invalid, and the diff is `blocked` with `invalid_stream`.

`DualRunDiffOptionsSchema` is also strict. An unknown option throws.

| Option | Default | Meaning |
| --- | --- | --- |
| `incumbent` | none | `segment`, `rudderstack` or `elevar` |
| `maxCountDriftPpm` | 5,000 | Per event name: (Archway delivered + intentional blocks - incumbent) / incumbent |
| `maxRevenueDriftPpm` | 1,000 | Per kind and currency, in minor units |
| `maxMissingRatePpm` | 2,000 | Unexplained missing events, extra events and failed deliveries |
| `maxLatencySkewMs` | 60,000 | p95 of the `received_at` gap on joined events |
| `maxPropertyDriftRatePpm` | 10,000 | Per (event name, property key) |
| `maxSampleDiffs` | 25 (max 100) | Size of `sample_diffs` |

### Join

1. Join on `event_id`.
2. For events still unjoined, join purchases and refunds on (canonical name, `order_id`). This pairs a browser purchase with its server copy when the two pipelines assigned different event IDs. All purchase names (`purchase`, `purchase_observed`, `order_completed`) count as `purchase`.

Other events never join on `order_id`.

### Output (`DualRunParityDiff`)

| Field | Content |
| --- | --- |
| `verdict` | `ready_for_cutover`, `review_required` or `blocked` |
| `readiness_score_0_100` | Joined share of the larger stream, minus 25 per blocker and 5 per review. Capped at 49 when blocked and 89 when review is required. |
| `summary` | Event totals, joins by event ID and by order ID, missing, extra, intentional privacy blocks, `unexplained_missing_ppm` |
| `delivery` | Archway `delivery_status` counts and `error_rate_ppm` |
| `event_deltas` | Per canonical event name |
| `revenue_deltas` | Per kind and currency: totals, drift ppm, tax and shipping totals, causes |
| `identifier_parity` | Per input (`email`, `phone`, `click_id:<type>`): presence, matches, mismatch causes |
| `consent_divergence` | Intentional blocks, gate violations, scope mismatches |
| `property_drifts` | Per (event name, key path): missing, extra, type mismatch and value mismatch counts. At most 500 rows; `property_drifts_truncated` counts the rest. |
| `latency_skew_ms` | `compared`, `p50`, `p95`, `max` (nearest rank) and `breaches` |
| `sample_diffs` | Deduplicated examples: event name, kind, cause, numeric delta and count |
| `blockers`, `reviews` | Findings with a code, a subject and a count |
| `auto_rollback_triggers` | Thresholds for `delivery_error_rate_ppm`, `revenue_drift_ppm`, `missing_event_ppm` and `consent_gate_violations`, each with the observed value |
| `diff_sha256` | SHA-256 of the canonical JSON of every other field |

The digest does not depend on input order when event IDs are unique.

### Consent

An Archway `blocked_consent` event is an intentional privacy block unless it carries a marketing grant (`consent_gate_blocked_granted_events`) or the incumbent copy did (`consent_signal_lost`). An incumbent event that Archway never emitted, with consent `denied`, is also an intentional block. Archway delivering an event that the incumbent recorded as denied is a `consent_conflict`. Intentional blocks are left out of the missing rate, revenue, identifier parity and property drift.

### Privacy

The diff never contains a raw email, phone number, IP address, click ID value, identity hash, order ID or property value. Hashes are compared in memory to classify mismatches as `gmail_dot_plus_normalization`, `case_or_whitespace`, `phone_e164_format` or `unexplained`. A property key segment that looks like an email, a long digit run or a hash becomes `[redacted]`.

## `synthesizeCutoverPlan(input)`

Source: `packages/sdk/src/migration/cutover-synthesis.ts`.

### Input (`CutoverSynthesisInputSchema`, strict)

| Field | Rule |
| --- | --- |
| `incumbent` | `segment`, `rudderstack` or `elevar` |
| `workspace_id` | Workspace UUID or slug |
| `config_sha256` | 64 hex characters: the `content_sha256` of the reviewed config |
| `dual_run_diff` | A `DualRunParityDiff`, unmodified |
| `cutover_targets` | `cutover_targets` from an importer. `segment_handoff` needs a relay, a Segment target and an Archway destination. `direct_enable` needs an Archway destination. |
| `canary_pct` | Integer 1 to 100, default 10 |
| `soak_minutes` | Integer 5 to 1,440, default 60 |
| `min_canary_deliveries` | Integer 1 to 1,000,000, default 1. Post-soak health checks fail closed unless at least this many deliveries settled. |
| `secrets_env_confirmed` | Default `false`. Set it after a human confirms every `required_secrets` env var is provisioned on the server. |

Invalid input throws.

### Fail closed

`status` is `ready` only when every preflight check passes:

| Check | Passes when |
| --- | --- |
| `parity_digest_intact` | `diff_sha256` matches the diff body, so an edited verdict is caught |
| `parity_verdict_ready` | The verdict is `ready_for_cutover` |
| `zero_consent_blockers` | No consent-gate violation and no consent blocker |
| `secrets_env_confirmed` | The input says so |
| `cutover_targets_present` | At least one target is `segment_handoff` or `direct_enable` |
| `config_digest_match` | Checked by the script at run time (`at_run`) |

Otherwise `status` is `held`, and `held_by` lists the failing checks and every parity finding as `parity:<code>`. A held bundle has only read-only preflight steps. It has no rollback steps, and `one_command_script` is `null`.

### Phases

`preflight`, `canary`, `handoff`, `verify` and `retire_incumbent`, in that order. Steps are numbered across the whole bundle. Each step has `order`, `action`, `decision_card` and `detail`, and may have `api`, `mcp_tool`, `body` and `cli_command`. Destination IDs appear as `{id of "<name>"}` placeholders.

Archway has no API that splits traffic by percent. So `canary_pct` is the share of switchable targets moved in the first wave, rounded up to at least one. Targets go in order of incumbent destination name. A canary target switches with the existing APIs:

- `segment_handoff`: `POST /admin/v1/workspaces/{workspace}/destinations/{relay}/segment-handoff`. A preview returns a revision. Applying with that revision moves the target in one transaction.
- `direct_enable`: `PATCH /admin/v1/workspaces/{workspace}/destinations/{id}` with `{ "enabled": true, "test_mode": false }`.

The canary soaks for `soak_minutes`. Then the remaining targets switch, and `verify` soaks again. `retire_incumbent` lists the manual steps in the incumbent.

### `one_command_script`

The script uses bash 3.2+, `curl` and `node`. It reads `ARCHWAY_ADMIN_KEY` and `CONNECTIONS_URL` from the environment and contains no secret or PII. It passes the key to curl on a file descriptor, so the key never appears in the process list. It runs with `set -euo pipefail` and stops on the first failure:

1. It compares the `x-archway-config-sha256` header of `GET config/export` with `config_sha256`.
2. It resolves each destination ID by exact name and checks each destination's preflight health (`needs_reauth`, `paused`, and error rate when present) over `HEALTH_HOURS = ceil(soak_minutes / 60)` (clamped to 1..24h).
3. It switches the canary, sleeps, and checks post-soak health over `HEALTH_HOURS`. The post-soak check fails closed on reauth, pause, `success_rate === null` (zero settled deliveries), fewer than `min_canary_deliveries` settled deliveries, retries-only queues, or an error rate above the `delivery_error_rate_ppm` trigger.
4. It switches the rest, sleeps, and runs the same post-soak fail-closed health check on every switched destination.

After the first switch, any failure, Ctrl-C or failed health check rolls back every switched target in reverse order. The script enforces the error-rate trigger itself. The revenue, missing-event and consent triggers need a fresh diff: run `connections_dual_run_parity_diff` on post-cutover traffic and roll back if any value exceeds its threshold.

### `rollback_plan`

`steps` lists the rollback steps in reverse switch order. Handoffs go back to the relay, and direct destinations are disabled with a note to turn the incumbent back on. `auto_rollback_triggers` is copied from the diff.

`bundle_sha256` is the SHA-256 of the canonical bundle, script included.

## MCP tools

`createMigrationTools(deps)` in `packages/mcp/src/migration-tools.ts` registers each tool only when its dependency is injected. Both are read-only (`readOnlyHint: true`, `openWorldHint: false`), and both input schemas are strict.

| Tool | Dependency | Returns |
| --- | --- | --- |
| `connections_dual_run_parity_diff` | `diffDualRunEvents` | `{ status: <verdict>, diff }`. Input: `incumbent`, `incumbent_stream`, `archway_stream`, optional `thresholds`. |
| `connections_synthesize_cutover` | `synthesizeCutoverPlan` | `cutover_ready` with the bundle and one high-risk Decision Card per switching step, each bound to `bundle_sha256`. `cutover_held` with the bundle and no cards. `invalid` with issue paths and codes (never values) when the diff fails its schema. |

Studio wires both dependencies, the barrel exports and the tool counts.

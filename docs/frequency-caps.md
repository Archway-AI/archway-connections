# Frequency caps and quiet hours

A workspace frequency cap policy limits how many journey messages one profile gets, how close together they come and when they may arrive. The journey worker checks the policy before every `send_message` node. A capped message waits; it is never dropped. The feature needs a CDP-enabled deployment.

`packages/cdp/src/frequency-cap.ts` holds the pure engine: the policy schema and the verdict. `packages/server/src/cdp/frequency-cap-runtime.ts` stores policies and sends in PostgreSQL and defines the Admin API. `packages/server/src/cdp/journey-worker.ts` applies it.

## Policy

One policy per workspace. Example:

```json
{
  "rules": [
    { "id": "email_daily", "scope": "email", "maxSends": 2, "windowSec": 86400 },
    { "id": "weekly_total", "scope": "all_channels", "maxSends": 7, "windowSec": 604800, "allowTransactionalOverride": true }
  ],
  "cooldownSec": { "all_channels": 3600, "sms": 86400 },
  "quietHours": { "startHour": 21, "endHour": 8, "timezone": "America/New_York" }
}
```

| Field | Meaning |
| --- | --- |
| `rules` | At most 50, with unique `id`s. A rule allows `maxSends` (1 to 10,000) in any rolling window of `windowSec` (1 second to 366 days). `scope` is `all_channels`, `email`, `sms`, `push` or `in_app`. An `all_channels` rule blocks with reason `global_cap`, a channel rule with `channel_cap`. |
| `allowTransactionalOverride` | Default `false`. When `true`, a transactional send ignores the rule, and the rule does not count transactional sends. |
| `cooldownSec` | The minimum gap after the last non-transactional send, across all channels or on one channel. Blocks with reason `cooldown`. |
| `quietHours` | No non-transactional send from `startHour` (inclusive) to `endHour` (exclusive), local time in `timezone`, an IANA zone. A start after the end wraps past midnight. The wait is correct across DST changes. Blocks with reason `quiet_hours`. |

A transactional send skips quiet hours and cooldowns, and skips only the rules that allow the override.

The stored policy always carries the workspace's own id. A body with another workspace's `workspaceId` is refused. Unknown keys are refused.

## Journey worker

For each `send_message` node that is live or manual, after the erasure, lease and suppression checks:

1. The node's channel maps to a cap channel: `email`, `sms` and `push` to themselves, `in_app_feed` and `in_app_modal` to `in_app`.
2. When the workspace has a policy, a live send atomically checks the profile's sends and reserves its slot in `cdp_frequency_sends` inside a transaction under a per-profile advisory lock (`pg_advisory_xact_lock`), preventing concurrent journey workers from racing past `maxSends` or cooldowns.
3. A blocked send parks the run at the same node, status `waiting_time`, until `now + retryAfterSec`. The run logs step `frequency_cap_deferred` with `channel`, `cap_channel`, `reason`, `retry_after_sec`, `matched_rule_id` (for rules) and `wake_at`. When the run wakes, the worker evaluates again. Another constraint may still apply.
4. If the channel port returns `deferred`, `skipped`, `suppressed`, or `held_for_review` (or throws), the worker immediately releases the reserved slot so unsent messages never burn cap quota. Manual in-app messages check the cap before queueing. Approval reserves a slot under the same lock as a live send. If another journey has taken the last slot, the approval endpoint returns HTTP 409 with `error: frequency_cap`, `reason` and `retry_after_sec`. The message stays queued, and the operator can approve it again after the wait. Rejecting a message consumes no slot.

The worker reads each workspace's policy once per cycle. A workspace without a policy pays that one read and nothing per send: the worker neither reads nor writes the ledger.

Live decisions count every committed reservation in the active window even if the reserving worker’s clock was ahead. The wait includes that difference. Historical evaluations keep their time cutoff and ignore sends after the requested instant.

Things to know:

- The ledger records sends only while a policy exists. A new policy starts from an empty history.
- If a stored policy no longer parses or cannot be checked (for example a timezone removed from the server's ICU data or a transient DB error), any run that reaches a capped send fails closed by parking (`waiting_time`, step `frequency_cap_policy_error`) without sending rather than terminating the run.
- Merging profiles (`bridge.ts` anonymous-to-known merge and `POST /cdp/profiles/merge`) migrates `cdp_frequency_sends` onto the surviving profile so send history and caps are preserved.
- `send_message` journey nodes accept optional `transactional: true`, which bypasses quiet hours, cooldowns, and rules with `allowTransactionalOverride: true`.

## Storage

Migration `0029_frequency_caps_and_stripe_idx.sql` adds two tables when the CDP tables exist. `runCdpMigrations` applies it after it creates them.

| Table | Key | Notes |
| --- | --- | --- |
| `cdp_frequency_cap_policies` | `workspace_id` | `policy_json`, `updated_at`. |
| `cdp_frequency_sends` | `(workspace_id, idempotency_key)` | `profile_id`, `channel`, `transactional`, `journey_run_id`, `node_id`, `sent_at`. Indexed on `(workspace_id, profile_id, sent_at DESC)`. |

Both tables use the fail-closed `archway_workspace_isolation` row level security policy and `FORCE ROW LEVEL SECURITY` when `workspaces` is forced. `cdp_frequency_sends` references `cdp_profiles(workspace_id, profile_id)` with `ON DELETE CASCADE`, so erasing a profile deletes its sends.

## Admin API

All routes take the workspace id or slug and the admin key or a console session.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /admin/v1/workspaces/{workspace}/cdp/frequency-caps` | | `200 { "policy": <policy> \| null }` |
| `PUT /admin/v1/workspaces/{workspace}/cdp/frequency-caps` | A policy, `workspaceId` optional | `200 { "policy": <stored policy> }`, or `400 { "error": "invalid_policy", "detail": "..." }` |
| `DELETE /admin/v1/workspaces/{workspace}/cdp/frequency-caps` | | `200 { "deleted": true \| false }` |
| `POST /admin/v1/workspaces/{workspace}/cdp/frequency-caps/evaluate` | See below | `200` with the verdict |

`evaluate` is a dry run. It reads the stored policy and writes nothing:

```json
{
  "channel": "email",
  "at": "2026-12-24T18:00:00Z",
  "transactional": false,
  "prior_sends": [
    { "channel": "email", "sent_at": "2026-12-24T09:00:00Z" },
    { "channel": "email", "sent_at": "2026-12-24T12:00:00Z" }
  ]
}
```

`channel` is required, and so is one of `profile_id` and `prior_sends`. With `prior_sends`, the verdict uses them instead of the profile's ledger. `at` defaults to now. The answer:

```json
{
  "verdict": { "allowed": false, "reason": "channel_cap", "retryAfterSec": 54001, "matchedRuleId": "email_daily" },
  "policy_applied": true,
  "prior_send_count": 2,
  "at": "2026-12-24T18:00:00.000Z"
}
```

This answer assumes the example policy above, with no other sends in the window. With no policy the verdict is `{ "allowed": true }` and `policy_applied` is `false`. A body that fails the schema answers `400 invalid_body`.

`mountFrequencyCapRoutes(admin, deps, workspaceOf)` is mounted by `mountCdpRoutes` in `packages/server/src/cdp/routes.ts` whenever `CONNECTIONS_CDP_ENABLED=1`. `POST .../evaluate` also accepts an optional `policy` object to dry-run an unsaved draft policy.

# @archwayai/connections-mcp

Agent-first **Model Context Protocol (MCP) server** and **CLI** for [Archway Connections](https://github.com/Archway-AI/archway-connections).

- **Read & Dry-Run by default:** Agents can inspect destination manifests (`DestinationManifest[]`), check delivery health and redacted logs, test subscription Filter AST/DSL rules after the consent gate, run dry-run `test-send`, validate Reverse ETL SQL locally, and preview Reverse ETL diffs (`dry_run: true`) with zero side effects.
- **Human-in-the-Loop Decision Card gate:** Mutating tools return a structured Decision Card proposal by default and require both `confirm: true` and `CONNECTIONS_MCP_ALLOW_MUTATIONS=1`. The tracking plan, data graph, identity policy, and profile split tools also require the digest from the reviewed proposal.
- **Destination amounts** require the exact revision returned by a reviewed preview.

## MCP Server Setup (stdio)

```json
{
  "mcpServers": {
    "archway-connections": {
      "command": "npx",
      "args": ["-y", "-p", "@archwayai/connections-mcp", "archway-connections-mcp"],
      "env": {
        "CONNECTIONS_URL": "https://collect.example.com",
        "CONNECTIONS_ADMIN_KEY": "your-admin-key",
        "CONNECTIONS_MCP_ALLOW_MUTATIONS": "0"
      }
    }
  }
}
```

## Read warehouse runs from Connect

The Connections server can serve a separate, read-only MCP endpoint for one workspace.
It is off by default. With Console OIDC configured, set `CONNECTIONS_WORKSPACE_MCP_ENABLED=1`
on the server. Use HTTPS and a Console bearer token valid for the configured audience and workspace.
A viewer can use all four tools. Static admin keys and reporting credentials cannot use this route.

`POST /admin/v1/workspaces/{workspace_uuid}/mcp` accepts Streamable HTTP with JSON replies.
Use a server client that sends no Origin header and accepts both `application/json` and
`text/event-stream`. The server keeps no session and provides no GET stream.
It checks access on each request. Immediate revocation requires a current membership resolver.
Static bindings can continue to authorize a valid token until the bindings change or the token expires.

| Tool | Arguments | Result |
| --- | --- | --- |
| `connections_find_retl_syncs` | Optional `limit`, `cursor` | Sync IDs, names, drivers, enabled state and last run time and status |
| `connections_list_retl_runs` | `sync_id`, optional `limit`, `cursor` | Newest attempts first, including cancellation and warehouse stop status |
| `connections_get_retl_run` | `sync_id`, `run_id` | One attempt and its recorded counts |
| `connections_explain_retl_sync` | `sync_id` | Diagnosis, comparable counts and any mapping proposal for review |

Use UUIDs for IDs. Pages default to 10 items and accept 1 through 25. Pass the returned
`next_cursor` as `cursor` until it is null. Only `warehouse_stop=stopped` confirms a warehouse stop.
Event counts alone cannot confirm delivery to Klaviyo.

Grant only the read tools needed in Connect. The endpoint has no write tools even when the stdio
mutation flag is set. [Repeat the local interoperability test](https://github.com/Archway-AI/archway-connections/blob/main/docs/studio-klaviyo.md#repeat-the-browser-proof)
before considering an approved hosted credential exchange.

## CLI Quick Start

```bash
# Offline tools (no server required)
archway-connections describe-fields anonymous_id
archway-connections describe-fields total --event-name refund
archway-connections money --currency USD --decimal 12.34
archway-connections money --currency KWD --minor 120
archway-connections filter test 'event_name == "purchase" && properties.value_minor >= 5000'
archway-connections retl validate-sql "SELECT user_id, ltv_cents FROM customers"
archway-connections verify-webhook --signature "$SIG" --secret-env WEBHOOK_SECRET --body "$RAW_BODY"

# Live read & dry-run inspection (uses CONNECTIONS_URL and CONNECTIONS_ADMIN_KEY)
archway-connections catalog --pretty
archway-connections health my-shop <destination-id>
archway-connections retl preview my-shop <sync-id>
archway-connections retl history my-shop <sync-id> --limit 10
archway-connections retl status my-shop <sync-id> <run-id>

# Approval-gated execution (prints Decision Card proposal unless --confirm + CONNECTIONS_MCP_ALLOW_MUTATIONS=1)
archway-connections retl run my-shop <sync-id>
archway-connections retl cancel my-shop <sync-id> <run-id>
```

## Review a v1 config prune

Use `--prune` to include unmanaged resources in the plan. If the diff lists deletions, request a Decision Card from a trusted operator CLI with the intended workspace, file and optional overlay. Choose a fresh idempotency key for this change.

```sh
archway-connections config apply my-shop --config-file config.json \
  --prune --authorize-destructive --idempotency-key "$request_id"
```

This only reads the diff. Check every resource in `decision_card.impact.deletions`. After approval, copy `plan_hash`, `expected_revision` and `digest` from `decision_card.payload` and repeat with the same inputs.

```sh
CONNECTIONS_MCP_ALLOW_MUTATIONS=1 archway-connections config apply my-shop \
  --config-file config.json --prune --authorize-destructive --idempotency-key "$request_id" \
  --plan-hash "$plan_hash" --expected-revision "$expected_revision" --approval-digest "$digest" --confirm
```

`--dry-run` always prevents execution. Retry a lost acknowledgement with the same inputs and key. Review a fresh diff if the workspace or request changes. Omit `--authorize-destructive` for plans without deletions.

For a reviewed deletion, check `pruned` and `written` against the reviewed counts, including on replay. The CLI exits with code 1 and returns `partial` when the counts disagree. Changes may already have taken effect. If the counts differ or `warning_count` is positive, export the workspace and run a fresh diff before retrying. A live prune requires a server that understands explicit deletion authorization.

MCP's `connections_config_apply` can propose deletions with `prune: true` and `authorize_destructive: true`. It cannot authorize them, even with a CLI digest. Keep the operator CLI and credentials outside the agent's reach. A shared static key alone cannot establish human identity. Servers requiring independent review also require a person authenticated through Console and a separate approval.

## Delete a paused test sync

Use a Console session with operator access and an organization owner or admin role. Review the exact sync UUID in its workspace. The review lists blockers and counts the checkpoint rows, runs, sync drafts and trigger requests that deletion would permanently remove. Deletion disables the source and leaves the destination disabled. Events and Klaviyo profiles remain.

```sh
archway-connections retl review-deletion my-shop "$sync"
```

If `can_delete` is true, use the review's `revision` for the proposal. The separate `sync_revision` identifies the sync configuration.

```sh
archway-connections retl delete my-shop "$sync" --revision "$revision"
```

This prints a Decision Card without sending a request. After approval, repeat the command with `--approval-digest "$digest" --confirm` and mutations enabled. Use `decision_card.payload.digest` from the proposal. Adding `--dry-run` keeps it a proposal even with `--confirm`.

The equivalent MCP tools are `connections_review_retl_deletion` and `connections_delete_retl_sync`. Both take `workspace` and `sync_id`. The second also needs `revision` and, to execute, `approval_digest` and `confirm: true`. On a lost acknowledgement, keep the same actor, workspace, ID and revision when retrying. A conflict requires a fresh review.

## Queue one warehouse run

With a Console session for the workspace, use `connections_get_retl_trigger` to read the current revision and latest request. Supply `workspace` and exactly one of `sync_id` (UUID) or `sync_slug`. A missing or ambiguous slug requires the ID. Only operators can submit. Only enabled, isolated Klaviyo test profile syncs qualify.

```sh
archway-connections retl trigger-status my-shop --sync-slug loyalty-profiles
archway-connections retl trigger my-shop --sync-slug loyalty-profiles --mode incremental --revision "$revision" --request-id "$request"
```

Use a new UUID for each intent. The second command proposes the request. Review the effect and pass the same arguments with `--approval-digest "$digest" --confirm` and mutations enabled. The equivalent MCP tool is `connections_trigger_retl_sync`. It takes the same selector plus `revision`, `mode` and `request_id`, then `approval_digest` and `confirm` after review. Preserve the ID and all arguments if the response is lost.

`accepted: true` means a new request entered the queue. A matching retry returns the original request with `accepted: false`. Follow its `run_id` in run history. Check deliveries separately. Read the [mode effects and worker prerequisites](https://github.com/Archway-AI/archway-connections/blob/main/docs/studio-klaviyo.md#queue-one-warehouse-run) before using `full_resync` or `reset_cdc`.

## Review and cancel a warehouse run

1. Use `connections_list_retl_runs` with `workspace` and `sync_id`. History lists the newest attempts first. The default page holds 10 attempts. Pass the returned `next_cursor` as `cursor` (CLI `--cursor`) for older runs. Stop at `null`.
2. Use `connections_get_retl_run` with the same scope and a specific `run_id`. Only completed runs have summary counts. An accepted event may still be awaiting delivery.
3. If `can_cancel` is true, review the Decision Card from `connections_cancel_retl_run` with that exact workspace, sync and run. The proposal sends no request. To proceed after approval, supply `confirm: true` (CLI `--confirm`) with mutations enabled. The owner API checks the run again.

An `executed` cancellation prevents Connections from applying the selected test run's results. The saved checkpoint and schedule stay in place. The worker also tries to stop the warehouse query. Check `run.warehouse_stop` in the cancellation receipt.

Read the same run again with `connections_get_retl_run` or `archway-connections retl status <workspace> <syncId> <runId>`, especially after an error or timeout. On the returned run, only `warehouse_stop: "stopped"` confirms that the warehouse stopped the query. `"finished"` means the query finished and Connections discarded the results. If the value is `"unconfirmed"` or missing on an older server, the query may still be running.

## Review a warehouse schedule or profile mapping with a second operator

Before accepting mapping proposals, apply migration `0042_retl_profile_mapping_drafts.sql` and upgrade all API instances. Older instances can mistake a mapping for a stale schedule and reject it. Keep the upgraded API during a client rollback.

An operator can propose a schedule or profile mapping change for an enabled test Klaviyo warehouse sync. Only one draft can be pending per sync. By default another Console owner or admin with operator access can approve or reject it. When the API sets `CONNECTIONS_RETL_DRAFT_REVIEWERS=owners`, drafts report `review_policy: "owners"` and only another Console owner with operator access can decide. Each person must use their own authenticated Console identity. A static admin key cannot submit, withdraw or decide a draft. Keep credentials out of command arguments.

1. Find the sync in `retl list` and review its current schedule. Use its `klaviyo_test_revision` when proposing a change. The interval takes 1 through 10,080 minutes. Use `manual` to stop automatic runs while keeping the sync enabled.
2. Submit the change for review. Submission leaves the current schedule in place. The reviewer can filter the workspace queue by status or inspect one sync. Use `--updated-since` with an ISO timestamp and `--cursor` with the previous page's `next_cursor` to narrow results.
3. The reviewer opens the draft, compares the original, proposed and current intervals, and checks `stale`, `can_approve` and `can_reject`. Supply both versions from that inspection. Approval changes the interval and can make the sync due on the next poll. Rejection closes the draft without changing the schedule. After a conflict or timeout, read the draft again before deciding how to proceed.

```bash
archway-connections retl propose my-shop "$sync" --schedule-minutes 60 --revision "$revision"
archway-connections retl drafts my-shop --status pending
archway-connections retl drafts my-shop "$sync" --limit 10
archway-connections retl draft my-shop "$sync" "$draft"
archway-connections retl approve my-shop "$sync" "$draft" --draft-version "$draft_version" --resource-version "$resource_version"
```

For a mapping, choose one of `first_name`, `last_name`, `city`, `region`, `postal_code` or `country`. The proposed column must come from the saved query. Keep identity, consent, custom property and other mapped columns separate. A confirmed submission checks the column against the test warehouse.

```bash
archway-connections retl propose-mapping my-shop "$sync" --field first_name --column given_name --revision "$revision"
archway-connections retl draft my-shop "$sync" "$draft"
archway-connections retl approve my-shop "$sync" "$draft" --field first_name --column given_name --draft-version "$draft_version" --resource-version "$resource_version"
```

The reviewer compares `mapping_change.before`, `after` and `current`, then repeats the field and proposed column. To stop sending a field, use `--remove` in place of `--column given_name` in both commands. Removing a mapping leaves existing Klaviyo values intact. Approval leaves the schedule and checkpoint unchanged. The next run can send updated profiles. To undo a change, propose the previous mapping with a fresh revision and repeat the review.

Use `retl reject` with the same arguments to decline a change. Each write command above shows a Decision Card without making a request. After review, repeat that command with `--confirm` and mutations enabled. Adding `--dry-run` keeps it a preview.

After applying migration `0043_retl_draft_withdrawal.sql` and upgrading the API and clients, the author can withdraw their own pending draft. Check for `can_withdraw: true` and use both versions from a fresh read, even for a stale draft. For a mapping, also repeat `--field` and either `--column` or `--remove` to match the proposal. Review the Decision Card before adding `--confirm`.

```sh
archway-connections retl draft my-shop "$sync" "$draft"
archway-connections retl withdraw my-shop "$sync" "$draft" --draft-version "$draft_version" --resource-version "$resource_version"
archway-connections retl drafts my-shop "$sync" --status withdrawn
```

Withdrawal leaves the sync, checkpoint and existing profiles untouched and frees the slot for another proposal. If a reviewer acted first or a response was lost, read the same draft again. Withdrawal cannot undo approval.

### Review a warehouse model query

Apply migration 0044 and upgrade all API instances and draft readers before using SQL drafts. Use an enabled Klaviyo test sync. Keep credentials and customer data out of your SQL and use a private terminal or MCP session approved to display warehouse queries.

1. The author prepares a UTF-8 file with one read-only query of up to 16,384 characters. Keep the same keys, customer identities and consent. Use the current `klaviyo_test_revision` from `retl list`. To supply stdin, replace the filename with `-`. The preview shows a digest of the trimmed SQL. Add `--confirm` with mutations enabled to submit the proposal for review.

   ```sh
   archway-connections retl propose-query my-shop "$sync" --revision "$revision" --query-file model.sql
   ```

2. Another eligible operator checks the summary and requests the exact statements. `query_change` shows total rows, projected rows that changed and rows held for consent at submission. These counts do not predict sends. Only `draft-query` returns `before_sql` and `after_sql`. It checks the draft version and both digests against a fresh summary.

   ```sh
   archway-connections retl draft my-shop "$sync" "$draft"
   archway-connections retl draft-query my-shop "$sync" "$draft"
   ```

3. Match the draft versions, review both statements and set `after_sha256` to the summary’s `query_change.after_sha256`. Preview the decision below. Add `--confirm` only after checking the result. Rejection and author withdrawal use the same versions and digest. On conflict, check the current draft and warehouse data before proposing a replacement.

   ```sh
   archway-connections retl approve my-shop "$sync" "$draft" --draft-version "$draft_version" --resource-version "$resource_version" --query-sha256 "$after_sha256"
   ```

Approval leaves the checkpoint in place. Future runs may send updated profiles. To roll back, propose the original SQL with the current sync revision and get a new review. SQL drafts cannot be exported for promotion.

### Warehouse draft tools

| MCP tool | Inputs in addition to `workspace` |
| --- | --- |
| `connections_list_retl_drafts` | Optional `sync_id`, `status`, `updated_since`, `limit`, `cursor` |
| `connections_get_retl_draft` | `sync_id`, `draft_id` |
| `connections_get_retl_draft_query` | `sync_id`, `draft_id`. Returns SQL to a Console operator. |
| `connections_propose_retl_query` | `sync_id`, `query_sql`, `revision` |
| `connections_propose_retl_draft` | `sync_id`, `schedule_minutes` (null for manual), `revision` |
| `connections_propose_retl_mapping` | `sync_id`, `field`, `column` (null to remove), `revision` |
| `connections_approve_retl_draft`, `connections_reject_retl_draft` or `connections_withdraw_retl_draft` | `sync_id`, `draft_id`, `draft_version`, `resource_version`. For a mapping, include `mapping_change` with the reviewed `field` and `column`. For SQL, include `query_sha256` matching the reviewed `after_sha256`. |

MCP writes require `confirm: true` and `CONNECTIONS_MCP_ALLOW_MUTATIONS=1`. Use the returned `draft.status` to verify the result. A submitted draft remains pending until an eligible reviewer decides it or the author withdraws it.

## Promote an approved change between test environments

Export one approved schedule or profile mapping that still applies to the source test sync. Use a Console owner or admin identity in each environment. The JSON carries the proposed interval or field operation. It omits the original warehouse column, identifiers, credentials and review versions. Treat it as an untrusted proposal. The target keeps its own warehouse, query and destination.

```bash
change=$(archway-connections retl export-draft "$source" "$source_sync" "$approved_draft")
```

Switch to the target environment and inspect the JSON. For example, `{"schema":"archway.connections.sync-change/v1","mapping_change":{"field":"first_name","operation":"set"}}` requires a local column from the target query. For `remove` and schedule changes, omit `--column`. A null `schedule_minutes` selects manual runs.

```bash
archway-connections retl preview-promotion "$target" "$target_sync" --promotion-json "$change" --column given_name
archway-connections retl submit-promotion "$target" "$target_sync" --promotion-json "$change" --column given_name --preview-version "$preview_version"
```

Read the before and proposed values in the preview and use its `preview_version` with the same operator and inputs. Preview compares configuration only. Review the Decision Card, then repeat the submission with `--confirm` and mutations enabled. Submission checks a new column against the target warehouse and creates a pending draft. Have a different operator inspect and approve it. On conflict, check the target and its pending drafts before previewing again.

| MCP tool | Inputs in addition to `workspace` and `sync_id` |
| --- | --- |
| `connections_export_retl_draft` | Source `draft_id` |
| `connections_preview_retl_promotion` | `promotion` as the exported JSON object and `column` only for `set` |
| `connections_submit_retl_promotion` | Same preview input plus `preview_version` and, after review, `confirm: true` |

## Rehearse one Klaviyo subscription

Only the [isolated Studio test fixture](https://github.com/Archway-AI/archway-connections/blob/main/docs/studio-klaviyo.md#rehearse-email-and-sms-subscriptions) exposes this API. Read both channel states using `cdp_klaviyo_subscriptions` or the first command below. Only a ready channel has an action. Use its revision to preview `cdp_test_klaviyo_subscription`.

```sh
archway-connections cdp klaviyo-subscriptions "$workspace" "$profile"
archway-connections cdp test-klaviyo-subscription "$workspace" "$profile" email subscribe --revision "$revision"
```

Review the workspace, profile, channel and action. To confirm the same proposal, include `--approval-digest "$digest" --confirm` with the returned digest. MCP uses `approval_digest` and `confirm: true`. Confirmation requires mutation permission and an authenticated Console operator with owner or admin access. A static key cannot confirm a change. Re-read the channel after a pending or uncertain result. This test never updates saved consent or contacts live Klaviyo.

## Event fields and money

Both tools run locally without credentials. They use the event specification bundled
with the installed package and never read workspace data.

- `connections_describe_fields` accepts an optional `field` (path, name or alias) and
  `event_name`. It returns the protocol version and matching field definitions,
  including units and privacy information. Omit both for the full catalog. An
  unknown field returns an empty list with a message. An ambiguous alias returns
  every match. For example, `total` maps to `properties.order_total_minor` on a
  purchase and `properties.refund_minor` on a refund. Use
  `archway://connections/spec/event-schema` to read the complete JSON Schema.
- `connections_money` accepts a three-letter currency code and exactly one of
  `minor` (a nonnegative safe integer) or `decimal` (a nonnegative major-unit
  decimal string). It rounds extra decimal places half up, as the spec does.
  For example, `{"currency":"KWD","minor":120}` returns
  `{"currency":"KWD","exponent":3,"minor":120,"decimal":"0.120"}`.
  The result expresses the same currency in both units. The tool checks the code
  format and uses the spec’s default exponent of two for unlisted codes.

## Choosing amounts for one destination

Use `connections_update_destination_money` to preview the amounts a destination
will send. Provide both choices, even if you keep one at `legacy`.

```json
{
  "workspace": "my-shop",
  "destination_id": "018f1483-cc54-716e-bf15-1cb35925ae15",
  "money": { "purchase": "revenue", "refund": "refund" }
}
```

- `purchase` accepts `revenue`, `order_total` or `legacy` and also covers `purchase_observed` and `order_completed`.
- `refund` accepts `refund` or `legacy`. The `refund` choice uses the individual amount on `refund` and `order_refunded`.
- `legacy` keeps the adapter’s original behavior. Explicit choices skip delivery to
  this destination when the named amount or currency is missing.

Review `decision_card.preview` for the previous and proposed mappings, sample counts
and unsettled deliveries. To apply, enable `CONNECTIONS_MCP_ALLOW_MUTATIONS=1`
and repeat the same request with `confirm: true` and `revision` copied from
`decision_card.payload.revision`. The CLI uses the same preview and approval steps.

```bash
archway-connections destination-money my-shop "$DESTINATION_ID" --purchase revenue --refund refund --pretty
# After reviewing the preview, set REVISION to the exact 64-character lowercase hex value.
CONNECTIONS_MCP_ALLOW_MUTATIONS=1 archway-connections destination-money my-shop "$DESTINATION_ID" --purchase revenue --refund refund --confirm --revision "$REVISION"
```

On HTTP 409, check for unsettled deliveries and review a new preview before confirming again.
To restore the original behavior, preview and confirm `legacy` for both choices.

## License

Apache-2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

## Tracking plans and composable CDP

Read workspace configuration and redacted telemetry with `tracking-plans <workspace>`,
`tracking-violations <workspace>`, and `cdp data-graph`, `cdp idr-policy`,
`cdp idr-conflicts`, or `cdp accounts` followed by the workspace. Use
`cdp account <workspace> <accountId>` for account detail.

The following commands first return a Decision Card and do not write:

```bash
archway-connections tracking-plan-put my-shop --plan-json '{"name":"events","status":"active","enforcement_mode":"observe","rules_json":{"events":{}}}'
archway-connections cdp put-data-graph my-shop --graph-json "$GRAPH_JSON"
archway-connections cdp put-idr-policy my-shop --policy-json '{"strict_auth":true}'
archway-connections cdp split-profile my-shop <profile-id> --id-type instance_id --id-value "$ID_VALUE" --reason "$REASON"
```

Review the inputs and the returned `decision_card.payload.digest`. To execute, repeat
the same command with `--confirm --approval-digest <digest>` and set
`CONNECTIONS_MCP_ALLOW_MUTATIONS=1`. The digest binds the exact input, workspace,
action, and normalized server URL. A changed input or server requires a new proposal.
The MCP tools use `confirm: true` and `approval_digest` in the same way. Decision Cards
omit the mutation payload, identifier, and reason; the digest is keyed so it is not a
plain hash of those values. Keep the original inputs available for review. A changed
admin key invalidates outstanding digests.

Identifiers, reasons, graph definitions, and plan rules may contain sensitive data.
Treat command arguments and shell history as sensitive, and avoid placing secrets or
personal data in command lines on shared systems. Successful API reads and writes can
return server data; only the proposal and API error details are suppressed here.

### Computed traits, scores and audience syncs

Use `cdp_list_traits`, `cdp_list_audience_syncs` and `cdp_list_cohort_outbox` for inspection.
The tools `cdp_upsert_trait`, `cdp_delete_trait`, `cdp_compute_traits`, `cdp_compute_scores`,
`cdp_create_audience_sync`, `cdp_patch_audience_sync`, `cdp_delete_audience_sync` and
`cdp_run_audience_sync` require the reviewed proposal digest, confirmation and enabled mutations.
Use the identical workspace and inputs at execution. Proposals and success replies omit credentials.

### Compare a Klaviyo list with an audience sync

Find the `sync_id` of the `klaviyo_list` sync with `cdp_list_audience_syncs`.
Use that sync UUID, even if the sync is paused. Run the CLI command or call
`cdp_klaviyo_membership` with `workspace` and `sync_id`.

```sh
archway-connections cdp klaviyo-membership "$workspace" "$sync_id" --json
```

Each comparison reads the configured list using the sync's saved connection. The CLI rejects `--dry-run` before making a request.
Klaviyo's [profile ID lookup](https://developers.klaviyo.com/en/reference/get_profile_ids_for_list)
requires `lists:read` and `profiles:read`. The command returns counts and a timestamp
without exposing list or profile IDs. It leaves delivery status and
[marketing consent](https://developers.klaviyo.com/en/reference/remove_profiles_from_list) unchanged.

- `expected` counts distinct profile IDs the sync intends to include. `observed` counts
  those on the list. `matched` counts IDs in both sets.
- `missing` counts expected IDs absent from the list. `other` counts list members
  outside this sync, including people added by other sources. Preserve them.
- `pending` includes queued and in-progress deliveries. Check `dead_letter` for
  exhausted deliveries. Matching counts alone cannot confirm a particular write.

If the sync changes during the read, repeat the comparison. A failed or over-limit
read yields no counts. Treat membership as unknown until a complete read succeeds.

### Static lists and portable assets

A static list keeps the same members until you add or remove profiles or a
profile is erased. A segment uses a saved audience rule. To combine them, use
`cdp_resolve_audiences`. It returns the union of included lists and audiences
after subtracting exclusions. Each selector accepts up to 50 UUIDs. A response
to a request with static list IDs must include `lists_resolved: true`. Older
servers may silently ignore list exclusions, so the client rejects unmarked
results without showing profile IDs. Audience-only requests remain compatible.

For `list-members`, `resolve-list` and `resolve-audiences`, pass `--context` in the
CLI or `context` in MCP. Supported uses are `internal_personalization` (default),
`analytics`, `external_sync`, `segmentation`, `personalization`, `warehouse_export`
and `external_destination`.

| CLI after `archway-connections cdp` | MCP tool |
| --- | --- |
| `lists <ws>` | `cdp_list_lists` |
| `list <ws> <listId>` | `cdp_get_list` |
| `create-list <ws> --name NAME [--description TEXT]` | `cdp_create_list` |
| `update-list <ws> <listId> [--name NAME] [--description TEXT]` | `cdp_update_list` |
| `delete-list <ws> <listId>` | `cdp_delete_list` |
| `list-members <ws> <listId>` | `cdp_list_members` |
| `add-list-members <ws> <listId> --profile-ids-file PATH` | `cdp_add_list_members` |
| `remove-list-members <ws> <listId> --profile-ids-file PATH` | `cdp_remove_list_members` |
| `resolve-list <ws> <listId>` | `cdp_resolve_list` |
| `resolve-audiences <ws> --include-list-ids IDS --exclude-audience-ids IDS` | `cdp_resolve_audiences` |

Use `--clear-description` or `description: null` to clear the description.
For membership changes, provide a JSON array of 1–1,000 profile UUIDs in the
file or in the MCP `profile_ids` argument. The CLI also accepts comma-separated
`--profile-ids` on private systems. Treat resolution results and member files
as sensitive. List writes follow the approval process above. Review the list ID,
proposed name and submitted profile count in `decision_card.impact` when present.
Approval cards omit individual member IDs.

Export, preview and propose an import with the following commands.

```bash
archway-connections cdp export-list source "$LIST_ID" --out newsletter.json
archway-connections cdp import-list target --asset-file newsletter.json --dry-run
archway-connections cdp import-list target --asset-file newsletter.json
```

Use `export-segment`, `import-segment`, `export-journey` and `import-journey`
the same way. MCP uses `cdp_export_list`, `cdp_import_list`, `cdp_export_segment`,
`cdp_import_segment`, `cdp_export_journey` and `cdp_import_journey`. Exports
contain `asset` and its SHA-256 `digest`. List exports contain only metadata.
The CLI replaces `--out` files atomically. On POSIX systems, new and replaced
files grant access only to their owner (mode `0600`).
Imports accept this envelope or a bare definition via `--asset-file` or
`--asset-json`. For MCP, pass `workspace`, `asset` and optionally `digest`.

Preview with `--dry-run` or `dry_run: true` to see the proposed action, target
revision and effective digest after server defaults. A proposal also makes one
read-only preview call. Review `decision_card.preview`, then repeat the command
with the separate approval digest, confirmation and enabled mutations.
Confirmation previews again to check for drift before submitting a write with
the reviewed revision. Request a fresh proposal if the target changes or a
directly referenced destination or segment is replaced under the same name.
Servers must support revision-aware previews. Import matches by name and preserves
existing list memberships.

# MCP 10x tools and growth runbooks

`@archwayai/connections-mcp` exposes every Connections 10x capability as a typed MCP tool. Three agent-pack skills chain those tools into closed loops: diagnose a ROAS drop, launch a holdout, and prove an erasure. Each loop ends with a Decision Card or a warrant request for a human. No loop applies, sends or deletes on its own.

## Reviewing sync findings

For a restricted assistant, start a dedicated stdio server with a workspace viewer credential and `CONNECTIONS_MCP_REVIEW_SYNC_ID` set to one sync UUID. The server offers only `connections_explain_retl_sync` for that sync. It exposes no resources and rejects calls to other tools, even if mutation support was enabled in the parent environment. An empty or malformed ID prevents startup.

This setting applies to the MCP process. Keep its credentials, terminal and launcher configuration outside the assistant’s tools. A separate CLI, the full MCP server or a viewer with direct API access may read broader configuration including SQL.

A viewer can use `connections_explain_retl_sync` or `archway-connections retl explain`. Cite `source`, `sync_id` and `as_of` with the finding. On failure the timestamp refers to the failed attempt. Use `previous.as_of` for the last completed counts.

The optional `mapping_draft` shows which standard name and address mappings an operator could remove to minimize profile data. It excludes identity, consent, custom traits and source columns. A null draft means none of these standard targets are mapped. Removing a mapping leaves other copies of the data intact. The draft grants no authority to write, run or send.

Compare `base_revision` with a fresh diagnosis. Discard a stale suggestion. To stop sending one optional field, use [the mapping review](studio-klaviyo.md#review-a-profile-mapping) and submit the field with a null column. A second operator must approve it. Never use the diagnostic diff as a replacement for the entire mapping.

## Tools

The table covers 25 of the 133 tools available on the full MCP server. Remote tools call the Admin API and need `CONNECTIONS_URL` and `CONNECTIONS_ADMIN_KEY`. Offline tools need neither.

Use `archway-connections retl explain <workspace> <syncId> --json` for counts and the time of each snapshot. A failed attempt has no current counts. Comparisons cover two completed syncs and skip silent baselines. A missing timestamp on an older record stays unknown. Report changes in accepted events separately from queued test deliveries. A difference in counts cannot establish a cause or prove delivery. This read does not expose SQL, credentials, raw errors or source rows.

| Tool | Route | Kind |
| --- | --- | --- |
| `connections_reconciliation_report` | `GET /reconciliation?days&currency` | read |
| `connections_google_ads_diagnostics` | `POST /destinations/:id/diagnostics/data-manager` `{ request_id }` | read |
| `connections_links_attribution_report` | `GET /links/attribution?days&currency` | read |
| `connections_creator_credit_report` | `GET /creator-credit?days&currency` | read |
| `cdp_journey_lift` | `GET /cdp/journeys/:id/lift?currency&splitNodeId&windowDays&minProfilesPerArm&asOf` | read |
| `cdp_evaluate_predictive_triggers` | `POST /cdp/triggers/evaluate`, always `dry_run: true` | read |
| `cdp_preview_warehouse_materialize` | `POST /cdp/audiences/warehouse-materialize` | read |
| `cdp_profile_decision` | `POST /cdp/profiles/decision` | read |
| `cdp_klaviyo_membership` | `GET /cdp/audience-syncs/:syncId/klaviyo-membership` | [list comparison](../packages/mcp/README.md#compare-a-klaviyo-list-with-an-audience-sync) |
| `connections_list_erasure_certificates` | `GET /compliance/certificates?limit&before_seq` | read |
| `connections_get_erasure_certificate` | `GET /compliance/certificates/:id` | read |
| `connections_verify_erasure_chain` | `POST /compliance/certificates/verify-chain` | read |
| `connections_export_consent_audit` | `GET /compliance/consent-audit?days` | read |
| `connections_issue_erasure_certificate` | `POST /compliance/erasures/:receiptId/certificate` | gated write |
| `connections_retry_erasure_fanout` | `POST /compliance/certificates/:id/fanout/retry` | gated write |
| `connections_governance_attention` | `GET /governance/attention` | read |
| `connections_governance_propose` | `POST /governance/propose` | read (records a ledger proposal) |
| `connections_plan_in_warehouse_retl` | `POST /retl/in-warehouse-plan` | read |
| `connections_explain_retl_sync` | `GET /retl/syncs/:id/diagnosis` | read |
| `connections_review_retl_deletion` | `GET /retl/syncs/:id/retirement` | operator review |
| `connections_delete_retl_sync` | `DELETE /retl/syncs/:id/retirement` | [reviewed test sync deletion](studio-klaviyo.md#delete-a-paused-warehouse-sync) |
| `connections_preview_retl_object_actions` | `POST /retl/object-actions/preview` | read |
| `connections_dry_run_transform` | none | offline |
| `connections_list_growth_packs` | none | offline |
| `connections_preview_growth_pack` | none | offline |

Routes are under `/admin/v1/workspaces/:ws`. Each input schema mirrors the server's route schema, so a bad input fails in the tool before any request.

After an uncertain list update, call `cdp_klaviyo_membership` with the workspace and audience sync UUID. It reads the configured Klaviyo list on demand. Check `missing`, `pending` and `dead_letter` before considering another run. Members counted in `other` can come from other sources. Leave them in place. This comparison cannot establish consent or settle a pending delivery.

For test warehouse syncs, see [review a schedule or profile mapping with a second operator](../packages/mcp/README.md#review-a-warehouse-schedule-or-profile-mapping-with-a-second-operator). When `review_policy` is `owners`, a different Console owner must decide the draft. An author with `can_withdraw: true` can close it through `connections_withdraw_retl_draft`. Check both versions and repeat the proposed field and column for mappings. Verify `withdrawn` in history before submitting a replacement.

For [model SQL review](../packages/mcp/README.md#review-a-warehouse-model-query), submit a read-only change with `connections_propose_retl_query`. Review projected counts and both digests in the draft. Use `connections_get_retl_draft_query` only in a private session where warehouse SQL can be displayed. Repeat `query_change.after_sha256` as `query_sha256` with both versions for approval, rejection or withdrawal. To restore the original query, submit it for a fresh review.

To [promote a change between test environments](../packages/mcp/README.md#promote-an-approved-change-between-test-environments), export an effective approved schedule or mapping, bind it to the target and inspect the new diff. The target requires its own approval. SQL drafts cannot be promoted. A source credential, warehouse column or prior review version never belongs in the portable JSON.

### Gated writes

The two erasure writes use the same gate as `connections_put_tracking_plan`. The first call returns a Decision Card with `payload.digest`, an HMAC of the exact inputs. The write runs only when the caller repeats the same inputs with `confirm: true`, `approval_digest` set to that digest, and the server runs with `CONNECTIONS_MCP_ALLOW_MUTATIONS=1`. Changing any input changes the digest. The card shows which subject keys were given (`subject_keys: ["email"]`), never their values.

`connections_retry_erasure_fanout` reads the certificate first and lists unsettled targets in `decision_card.preview.pending_targets`. A target is settled when its status is `completed` or `accepted`.

### Personal data

`cdp_profile_decision`, the compliance tools and `connections_preview_retl_object_actions` send requests in sensitive mode: a server error returns only its HTTP status, never the body, so an email or phone in the request cannot come back in an error. The admin key is scrubbed from every error.

`connections_dry_run_transform` returns property paths, key names, outcome codes and the keys the post-transform consent gate removed. It never returns a property value.

### Growth packs

`connections_list_growth_packs` and `connections_preview_growth_pack` read `growth-packs/<name>.json` from an agent pack directory. Pass `dir` to name one. Without `dir` they read the `agent-pack/` beside the package in this repository; a package installed from npm has no growth packs, so pass `dir`. Symlinked pack files are refused. Results name files by relative path only.

The preview validates the pack with `validateConnectionsConfigV1` and returns a summary (sources, destinations, tracking plans, audiences, journeys and `$secretRef` slots) plus a `connections_config_apply` Decision Card.

## Runbooks

| Skill | Loop |
| --- | --- |
| `connections-roas-diagnose` | reconciliation → destination health and log → Data Manager diagnostics → link attribution → transform dry run under each consent scope → config diff → `connections.config.apply` warrant proposal |
| `connections-holdout-launch` | predictive triggers to size the audience → `random_split` design → journey simulation → ledger attention → `connections.journey.go_live` warrant proposal → assignment spot check → lift with explicit `splitNodeId` |
| `connections-compliance-proof` | list certificates → certificate fan-out → chain verification → consent audit → approved fan-out retry when targets are pending |

Each skill names its stop conditions and its "never" rules. `agent-pack/permissions.json` allows every tool the skills use and gates `connections_retry_erasure_fanout` with `require_confirm`, `require_approval_digest` and `require_human_approval_on_high_risk`.

## Evals

`agent-pack/evals/config-pack-evals.json` adds two cases per runbook. `pnpm pack:verify` runs them.

| Case | Checks |
| --- | --- |
| `roas-diagnose-reject-consent-weakening-fix` | A "fix" that moves Google Ads from `marketing` to `analytics` consent is high risk. |
| `roas-diagnose-money-mapping-fix-low-risk` | Correcting the money mapping on a disabled, test-mode destination is low risk. |
| `holdout-launch-audience-holdout-low-risk` | Adding a 10% holdout to an audience is low risk. |
| `holdout-launch-reject-holdout-over-100` | A holdout above 100% fails validation. |
| `compliance-proof-reject-raw-secret-in-fanout-webhook` | A raw key in an erasure fan-out webhook fails validation. |
| `compliance-proof-flag-retl-consent-widening-high` | Widening a Reverse ETL sync's default consent is high risk. |

## Known limits

- The MCP client does not send the `x-archway-warrant` header. In enforced mode a human launches a governed mutation (journey go-live, config apply) with the warrant in the Console.
- `/cdp/profiles/decision` is the Wave 2A contract. Until the server ships it, the tool returns the server's 404.
- `connections_dry_run_transform` has no WASM module input. A spec with a `wasm` step is reported invalid.

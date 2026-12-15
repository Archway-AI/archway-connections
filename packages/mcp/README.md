# @archwayai/connections-mcp

Agent-first **Model Context Protocol (MCP) server** and **CLI** for [Archway Connections](https://github.com/Archway-AI/archway-connections).

- **Read & Dry-Run by default:** Agents can inspect destination manifests (`DestinationManifest[]`), check delivery health and redacted logs, test subscription Filter AST/DSL rules after the consent gate, run dry-run `test-send`, validate Reverse ETL SQL locally, and preview Reverse ETL diffs (`dry_run: true`) with zero side effects.
- **Human-in-the-Loop Decision Card gate:** Mutating tools return a structured Decision Card proposal by default and require both `confirm: true` and `CONNECTIONS_MCP_ALLOW_MUTATIONS=1`. The tracking plan, data graph, identity policy, and profile split tools also require the digest from the reviewed proposal.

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

## CLI Quick Start

```bash
# Offline tools (no server required)
archway-connections filter test 'event_name == "purchase" && properties.value_minor >= 5000'
archway-connections retl validate-sql "SELECT user_id, ltv_cents FROM customers"
archway-connections verify-webhook --signature "$SIG" --secret-env WEBHOOK_SECRET --body "$RAW_BODY"

# Live read & dry-run inspection (uses CONNECTIONS_URL and CONNECTIONS_ADMIN_KEY)
archway-connections catalog --pretty
archway-connections health my-shop <destination-id>
archway-connections retl preview my-shop <sync-id>

# Approval-gated execution (prints Decision Card proposal unless --confirm + CONNECTIONS_MCP_ALLOW_MUTATIONS=1)
archway-connections retl run my-shop <sync-id>
```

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

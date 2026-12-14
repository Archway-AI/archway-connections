# @archwayai/connections-mcp

Agent-first **Model Context Protocol (MCP) server** and **CLI** for [Archway Connections](https://github.com/Archway-AI/archway-connections).

- **Read & Dry-Run by default:** Agents can inspect destination manifests (`DestinationManifest[]`), check delivery health and redacted logs, test subscription Filter AST/DSL rules after the consent gate, run dry-run `test-send`, validate Reverse ETL SQL locally, and preview Reverse ETL diffs (`dry_run: true`) with zero side effects.
- **Human-in-the-Loop Decision Card gate:** Every mutating tool (`connections_update_destination_filter`, `connections_create_retl_sync`, `connections_run_retl_sync`, `connections_replay_destination`) returns a structured Decision Card proposal by default and only executes when **both** `confirm: true` AND `CONNECTIONS_MCP_ALLOW_MUTATIONS=1` are explicitly enabled.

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

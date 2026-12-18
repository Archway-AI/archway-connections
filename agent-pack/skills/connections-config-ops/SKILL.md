---
name: connections-config-ops
description: Validate, diff, check drift, and safely promote Archway Connections configuration as code.
allowed-tools:
  - connections_config_schema
  - connections_config_export
  - connections_config_validate
  - connections_config_diff
  - connections_permissions_audit
  - connections_pack_verify
---

# Connections Config-as-Code Operations

Use this workflow for Northwind Goods routing, tracking plan, Reverse ETL, link domain, and optional CDP configuration changes.

1. Run `connections_config_validate` on `config.json` with the target environment overlay (`overlays/staging.json` or `overlays/production.json`).
2. Run `connections_config_diff` against the target workspace to inspect `plan_hash`, `current_revision`, and the `risk` assessment.
3. Run `connections_pack_verify` to confirm manifest SHA-256 checksums, byte sizes, zero symlinks, zero raw secrets, and default-deny permissions.
4. Obtain explicit human approval before invoking `connections_config_apply` with `dry_run: false`, `confirm: true`, `plan_hash`, `expected_revision`, and an `idempotency_key`.
5. Re-run `connections_config_diff` (or `archway-connections config drift`) after apply to verify zero drift.

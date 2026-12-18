# Northwind Goods Connections Agent Pack

This directory versions declarative `@archwayai/connections` configuration (`archway.connections.config.v1`) alongside portable agent skills, tracking plan policy copy, MCP wiring, and mechanically enforced default-deny permissions.

## Operating Rules

- Treat `config.json` and `overlays/*.json` as the source of truth for sources, destinations, tracking plans, Reverse ETL syncs, link domains, and optional CDP settings.
- Never embed raw API keys, write keys, webhook signing secrets, or tokens; use structured `{ "$secretRef": "env:..." }` or `{ "$secretRef": "custody:..." }` references.
- Run `archway-connections config validate --config-file config.json --overlay overlays/staging.json` and `archway-connections pack verify .` before every pull request.
- Always preview changes with `archway-connections config diff` or dry-run `config apply` before passing `--confirm --plan-hash`.
- Treat consent weakening, enabling live non-testMode destinations, tracking-plan `drop` enforcement, custom domain changes, and `--prune` deletions as high-risk changes requiring explicit human approval.

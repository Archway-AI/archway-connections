---
template: tracking-plan-policy
owner: data-engineering
enforcement_default: observe
---

# Northwind Goods Event Tracking Plan Policy

All commerce events entering Archway Connections must preserve stated visitor consent and canonical minor-unit money fields.

## Promotion Checklist

1. Start new tracking plan revisions in `observe` mode in staging.
2. Review `connections_list_contract_violations` until violation rate reaches zero.
3. Promote to `quarantine` or `drop` only after explicit engineering and marketing sign-off.
4. Keep destinations in `testMode: true` until credentials are provisioned via `$secretRef` and test-send succeeds.

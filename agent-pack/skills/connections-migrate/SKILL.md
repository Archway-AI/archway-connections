---
name: connections-migrate
description: Migrate a workspace from Segment, RudderStack or Elevar to Archway Connections with offline import, shadow parity and Decision-Card-gated cutover.
allowed-tools:
  - connections_import_segment_plan
  - connections_import_rudderstack_config
  - connections_import_elevar_config
  - connections_shadow_parity_report
  - connections_config_validate
  - connections_config_diff
---

# Connections Migration

Use this workflow to move a workspace off Segment, RudderStack or Elevar without a gap in delivery.

1. Run the importer for the incumbent with `workspace_id` set. Stop if `status` is `invalid` and report the issues.
2. Report `gaps` grouped by `recommendation`, and every `required_secrets[].env_var`. Never ask for or repeat a secret value.
3. Run `connections_config_validate`, then `connections_config_diff` on the imported config. Ask a human to approve the `decision_card` before anyone runs `connections_config_apply`.
4. After shadow collection, run `connections_shadow_parity_report` with both samples and the importer's `cutover_targets`.
5. If the verdict is `blocked` or `review_required`, report each finding code and detail and stop. Do not propose cutover.
6. If the verdict is `ready_for_cutover`, present the returned Decision Cards one destination at a time, in plan order. Each needs its own human approval.

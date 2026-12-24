---
name: connections-roas-diagnose
description: Diagnose a paid ROAS or conversion signal drop end to end, from reconciliation to a warranted config proposal.
allowed-tools:
  - connections_reconciliation_report
  - connections_destination_health
  - connections_inspect_log
  - connections_google_ads_diagnostics
  - connections_links_attribution_report
  - connections_dry_run_transform
  - connections_config_export
  - connections_config_validate
  - connections_config_diff
  - connections_governance_propose
---

# Diagnose a ROAS or signal drop

Use this when an ad platform reports fewer conversions or less revenue than the store. Every step reads. The last step proposes a change for a human to approve. Nothing here sends, applies or deletes.

## Loop

1. **Find the gap.** Run `connections_reconciliation_report` with `days` (1-90) and the store `currency`. Pick the destination whose accepted count or minor-unit revenue falls furthest below what Connections received. If no destination is more than 2% below, stop and report "no delivery gap".
2. **Classify the failure.** Run `connections_destination_health` for that destination, then `connections_inspect_log` with `status: "failed"`. Group failures by error class: auth, consent, mapping, rate limit or upstream.
3. **Ask Google.** For a `google_ads_data_manager` destination, take a `request_id` from the log and run `connections_google_ads_diagnostics`. A processing error there is a mapping or account problem, not a transport one.
4. **Check the clicks.** Run `connections_links_attribution_report` over the same window. If clicks hold steady while attributed orders fall, the loss is after the click: consent, identity or mapping. If clicks fall too, the loss is in traffic, not in Connections. Stop and report that.
5. **Test the fix offline.** Write the transform or mapping change as an `archway.transform/1` spec. Run `connections_dry_run_transform` on a sample event under each consent scope the destination sees (`marketing`, `analytics`, `unknown`). The fix must pass under `marketing`, and `consent_regate_removed` must show identity keys stripped under `unknown`. A fix that needs wider consent is not a fix. Never paste real customer data into the sample.
6. **Propose the change.** Edit the exported config (`connections_config_export`). Run `connections_config_validate`, then `connections_config_diff`. Read `risk.level` and `risk.reasons`:
   - A reason that names `weakens consentCategory` or `widens defaultConsentScope` means the fix lowers privacy. Drop it.
   - `enables live non-testMode delivery` is high risk and needs a warrant.
7. **Get the warrant.** Run `connections_governance_propose` with `action_type: "connections.config.apply"`, the diff `risk.level` as `risk_tier` (`medium` or `high`), a one-line `summary`, and an `impact_preview` of counts and names only. Hand the human the `decision_card_url` and the `plan_hash`.

## Close the loop

After a human applies the config through the `connections-config-ops` workflow, wait one attribution window. Run step 1 again. Report the gap before and after in minor units. If the gap did not close by at least half, return to step 2.

## Never

- Never put an email, phone number, customer id or raw secret in a transform sample, a summary or an impact preview.
- Never call `connections_config_apply` from this workflow.

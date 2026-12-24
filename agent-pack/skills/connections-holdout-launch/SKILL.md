---
name: connections-holdout-launch
description: Design, simulate and launch a holdout experiment under an Action Ledger warrant, then read its incrementality.
allowed-tools:
  - cdp_list_journeys
  - cdp_simulate_journey
  - cdp_evaluate_predictive_triggers
  - connections_governance_attention
  - connections_governance_propose
  - cdp_journey_lift
  - cdp_profile_decision
---

# Launch a holdout and read its lift

Use this to prove that a journey earns revenue it would not earn anyway. The agent designs, simulates, proposes and reads. A human grants the warrant and launches. The agent never sends a message or enrolls a profile.

## Loop

1. **Pick the audience.** Run `cdp_evaluate_predictive_triggers` (always a dry run). Use its `candidates` count and `excluded` counts to size the test. For a holdout share `h` (0.10 to 0.20), you need at least `minProfilesPerArm / h` consented candidates so the smaller holdout arm meets `minProfilesPerArm` (default 100 — meaning at least 1,000 candidates for a 10% holdout or 500 for a 20% holdout); otherwise stop because the test cannot reach significance.
2. **Design the split.** Add one `random_split` node to the journey graph with a fixed `salt`, a treatment arm and an arm with `isHoldout: true`. Weights must total 100. Use a holdout of 10% to 20%. Give the split node a stable `id`, such as `holdout_q1`. Never reuse a salt from an earlier test.
3. **Simulate.** Run `cdp_simulate_journey` with the graph and synthetic profiles only. Check that holdout profiles reach no `send_message` node and that treatment profiles exit on the conversion event. Fix the graph and simulate again until both hold.
4. **Check the ledger.** Run `connections_governance_attention`. If `ledger` is `unavailable` and `mode` is `enforced`, stop: the launch would be refused.
5. **Propose the launch.** Run `connections_governance_propose` with `action_type: "connections.journey.go_live"`, `risk_tier: "high"`, a one-line `summary`, and an `impact_preview` such as `{ "journey": "<name>", "split_node_id": "holdout_q1", "holdout_pct": 10, "eligible_profiles": <count> }`. Hand the human the `decision_card_url`. The human approves and launches the journey with the warrant in the Console. This MCP server does not carry warrants.
6. **Spot-check assignment.** After launch, run `cdp_profile_decision` with `fields: ["holdouts"]` for one test profile id you were given. Confirm it carries exactly one arm for the split. Never look up a real person by email or phone for this.
7. **Read the lift.** After at least `windowDays` (default 30), run `cdp_journey_lift` with `journey_id`, `currency` and `splitNodeId` set to the split node `id`. Always pass `splitNodeId`: a journey with several splits answers 409 `ambiguous_split_node` without it.

## Close the loop

Report treatment and holdout net revenue per profile, the lift and its confidence. If the confidence interval includes zero, say "no proven lift" and recommend running longer or with a larger audience, not a launch to 100%. If lift is proven, propose the next step (a larger treatment arm) with a new `connections_governance_propose` call and a new salt.

## Never

- Never remove or shrink the holdout arm of a running test.
- Never put personal data in a summary, an impact preview or a simulation profile.

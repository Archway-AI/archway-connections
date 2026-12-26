// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

test("lift follows the randomized version and withholds action on immature or distorted results", async (ctx) => {
  let clock = "2026-11-01T00:00:00Z";
  const t = await createTestApp({ cdpEnabled: true, now: () => new Date(clock) });
  ctx.after(() => t.drop());
  const { workspaceId } = await seedWorkspace(t, { slug: "lift-experiment" });
  const base = "/admin/v1/workspaces/lift-experiment/cdp";
  const journeyId = randomUUID();
  const lift = (query = "") => t.call("GET", `${base}/journeys/${journeyId}/lift?currency=USD${query}`, { admin: true });
  const triggers = (body: object) => t.call("POST", `${base}/triggers/evaluate`, { admin: true, body });
  const profiles = Array.from({ length: 301 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);

  // Fixed scores and one missing consent. No real recipient or provider is involved.
  await t.pool.query(`INSERT INTO cdp_profiles (workspace_id, profile_id, created_at)
    SELECT $1, id, '2026-01-01' FROM unnest($2::uuid[]) id`, [workspaceId, profiles]);
  await t.pool.query(`INSERT INTO cdp_profile_computed_traits (workspace_id, profile_id, trait_key, value_json)
    SELECT $1, id, k.key, k.value FROM unnest($2::uuid[]) id
    CROSS JOIN jsonb_each('{"p_alive":0.2,"rfm_monetary":4,"engagement_status":"cooling"}') k`, [workspaceId, profiles]);
  await t.pool.query(`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
    SELECT gen_random_uuid(), $1, id, 'email', 'marketing', 'subscribed', 'test', '2026-01-01'
    FROM unnest($2::uuid[]) id`, [workspaceId, profiles.slice(0, 300)]);
  assert.equal((await triggers({ dry_run: false })).status, 400);
  const scored = await triggers({});
  assert.equal(scored.status, 200, scored.text);
  assert.equal(scored.json.dry_run, true);
  assert.equal(scored.json.excluded.unconsented, 1);
  const candidates: string[] = scored.json.candidates.map((c: { profile_id: string }) => c.profile_id);
  assert.deepEqual(candidates, profiles.slice(0, 300));
  await t.pool.query(`INSERT INTO journeys (workspace_id, journey_id, name, status) VALUES ($1, $2, 'Lift', 'active')`, [workspaceId, journeyId]);
  const publish = async (versionNum: number, holdout: number) => {
    const versionId = randomUUID();
    const graph = {
      journeyId, versionId, versionNum, entryNodeId: "entry",
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", next: "split" },
        { id: "split", type: "random_split", salt: "fixed-v1", arms: [
          { key: "variant", weightPct: 100 - holdout, isHoldout: false, next: "recommend" },
          { key: "control", weightPct: holdout, isHoldout: true, next: null },
        ] },
        { id: "recommend", type: "set_variable", key: "recommendation", value: "churn_risk", next: null },
      ],
    };
    await t.pool.query(`INSERT INTO journey_versions (workspace_id, version_id, journey_id, version_num, graph_json, actor_kind, actor_id, published_at)
      VALUES ($1, $2, $3, $4, $5, 'admin_api', 'test', $6)`, [workspaceId, versionId, journeyId, versionNum, graph, clock]);
    return versionId;
  };
  const assign = async (versionId: string, ids: string[], seq: number) => {
    await t.pool.query(`INSERT INTO journey_runs (workspace_id, run_id, journey_id, journey_version_id, profile_id, entry_seq,
      current_node_id, status, created_at, next_wake_at)
      SELECT $1, gen_random_uuid(), $2, $3, id, $4, 'split', 'waiting_time', $5, $5 FROM unnest($6::uuid[]) id`,
    [workspaceId, journeyId, versionId, seq, clock, ids]);
    const cycle = await runJourneyWorkerCycle(t.deps, {
      workerId: "lift-experiment", limit: ids.length,
      channelPort: { async send() { throw new Error("Unexpected send"); }, async retract() { throw new Error("Unexpected retraction"); } },
    });
    assert.equal(cycle.completed, ids.length, JSON.stringify(cycle));
    assert.equal(cycle.messagesSent, 0);
  };
  const first = await publish(1, 50);
  await assign(first, candidates, 1);
  const assigned = await t.pool.query<{ profile_id: string; arm: string }>(
    "SELECT profile_id, arm FROM cdp_holdout_logs WHERE workspace_id = $1 ORDER BY profile_id", [workspaceId],
  );
  const treatment = assigned.rows.filter((p) => p.arm === "treatment").map((p) => p.profile_id);
  const controls = assigned.rows.filter((p) => p.arm === "holdout").map((p) => p.profile_id);
  assert.equal(treatment.length + controls.length, candidates.length);
  assert.ok(treatment.length > 100 && controls.length > 100);
  const recommendations = await t.pool.query<{ profile_id: string }>(`
    SELECT profile_id FROM journey_runs WHERE workspace_id = $1 AND context_vars->>'recommendation' = 'churn_risk'
    ORDER BY profile_id`, [workspaceId]);
  assert.deepEqual(recommendations.rows.map((p) => p.profile_id), treatment);

  clock = "2026-12-15T00:00:00Z";
  const second = await publish(2, 10);
  const empty = await lift();
  assert.equal(empty.status, 200, empty.text);
  assert.equal(empty.json.srm.expected_holdout_share, 0.5);
  assert.equal(empty.json.experiment.journey_version_id, first);
  assert.equal(empty.json.experiment.status, "inconclusive");
  assert.equal(empty.json.experiment.activation_allowed, false);
  assert.equal((await lift("&expectedHoldoutShare=0.1")).status, 409);
  assert.equal((await lift("&minRevenueLiftMinor=100")).status, 400);
  assert.equal((await lift("&minRevenueLiftMinor=0&maxConversionLoss=")).status, 400);
  assert.equal((await lift(`&journeyVersionId=${randomUUID()}`)).status, 404);
  assert.equal((await lift("&asOf=2026-10-01T00:00:00Z")).json.experiment.status, "no_assignments");

  // Late-arriving verified server purchases. A browser copy, an unrelated currency and a duplicate refund do not add revenue.
  await t.pool.query(`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, source_trust)
    SELECT $1, 'server-' || id, id, 'purchase', '2026-11-05', '{"currency":"USD","value_minor":5000,"order_id":"a"}', 2
    FROM unnest($2::uuid[]) id`, [workspaceId, treatment]);
  await t.pool.query(`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, source_trust) VALUES
    ($1, 'browser', $2, 'purchase', '2026-11-04', '{"currency":"USD","value_minor":9999,"order_id":"a"}', 1),
    ($1, 'euro', $2, 'purchase', '2026-11-06', '{"currency":"EUR","value_minor":10000,"order_id":"b"}', 2),
    ($1, 'refund', $2, 'refund', '2026-11-07', '{"currency":"USD","value_minor":1500,"order_id":"a","refund_id":"r"}', 2),
    ($1, 'repeat', $2, 'refund', '2026-11-08', '{"currency":"USD","value_minor":1500,"order_id":"a","refund_id":"r"}', 2)`,
  [workspaceId, treatment[0]]);
  const thresholds = "&minRevenueLiftMinor=100&maxConversionLoss=0.02";
  const partial = (await lift("&asOf=2026-11-10T00:00:00Z" + thresholds)).json;
  assert.equal(partial.experiment.status, "window_open");
  assert.equal(partial.experiment.incomplete_profiles, candidates.length);
  assert.equal(partial.experiment.recommendation, "withhold");
  const result = (await lift(thresholds)).json;
  assert.equal(result.arms.treatment.net_revenue_minor, treatment.length * 5000 - 1500);
  assert.equal(result.arms.holdout.net_revenue_minor, 0);
  assert.deepEqual(result.experiment.assigned_profiles, { treatment: treatment.length, holdout: controls.length });
  assert.equal(result.experiment.allocation_source, "journey_version");
  assert.ok(result.net_revenue_per_user.ci95_minor[0] < result.net_revenue_per_user.absolute_lift_minor);
  assert.equal(result.experiment.status, "positive");
  assert.equal(result.experiment.recommendation, "review_only");
  assert.equal(result.experiment.activation_allowed, false);
  assert.equal((await lift()).json.experiment.recommendation, "withhold");
  assert.equal((await lift("&minRevenueLiftMinor=5000&maxConversionLoss=0.02")).json.experiment.recommendation, "withhold");

  // A higher spend per buyer can conceal harm to conversion. The loss threshold takes precedence.
  await t.pool.query(`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, source_trust)
    SELECT $1, 'control-' || id, id, 'purchase', '2026-11-09', '{"currency":"USD","value_minor":500,"order_id":"c"}', 2
    FROM unnest($2::uuid[]) id`, [workspaceId, controls]);
  await t.pool.query(`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, source_trust)
    SELECT $1, 'return-' || id, id, 'refund', '2026-11-10', '{"currency":"USD","value_minor":5000,"order_id":"a","refund_id":"full"}', 2
    FROM unnest($2::uuid[]) id`, [workspaceId, treatment.slice(0, 60)]);
  const harm = (await lift(thresholds)).json;
  assert.ok(harm.net_revenue_per_user.ci95_minor[0] > 100);
  assert.ok(harm.conversion.ci95[1] < -0.02);
  assert.equal(harm.experiment.status, "harm");
  assert.equal(harm.experiment.recommendation, "withhold");
  assert.equal(harm.experiment.activation_allowed, false);
  assert.equal((await lift()).json.experiment.status, "harm");

  await assign(second, candidates.slice(0, 2), 2);
  const mixed = await lift();
  assert.equal(mixed.status, 409);
  assert.deepEqual(mixed.json.journey_version_ids, [first, second].sort());
  assert.equal((await lift(`&journeyVersionId=${second}`)).json.experiment.status, "insufficient_sample");
  const pinned = `&journeyVersionId=${first}${thresholds}`;
  assert.deepEqual((await lift(pinned)).json.arms, harm.arms);
  // Legacy reports can have assignment history without a saved graph. A query target is descriptive only.
  const legacy = randomUUID();
  await t.pool.query(`WITH imported AS (
    INSERT INTO journey_runs (workspace_id, run_id, journey_id, journey_version_id, profile_id, entry_seq,
      current_node_id, status, created_at)
    SELECT $1, gen_random_uuid(), $2, $3, profile_id, 4, 'split', 'completed', '2026-11-01'
    FROM cdp_holdout_logs WHERE workspace_id = $1 AND audience_id = $2
    RETURNING workspace_id, run_id, profile_id
  ) INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
    SELECT i.workspace_id, i.run_id, 'split', 'random_split', jsonb_build_object('is_holdout', h.arm = 'holdout'), '2026-11-01'
    FROM imported i JOIN cdp_holdout_logs h USING (workspace_id, profile_id)
    WHERE h.audience_id = $2`, [workspaceId, journeyId, legacy]);
  const historical = (await lift(`&journeyVersionId=${legacy}&expectedHoldoutShare=0.5${thresholds}`)).json;
  assert.equal(historical.experiment.status, "unknown_allocation");
  assert.equal(historical.experiment.allocation_source, "query");
  assert.equal(historical.experiment.recommendation, "withhold");

  await t.pool.query("UPDATE cdp_profiles SET suppressed_at = $1 WHERE profile_id = ANY($2::uuid[])", [clock, controls.slice(0, 100)]);
  const skew = (await lift(pinned)).json;
  assert.equal(skew.excluded_profiles.suppressed, 100);
  assert.equal(skew.arms.holdout.profiles, controls.length - 100);
  assert.equal(skew.experiment.assignment_srm.detected, false);
  assert.equal(skew.srm.detected, true);
  assert.equal(skew.experiment.status, "allocation_mismatch");
  assert.equal(skew.experiment.recommendation, "withhold");
  assert.equal(skew.experiment.activation_allowed, false);

  // An intentionally biased entrant list also fails before any post-assignment exclusions.
  const third = await publish(3, 50);
  await assign(third, treatment, 3);
  const biased = (await lift(`&journeyVersionId=${third}${thresholds}`)).json;
  assert.equal(biased.experiment.assignment_srm.detected, true);
  assert.equal(biased.experiment.assignment_srm.observed_holdout_share, 0);
  assert.equal(biased.experiment.status, "allocation_mismatch");
  assert.equal(biased.experiment.recommendation, "withhold");
});

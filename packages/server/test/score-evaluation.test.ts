// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { createTestApp, seedWorkspace } from "./helpers.ts";

test("90-day calibration uses pre-split features, a complete holdout and a fixed contact budget without sending", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true, now: () => new Date("2026-08-10T00:00:00Z") });
  ctx.after(() => t.drop());
  const { workspaceId, slug } = await seedWorkspace(t, { slug: "score-evaluation" });
  const other = await seedWorkspace(t, { slug: "unrelated" });
  const journeyId = randomUUID();
  const versionId = randomUUID();
  const options = {
    journeyId, journeyVersionId: versionId, splitNodeId: "split", currency: "USD",
    forecastAt: "2026-04-01T00:00:00Z", ordersCompleteThrough: "2026-08-01T00:00:00Z",
    budgetProfiles: 40, minPredictedOrders: 0, minRevenueLiftMinor: 10, maxConversionLoss: 0.02,
  };
  const evaluate = (changes: object = {}, ws = slug) =>
    t.call("POST", `/admin/v1/workspaces/${ws}/cdp/scores/evaluate`, { admin: true, body: { ...options, ...changes } });

  assert.equal((await evaluate({ dry_run: false })).status, 400);
  assert.equal((await evaluate({ ordersCompleteThrough: undefined })).status, 400);
  assert.equal((await evaluate({ budgetProfiles: -1 })).status, 400);
  assert.equal((await evaluate({ ordersCompleteThrough: "2026-09-01T00:00:00Z" })).status, 409);
  assert.equal((await evaluate({ ordersCompleteThrough: "2026-06-29T23:59:59Z" })).status, 409);
  const ids = Array.from({ length: 240 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
  const graph = {
    journeyId, versionId, versionNum: 1, entryNodeId: "entry",
    nodes: [
      { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", next: "split" },
      { id: "split", type: "random_split", salt: "fixture", arms: [
        { key: "treatment", weightPct: 50, isHoldout: false, next: null },
        { key: "holdout", weightPct: 50, isHoldout: true, next: null },
      ] },
    ],
  };
  await t.pool.query("INSERT INTO journeys (workspace_id,journey_id,name,status) VALUES ($1,$2,'Ranked','active')", [workspaceId, journeyId]);
  await t.pool.query(`INSERT INTO journey_versions (workspace_id,version_id,journey_id,version_num,graph_json,actor_kind,actor_id,published_at)
    VALUES ($1,$2,$3,1,$4,'admin_api','test','2026-03-20')`, [workspaceId, versionId, journeyId, graph]);
  await t.pool.query(`INSERT INTO cdp_profiles (workspace_id,profile_id,created_at)
    SELECT $1,id,'2025-01-01' FROM unnest($2::uuid[]) id`, [workspaceId, ids]);
  await t.pool.query(`INSERT INTO cdp_channel_endpoints (workspace_id,endpoint_id,profile_id,channel,address_or_token,address_hash,status,last_seen_at)
    SELECT $1,gen_random_uuid(),id,'email',id::text || '@example.test',encode(sha256(convert_to(id::text,'UTF8')),'hex'),'active','2026-01-01'
    FROM unnest($2::uuid[]) id`, [workspaceId, ids]);
  await t.pool.query(`INSERT INTO cdp_consent_ledger (consent_id,workspace_id,profile_id,channel,purpose,status,source,effective_at)
    SELECT gen_random_uuid(),$1,id,'email','marketing','subscribed','test','2026-01-01'
    FROM unnest($2::uuid[]) id`, [workspaceId, ids]);
  await t.pool.query(`INSERT INTO journey_runs (workspace_id,run_id,journey_id,journey_version_id,profile_id,entry_seq,current_node_id,status,created_at)
    SELECT $1,id,$2,$3,id,1,'done','completed',$4 FROM unnest($5::uuid[]) id`, [workspaceId, journeyId, versionId, options.forecastAt, ids]);
  await t.pool.query(`INSERT INTO journey_run_steps (workspace_id,run_id,node_id,outcome,detail,executed_at)
    SELECT $1,id,'split','random_split',jsonb_build_object('is_holdout',n%2=0),$2
    FROM unnest($3::uuid[]) WITH ORDINALITY p(id,n)`, [workspaceId, options.forecastAt, ids]);
  const orders = (profiles: string[], timestamp: string, currency = "USD") => t.pool.query(
    `INSERT INTO commerce_orders (workspace_id,profile_id,order_id,status,currency,total_minor,created_at)
      SELECT $1,id,gen_random_uuid()::text,'paid',$3,1000,$4 FROM unnest($2::uuid[]) id`, [workspaceId, profiles, currency, timestamp]);
  await orders(ids, "2025-12-01");
  await orders(ids.slice(0, 120), "2026-03-29");
  await orders(ids.slice(120), "2025-12-15");
  assert.equal((await evaluate({}, other.slug)).status, 404);
  assert.equal((await evaluate({ forecastAt: "2026-04-02T00:00:00Z" })).status, 409);
  assert.equal((await evaluate()).status, 409);
  await orders(ids.slice(0, 120), "2026-04-02");
  await orders(ids, "2026-06-30");
  await orders(ids, "2026-04-02", "EUR");
  const first = await evaluate();
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.activation_allowed, false);
  assert.equal(first.json.policy.exploration_budget, 0);
  assert.equal(first.json.policy.no_action.contacts, 0);
  assert.equal(first.json.policy.no_action.historical_holdout.profiles, 120);
  assert.equal(first.json.policy.no_action.historical_holdout.observed_orders, 60);
  const random = first.json.policy.randomized;
  assert.equal(random.seed, "order-replay-v1");
  assert.equal(random.profiles, 40);
  assert.equal(random.holdout.profiles, 20);
  assert.equal(random.treatment.profiles, 20);
  assert.equal(random.holdout.observed_orders, 11);
  assert.equal(random.treatment.observed_orders, 12);
  assert.equal(first.json.policy.selected.profiles, 40);
  assert.equal(first.json.policy.selected.holdout.profiles, 20);
  assert.equal(first.json.policy.selected.holdout.observed_orders, 20);
  assert.equal(first.json.policy.uniform_holdout_expected_orders, 10);
  assert.equal(first.json.policy.selected.treatment.observed_orders, 20);
  assert.equal(first.json.calibration.holdout.observed_orders, 60);
  assert.equal(first.json.calibration.holdout.profiles, 120);
  const bands: { profiles: number; observed_orders: number }[] = first.json.calibration.holdout_bands;
  assert.equal(bands.reduce((n, band) => n + band.profiles, 0), 120);
  assert.equal(bands.reduce((n, band) => n + band.observed_orders, 0), 60);
  assert.ok(first.json.calibration.holdout.mean_absolute_error > 0);
  assert.equal(first.json.experiment.status, "inconclusive");
  assert.equal(first.json.experiment.recommendation, "withhold");
  assert.ok(!first.text.includes(ids[0]!) && !first.text.includes("@example.test"));
  assert.deepEqual((await evaluate()).json, first.json);
  await orders(ids.slice(-20), "2026-06-29T23:59:59Z");
  const revised = await evaluate();
  assert.deepEqual(revised.json.model, first.json.model);
  assert.deepEqual(revised.json.policy.selected, first.json.policy.selected);
  assert.equal(revised.json.policy.randomized.holdout.predicted_orders, random.holdout.predicted_orders);
  assert.equal(revised.json.policy.randomized.holdout.observed_orders, 14);
  assert.equal(revised.json.policy.randomized.treatment.observed_orders, 13);
  assert.equal(revised.json.activation_allowed, false);
  assert.equal(revised.json.calibration.holdout.observed_orders, 70);
  for (const options of [{ budgetProfiles: 0 }, { minPredictedOrders: 1e5 }]) {
    const result = await evaluate(options);
    assert.equal(result.json.policy.selected.profiles, 0);
    assert.equal(result.json.policy.randomized.profiles, 0);
  }
  await t.pool.query(`INSERT INTO cdp_consent_ledger (consent_id,workspace_id,profile_id,channel,purpose,status,source,effective_at)
    VALUES (gen_random_uuid(),$1,$2,'email','marketing','unsubscribed','test','2026-07-31')`, [workspaceId, ids[1]]);
  const withdrawn = await evaluate();
  assert.equal(withdrawn.json.policy.eligible, 239);
  assert.equal(withdrawn.json.policy.selected.holdout.profiles, 19);
  assert.equal(withdrawn.json.policy.randomized.holdout.profiles, 19);
  assert.equal(withdrawn.json.policy.no_action.historical_holdout.profiles, 119);
  const all = await evaluate({ budgetProfiles: 240 });
  assert.equal(all.json.policy.randomized.profiles, 239);
  for (const arm of ["treatment", "holdout"]) {
    assert.equal(all.json.policy.randomized[arm].observed_orders, all.json.policy.selected[arm].observed_orders);
  }
  assert.deepEqual(withdrawn.json.calibration, revised.json.calibration);
  assert.equal((await t.pool.query("SELECT 1 FROM cdp_profile_computed_traits WHERE workspace_id=$1", [workspaceId])).rowCount, 0);

  // Compare to the normal score writer for the same full buyer cohort and forecast time.
  const path = `/admin/v1/workspaces/${slug}/cdp`;
  const scored = await t.call("POST", path + "/scores/compute", {
    admin: true, body: { currency: "USD", asOf: options.forecastAt },
  });
  assert.equal(scored.status, 200, scored.text);
  const persisted = await t.pool.query(`SELECT sum(value_json::float8) AS total FROM cdp_profile_computed_traits
    WHERE workspace_id=$1 AND trait_key='predicted_orders_90d' AND profile_id=ANY($2::uuid[])`,
  [workspaceId, ids.filter((_, i) => i % 2 === 1)]);
  assert.ok(Math.abs(persisted.rows[0].total - first.json.calibration.holdout.predicted_orders) < 1e-8);
  await t.pool.query("UPDATE cdp_profiles SET suppressed_at='2026-08-01' WHERE workspace_id=$1 AND profile_id=$2", [workspaceId, ids[1]]);
  assert.equal((await evaluate()).status, 409);
  const graphWithoutScores = {
    parentModel: "customers",
    models: {
      customers: {
        name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: { profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "internal", allowed_uses: ["segmentation"] } },
      },
    },
  };
  const denied = await t.call("PUT", path + "/data-graph", { admin: true, body: { graph: graphWithoutScores } });
  assert.equal(denied.status, 200, denied.text);
  assert.equal((await evaluate()).status, 403);
});

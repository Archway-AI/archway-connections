import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { computeHoldoutLiftReference, SCORE_KEYS } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { mountLiftRoutes } from "../src/cdp/lift-routes.ts";
import { computeScores, SCORING_SOURCE_FIELDS } from "../src/cdp/scores.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const tombstone = (profileId: string) => createHash("sha256").update(`erasure:profile:${profileId}`, "utf8").digest("hex");

function liftApi(t: TestApp) {
  const admin = new Hono();
  mountLiftRoutes(admin, t.deps, async (ref) => (await t.db.execute<{ id: string }>(sql`SELECT id FROM workspaces WHERE slug = ${ref}`)).rows[0]);
  return async (method: string, path: string, body?: unknown) => {
    const response = await admin.request(path, {
      method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, json: JSON.parse(text), text };
  };
}

type Field = { name: string; valueType: string; sensitivity: string; allowed_uses: string[]; privacy?: string };
const field = (name: string, valueType: string): Field => ({ name, valueType, sensitivity: "internal", allowed_uses: ["segmentation"] });
const fields = (entries: [string, string][]) => Object.fromEntries(entries.map(([name, type]) => [name, field(name, type)]));

function scoringGraph(change: (graph: { models: Record<string, { columns: Record<string, Field> }>; eventProperties: Record<string, Field> }) => void = () => {}) {
  const propertyType = (key: string) => key.endsWith("_minor") ? "integer"
    : ["verified_human", "is_bot", "apple_mpp", "is_mpp"].includes(key) ? "boolean" : "string";
  const graph = {
    parentModel: "customers",
    models: {
      customers: { name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
        columns: fields([["profile_id", "uuid"], ["timezone", "string"]]) },
      orders: { name: "orders", kind: "related", tableName: "commerce_orders", primaryKey: "order_id",
        columns: fields([["order_id", "string"], ["profile_id", "uuid"], ["total_minor", "integer"], ["currency", "string"],
          ["status", "string"], ["created_at", "timestamp"]]) },
      events: { name: "events", kind: "event", tableName: "cdp_events", primaryKey: "event_id",
        columns: fields([["event_id", "string"], ["profile_id", "uuid"], ["event_name", "string"], ["effective_at", "timestamp"],
          ["properties", "jsonb"]]) },
    },
    eventProperties: fields(SCORING_SOURCE_FIELDS.eventProperties.map((key) => [key, propertyType(key)])),
  };
  change(graph);
  return graph;
}

test("custom Data Graphs score when they allow every source field and fail closed when they block one", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "custom-graph-scores" });
  const [human, buyer, browser] = [randomUUID(), randomUUID(), randomUUID()];
  const asOf = "2026-06-26T00:00:00Z";
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at) VALUES
      (${w.workspaceId}::uuid, ${human}::uuid, '{"timezone":"America/Los_Angeles"}', '2026-01-01'),
      (${w.workspaceId}::uuid, ${buyer}::uuid, '{}', '2026-01-01'),
      (${w.workspaceId}::uuid, ${browser}::uuid, '{}', '2026-01-01')
  `);
  await t.db.execute(sql`
    INSERT INTO commerce_orders (workspace_id, profile_id, order_id, status, currency, total_minor, created_at) VALUES
      (${w.workspaceId}::uuid, ${human}::uuid, 'h-1', 'paid', 'USD', 1000, '2026-01-02T14:00:00Z'),
      (${w.workspaceId}::uuid, ${human}::uuid, 'h-2', 'paid', 'USD', 2000, '2026-06-25T14:00:00Z'),
      (${w.workspaceId}::uuid, ${buyer}::uuid, 'b-1', 'paid', 'USD', 3000, '2026-03-02T14:00:00Z')
  `);
  await t.db.execute(sql`
    INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties, source_trust)
    SELECT ${w.workspaceId}::uuid, ${human}::uuid, 'open_' || n, 'message_opened', '2026-06-25T22:00:00Z'::timestamptz,
      '{"channel":"email","verified_human":true}'::jsonb, 2
    FROM generate_series(1, 15) n
  `);
  const path = `/admin/v1/workspaces/${w.slug}/cdp`;
  const saved = async () => (await t.db.execute<{ profile_id: string; score: Record<string, unknown> }>(sql`
    SELECT profile_id, jsonb_object_agg(trait_key, value_json) AS score FROM cdp_profile_computed_traits
    WHERE workspace_id = ${w.workspaceId}::uuid GROUP BY profile_id ORDER BY profile_id
  `)).rows;
  const compute = (body: Record<string, unknown> = {}) => t.call("POST", path + "/scores/compute", { admin: true, body: { asOf, ...body } });
  const putGraph = async (graph: unknown) => {
    const response = await t.call("PUT", path + "/data-graph", { admin: true, body: { graph } });
    assert.equal(response.status, 200, response.text);
  };

  const builtin = await compute();
  assert.equal(builtin.status, 200, builtin.text);
  const builtinScores = await saved();
  assert.equal(builtinScores.find((row) => row.profile_id === human)!.score.best_send_hour, 15);

  // One-profile chunks walk the cohort by keyset and score exactly like one chunk.
  const chunked = await compute({ chunkSize: 1 });
  assert.equal(chunked.status, 200, chunked.text);
  assert.equal(chunked.json.chunks, 3);
  assert.deepEqual(chunked.json.calibration, builtin.json.calibration);
  assert.deepEqual(await saved(), builtinScores);

  await putGraph(scoringGraph());
  const custom = await compute();
  assert.equal(custom.status, 200, custom.text);
  assert.equal(custom.json.engine, "wasm");
  assert.equal(custom.json.scanned, 3);
  assert.deepEqual(await saved(), builtinScores);

  // A graph that leaves the profile timezone out scores local hours in the request timezone.
  await putGraph(scoringGraph((graph) => { delete graph.models.customers!.columns.timezone; }));
  assert.equal((await compute()).status, 200);
  assert.equal((await saved()).find((row) => row.profile_id === human)!.score.best_send_hour, 22);

  for (const blocked of [
    scoringGraph((graph) => { graph.models.orders!.columns.total_minor!.sensitivity = "secret"; }),
    scoringGraph((graph) => { graph.eventProperties.refund_minor!.privacy = "blocked"; }),
    scoringGraph((graph) => { graph.models.events!.columns.properties!.allowed_uses = ["personalization"]; }),
    scoringGraph((graph) => { delete graph.eventProperties.verified_human; }),
  ]) {
    await putGraph(blocked);
    const refused = await compute();
    assert.equal(refused.status, 400, refused.text);
    assert.equal(refused.json.error, "unsupported_scoring_graph");
  }
});

test("scores cohorts above 20,000 profiles in keyset chunks and rescoring only changed profiles", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "large-cohort-scores" });
  const asOf = "2026-06-26T00:00:00Z";
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at, updated_at)
    SELECT ${w.workspaceId}::uuid, md5('large-' || n)::uuid, '2026-01-01', '2026-01-01' FROM generate_series(1, 20500) n
  `);
  await t.db.execute(sql`
    INSERT INTO commerce_orders (workspace_id, profile_id, order_id, status, currency, total_minor, created_at)
    SELECT ${w.workspaceId}::uuid, md5('large-' || n)::uuid, 'large-' || n || '-' || k, 'paid', 'USD', 500 + (n * 37 % 9000),
      '2026-01-05'::timestamptz + make_interval(days => (n * k * 13) % 150)
    FROM generate_series(1, 20500) n CROSS JOIN generate_series(1, 3) k WHERE n % 4 >= k
  `);
  // Autovacuum keeps statistics on live tables. Without them the planner joins the chunk's aggregates by nested loop.
  await t.db.execute(sql`ANALYZE cdp_profiles, commerce_orders`);
  const tooLarge = await computeScores(t.deps, w.workspaceId, { asOf, maxProfiles: 20_000 }).catch((error: Error) => error);
  assert.equal((tooLarge as Error).message, "scoring_cohort_too_large");

  const full = await computeScores(t.deps, w.workspaceId, { asOf });
  assert.equal(full.scanned, 20_500);
  assert.equal(full.scored, 20_500);
  assert.equal(full.chunks, 3);
  assert.equal(full.engine, "wasm");
  assert.equal(full.calibrationRows, 15_375);
  const traits = await t.db.execute<{ profiles: number; rows: number }>(sql`
    SELECT count(DISTINCT profile_id)::int AS profiles, count(*)::int AS rows FROM cdp_profile_computed_traits
    WHERE workspace_id = ${w.workspaceId}::uuid
  `);
  assert.deepEqual(traits.rows[0], { profiles: 20_500, rows: 20_500 * SCORE_KEYS.length });

  const changed = "00000000-0000-4000-8000-000000000001";
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at, updated_at)
    VALUES (${w.workspaceId}::uuid, ${changed}::uuid, '2026-01-01', '2026-01-01')
  `);
  const incremental = await computeScores(t.deps, w.workspaceId, { asOf, incrementalSince: "2026-06-10T00:00:00Z", chunkSize: 7_000 });
  assert.equal(incremental.incremental, true);
  assert.equal(incremental.scanned, 20_501);
  assert.equal(incremental.scored, 1);
  assert.equal(incremental.chunks, 3);
  const after = await t.db.execute<{ rows: number }>(sql`
    SELECT count(*)::int AS rows FROM cdp_profile_computed_traits WHERE workspace_id = ${w.workspaceId}::uuid
  `);
  assert.equal(after.rows[0]!.rows, 20_501 * SCORE_KEYS.length);
});

test("holdout lift counts exact verified net revenue and tests it against the holdout arm", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "holdout-lift" });
  const call = liftApi(t);
  const journeyId = randomUUID();
  const versionId = randomUUID();
  const enrolledAt = "2026-11-01T00:00:00.000Z";
  const arms = (["treatment", "holdout"] as const).flatMap((arm) =>
    Array.from({ length: 120 }, (_, i) => ({ arm, k: i + 1, id: randomUUID(), run: randomUUID() })));
  const suppressed = arms.find((p) => p.arm === "treatment" && p.k === 2)!;
  const erased = arms.find((p) => p.arm === "treatment" && p.k === 4)!;
  const reentered = arms.find((p) => p.arm === "treatment" && p.k === 6)!;
  await t.db.execute(sql`INSERT INTO journeys (workspace_id, journey_id, name, status) VALUES (${w.workspaceId}::uuid, ${journeyId}::uuid, 'Win-back', 'active')`);
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at)
    SELECT ${w.workspaceId}::uuid, id, '2026-01-01' FROM unnest(${sql.param(arms.map((p) => p.id))}::uuid[]) id
  `);
  await t.db.execute(sql`UPDATE cdp_profiles SET suppressed_at = '2026-11-20' WHERE profile_id = ${suppressed.id}::uuid`);
  await t.db.execute(sql`
    INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
    VALUES (${w.workspaceId}::uuid, ${tombstone(erased.id)}, 'erase-1')
  `);
  const runs = [...arms.map((p) => ({ ...p, entry: 1, at: enrolledAt, holdout: p.arm === "holdout" })),
    { ...reentered, run: randomUUID(), entry: 2, at: "2026-11-05T00:00:00.000Z", holdout: true }];
  await t.db.execute(sql`
    INSERT INTO journey_runs (workspace_id, run_id, journey_id, journey_version_id, profile_id, entry_seq, current_node_id, status, created_at)
    SELECT ${w.workspaceId}::uuid, r.run, ${journeyId}::uuid, ${versionId}::uuid, r.id, r.entry, 'done', 'completed', r.at
    FROM jsonb_to_recordset(${JSON.stringify(runs)}::jsonb) AS r(run uuid, id uuid, entry int, at timestamptz)
  `);
  await t.db.execute(sql`
    INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
    SELECT ${w.workspaceId}::uuid, r.run, 'split', 'random_split',
      jsonb_build_object('arm', CASE WHEN r.holdout THEN 'control' ELSE 'variant' END, 'is_holdout', r.holdout, 'bucket', 1), r.at
    FROM jsonb_to_recordset(${JSON.stringify(runs)}::jsonb) AS r(run uuid, holdout boolean, at timestamptz)
  `);

  type Event = { event_id: string; profile_id: string; event_name: string; effective_at: string; properties: Record<string, unknown>; source_trust: number };
  const events: Event[] = [];
  const emit = (profile: string, name: string, at: string, properties: Record<string, unknown>, trust = 2) =>
    events.push({ event_id: `e${events.length}`, profile_id: profile, event_name: name, effective_at: at, properties, source_trust: trust });
  const purchase = (order: string, value: number, currency = "USD") => ({ order_id: order, currency, value_minor: value });
  const refund = (order: string, refundId: string, value: number) => ({ order_id: order, refund_id: refundId, currency: "USD", value_minor: value });
  const expected = { treatment: { profiles: 0, converters: 0, gross: 0, refunds: 0, nets: [] as number[] }, holdout: { profiles: 0, converters: 0, gross: 0, refunds: 0, nets: [] as number[] } };
  for (const { arm, k, id } of arms) {
    const order = `o-${arm}-${k}`;
    let gross = 0;
    let refunded = 0;
    if (arm === "treatment") {
      if (k % 2 === 0) {
        emit(id, "purchase", "2026-11-10T00:00:00Z", purchase(order, 5000));
        gross = 5000;
        if (k % 3 === 0) emit(id, "purchase", "2026-11-11T00:00:00Z", purchase(order, 5000));
        if (k % 4 === 0) {
          emit(id, "refund", "2026-11-12T00:00:00Z", refund(order, `r-${k}`, 1500));
          emit(id, "refund", "2026-11-12T01:00:00Z", refund(order, `r-${k}`, 1500));
          refunded += 1500;
        }
        if (k % 12 === 0) {
          emit(id, "refund", "2026-11-20T00:00:00Z", refund(order, `r2-${k}`, 4000));
          refunded = Math.min(refunded + 4000, gross);
        }
        if (k % 8 === 0) emit(id, "refund", "2026-11-13T00:00:00Z", refund(order, `browser-${k}`, 5000), 1);
        if (k % 5 === 0) emit(id, "refund", "2026-12-03T00:00:00Z", refund(order, `late-${k}`, 1000));
      }
      if (k % 10 === 0) emit(id, "purchase", "2026-11-09T00:00:00Z", purchase(order, 9999), 1);
      if (k % 5 === 0) emit(id, "purchase", "2026-12-05T00:00:00Z", purchase(`late-${k}`, 7000));
      if (k % 7 === 0) emit(id, "purchase", "2026-10-20T00:00:00Z", purchase(`pre-${k}`, 7000));
      if (k % 9 === 0) emit(id, "purchase", "2026-11-14T00:00:00Z", purchase(`eur-${k}`, 7000, "EUR"));
    } else {
      if (k % 6 === 0) {
        emit(id, "purchase", "2026-11-15T00:00:00Z", purchase(order, 5000));
        gross = 5000;
      }
      emit(id, "purchase", "2026-11-15T00:00:00Z", purchase(`browser-${k}`, 9999), 1);
    }
    if (id === suppressed.id || id === erased.id) continue;
    const totals = expected[arm];
    totals.profiles++;
    totals.gross += gross;
    totals.refunds += refunded;
    totals.nets.push(gross - refunded);
    if (gross - refunded > 0) totals.converters++;
  }
  await t.db.execute(sql`
    INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, source_trust)
    SELECT ${w.workspaceId}::uuid, e.event_id, e.profile_id, e.event_name, e.effective_at, e.properties, e.source_trust
    FROM jsonb_to_recordset(${JSON.stringify(events)}::jsonb)
      AS e(event_id text, profile_id uuid, event_name text, effective_at timestamptz, properties jsonb, source_trust int)
  `);

  const path = `/workspaces/${w.slug}/cdp/journeys/${journeyId}/lift?currency=USD&windowDays=30&asOf=2026-12-15T00:00:00Z`;
  const response = await call("GET", path);
  assert.equal(response.status, 200, response.text);
  const report = response.json;
  const variance = (values: number[]) => {
    const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
    return values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / (values.length - 1);
  };
  for (const arm of ["treatment", "holdout"] as const) {
    const net = expected[arm].gross - expected[arm].refunds;
    assert.deepEqual(report.arms[arm], {
      profiles: expected[arm].profiles, converters: expected[arm].converters,
      conversion_rate: expected[arm].converters / expected[arm].profiles,
      gross_revenue_minor: expected[arm].gross, refunds_minor: expected[arm].refunds,
      net_revenue_minor: net, net_revenue_per_user_minor: net / expected[arm].profiles,
    }, arm);
  }
  assert.deepEqual(report.arms.treatment, {
    // 58 buyers. 29 keep 3,500 after a partial refund, and 10 are refunded in full.
    profiles: 118, converters: 48, conversion_rate: 48 / 118, gross_revenue_minor: 290_000, refunds_minor: 78_500,
    net_revenue_minor: 211_500, net_revenue_per_user_minor: 211_500 / 118,
  });
  assert.equal(report.arms.holdout.net_revenue_minor, 100_000);
  assert.deepEqual(report.excluded_profiles, { suppressed: 1, erased: 1 });
  const stats = (arm: "treatment" | "holdout") => ({
    profiles: expected[arm].profiles, converters: expected[arm].converters,
    netRevenue: expected[arm].gross - expected[arm].refunds, netRevenueVariance: variance(expected[arm].nets),
  });
  const reference = computeHoldoutLiftReference(stats("treatment"), stats("holdout"));
  assert.ok(Math.abs(report.conversion.p_value - reference.conversionPValue!) <= 1e-9);
  assert.ok(Math.abs(report.net_revenue_per_user.p_value - reference.revenuePerUserPValue!) <= 1e-9);
  assert.ok(report.conversion.p_value < 0.05 && report.net_revenue_per_user.p_value < 0.05);
  assert.equal(report.statistically_significant, true);
  assert.equal(report.conversion.statistically_significant, true);
  assert.equal(report.incremental_net_revenue_minor, Math.round((211_500 / 118 - 100_000 / 120) * 118));
  assert.equal(report.insufficient_sample, false);
  assert.equal(report.engine, "wasm");
  assert.equal(report.split_node_id, "split");
  for (const { id } of arms) assert.ok(!response.text.includes(id));

  // Multi-split isolation: adding a second random_split node refuses unscoped pooling (409) and scopes cleanly when splitNodeId is supplied.
  const secondSplitProfiles = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at)
    SELECT ${w.workspaceId}::uuid, id, '2026-01-01' FROM unnest(${sql.param(secondSplitProfiles)}::uuid[]) id
  `);
  const secondRuns = secondSplitProfiles.map((id, idx) => ({
    run: randomUUID(), id, entry: 1, at: enrolledAt, holdout: idx >= 2,
  }));
  await t.db.execute(sql`
    INSERT INTO journey_runs (workspace_id, run_id, journey_id, journey_version_id, profile_id, entry_seq, current_node_id, status, created_at)
    SELECT ${w.workspaceId}::uuid, r.run, ${journeyId}::uuid, ${versionId}::uuid, r.id, r.entry, 'done', 'completed', r.at
    FROM jsonb_to_recordset(${JSON.stringify(secondRuns)}::jsonb) AS r(run uuid, id uuid, entry int, at timestamptz)
  `);
  await t.db.execute(sql`
    INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
    SELECT ${w.workspaceId}::uuid, r.run, 'split_b', 'random_split',
      jsonb_build_object('arm', CASE WHEN r.holdout THEN 'control' ELSE 'variant' END, 'is_holdout', r.holdout, 'bucket', 1), r.at
    FROM jsonb_to_recordset(${JSON.stringify(secondRuns)}::jsonb) AS r(run uuid, holdout boolean, at timestamptz)
  `);
  await t.db.execute(sql`
    INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, source_trust)
    VALUES (${w.workspaceId}::uuid, 'split_b_buy_1', ${secondSplitProfiles[0]}::uuid, 'purchase', '2026-11-10T00:00:00Z'::timestamptz,
      '{"order_id":"o-split-b-1","currency":"USD","value_minor":9000}'::jsonb, 2)
  `);

  // Also record a split_b holdout step on an existing split-A treatment profile to prove per-split isolation on shared profiles.
  const sharedRun = arms.find((p) => p.arm === "treatment" && p.k === 1)!;
  await t.db.execute(sql`
    INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
    VALUES (${w.workspaceId}::uuid, ${sharedRun.run}::uuid, 'split_b', 'random_split',
      jsonb_build_object('arm', 'control', 'is_holdout', true, 'bucket', 1), '2026-11-02T00:00:00.000Z'::timestamptz)
  `);

  const ambiguous = await call("GET", path);
  assert.equal(ambiguous.status, 409, ambiguous.text);
  assert.deepEqual(ambiguous.json, { error: "ambiguous_split_node", split_node_ids: ["split", "split_b"] });

  const scopedA = await call("GET", path + "&splitNodeId=split");
  assert.equal(scopedA.status, 200, scopedA.text);
  assert.equal(scopedA.json.split_node_id, "split");
  assert.equal(scopedA.json.arms.treatment.profiles, 118);
  assert.equal(scopedA.json.arms.treatment.net_revenue_minor, 211_500);

  const scopedB = await call("GET", path + "&splitNodeId=split_b&minProfilesPerArm=2");
  assert.equal(scopedB.status, 200, scopedB.text);
  assert.equal(scopedB.json.split_node_id, "split_b");
  assert.equal(scopedB.json.arms.treatment.profiles, 2);
  assert.equal(scopedB.json.arms.treatment.net_revenue_minor, 9000);
  assert.equal(scopedB.json.arms.holdout.profiles, 3);
  assert.equal(scopedB.json.arms.holdout.net_revenue_minor, 0);

  const small = await call("GET", path + "&splitNodeId=split&minProfilesPerArm=500");
  assert.equal(small.json.insufficient_sample, true);
  assert.deepEqual(small.json.warnings, ["insufficient_sample"]);
  assert.equal(small.json.statistically_significant, false);
  assert.equal((await call("GET", `/workspaces/${w.slug}/cdp/journeys/${journeyId}/lift`)).status, 400);
  assert.equal((await call("GET", `/workspaces/${w.slug}/cdp/journeys/${randomUUID()}/lift?currency=USD`)).status, 404);
  assert.equal((await call("GET", `/workspaces/nope/cdp/journeys/${journeyId}/lift?currency=USD`)).status, 404);
});

test("holdout lift computes CUPED variance reduction, mSPRT sequential p-values, and automatic journey-graph SRM on PG18", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "holdout-cuped-srm" });
  const call = liftApi(t);
  const journeyId = randomUUID();
  const versionId = randomUUID();
  const enrolledAt = "2026-11-01T00:00:00.000Z";

  await t.db.execute(sql`INSERT INTO journeys (workspace_id, journey_id, name, status) VALUES (${w.workspaceId}::uuid, ${journeyId}::uuid, 'VIP Holdout', 'active')`);
  const graph = {
    journeyId,
    versionId,
    versionNum: 1,
    entryNodeId: "entry",
    nodes: [
      { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", next: "split_main" },
      {
        id: "split_main",
        type: "random_split",
        salt: "vip_salt",
        arms: [
          { key: "variant", weightPct: 50, isHoldout: false, next: null },
          { key: "control", weightPct: 50, isHoldout: true, next: null },
        ],
      },
    ],
  };
  await t.db.execute(sql`
    INSERT INTO journey_versions (workspace_id, version_id, journey_id, version_num, graph_json, actor_kind, actor_id, published_at)
    VALUES (${w.workspaceId}::uuid, ${versionId}::uuid, ${journeyId}::uuid, 1, ${JSON.stringify(graph)}::jsonb, 'admin_api', 'test', '2026-10-01T00:00:00Z'::timestamptz)
  `);

  // 150 treatment + 150 holdout (clean 50/50 split) where post revenue = baseline + noise + treatment lift,
  // strongly correlated with pre-enrollment 30d revenue so CUPED cuts variance substantially.
  const profiles = (["treatment", "holdout"] as const).flatMap((arm) =>
    Array.from({ length: 150 }, (_, i) => ({ arm, i, id: randomUUID(), run: randomUUID() })));
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at)
    SELECT ${w.workspaceId}::uuid, id, '2026-01-01' FROM unnest(${sql.param(profiles.map((p) => p.id))}::uuid[]) id
  `);
  await t.db.execute(sql`
    INSERT INTO journey_runs (workspace_id, run_id, journey_id, journey_version_id, profile_id, entry_seq, current_node_id, status, created_at)
    SELECT ${w.workspaceId}::uuid, r.run, ${journeyId}::uuid, ${versionId}::uuid, r.id, 1, 'split_main', 'completed', ${enrolledAt}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(profiles)}::jsonb) AS r(run uuid, id uuid)
  `);
  await t.db.execute(sql`
    INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
    SELECT ${w.workspaceId}::uuid, r.run, 'split_main', 'random_split',
      jsonb_build_object('arm', CASE WHEN r.arm = 'holdout' THEN 'control' ELSE 'variant' END, 'is_holdout', r.arm = 'holdout', 'bucket', 1),
      ${enrolledAt}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(profiles)}::jsonb) AS r(run uuid, arm text)
  `);

  const events: Array<{ event_id: string; profile_id: string; event_name: string; effective_at: string; properties: Record<string, unknown>; source_trust: number }> = [];
  for (const { arm, i, id } of profiles) {
    const preSpend = 1000 + (i % 15) * 1000;
    const postSpend = preSpend + (arm === "treatment" ? 450 : 0) + (i % 3) * 100;
    events.push({
      event_id: `pre-${arm}-${i}`, profile_id: id, event_name: "purchase",
      effective_at: "2026-10-15T00:00:00Z",
      properties: { order_id: `pre-o-${arm}-${i}`, currency: "USD", value_minor: preSpend },
      source_trust: 2,
    });
    events.push({
      event_id: `post-${arm}-${i}`, profile_id: id, event_name: "purchase",
      effective_at: "2026-11-10T00:00:00Z",
      properties: { order_id: `post-o-${arm}-${i}`, currency: "USD", value_minor: postSpend },
      source_trust: 2,
    });
  }
  await t.db.execute(sql`
    INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, source_trust)
    SELECT ${w.workspaceId}::uuid, e.event_id, e.profile_id, e.event_name, e.effective_at, e.properties, e.source_trust
    FROM jsonb_to_recordset(${JSON.stringify(events)}::jsonb)
      AS e(event_id text, profile_id uuid, event_name text, effective_at timestamptz, properties jsonb, source_trust int)
  `);

  const cleanRes = await call(
    "GET",
    `/workspaces/${w.slug}/cdp/journeys/${journeyId}/lift?currency=USD&windowDays=30&cupedLookbackDays=30&asOf=2026-12-15T00:00:00Z`,
  );
  assert.equal(cleanRes.status, 200, cleanRes.text);
  const clean = cleanRes.json;
  assert.equal(clean.engine, "wasm");
  assert.equal(clean.srm.expected_holdout_share, 0.5);
  assert.equal(clean.srm.observed_holdout_share, 0.5);
  assert.equal(clean.srm.detected, false);
  assert.equal(clean.cuped.lookback_days, 30);
  assert.ok(clean.cuped.variance_reduction_pct > 95, `expected strong CUPED reduction, got ${clean.cuped.variance_reduction_pct}`);
  assert.ok(clean.cuped.p_value < clean.net_revenue_per_user.p_value);
  assert.equal(clean.cuped.statistically_significant, true);
  assert.equal(clean.statistically_significant, true);
  assert.equal(clean.sequential.method, "msprt");
  assert.equal(clean.sequential.revenue_basis, "cuped");
  assert.equal(clean.sequential.net_revenue_per_user.statistically_significant, true);
  assert.deepEqual(clean.warnings, []);

  // Inject 120 extra treatment enrollments so split skews to 270 vs 150 (expected 50/50 => chi2 = 34.28, SRM fires automatically).
  const extraTreatment = Array.from({ length: 120 }, () => ({ id: randomUUID(), run: randomUUID() }));
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at)
    SELECT ${w.workspaceId}::uuid, id, '2026-01-01' FROM unnest(${sql.param(extraTreatment.map((p) => p.id))}::uuid[]) id
  `);
  await t.db.execute(sql`
    INSERT INTO journey_runs (workspace_id, run_id, journey_id, journey_version_id, profile_id, entry_seq, current_node_id, status, created_at)
    SELECT ${w.workspaceId}::uuid, r.run, ${journeyId}::uuid, ${versionId}::uuid, r.id, 1, 'split_main', 'completed', ${enrolledAt}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(extraTreatment)}::jsonb) AS r(run uuid, id uuid)
  `);
  await t.db.execute(sql`
    INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
    SELECT ${w.workspaceId}::uuid, r.run, 'split_main', 'random_split',
      jsonb_build_object('arm', 'variant', 'is_holdout', false, 'bucket', 1), ${enrolledAt}::timestamptz
    FROM jsonb_to_recordset(${JSON.stringify(extraTreatment)}::jsonb) AS r(run uuid)
  `);

  const skewedRes = await call(
    "GET",
    `/workspaces/${w.slug}/cdp/journeys/${journeyId}/lift?currency=USD&windowDays=30&cupedLookbackDays=30&asOf=2026-12-15T00:00:00Z`,
  );
  assert.equal(skewedRes.status, 200, skewedRes.text);
  assert.equal(skewedRes.json.srm.detected, true);
  assert.deepEqual(skewedRes.json.warnings, ["srm_detected"]);
  assert.equal(skewedRes.json.statistically_significant, false);
  assert.equal(skewedRes.json.cuped.statistically_significant, false);
});

test("predictive triggers return consented candidates with their best send hour", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const call = liftApi(t);

  const scored = await seedWorkspace(t, { slug: "trigger-scored" });
  const human = randomUUID();
  const asOf = "2026-06-26T00:00:00Z";
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at)
    VALUES (${scored.workspaceId}::uuid, ${human}::uuid, '{"timezone":"America/Los_Angeles"}', '2026-01-01')
  `);
  await t.db.execute(sql`
    INSERT INTO commerce_orders (workspace_id, profile_id, order_id, status, currency, total_minor, created_at) VALUES
      (${scored.workspaceId}::uuid, ${human}::uuid, 'a', 'paid', 'USD', 1000, '2026-01-02T14:00:00Z'),
      (${scored.workspaceId}::uuid, ${human}::uuid, 'b', 'paid', 'USD', 2000, '2026-06-25T14:00:00Z')
  `);
  await t.db.execute(sql`
    INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties, source_trust)
    SELECT ${scored.workspaceId}::uuid, ${human}::uuid, 'open_' || n, 'message_opened', '2026-06-25T22:00:00Z'::timestamptz,
      '{"channel":"email","verified_human":true}'::jsonb, 2
    FROM generate_series(1, 15) n
  `);
  const consent = (workspaceId: string, profileId: string, status: string) => t.db.execute(sql`
    INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
    VALUES (${randomUUID()}::uuid, ${workspaceId}::uuid, ${profileId}::uuid, 'email', 'marketing', ${status}, 'test', '2026-01-01')
  `);
  await consent(scored.workspaceId, human, "subscribed");
  await computeScores(t.deps, scored.workspaceId, { asOf });
  const everyone = await call("POST", `/workspaces/${scored.slug}/cdp/triggers/evaluate`, {
    triggers: {
      churn_risk: { maxPAlive: 1, minMonetaryQuintile: 1, engagementStatuses: ["active", "cooling", "sunset_candidate"] },
      reorder_window: { enabled: false },
    },
    asOf,
  });
  assert.equal(everyone.status, 200, everyone.text);
  assert.equal(everyone.json.candidates.length, 1);
  assert.equal(everyone.json.candidates[0].profile_id, human);
  assert.equal(everyone.json.candidates[0].recommended_send_hour, 15);
  assert.equal(everyone.json.candidates[0].consent_status, "subscribed");

  const w = await seedWorkspace(t, { slug: "trigger-thresholds" });
  type Seed = { scores: Record<string, unknown>; consent?: string; suppressed?: boolean; erased?: boolean };
  const scores = (pAlive: number, monetary: number, status: string, nextOrder: number | null, hour: number) => ({
    p_alive: pAlive, rfm_monetary: monetary, engagement_status: status, expected_next_order_days: nextOrder,
    best_send_hour: hour, send_time_confidence: 0.5,
  });
  const seeds: Record<string, Seed> = {
    churn: { scores: scores(0.2, 4, "cooling", 40, 9) },
    churnSunset: { scores: scores(0.35, 3, "sunset_candidate", 90, 20) },
    tooAlive: { scores: scores(0.5, 4, "cooling", 40, 9) },
    lowSpend: { scores: scores(0.2, 2, "cooling", 40, 9) },
    engaged: { scores: scores(0.2, 4, "active", 40, 9) },
    reorder: { scores: scores(0.8, 1, "active", 5, 18) },
    reorderLater: { scores: scores(0.8, 1, "active", 10, 18) },
    reorderDormant: { scores: scores(0.4, 1, "active", 5, 18) },
    noPurchase: { scores: scores(0, 1, "cooling", null, 7) },
    suppressed: { scores: scores(0.2, 4, "cooling", 40, 9), suppressed: true },
    unsubscribed: { scores: scores(0.2, 4, "cooling", 40, 9), consent: "unsubscribed" },
    neverAsked: { scores: scores(0.8, 1, "active", 5, 18), consent: "none" },
    erased: { scores: scores(0.2, 4, "cooling", 40, 9), erased: true },
  };
  seeds.noPurchase!.scores.p_alive = null;
  const ids = Object.fromEntries(Object.keys(seeds).map((name) => [name, randomUUID()]));
  for (const [name, seed] of Object.entries(seeds)) {
    const id = ids[name]!;
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, suppressed_at)
      VALUES (${w.workspaceId}::uuid, ${id}::uuid, ${seed.suppressed ? "2026-06-01" : null}::timestamptz)
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_profile_computed_traits (workspace_id, profile_id, trait_key, value_json)
      SELECT ${w.workspaceId}::uuid, ${id}::uuid, s.key, s.value FROM jsonb_each(${JSON.stringify(seed.scores)}::jsonb) s
    `);
    if (seed.consent !== "none") await consent(w.workspaceId, id, seed.consent ?? "subscribed");
    if (seed.erased) {
      await t.db.execute(sql`INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES (${w.workspaceId}::uuid, ${tombstone(id)}, 'erase')`);
    }
  }
  const path = `/workspaces/${w.slug}/cdp/triggers/evaluate`;
  const response = await call("POST", path, {});
  assert.equal(response.status, 200, response.text);
  const result = response.json;
  assert.equal(result.dry_run, true);
  const byTrigger = (trigger: string) => result.candidates.filter((c: { trigger: string }) => c.trigger === trigger)
    .map((c: { profile_id: string; recommended_send_hour: number }) => [c.profile_id, c.recommended_send_hour]).sort();
  assert.deepEqual(byTrigger("churn_risk"), [[ids.churn, 9], [ids.churnSunset, 20]].sort());
  assert.deepEqual(byTrigger("reorder_window"), [[ids.reorder, 18]]);
  assert.deepEqual(result.excluded, { erased: 1, not_found: 0, suppressed: 1, unconsented: 2 });
  for (const candidate of result.candidates) {
    assert.deepEqual(Object.keys(candidate).sort(),
      ["consent_status", "profile_id", "reason", "recommended_send_hour", "send_time_confidence", "signals", "trigger"]);
    assert.equal(candidate.consent_status, "subscribed");
  }
  assert.match(result.candidates.find((c: { trigger: string }) => c.trigger === "reorder_window").reason,
    /^expected_next_order_days 5 <= 7, p_alive 0.8 >= 0.5$/);

  const first = await call("POST", path, { limit: 1 });
  assert.equal(first.json.next_cursor !== null, true);
  const pages = [first.json];
  while (pages.at(-1)!.next_cursor) pages.push((await call("POST", path, { limit: 1, cursor: pages.at(-1)!.next_cursor })).json);
  assert.deepEqual(pages.flatMap((page) => page.candidates).map((c: { profile_id: string }) => c.profile_id).sort(),
    result.candidates.map((c: { profile_id: string }) => c.profile_id).sort());

  assert.equal((await call("POST", path, { dry_run: false })).status, 400);
  assert.equal((await call("POST", path, { triggers: { churn_risk: { enabled: false }, reorder_window: { enabled: false } } })).status, 400);
  const custom = await t.call("PUT", `/admin/v1/workspaces/${w.slug}/cdp/data-graph`, { admin: true, body: { graph: scoringGraph() } });
  assert.equal(custom.status, 200, custom.text);
  const blocked = await call("POST", path, {});
  assert.equal(blocked.status, 403, blocked.text);
  assert.equal(blocked.json.error, "scores_blocked_by_data_graph");
});

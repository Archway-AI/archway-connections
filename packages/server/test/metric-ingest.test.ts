import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { materializerLockKey } from "../src/cdp/data-graph.ts";
import { erasureHashOf } from "../src/lifecycle.ts";
import { materializeWorkspaceCdp } from "../src/cdp/materializer.ts";
import { api, attrs } from "./attribution-harness.ts";
import { createTestApp, fakeAdapter, seedWorkspace, type TestApp } from "./helpers.ts";

describe("opt-in metric ingestion on PostgreSQL", () => {
  let t: TestApp;
  const time = "2026-12-06T14:30:45.123Z";
  const base = { customer_id: "alice", metric: "store_visited", time, unique_id: "visit-1" };

  before(async () => {
    t = await createTestApp({
      cdpEnabled: true, now: () => new Date(time),
      adapters: { sink: fakeAdapter("sink", "analytics") },
    });
  });
  after(() => t.drop());

  it("deduplicates simultaneous pixel, server and batch writes while keeping workspaces, customers and metrics separate", async () => {
    const ws = await seedWorkspace(t, { slug: "metrics", scope: "marketing" });
    const other = await seedWorkspace(t, { slug: "other-metrics", scope: "marketing" });
    const pixel = await t.call("POST", "/admin/v1/workspaces/metrics/sources", {
      admin: true, body: { name: "pixel", kind: "pixel", default_consent_scope: "marketing" },
    });
    assert.equal(pixel.status, 201);
    const attempts = await Promise.all([
      t.call("POST", "/v1/metrics", { key: pixel.json.write_key, body: base }),
      t.call("POST", "/v1/metrics", { key: ws.writeKey, body: base }),
      t.call("POST", "/v1/metrics/batch", { key: ws.writeKey, body: { events: [base, base] } }),
    ]);
    for (const result of attempts) assert.equal(result.status, 202, result.text);
    assert.deepEqual(attempts.flatMap(r => r.json.results.map((x: { status: string }) => x.status)).sort(),
      ["accepted", "duplicate", "duplicate", "duplicate"]);
    const changed = await t.call("POST", "/v1/metrics/batch", { key: ws.writeKey, body: { events: [
      { ...base, properties: { replace: true } }, { ...base, customer_id: "bob" }, { ...base, metric: "book_read" },
    ] } });
    assert.deepEqual(changed.json.results.map((x: { status: string }) => x.status), ["duplicate", "accepted", "accepted"]);
    assert.equal((await t.call("POST", "/v1/metrics", { key: other.writeKey, body: base })).json.results[0].status, "accepted");
    const rows = await t.db.$client.query(
      `SELECT e.trust, c.profile_id, c.properties FROM events e JOIN cdp_events c USING (workspace_id, event_id)
        WHERE e.workspace_id = $1`, [ws.workspaceId]);
    assert.equal(rows.rowCount, 3);
    assert.equal(new Set(rows.rows.map(row => row.profile_id)).size, 2);
    for (const row of rows.rows) {
      assert.equal(row.trust, 1);
      assert.equal(row.properties.replace, undefined);
    }
  });

  it("uses UTC seconds only without an explicit unique_id", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-time", scope: "analytics" });
    const event = { ...base, unique_id: undefined };
    const result = await t.call("POST", "/v1/metrics/batch", { key: ws.writeKey, body: { events: [
      event, { ...event, time: "2026-12-06T09:30:45.001-05:00" }, { ...event, time: undefined },
      { ...event, time: "2026-12-06T14:30:44Z" }, base, { ...base, unique_id: "visit-2" },
    ] } });
    assert.equal(result.status, 202, result.text);
    assert.deepEqual(result.json.results.map((x: { status: string }) => x.status),
      ["accepted", "duplicate", "duplicate", "accepted", "accepted", "accepted"]);
  });

  it("imports history for analytics without firing journeys, changing consent or sending, even on live replay", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-history", scope: "marketing", destinations: [{ type: "sink", name: "sink" }] });
    const journeyId = randomUUID();
    const graph = { journeyId, versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
      nodes: [{ id: "entry", type: "entry", triggerKind: "event", eventName: "metric_store_visited", next: null }] };
    const created = await t.call("POST", "/admin/v1/workspaces/metric-history/cdp/journeys", {
      admin: true, body: { journey_id: journeyId, name: "Visit", status: "active", graph },
    });
    assert.equal(created.status, 201, created.text);
    const path = "/admin/v1/workspaces/metric-history/sources/" + ws.httpSourceId + "/metrics/backfill";
    const historical = { ...base, time: "2023-01-01T00:00:00Z", properties: { value: 4, tags: ["west"] } };
    const body = { events: [historical] };
    assert.equal((await t.call("POST", path, { key: ws.writeKey, body })).status, 401);
    const result = await t.call("POST", path, { admin: true, body });
    assert.equal(result.status, 202, result.text);
    assert.equal(result.json.results[0].status, "accepted");
    const replay = await t.call("POST", "/v1/metrics", { key: ws.writeKey, body: base });
    assert.equal(replay.json.results[0].status, "duplicate");
    const report = await t.db.$client.query("SELECT effective_at, properties FROM cdp_events WHERE workspace_id=$1", [ws.workspaceId]);
    assert.equal(report.rowCount, 1);
    assert.equal(report.rows[0].effective_at.toISOString(), "2023-01-01T00:00:00.000Z");
    assert.equal(report.rows[0].properties.value, 4);
    assert.equal(report.rows[0].properties.backfill, true);
    const totals = async () => (await t.db.$client.query(`
      SELECT (SELECT count(*)::int FROM journey_runs WHERE workspace_id=$1) AS runs,
             (SELECT count(*)::int FROM deliveries WHERE workspace_id=$1) AS deliveries,
             (SELECT count(*)::int FROM cdp_consent_ledger WHERE workspace_id=$1) AS consents`, [ws.workspaceId])).rows[0];
    assert.deepEqual(await totals(), { runs: 0, deliveries: 0, consents: 0 });
    const live = await t.call("POST", "/v1/metrics", { key: ws.writeKey, body: { ...base, unique_id: "live" } });
    assert.equal(live.status, 202, live.text);
    assert.deepEqual(await totals(), { runs: 1, deliveries: 1, consents: 0 });
  });

  it("retains history in a segment without delayed journey enrollment on the next refresh", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-segment", scope: "analytics" });
    const root = { kind: "event", eventName: "metric_store_visited", quantifier: { op: ">=", value: 1 }, window: { kind: "last_days", days: 7 } };
    const aud = await t.call("POST", "/admin/v1/workspaces/metric-segment/cdp/audiences", {
      admin: true, body: { name: "Visited", ir: { version: "audience-ir/1", workspaceId: ws.workspaceId, parentModel: "customers", root } },
    });
    assert.equal(aud.status, 201, aud.text);
    const dependent = await t.call("POST", "/admin/v1/workspaces/metric-segment/cdp/audiences", {
      admin: true, body: { name: "Also visited", ir: { version: "audience-ir/1", workspaceId: ws.workspaceId, parentModel: "customers",
        root: { kind: "audience_ref", audienceId: aud.json.audience_id, member: true } } },
    });
    assert.equal(dependent.status, 201, dependent.text);
    const absent = await t.call("POST", "/admin/v1/workspaces/metric-segment/cdp/audiences", {
      admin: true, body: { name: "No quote", ir: { version: "audience-ir/1", workspaceId: ws.workspaceId, parentModel: "customers",
        root: { ...root, eventName: "quote_viewed", quantifier: { op: "=", value: 0 } } } },
    });
    assert.equal(absent.status, 201, absent.text);
    const journeyId = randomUUID();
    const graph = { journeyId, versionId: randomUUID(), versionNum: 1, entryNodeId: "entry", exitRules: [],
      nodes: [{ id: "entry", type: "entry", triggerKind: "audience_enter", audienceId: aud.json.audience_id, next: null }] };
    const created = await t.call("POST", "/admin/v1/workspaces/metric-segment/cdp/journeys", {
      admin: true, body: { journey_id: journeyId, name: "Visit", status: "active", graph },
    });
    assert.equal(created.status, 201, created.text);
    const path = "/admin/v1/workspaces/metric-segment/sources/" + ws.httpSourceId + "/metrics/backfill";
    t.deps.cdpRealtime = { emitCohortEvents: true };
    try {
      const result = await t.call("POST", path, { admin: true, body: { events: [base] } });
      assert.equal(result.status, 202, result.text);
    } finally {
      delete t.deps.cdpRealtime;
    }
    assert.equal((await t.db.$client.query("SELECT 1 FROM journey_runs WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 0);
    const stats = await materializeWorkspaceCdp(t.deps, ws.workspaceId, { emitCohortEvents: true });
    assert.equal(stats.journeys_enrolled, 0);
    assert.equal(stats.audience_entries, 0);
    const profiles = await t.db.$client.query("SELECT audiences_cache FROM cdp_profiles WHERE workspace_id=$1", [ws.workspaceId]);
    assert.equal(profiles.rows[0].audiences_cache[aud.json.audience_id], true);
    assert.equal(profiles.rows[0].audiences_cache[dependent.json.audience_id], true);
    assert.equal(profiles.rows[0].audiences_cache[absent.json.audience_id], true);
    const live = await t.call("POST", "/v1/metrics", { key: ws.writeKey, body: { ...base, customer_id: "live" } });
    assert.equal(live.status, 202, live.text);
    assert.equal((await materializeWorkspaceCdp(t.deps, ws.workspaceId)).journeys_enrolled, 1);
  });

  it("counts only once for linked customer IDs and refuses ambiguous external IDs", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-alias", scope: "analytics" });
    const profile = randomUUID();
    const other = randomUUID();
    await t.db.$client.query("INSERT INTO cdp_profiles (workspace_id, profile_id) VALUES ($1,$2),($1,$3)", [ws.workspaceId, profile, other]);
    await t.db.$client.query(`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES
      ($1,'customer_id','alice',$2,1), ($1,'customer_id','alice-alias',$2,1),
      ($1,'customer_id','ambiguous',$2,1), ($1,'external_id','ambiguous',$3,2)`, [ws.workspaceId, profile, other]);
    const batch = await t.call("POST", "/v1/metrics/batch", { key: ws.writeKey, body: { events: [
      base, { ...base, customer_id: "alice-alias" }, { ...base, customer_id: "ambiguous" },
    ] } });
    assert.equal(batch.status, 202, batch.text);
    assert.deepEqual(batch.json.results.map((x: { status: string }) => x.status), ["accepted", "duplicate", "rejected"]);
    const replay = await t.call("POST", "/v1/metrics", { key: ws.writeKey, body: { ...base, customer_id: "alice-alias" } });
    assert.equal(replay.json.results[0].status, "duplicate");
    const q = await t.db.$client.query("SELECT profile_id FROM cdp_events WHERE workspace_id=$1", [ws.workspaceId]);
    assert.deepEqual(q.rows, [{ profile_id: profile }]);
  });

  it("honors tracking plans on history, including a rejected first attempt at the same id", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-plan", scope: "marketing", destinations: [{ type: "sink", name: "sink" }] });
    const rules = { events: { metric_store_visited: { strip_unknown_properties: true, properties: { size: { type: "integer", required: true } } } } };
    const plan = await t.call("PUT", "/admin/v1/workspaces/metric-plan/tracking-plans", {
      admin: true, body: { name: "trial", enforcement_mode: "drop", rules },
    });
    assert.equal(plan.status, 200, plan.text);
    const path = "/admin/v1/workspaces/metric-plan/sources/" + ws.httpSourceId + "/metrics/backfill";
    const result = await t.call("POST", path, { admin: true, body: { events: [
      base, { ...base, properties: { size: 1, other: "strip" }, consent: { scope: "analytics" } },
    ] } });
    assert.deepEqual(result.json.results.map((x: { status: string }) => x.status), ["dropped_contract", "accepted"]);
    const q = await t.db.$client.query("SELECT properties FROM cdp_events WHERE workspace_id=$1", [ws.workspaceId]);
    assert.deepEqual(q.rows, [{ properties: { size: 1, backfill: true } }]);
    assert.equal((await t.db.$client.query("SELECT 1 FROM consent_withdrawals WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 0);
    assert.equal((await t.db.$client.query("SELECT 1 FROM deliveries WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 0);
  });

  it("retains attribution consent refusals even when a metric is rejected", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-denial", scope: "marketing" });
    const orders = api(t, ws);
    await orders.postOrder("prior", attrs("marketing"));
    assert.equal((await orders.read()).length, 1);
    const result = await t.call("POST", "/v1/metrics", { key: ws.writeKey, body: {
      ...base, time: "2026-12-06T10:59:00Z", consent: { scope: "denied" }, properties: { order_id: "prior" },
    } });
    assert.equal(result.status, 400, result.text);
    assert.equal((await orders.read()).length, 0);
  });

  it("rolls back a whole backfill when the audience evaluator is busy, then safely retries", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-retry", scope: "marketing" });
    const path = "/admin/v1/workspaces/metric-retry/sources/" + ws.httpSourceId + "/metrics/backfill";
    const send = () => t.call("POST", path, { admin: true, body: { events: [base, { ...base, customer_id: "bob" }] } });
    const holder = await t.db.$client.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [materializerLockKey(ws.workspaceId)]);
      const busy = await send();
      assert.equal(busy.status, 503, busy.text);
      assert.equal(busy.json.error, "audiences_busy");
      assert.equal((await t.db.$client.query("SELECT 1 FROM events WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 0);
      assert.equal((await t.db.$client.query("SELECT 1 FROM cdp_profiles WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 0);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    assert.equal((await send()).json.accepted, 2);
    const replay = await send();
    assert.equal(replay.json.accepted, 0);
    assert.equal(replay.json.duplicate, 2);
  });

  it("keeps erasure, source ownership, time and consent gates on both new routes", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-privacy", scope: "marketing" });
    const other = await seedWorkspace(t, { slug: "metric-privacy-other", scope: "unknown" });
    const path = "/admin/v1/workspaces/metric-privacy/sources/" + ws.httpSourceId + "/metrics/backfill";
    await t.db.$client.query("INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES ($1,$2,'metric-test')",
      [ws.workspaceId, erasureHashOf("uid:alice")]);
    const body = { events: [base] };
    const historical = await t.call("POST", path, { admin: true, body });
    assert.equal(historical.status, 400, historical.text);
    assert.equal(historical.json.results[0].issues[0].message, "person_erased");
    assert.equal((await t.call("POST", "/v1/metrics/batch", { key: ws.writeKey, body })).status, 400);
    assert.equal((await t.call("POST", "/v1/metrics/batch", { key: other.writeKey, body })).status, 400);
    assert.equal((await t.call("POST", "/v1/metrics", { body: base })).status, 401);
    assert.equal((await t.call("POST", path.replace(ws.httpSourceId, other.httpSourceId), { admin: true, body })).status, 404);
    assert.equal((await t.call("POST", path.replace(ws.httpSourceId, ws.engineSourceId), { admin: true, body })).status, 404);
    assert.equal((await t.call("POST", path, { admin: true, body: { events: [{ ...base, time: undefined }] } })).status, 400);
    assert.equal((await t.db.$client.query("SELECT 1 FROM events WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 0);
  });

  it("keeps collection and replay available when the optional CDP schema is absent", async () => {
    const plain = await createTestApp({ now: () => new Date(time) });
    try {
      const ws = await seedWorkspace(plain, { slug: "metric-plain", scope: "marketing" });
      const first = await plain.call("POST", "/v1/metrics", { key: ws.writeKey, body: base });
      assert.equal(first.json.accepted, 1);
      const retry = await plain.call("POST", "/v1/metrics/batch", { key: ws.writeKey, body: { events: [base] } });
      assert.equal(retry.json.duplicate, 1);
      assert.equal((await plain.db.$client.query("SELECT 1 FROM events WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 1);
    } finally {
      await plain.drop();
    }
  });

  it("does not let live custom observations supply identity or consent for a signed order", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-order", scope: "unknown" });
    const orders = api(t, ws);
    for (const [orderId, properties] of [["metric-only", { order_id: "metric-only" }], ["checkout-only", { checkout_id: "checkout-only" }]] as const) {
      const observation = await t.call("POST", "/v1/metrics", { key: ws.writeKey, body: {
        ...base, unique_id: orderId, time: "2026-12-06T10:59:00Z", consent: { scope: "marketing" }, properties,
      } });
      assert.equal(observation.status, 202, observation.text);
      await orders.postOrder(orderId, undefined, { checkout_token: orderId });
    }
    const rows = await t.db.$client.query(`
      SELECT consent_scope, payload #>> '{identity,user_id}' AS uid
      FROM events WHERE workspace_id=$1 AND event_name='purchase' AND trust=2`, [ws.workspaceId]);
    assert.equal(rows.rowCount, 2);
    for (const row of rows.rows) assert.deepEqual(row, { consent_scope: "unknown", uid: null });
  });

  it("excludes custom observations before choosing the ten most recent browser candidates", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-rank", scope: "unknown" });
    const orders = api(t, ws);
    const properties = { order_id: "ranked" };
    await orders.track({
      event_name: "custom_checkout", identity: { user_id: "native" }, consent: { scope: "marketing" },
      occurred_at: "2026-12-06T10:50:00Z", properties,
    });
    const path = "/admin/v1/workspaces/metric-rank/sources/" + ws.httpSourceId + "/metrics/backfill";
    const events = Array.from({ length: 12 }, (_, index) => ({
      ...base, time: "2026-12-06T10:59:00Z", unique_id: "history-" + index, consent: { scope: "analytics" }, properties,
    }));
    const history = await t.call("POST", path, { admin: true, body: { events } });
    assert.equal(history.json.accepted, 12);
    await orders.postOrder("ranked");
    const q = await t.db.$client.query(`
      SELECT consent_scope, payload #>> '{identity,user_id}' AS uid
      FROM events WHERE workspace_id=$1 AND event_name='purchase' AND trust=2`, [ws.workspaceId]);
    assert.deepEqual(q.rows, [{ consent_scope: "marketing", uid: "native" }]);
  });

  it("preserves first and last observation times across out-of-order historical and live writes", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-seen", scope: "marketing" });
    const path = "/admin/v1/workspaces/metric-seen/sources/" + ws.httpSourceId + "/metrics/backfill";
    const importDates = async (...dates: string[]) => {
      const events = dates.map(date => ({ ...base, time: date + "T00:00:00Z", unique_id: date }));
      const res = await t.call("POST", path, { admin: true, body: { events } });
      assert.equal(res.json.accepted, dates.length);
    };
    const times = async () => (await t.db.$client.query(`
      SELECT first_seen_at, last_seen_at FROM cdp_identities WHERE workspace_id=$1 AND id_type='customer_id'`,
    [ws.workspaceId])).rows;
    await importDates("2024-03-01", "2025-01-01", "2023-01-01");
    assert.deepEqual(await times(), [{ first_seen_at: new Date("2023-01-01"), last_seen_at: new Date("2025-01-01") }]);
    const live = await t.call("POST", "/v1/metrics", { key: ws.writeKey, body: base });
    assert.equal(live.json.accepted, 1);
    await importDates("2022-01-01");
    assert.deepEqual(await times(), [{ first_seen_at: new Date("2022-01-01"), last_seen_at: new Date(time) }]);
  });

  it("rolls back history while an empty graph rebuilds or an audience lacks a supported plan", async () => {
    for (const mode of ["empty", "unsupported"]) {
      const ws = await seedWorkspace(t, { slug: "metric-graph-" + mode, scope: "marketing" });
      if (mode === "empty") {
        await t.db.$client.query(`
          INSERT INTO cdp_data_graphs (workspace_id, version, graph_json, updated_at, updated_by, audiences_ready)
          VALUES ($1,1,'{}',now(),'fixture',false)`, [ws.workspaceId]);
      } else {
        await t.db.$client.query(`
          INSERT INTO cdp_audiences (workspace_id,audience_id,name,portability_tier,ir_json)
          VALUES ($1,$2,'Unsupported','archway_cdp','{}')`, [ws.workspaceId, randomUUID()]);
      }
      const path = "/admin/v1/workspaces/" + ws.slug + "/sources/" + ws.httpSourceId + "/metrics/backfill";
      const result = await t.call("POST", path, { admin: true, body: { events: [base] } });
      assert.equal(result.status, 503, result.text);
      assert.equal((await t.db.$client.query("SELECT 1 FROM events WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 0);
      assert.equal((await t.db.$client.query("SELECT 1 FROM cdp_profiles WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 0);
    }
  });

  it("rejects identity binding, direct profile references, malformed data and attempts to elevate trust", async () => {
    const ws = await seedWorkspace(t, { slug: "metric-invalid", scope: "marketing" });
    for (const patch of [
      { properties: { constructor: {} } }, { properties: [] }, { properties: "bad" }, { properties: { backfill: true } }, { backfill: true },
      { source: "server" }, { profile_id: randomUUID() }, { customer_id: randomUUID() }, { customer_id: "null" },
      { traits: { email: "alice@example.com" } }, { unique_id: "" }, { metric: " " }, { time: "garbage" },
      { time: "2035-01-01T00:00:00Z" }, { properties: { text: "bad\u0000text" } },
    ]) {
      const result = await t.call("POST", "/v1/metrics", { key: ws.writeKey, body: { ...base, ...patch } });
      assert.equal(result.status, 400, JSON.stringify(patch));
    }
    assert.equal((await t.db.$client.query("SELECT 1 FROM events WHERE workspace_id=$1", [ws.workspaceId])).rowCount, 0);
  });
});

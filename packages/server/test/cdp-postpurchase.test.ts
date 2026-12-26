import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { HttpCampaignsChannelActionPort } from "../src/cdp/campaigns-channel-port.ts";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { drain } from "../src/worker.ts";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

async function pixelKey(t: TestApp, slug: string) {
  const pixel = await t.call("POST", `/admin/v1/workspaces/${slug}/sources`, {
    admin: true, body: { kind: "pixel", name: "storefront", default_consent_scope: "unknown" },
  });
  assert.equal(pixel.status, 201, pixel.text);
  return pixel.json.write_key as string;
}

test("only a verified refund replaces the matching order's upsell with one follow-up", async (ctx) => {
  let clock = new Date(Date.now() - 180_000);
  const t = await createTestApp({
    adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") },
    cdpEnabled: true, now: () => clock,
  });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, {
    slug: "postpurchase", scope: "marketing",
    destinations: [{ type: "fake_analytics", name: "analytics" }],
  });
  const admin = `/admin/v1/workspaces/${w.slug}`;
  const audience = await t.call("POST", `${admin}/cdp/audiences`, { admin: true, body: {
    name: "Recent refunds",
    ir: {
      version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
      root: { kind: "event", eventName: "refund", quantifier: { op: ">=", value: 1 }, window: { kind: "last_days", days: 30 } },
    },
  } });
  assert.equal(audience.status, 201, audience.text);
  const newMembers = async () => {
    const refresh = await t.call("POST", `${admin}/cdp/materialize`, { admin: true, body: { emit_cohort_events: true } });
    assert.equal(refresh.status, 200, refresh.text);
    return refresh.json.audience_entries;
  };
  const publish = async (eventName: "purchase" | "refund", delaySec: number) => {
    const graph: JourneyGraph = {
      journeyId: randomUUID(), versionId: randomUUID(), versionNum: 1, entryNodeId: "entry",
      exitRules: eventName === "purchase" ? [{ eventName: "refund", matchCorrelationKey: true, reason: "refund" }] : [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName, correlationField: "order_id", next: "wait" },
        { id: "wait", type: "time_delay", delaySec, next: "email" },
        { id: "email", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: "sms" },
        { id: "sms", type: "send_message", channel: "sms", templateVersionId: randomUUID(), next: "push" },
        { id: "push", type: "send_message", channel: "push", templateVersionId: randomUUID(), next: null },
      ],
    };
    const res = await t.call("POST", `${admin}/cdp/journeys`, { admin: true, body: {
      journey_id: graph.journeyId, graph, name: eventName, status: "active",
      node_statuses: { email: "live", sms: "live", push: "live" },
    } });
    assert.equal(res.status, 201, res.text);
    return graph.journeyId;
  };
  const upsell = await publish("purchase", 120);
  const followUp = await publish("refund", 60);
  const signed = async (topic: string, payload: Record<string, unknown>) => {
    const raw = JSON.stringify({ ...payload, processed_at: clock.toISOString(), currency: "USD" });
    const res = await t.call("POST", "/v1/sources/engine", { raw, headers: {
      "x-shopify-topic": topic,
      "x-shopify-shop-domain": `${w.slug}.example.com`,
      "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret),
    } });
    assert.equal(res.status, 202, res.text);
  };
  const runs = async () => (await t.db.execute(sql`
    SELECT journey_id, correlation_key, status FROM journey_runs
    WHERE workspace_id = ${w.workspaceId}::uuid ORDER BY correlation_key, status
  `)).rows;
  const sent: { flow_id: string; node_id: string; journey_run_id: string }[] = [];
  const channelPort = new HttpCampaignsChannelActionPort({
    db: t.deps.db, campaignsBaseUrl: "https://campaigns.test", campaignsAdminKey: "fixture", now: () => clock,
    fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ status: "sent" });
    },
  });
  const cycle = async (seconds: number) => {
    clock = new Date(clock.getTime() + seconds * 1000);
    return runJourneyWorkerCycle(t.deps, { workerId: w.slug, channelPort });
  };
  for (const id of ["a", "b"]) {
    await signed("orders/paid", { id, totalMinor: "400", customer: { id: "buyer" }, archway: { consent_scope: "marketing" } });
  }
  assert.equal((await cycle(0)).waiting, 2);
  const initial = ["a", "b"].map((correlation_key) => ({ journey_id: upsell, correlation_key, status: "waiting_time" }));
  assert.deepEqual(await runs(), initial);
  const browser = await t.call("POST", "/v1/track", { key: await pixelKey(t, w.slug), body: {
    event_name: "refund", event_id: "refund_a_r1", source: "web", occurred_at: clock.toISOString(),
    identity: { user_id: "buyer" }, consent: { scope: "marketing" },
    properties: { order_id: "a", refund_id: "r1", currency: "USD", value_minor: 400 },
  } });
  assert.equal(browser.status, 202, browser.text);
  assert.deepEqual(await runs(), initial);
  assert.equal(await newMembers(), 0);

  await drain(t.deps);
  assert.equal(t.vendor.received.has("refund_a_r1"), false);

  await cycle(10);
  const refund = () => signed("refunds/create", { order_id: "a", refund_id: "r1", amountMinor: "400" });
  await refund();
  assert.equal(await newMembers(), 1);
  await refund();
  assert.equal(await newMembers(), 0);
  await drain(t.deps);
  assert.equal(t.vendor.received.get("refund_a_r1"), 1);
  assert.equal((await cycle(0)).waiting, 1);
  assert.deepEqual(await runs(), [
    { journey_id: upsell, correlation_key: "a", status: "exited" },
    { journey_id: followUp, correlation_key: "a", status: "waiting_time" },
    initial[1],
  ]);
  assert.equal((await cycle(60)).messagesSent, 3);
  assert.equal((await cycle(50)).messagesSent, 3);
  const orders = await t.db.execute<{ run_id: string; correlation_key: string }>(sql`
    SELECT run_id, correlation_key FROM journey_runs WHERE workspace_id = ${w.workspaceId}::uuid
  `);
  const orderOf = new Map(orders.rows.map((row) => [row.run_id, row.correlation_key]));
  assert.deepEqual(sent.map((s) => [s.flow_id, s.node_id, orderOf.get(s.journey_run_id)]), [
    ...["email", "sms", "push"].map((channel) => [followUp, channel, "a"]),
    ...["email", "sms", "push"].map((channel) => [upsell, channel, "b"]),
  ]);
  const card = await t.call("GET", `${admin}/reconciliation?currency=USD`, { admin: true });
  assert.equal(card.status, 200, card.text);
  const [ledger] = card.json.ledgers;
  assert.equal(ledger.verified_orders_count, 2);
  assert.equal(ledger.verified_gross_revenue_minor, 800);
  assert.equal(ledger.verified_refunds_count, 1);
  assert.equal(ledger.verified_refunds_minor, 400);
  assert.equal(ledger.verified_net_revenue_minor, 400);

  // A refund without an identity must not manufacture a new grant for an opted-out customer.
  await signed("orders/paid", { id: "c", totalMinor: "500", customer: { id: "denied" }, archway: { consent_scope: "denied" } });
  await signed("refunds/create", { order_id: "c", refund_id: "r2", amountMinor: "500" });
  assert.equal(await newMembers(), 0);
  assert.equal((await runs()).length, 3);
  await drain(t.deps);
  assert.equal(t.vendor.received.has("refund_c_r2"), false);
});

test("a public batch cannot project refunds into a paired workspace, while standalone tracking still works", async (ctx) => {
  const t = await createTestApp({
    cdpEnabled: true, adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") },
  });
  ctx.after(() => t.drop());
  const destinations = [{ type: "fake_analytics", name: "analytics", config: {
    transform: { version: "archway.transform/1", ops: [{ op: "rename_event", to: "return_settled" }] },
  } }];
  const paired = await seedWorkspace(t, { slug: "paired-refunds", scope: "marketing", destinations });
  const standalone = await seedWorkspace(t, { slug: "standalone-refunds", scope: "marketing", destinations });
  const disabled = await t.call("PATCH", `/admin/v1/workspaces/${standalone.slug}/sources/${standalone.engineSourceId}`, {
    admin: true, body: { disabled: true },
  });
  assert.equal(disabled.status, 200, disabled.text);
  const batch = ["web", "server"].map(source => ({
    event_name: "refund", event_id: `observed_${source}`, source, occurred_at: new Date().toISOString(),
    identity: { user_id: "buyer" }, consent: { scope: "marketing" },
    properties: { order_id: "order", refund_id: source, currency: "USD", value_minor: 100 },
  }));
  for (const w of [paired, standalone]) {
    const res = await t.call("POST", "/v1/batch", { key: await pixelKey(t, w.slug), body: { batch } });
    assert.equal(res.status, 202, res.text);
    const rows = await t.db.execute(sql`
      SELECT e.event_id, c.source_trust, d.status FROM events e
      JOIN deliveries d USING (workspace_id, event_id)
      LEFT JOIN cdp_events c USING (workspace_id, event_id)
      WHERE e.workspace_id = ${w.workspaceId}::uuid ORDER BY e.event_id
    `);
    const expected = w === paired ? { source_trust: null, status: "skipped" } : { source_trust: 1, status: "pending" };
    assert.deepEqual(rows.rows, ["observed_server", "observed_web"].map(event_id => ({ event_id, ...expected })));
  }

  // A store can connect its engine between collection and dispatch.
  const enabled = await t.call("PATCH", `/admin/v1/workspaces/${standalone.slug}/sources/${standalone.engineSourceId}`, {
    admin: true, body: { disabled: false },
  });
  assert.equal(enabled.status, 200, enabled.text);
  await drain(t.deps);
  assert.equal(t.vendor.requests.length, 0);
  const skipped = await t.db.execute(sql`
    SELECT 1 FROM deliveries WHERE workspace_id = ${standalone.workspaceId}::uuid
      AND status = 'skipped' AND last_error LIKE '%refund%'
  `);
  assert.equal(skipped.rowCount, 2);
});

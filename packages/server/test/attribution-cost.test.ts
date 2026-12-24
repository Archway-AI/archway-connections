// What the step costs a request that has no cart attributes and no ad fields. Measured against main on the same scenario: a page view or a batch of page views adds no statement,
// a browser event that names an order adds one insert of its links (a bare statement: a step that only adds links has no transaction, so no BEGIN and no COMMIT), and a paid order without a cart adds BEGIN, one read of the stored facts, one insert of its fact and COMMIT.
import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { signShopifyBody } from "../src/sources/engine.ts";
import { countPoolSql, createTestApp, evt, seedWorkspace } from "./helpers.ts";

let t: Awaited<ReturnType<typeof createTestApp>>;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
before(async () => { t = await createTestApp(); w = await seedWorkspace(t, { scope: "unknown" }); });
after(async () => { await t.drop(); });

/** Statements of the step: the ones that name the attribution tables. */
async function statementsOf(send: () => Promise<{ status: number }>): Promise<number> {
  const counter = countPoolSql(t.deps.db.$client, /order_attribution|attribution_refusals|attribution_links/);
  try { assert.equal((await send()).status, 202); return counter.count; } finally { counter.restore(); }
}

it("a page view, with or without a stated consent, and a batch of page views add no statement", async () => {
  assert.equal(await statementsOf(() => t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: "cost_pv_000001" }) })), 0);
  assert.equal(await statementsOf(() => t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: "cost_pv_000002", consent: { scope: "marketing" } }) })), 0);
  assert.equal(await statementsOf(() => t.call("POST", "/v1/b", { key: w.writeKey, body: { events: Array.from({ length: 50 }, (_, i) => evt({ event_id: `cost_b_${String(i).padStart(6, "0")}` })) } })), 0);
});

it("a browser event that names an order adds one insert of links, and a paid order without a cart adds one read and one insert of its fact", async () => {
  const purchase = evt({ event_id: "cost_bp_000001", event_name: "purchase", consent: { scope: "marketing" }, properties: { order_id: "cb1", currency: "USD", value_minor: 100 } });
  assert.equal(await statementsOf(() => t.call("POST", "/v1/track", { key: w.writeKey, body: purchase })), 1);
  const raw = JSON.stringify({ id: "co1", currency: "USD", totalMinor: "4250", processed_at: new Date(Date.now() - 60_000).toISOString() });
  const order = () => t.call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret), "x-shopify-webhook-id": "wh_cost_1" } });
  assert.equal(await statementsOf(order), 2);
});

import assert from "node:assert/strict";
import { it } from "node:test";
import { deliveries, events } from "../src/db/schema.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { createTestApp, fakeAdapter, seedWorkspace } from "./helpers.ts";

it("honors Segment opt-outs across storage, routing and replay without bypassing consent or source filters", async (ctx) => {
  const app = await createTestApp({ adapters: { klaviyo: fakeAdapter("klaviyo", "marketing"), tiktok: fakeAdapter("tiktok", "marketing") } });
  ctx.after(() => app.drop());
  const w = await seedWorkspace(app, { destinations: [{ type: "klaviyo", name: "crm" }, { type: "tiktok", name: "ads" }] });
  const crm = w.dests.crm!;
  const ads = w.dests.ads!;
  const path = "/admin/v1/workspaces/shop/destinations/";
  const message = {
    type: "track", event: "Product Viewed", messageId: "msg_00001", anonymousId: "visitor_1",
    timestamp: "2026-12-06T10:00:00Z", consent: { scope: "marketing" },
  };
  const track = (body: object) => app.call("POST", "/v1/track", { key: w.writeKey, body });
  const one = await track({ ...message, integrations: { All: false, Klaviyo: true } });
  assert.equal(one.status, 202, one.text);
  assert.deepEqual(one.json.results[0].routed, { [crm]: "pending", [ads]: "filtered" });
  const replay = await app.call("POST", path + ads + "/replay", { admin: true, body: {
    from: "2026-12-06T00:00:00Z", to: "2026-12-07T00:00:00Z", mode: "all",
  } });
  assert.equal(replay.json.filtered, 1);
  assert.equal(replay.json.requeued, 0);
  const wrapped = await track({ event: { ...message, messageId: "msg_wrap1", integrations: { Klaviyo: true } }, integrations: { All: false } });
  assert.deepEqual(wrapped.json.results[0].routed, { [crm]: "filtered", [ads]: "filtered" });
  const batch = await app.call("POST", "/v1/b", { key: w.writeKey, body: {
    integrations: { Klaviyo: false },
    batch: [
      { ...message, messageId: "msg_00002", integrations: { All: true, Klaviyo: true } },
      { ...message, messageId: "msg_00003", integrations: { All: false, "TikTok Conversions": true }, consent: { scope: "analytics" } },
      { ...message, messageId: "msg_00004", integrations: { "unknown-private-key": false } },
      { ...message, messageId: "msg_00005", integrations: { Klaviyo: { option: "private-value" } } },
    ],
  } });
  assert.equal(batch.json.accepted, 4, batch.text);
  assert.deepEqual(batch.json.results.map((r: { routed: object }) => r.routed), [
    { [crm]: "filtered", [ads]: "pending" },
    { [crm]: "filtered", [ads]: "blocked_consent" },
    { [crm]: "filtered", [ads]: "filtered" },
    { [crm]: "filtered", [ads]: "filtered" },
  ]);
  assert.doesNotMatch(JSON.stringify(await app.db.select().from(events)), /private-key|private-value/);

  const restricted = await app.call("PATCH", path + crm, { admin: true, body: { event_filter: { source_ids: [w.engineSourceId] } } });
  assert.equal(restricted.status, 200);
  const optIn = await track({ ...message, messageId: "msg_00006", integrations: { All: false, klaviyo: true } });
  assert.equal(optIn.json.results[0].routed[crm], "filtered");

  const withdrawal = await track({ ...message, timestamp: "2026-12-06T10:01:00Z", messageId: "msg_00007", consent: { scope: "denied" }, integrations: { All: false } });
  assert.equal(withdrawal.json.accepted, 1);
  const queued = await app.db.select().from(deliveries);
  assert.equal(queued.length, 3);
  assert.ok(queued.every((d) => d.status === "blocked_consent"));
});

it("does not transfer a restricted browser receipt to a separate server purchase in either arrival order", async (ctx) => {
  const t = await createTestApp({ adapters: { klaviyo: fakeAdapter("klaviyo", "marketing") } });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { destinations: [{ type: "klaviyo", name: "mail" }] });
  const now = Date.now();
  for (const order of ["first", "last"]) {
    const browser = () => t.call("POST", "/v1/t", { key: w.writeKey, body: {
      messageId: "browser_" + order, type: "track", event: "Order Completed", anonymousId: "visitor",
      timestamp: new Date(now - 1000).toISOString(), properties: { order_id: order, currency: "USD", revenue: 10 },
      consent: { scope: "marketing" }, integrations: { Klaviyo: false },
    } });
    const raw = JSON.stringify({ id: order, currency: "USD", totalMinor: "1000", processed_at: new Date(now).toISOString() });
    const purchase = () => t.call("POST", "/v1/sources/engine", { raw, headers: {
      "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": "shop.example.com",
      "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret),
    } });
    const actions = order === "first" ? [browser, purchase] : [purchase, browser];
    for (const action of actions) {
      const result = await action();
      assert.equal(result.status, 202, result.text);
    }
  }
  const purchases = (await t.db.select().from(events)).filter((row) => row.trust === 2);
  assert.deepEqual(purchases.map((r) => r.consentScope), ["unknown", "unknown"]);
  assert.ok((await t.db.select().from(deliveries)).every((r) => r.status === "blocked_consent"));
});

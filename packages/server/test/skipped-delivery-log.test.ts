import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliveries, deliveryLog } from "../src/db/schema.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

for (const logSkippedDeliveries of [undefined, false] as const) {
  const logsSkips = logSkippedDeliveries !== false;
  describe(`delivery_log with logSkippedDeliveries ${logSkippedDeliveries ?? "unset (default)"}`, () => {
    let t: TestApp;
    let w: Awaited<ReturnType<typeof seedWorkspace>>;

    before(async () => {
      t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") }, ...(logSkippedDeliveries === undefined ? {} : { logSkippedDeliveries }) });
      w = await seedWorkspace(t, { destinations: [{ type: "fake_marketing", name: "ads", config: { eventMap: { purchase_observed: null } } }] });
    });
    after(async () => { await t.drop(); });

    const track = (body: unknown) => t.call("POST", "/v1/track", { key: w.writeKey, body });
    const deliveriesOf = (eventId: string) => t.deps.db.select().from(deliveries).where(and(eq(deliveries.destinationId, w.dests.ads!), eq(deliveries.eventId, eventId)));
    const outcomesOf = async (eventId: string) => (await t.deps.db.select().from(deliveryLog).where(and(eq(deliveryLog.destinationId, w.dests.ads!), eq(deliveryLog.eventId, eventId))).orderBy(deliveryLog.id)).map((r) => r.outcome);

    const skip = evt({ event_name: "custom_skip_me", consent: { scope: "marketing" } });
    const blocked = evt({ consent: { scope: "analytics" } });

    it(logsSkips ? "ingest logs a skipped delivery" : "ingest records the skipped delivery but writes no delivery_log row", async () => {
      assert.equal((await track(skip)).status, 202);
      const [d] = await deliveriesOf(skip.event_id);
      assert.equal(d!.status, "skipped");
      assert.ok(d!.lastError);
      assert.deepEqual(await outcomesOf(skip.event_id), logsSkips ? ["skipped"] : []);
    });

    it("ingest always logs a blocked_consent delivery", async () => {
      assert.equal((await track(blocked)).status, 202);
      assert.equal((await deliveriesOf(blocked.event_id))[0]!.status, "blocked_consent");
      assert.deepEqual(await outcomesOf(blocked.event_id), ["blocked_consent"]);
    });

    it("a repeat of the skipped event is a duplicate and adds nothing", async () => {
      assert.equal((await track(skip)).json.results[0].status, "duplicate");
      assert.equal((await deliveriesOf(skip.event_id)).length, 1);
      assert.deepEqual(await outcomesOf(skip.event_id), logsSkips ? ["skipped"] : []);
    });

    it("replay re-routes both; only the blocked_consent re-route is logged when skips are off", async () => {
      const r = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads!}/replay`, { admin: true, body: { from: "2000-01-01T00:00:00Z", to: "2100-01-01T00:00:00Z", mode: "all" } });
      assert.equal(r.status, 200, r.text);
      assert.equal((await deliveriesOf(skip.event_id))[0]!.status, "skipped");
      assert.deepEqual(await outcomesOf(skip.event_id), logsSkips ? ["skipped", "skipped"] : []);
      assert.deepEqual(await outcomesOf(blocked.event_id), ["blocked_consent", "blocked_consent"]);
    });

    it("the verified server copy still upgrades a skipped browser copy of the same order", async () => {
      const browser = { event_id: "purchase_88", event_name: "purchase_observed", consent: { scope: "marketing" }, properties: { order_id: "88", currency: "USD", value_minor: 1000 } };
      await track(browser);
      const [d1] = await deliveriesOf("purchase_88");
      assert.equal(d1!.status, "skipped");
      assert.equal(d1!.trust, 1);
      const body = JSON.stringify({ id: 88, currency: "USD", totalMinor: "1000", email: "buyer@example.com", archway: { consent_scope: "marketing" } });
      const res = await t.call("POST", "/v1/sources/engine", { raw: body, headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": "shop.example.com", "x-shopify-hmac-sha256": signShopifyBody(body, w.engineSecret), "x-shopify-webhook-id": "wh_88" } });
      assert.equal(res.status, 202, res.text);
      const [d2] = await deliveriesOf("purchase_88");
      assert.equal(d2!.status, "pending");
      assert.equal(d2!.trust, 2);
      assert.deepEqual(await outcomesOf("purchase_88"), logsSkips ? ["skipped"] : []);
    });
  });
}

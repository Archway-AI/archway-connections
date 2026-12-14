import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliveries, deliveryLog, events } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, purchaseEvt, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;

before(async () => {
  t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing"), fake_analytics: fakeAdapter("fake_analytics", "analytics") } });
  w = await seedWorkspace(t, { destinations: [{ type: "fake_marketing", name: "ads" }, { type: "fake_analytics", name: "analytics" }, { type: "fake_marketing", name: "purchases-only", filter: { include: ["purchase"] } }] });
});
after(async () => { await t.drop(); });

const track = (body: unknown) => t.call("POST", "/v1/track", { key: w.writeKey, body });
const statusOf = async (dest: string, eventId: string) => (await t.deps.db.select().from(deliveries).where(and(eq(deliveries.destinationId, w.dests[dest]!), eq(deliveries.eventId, eventId))))[0]?.status;

describe("consent enforcement per destination category", () => {
  it("marketing scope reaches both destinations", async () => {
    const e = evt({ consent: { scope: "marketing" } });
    assert.equal((await track(e)).status, 202);
    assert.equal(await statusOf("ads", e.event_id), "pending");
    assert.equal(await statusOf("analytics", e.event_id), "pending");
  });
  it("analytics scope reaches only the analytics destination; the marketing one is blocked_consent and logged", async () => {
    const e = evt({ consent: { scope: "analytics" } });
    await track(e);
    assert.equal(await statusOf("analytics", e.event_id), "pending");
    assert.equal(await statusOf("ads", e.event_id), "blocked_consent");
    const log = await t.deps.db.select().from(deliveryLog).where(and(eq(deliveryLog.destinationId, w.dests.ads!), eq(deliveryLog.eventId, e.event_id)));
    assert.equal(log.length, 1);
    assert.equal(log[0]!.outcome, "blocked_consent");
    assert.match(log[0]!.error!, /needs marketing consent, event scope is analytics/);
  });
  it("unknown (the source default) and denied reach nothing", async () => {
    const a = evt();
    const b = evt({ consent: { scope: "denied" } });
    await track(a); await track(b);
    for (const id of [a.event_id, b.event_id]) { assert.equal(await statusOf("ads", id), "blocked_consent"); assert.equal(await statusOf("analytics", id), "blocked_consent"); }
  });
  it("purposes and GPC can lower the scope the event states, never raise it", async () => {
    const e = evt({ consent: { scope: "marketing", ad_storage: "denied", ad_user_data: "denied", analytics_storage: "granted" } });
    await track(e);
    assert.equal(await statusOf("ads", e.event_id), "blocked_consent");
    assert.equal(await statusOf("analytics", e.event_id), "pending");
    const g = evt({ consent: { scope: "marketing", gpc: true } });
    await track(g);
    assert.equal(await statusOf("ads", g.event_id), "blocked_consent");
  });
  it("the gate runs before storage: click ids and identity never reach the store or the adapter under a low scope", async () => {
    const e = evt({ consent: { scope: "analytics" }, identity: { instance_id: "cid_9", user_id: "u-42" }, traits: { email: "buyer@example.com" }, context: { page_url: "https://s.example/?gclid=zzz&a=1", click_ids: { gclid: "zzz", fbp: "fb.1.2.3" } } });
    await track(e);
    const [row] = await t.deps.db.select().from(events).where(eq(events.eventId, e.event_id));
    const p = row!.payload as { context: { click_ids: object; page_url: string }; traits: { email?: string }; identity: { user_id: string | null } };
    assert.deepEqual(p.context.click_ids, {});
    assert.equal(p.context.page_url, "https://s.example/?a=1");
    assert.equal(p.traits.email, "buyer@example.com");
    const u = evt({ consent: { scope: "unknown" }, identity: { user_id: "u-43" }, traits: { email: "private@example.com" } });
    await track(u);
    const [row2] = await t.deps.db.select().from(events).where(eq(events.eventId, u.event_id));
    assert.ok(!JSON.stringify(row2!.payload).includes("private@example.com"));
    assert.equal((row2!.payload as typeof p).identity.user_id, null);
  });
});

describe("routing rules", () => {
  it("an event filter leaves no row at a destination that does not want the event", async () => {
    const e = evt({ consent: { scope: "marketing" } });
    await track(e);
    assert.equal(await statusOf("purchases-only", e.event_id), undefined);
    const p = purchaseEvt("1001", { consent: { scope: "marketing" } });
    await track(p);
    assert.equal(await statusOf("purchases-only", p.event_id), "pending");
  });
  it("an event the adapter will not map is recorded as skipped with its reason", async () => {
    const e = evt({ event_name: "custom_skip_me", consent: { scope: "marketing" } });
    await track(e);
    assert.equal(await statusOf("ads", e.event_id), "skipped");
  });
  it("a repeat of the same event id is a duplicate: one event row, one delivery", async () => {
    const e = evt({ consent: { scope: "marketing" } });
    assert.equal((await track(e)).json.results[0].status, "accepted");
    assert.equal((await track(e)).json.results[0].status, "duplicate");
    assert.equal((await t.deps.db.select().from(events).where(eq(events.eventId, e.event_id))).length, 1);
    assert.equal((await t.deps.db.select().from(deliveries).where(eq(deliveries.eventId, e.event_id))).length, 2);
  });
  it("a server fact replaces a browser observation of the same id that has not been sent; the reverse does not happen", async () => {
    const browser = { event_id: "purchase_77", event_name: "purchase_observed", consent: { scope: "marketing" }, properties: { order_id: "77", currency: "USD", value_minor: 9999 } };
    await track(browser);
    const [d1] = await t.deps.db.select().from(deliveries).where(and(eq(deliveries.destinationId, w.dests.ads!), eq(deliveries.eventId, "purchase_77")));
    assert.equal(d1!.trust, 1);
    // The engine's signed delivery of the same order.
    const { signShopifyBody } = await import("../src/sources/engine.ts");
    const body = JSON.stringify({ id: 77, currency: "USD", totalMinor: "2500", email: "buyer@example.com", archway: { consent_scope: "marketing" } });
    const res = await t.call("POST", "/v1/sources/engine", { raw: body, headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": "shop.example.com", "x-shopify-hmac-sha256": signShopifyBody(body, w.engineSecret), "x-shopify-webhook-id": "wh_1" } });
    assert.equal(res.status, 202, res.text);
    const [d2] = await t.deps.db.select().from(deliveries).where(and(eq(deliveries.destinationId, w.dests.ads!), eq(deliveries.eventId, "purchase_77")));
    assert.equal(d2!.trust, 2);
    assert.notEqual(d2!.eventRowId, d1!.eventRowId);
    // A later browser repeat cannot take the delivery back.
    await track({ ...browser, event_id: "purchase_77" });
    const [d3] = await t.deps.db.select().from(deliveries).where(and(eq(deliveries.destinationId, w.dests.ads!), eq(deliveries.eventId, "purchase_77")));
    assert.equal(d3!.trust, 2);
    await runWorkerOnce(t.deps);
    const sent = JSON.parse(t.vendor.requests.at(-1)!.body).items.find((i: { id: string }) => i.id === "purchase_77");
    assert.equal(sent.email, "buyer@example.com");
  });
});

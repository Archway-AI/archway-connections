// What a message states reaches the step on every route, whatever happens to the message later. A message that is rejected, dropped or ignored still states its consent and still names its order, checkout
// and keys, unless it cannot be read at all (a body that is not JSON, a topic that the engine does not read, a body over the size cap, an unreadable time). The answers are those of main.
// Each test sends an order, then a message of one class that denies it, and reads what the attribution app reads.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { erasePerson } from "../src/lifecycle.ts";
import { createHmac } from "node:crypto";
import { api, attrs, CLOCK, DENIED, reset, setClock, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
// A second app, whose guard drops bot user agents. The harness's app does not, so that its events are not dropped by chance.
let bots: Awaited<ReturnType<typeof startAttribution>>;
let ab: ReturnType<typeof api>;
before(async () => {
  h = await startAttribution(); a = api(h.t, h.w);
  bots = await startAttribution(); ab = api(bots.t, bots.w);
  bots.t.deps.ingressGuard = { dropBotUserAgents: true, dropEventNames: new Set(), sampleRates: {} };
});
after(async () => { await h.t.drop(); await bots.t.drop(); });
beforeEach(async () => { await reset(h.t); await reset(bots.t); });

const V = "v_route";
const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
const ids = async (from = a) => (await from.read()).map((r) => r.order_id);
const denial = (order: string, over: Record<string, unknown> = {}) => ({ event_id: `route_${order}_${Math.random().toString(36).slice(2, 8)}`, event_name: "purchase", occurred_at: at("10:59"), identity: { instance_id: V }, consent: DENIED, properties: { order_id: order, currency: "USD", value_minor: 4250 }, ...over });
const raw = (to: string, body: unknown, key = h.w.writeKey, headers: Record<string, string> = {}) => h.t.call("POST", to, { key, raw: JSON.stringify(body), headers });

describe("a message that is rejected, dropped or ignored still hides what it denies", () => {
  it("a batch whose envelope fails for another field (sentAt is a number): 400, and the order is hidden", async () => {
    await a.postOrder("rt1", attrs("marketing", { cid: V }));
    const r = await raw("/v1/b", { events: [denial("rt1")], sentAt: 5 });
    assert.equal(r.status, 400, r.text);
    assert.equal(r.json.error, "invalid_batch");
    assert.deepEqual(await ids(), []);
  });

  it("a batch of 101 events: 400, and a denial among the first 100 hides its order", async () => {
    await a.postOrder("rt2", attrs("marketing", { cid: V }));
    const events = [...Array.from({ length: 2 }, (_, i) => ({ event_id: `route_pad_${i}`, event_name: "page_view", occurred_at: at("10:00"), identity: { instance_id: "v_pad" } })), denial("rt2"), ...Array.from({ length: 98 }, (_, i) => ({ event_id: `route_pad_b${i}`, event_name: "page_view", occurred_at: at("10:00"), identity: { instance_id: "v_pad" } }))];
    const r = await raw("/v1/b", { events });
    assert.equal(r.status, 400, r.text);
    assert.deepEqual(await ids(), []);
  });

  it("a batch of 101 events: 400, and only its first 100 events are read: a denial at place 101 hides its order when the sender sends it again in a batch that the route accepts", async () => {
    await a.postOrder("rt2b", attrs("marketing", { cid: V }));
    const pad = Array.from({ length: 100 }, (_, i) => ({ event_id: `route_long_${i}`, event_name: "page_view", occurred_at: at("10:00"), identity: { instance_id: "v_pad" } }));
    const last = denial("rt2b");
    for (const [to, body] of [["/v1/b", { events: [...pad, last] }], ["/v1/batch", { batch: [...pad, last] }]] as const) {
      const r = await raw(to, body);
      assert.equal(r.status, 400, r.text);
    }
    // The route told the sender that it took nothing of the batch. The work of the step for one request stays bounded by 100 events.
    assert.deepEqual(await ids(), ["rt2b"]);
    const again = await raw("/v1/b", { events: [last] });
    assert.ok(again.status < 300, again.text);
    assert.deepEqual(await ids(), []);
  });

  it("an event that fails the full parse and has no consent states no consent: its order stays readable, and a visitor that it names is not refused", async () => {
    await a.postOrder("rt2d", attrs("marketing", { cid: V }));
    const noConsent = { event_id: "route_noconsent_1", event_name: "page_view", occurred_at: at("10:59"), identity: { instance_id: V }, properties: { order_id: "rt2d" }, context: { title: 123 } };
    const r = await raw("/v1/track", noConsent);
    assert.equal(r.status, 400, r.text);
    assert.deepEqual(await ids(), ["rt2d"]);
  });

  it("a batch with a batch consent that cannot be read: its events are read with their own consent", async () => {
    await a.postOrder("rt3", attrs("marketing", { cid: V }));
    const r = await raw("/v1/b", { events: [denial("rt3")], consent: { scope: "bogus" } });
    assert.equal(r.status, 400, r.text);
    assert.deepEqual(await ids(), []);
  });

  it("an event with an invalid property: rejected, and it still hides its order", async () => {
    await a.postOrder("rt4", attrs("marketing", { cid: V }));
    const r = await raw("/v1/track", denial("rt4", { properties: { order_id: "rt4", currency: "USD", value_minor: "not a number" } }));
    assert.equal(r.status, 400, r.text);
    assert.deepEqual(await ids(), []);
  });

  it("an event with an unreadable time is rejected as before, and its denial stands from the time of receipt", async () => {
    await a.postOrder("rt5", attrs("marketing", { cid: V }));
    const r = await raw("/v1/track", denial("rt5", { occurred_at: "not a time" }));
    assert.equal(r.status, 400, r.text);
    assert.deepEqual(await ids(), []);
  });

  it("a body that is not JSON states nothing", async () => {
    await a.postOrder("rt6", attrs("marketing", { cid: V }));
    const r = await h.t.call("POST", "/v1/track", { key: h.w.writeKey, raw: "{\"event_id\": \"x\", \"consent\": " });
    assert.equal(r.status, 400, r.text);
    assert.deepEqual(await ids(), ["rt6"]);
  });

  it("a bot check that drops the event: 202 dropped, and the order is hidden", async () => {
    await ab.postOrder("rt7", attrs("marketing", { cid: V }));
    const r = await bots.t.call("POST", "/v1/track", { key: bots.w.writeKey, headers: { "user-agent": "Googlebot/2.1 (+http://www.google.com/bot.html)" }, body: denial("rt7") });
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.dropped, 1);
    assert.deepEqual(await ids(ab), []);
  });

  it("a tombstone that rejects the event: the denial it carries still hides the order", async () => {
    // The workspace's default is marketing, so a nested denial leaves the email in the stored event, and the tombstone of the email rejects it.
    const email = "route.erased@example.test";
    const shop = api(h.t, h.mk);
    await shop.postOrder("rt8", attrs("marketing", { cid: V }));
    await erasePerson(h.t.deps, h.mk.workspaceId, { email });
    const r = await h.t.call("POST", "/v1/track", { key: h.mk.writeKey, body: denial("rt8", { traits: { email }, consent: undefined, context: { archway: { consent: { scope: "denied" } } } }) });
    assert.equal(r.json.results[0].issues[0].message, "person_erased", "ingest rejects the event, as before");
    assert.deepEqual((await shop.read()).map((x) => x.order_id), []);
  });

  it("a duplicate of an event that was stored: the second send states the same, and the order stays hidden", async () => {
    await a.postOrder("rt9", attrs("marketing", { cid: V }));
    const event = denial("rt9", { event_id: "route_dup" });
    assert.equal((await raw("/v1/track", event)).status, 202);
    const second = await raw("/v1/track", event);
    assert.equal(second.json.results[0].status, "duplicate");
    assert.deepEqual(await ids(), []);
  });

  it("an event of a tracking plan that blocks it: the denial it carries still hides its order", async () => {
    await a.postOrder("rt10", attrs("marketing", { cid: V }));
    const put = await h.t.call("PUT", `/admin/v1/workspaces/${h.w.slug}/tracking-plans`, { admin: true, body: { name: "block", enforcement_mode: "drop", rules: { allow_unlisted_events: false, events: {} } } });
    assert.equal(put.status, 200, put.text);
    try {
      const r = await raw("/v1/track", denial("rt10"));
      assert.equal(r.status, 202, r.text);
      assert.deepEqual(await ids(), []);
    } finally { await h.t.deps.db.execute(sql`delete from tracking_plans`); }
  });
});

describe("what an event states is read when only a field that attribution does not read is invalid", () => {
  // Each defect is in a field that attribution never reads. The event is rejected as before, and its denial still hides the order.
  const DEFECTS: [string, Record<string, unknown>][] = [
    ["a malformed click id map in the context", { context: { click_ids: "x" } }],
    ["a campaign that is not an object", { context: { campaign: "x" } }],
    ["a character that the store refuses, in the page title of the context", { context: { page_title: "bad\u0000title" } }],
    ["a trait that the store refuses", { traits: { first_name: "bad\u0000name" } }],
    ["a property that the store refuses", { properties: { order_id: "rtd", note: "bad\u0000note", currency: "USD", value_minor: 4250 } }],
    ["an invalid amount", { properties: { order_id: "rtd", currency: "USD", value_minor: "not a number" } }],
  ];
  DEFECTS.forEach(([name, defect], i) => {
    it(`${name}: the event is rejected, and it still hides its order`, async () => {
      const order = `rtd${i}`;
      await a.postOrder(order, attrs("marketing", { cid: V }));
      const body = denial(order, { ...defect, properties: { ...(defect.properties as object | undefined), order_id: order, ...(defect.properties ? {} : { currency: "USD", value_minor: 4250 }) } });
      const r = await raw("/v1/track", body);
      assert.equal(r.status, 400, r.text);
      assert.deepEqual(await ids(), []);
    });
  });

  it("a denial that names an order in the Segment way and has a defect elsewhere still hides the order", async () => {
    await a.postOrder("rtd9", attrs("marketing", { cid: V }));
    const r = await raw("/v1/track", { messageId: "route_seg_9", event: "Order Completed", type: "track", timestamp: at("10:59"), anonymousId: V, context: { consent: DENIED, click_ids: "x" }, properties: { orderId: "rtd9", revenue: 42.5 } });
    assert.equal(r.status, 400, r.text);
    assert.deepEqual(await ids(), []);
  });
});

describe("a dated withdrawal belongs to the message with the times that it stated", () => {
  it("a retry of a denial that states no time, received two hours later, is the same message and withdraws nothing more", async () => {
    await a.postOrder("rtt1", attrs("marketing", { cid: V }), { processed_at: at("11:00") });
    const denialWithoutTime = { event_id: "route_no_time", event_name: "consent_updated", identity: { instance_id: V }, consent: DENIED };
    setClock("2026-12-06T10:00:00Z");
    assert.equal((await raw("/v1/track", denialWithoutTime)).status, 202);
    setClock("2026-12-06T12:00:00Z");
    try {
      const again = await raw("/v1/track", denialWithoutTime);
      assert.equal(again.json.results[0].status, "duplicate");
      assert.deepEqual(await ids(), ["rtt1"], "the order of 11:00 is after the first denial, and a retry does not withdraw it");
    } finally { setClock(CLOCK); }
  });

  it("two denials that state two times are two messages", async () => {
    await a.postOrder("rtt2", attrs("marketing", { cid: V }), { processed_at: at("11:00") });
    await raw("/v1/track", { event_id: "route_two_times", event_name: "consent_updated", occurred_at: at("10:00"), identity: { instance_id: V }, consent: DENIED });
    assert.deepEqual(await ids(), ["rtt2"]);
    await raw("/v1/track", { event_id: "route_two_times", event_name: "consent_updated", occurred_at: at("11:30"), identity: { instance_id: V }, consent: DENIED });
    assert.deepEqual(await ids(), []);
  });
});

describe("a webhook is read from its body, and not only from what its mapper makes of it", () => {
  const secret = "whsec_routes_secret_for_the_test";
  const hook = async (id: string, body: Record<string, unknown>) => {
    const text = JSON.stringify(body);
    return h.t.call("POST", `/v1/sources/webhooks/shopify/${id}`, { raw: text, headers: { "x-shopify-hmac-sha256": createHmac("sha256", secret).update(text).digest("base64"), "x-shopify-topic": "orders/paid", "x-shopify-webhook-id": `wh_${Math.random().toString(36).slice(2)}` } });
  };
  let made: string | undefined;
  /** One webhook source for the whole group: a workspace has one source of this kind. */
  const source = async (name: string) => {
    if (made) return made;
    const created = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "shopify", name, hmac_secret: secret, default_consent_scope: "marketing" } });
    assert.equal(created.status, 201, created.text);
    made = created.json.id as string;
    return made;
  };
  const erasedEmail = async (order: string) => {
    await a.postOrder(order, attrs("marketing", { cid: V }));
    assert.deepEqual(await ids(), [order]);
    await erasePerson(h.t.deps, h.w.workspaceId, { email: "route.webhook@example.test" });
    assert.deepEqual(await ids(), []);
  };
  it("an order that names an email under a key that the mapper does not read links the order to the email: an erasure of the email hides the signed order", async () => {
    const posted = await hook(await source("routes webhook one"), { id: "rtw1", order_number: 1, updated_at: "2026-12-06T11:59:00Z", subtotal_price: "42.50", currency: "USD", contact_email: "route.webhook@example.test" });
    assert.equal(posted.status, 202, posted.text);
    await erasedEmail("rtw1");
  });
  it("a body that the mapper cannot map (answered 400 as before) still names its order and its email", async () => {
    const posted = await hook(await source("routes webhook two"), { id: "rtw2", order_number: 2, updated_at: "2026-12-06T11:59:00Z", currency: "USD", contact_email: "route.webhook@example.test" });
    assert.equal(posted.status, 400, posted.text);
    await erasedEmail("rtw2");
  });
});

describe("a signed post of the engine that is rejected or ignored", () => {
  const stale = "2026-10-01T00:00:00Z";
  it("an order that is older than the replay window: 200 replay_window, and the denial it carries hides the order", async () => {
    await a.postOrder("re1", attrs("marketing", { cid: V }));
    const r = await a.post("orders/paid", a.order("re1", attrs("denied", { cid: V }), { processed_at: stale }));
    assert.equal(r.json.code, "replay_window");
    assert.deepEqual(await ids(), []);
  });

  it("a body that does not map to an event (it has no id): its denial of the visitor still hides the order that came before", async () => {
    await a.postOrder("re2", attrs("marketing", { cid: V }));
    const r = await a.post("orders/paid", { currency: "USD", processed_at: at("11:30"), archway: { client_id: V, consent_scope: "denied" } });
    assert.equal(r.json.code, "unmapped_payload");
    assert.deepEqual(await ids(), []);
  });

  it("an order whose totals disagree: rejected as before, and the denial of its cart hides the order", async () => {
    await a.postOrder("re3", attrs("marketing", { cid: V }));
    const r = await a.post("orders/paid", a.order("re3", attrs("denied", { cid: V }), { total_price: "10.00" }));
    assert.equal(r.json.code, "order_amount_conflict");
    assert.deepEqual(await ids(), []);
  });

  it("a topic that the engine does not read, and a body that is not JSON, state nothing", async () => {
    await a.postOrder("re4", attrs("marketing", { cid: V }));
    const topic = await a.post("products/update", { id: "re4", order_id: "re4", archway: { client_id: V, consent_scope: "denied" }, processed_at: at("11:30") });
    assert.equal(topic.json.status, "ignored");
    const text = "{ not json, order re4 denied";
    const bad = await h.t.call("POST", "/v1/sources/engine", { raw: text, headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": `${h.w.slug}.example.com`, "x-shopify-hmac-sha256": (await import("../src/sources/engine.ts")).signShopifyBody(text, h.w.engineSecret) } });
    assert.equal(bad.json.code, "invalid_json");
    assert.deepEqual(await ids(), ["re4"]);
  });

  const throwing = { product_id: "p1", quantity: { toString: null } };
  it("a stale order whose line item makes the mapper throw: 200 replay_window as always, and a fresh one: 500 as always", async () => {
    const old = await a.post("orders/paid", a.order("re5", attrs("marketing", { cid: V }), { processed_at: stale, line_items: [throwing] }));
    assert.equal(old.status, 200);
    assert.equal(old.json.code, "replay_window");
    const fresh = await a.post("orders/paid", a.order("re6", attrs("marketing", { cid: V }), { processed_at: at("11:00"), line_items: [throwing] }));
    assert.equal(fresh.status, 500, "the mapper throws after the limit, as on main");
    assert.deepEqual(await ids(), [], "a body that cannot be mapped writes no fact");
  });

  it("a step that maps a stale body and does not guard the mapper answers 500: the test notices", async () => {
    h.t.deps.attributionBreak = "unguarded";
    try {
      const r = await a.post("orders/paid", a.order("re7", attrs("marketing", { cid: V }), { processed_at: stale, line_items: [throwing] }));
      assert.equal(r.status, 500);
    } finally { h.t.deps.attributionBreak = undefined; }
  });
});

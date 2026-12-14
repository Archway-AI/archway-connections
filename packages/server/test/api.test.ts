import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { MAX_BODY_BYTES } from "../src/app.ts";
import { deliveries, events, sources } from "../src/db/schema.ts";
import { sha256Hex } from "../src/secrets.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

let t: TestApp;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
let now = new Date("2026-12-06T12:00:00Z");
before(async () => {
  t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") }, now: () => now });
  w = await seedWorkspace(t, { scope: "unknown", destinations: [{ type: "fake_marketing", name: "ads" }] });
});
after(async () => { await t.drop(); });

describe("track API", () => {
  it("needs a write key; a wrong, a missing and an engine-source key are all 401", async () => {
    assert.equal((await t.call("POST", "/v1/track", { body: evt() })).status, 401);
    assert.equal((await t.call("POST", "/v1/track", { key: "wk_nope", body: evt() })).status, 401);
    assert.equal((await t.call("POST", "/v1/track", { key: w.engineSecret, body: evt() })).status, 401);
  });
  it("accepts the key as Bearer, Basic (Segment style) or x-write-key", async () => {
    assert.equal((await t.call("POST", "/v1/track", { key: w.writeKey, body: evt() })).status, 202);
    const basic = Buffer.from(`${w.writeKey}:`).toString("base64");
    assert.equal((await t.call("POST", "/v1/track", { headers: { authorization: `Basic ${basic}` }, body: evt() })).status, 202);
    assert.equal((await t.call("POST", "/v1/track", { headers: { "x-write-key": w.writeKey }, body: evt() })).status, 202);
  });
  it("stores only a hash of the write key", async () => {
    const rows = await t.deps.db.select().from(sources).where(eq(sources.id, w.httpSourceId));
    assert.equal(rows[0]!.keyHash, sha256Hex(w.writeKey));
    assert.ok(!JSON.stringify(rows).includes(w.writeKey));
  });
  it("rejects a schema violation with the failing paths, and does not store it", async () => {
    const r = await t.call("POST", "/v1/track", { key: w.writeKey, body: { event_id: "evt_bad_00001", event_name: "purchase", properties: { currency: "usd" } } });
    assert.equal(r.status, 400);
    assert.ok(r.json.results[0].issues.some((i: { path: string }) => i.path.startsWith("properties")));
    assert.equal((await t.deps.db.select().from(events).where(eq(events.eventId, "evt_bad_00001"))).length, 0);
  });
  it("limits the body to 512 KB (413) and a batch to 100 events", async () => {
    const big = await t.call("POST", "/v1/track", { key: w.writeKey, raw: JSON.stringify({ ...evt(), properties: { blob: "x".repeat(MAX_BODY_BYTES) } }) });
    assert.equal(big.status, 413);
    const many = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: Array.from({ length: 101 }, () => evt()) } });
    assert.equal(many.status, 400);
    const ok = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: Array.from({ length: 100 }, () => evt()) } });
    assert.equal(ok.status, 202);
    assert.equal(ok.json.accepted, 100);
  });
  it("rate limits per source with Retry-After", async () => {
    const small = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, { admin: true, body: { kind: "http", name: "tiny", rate_limit_per_minute: 3 } });
    const key = small.json.write_key as string;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await t.call("POST", "/v1/track", { key, body: evt() })).status);
    assert.deepEqual(codes, [202, 202, 202, 429, 429]);
    now = new Date(now.getTime() + 61_000);
    assert.equal((await t.call("POST", "/v1/track", { key, body: evt() })).status, 202);
    assert.ok(Number((await (async () => { for (let i = 0; i < 3; i++) await t.call("POST", "/v1/track", { key, body: evt() }); return t.call("POST", "/v1/track", { key, body: evt() }); })()).headers.get("retry-after")) > 0);
  });
  it("identify makes an identify event; the server's view of ip and user agent replaces the body's", async () => {
    const r = await t.call("POST", "/v1/identify", { key: w.writeKey, headers: { "x-forwarded-for": "198.51.100.9", "user-agent": "UA-from-header" }, body: { identity: { instance_id: "cid_5" }, traits: { email: "a@example.com" }, consent: { scope: "analytics" }, context: { ip: "1.1.1.1", user_agent: "forged" } } });
    assert.equal(r.status, 202, r.text);
    const [row] = await t.deps.db.select().from(events).where(eq(events.eventId, r.json.results[0].event_id));
    assert.equal(row!.type, "identify");
    const ctx = (row!.payload as { context: { ip: string; user_agent: string } }).context;
    assert.deepEqual([ctx.ip, ctx.user_agent], ["198.51.100.9", "UA-from-header"]);
  });
  it("a producer cannot choose its tenant", async () => {
    const e = evt({ tenant_id: "00000000-0000-0000-0000-000000000000" });
    await t.call("POST", "/v1/track", { key: w.writeKey, body: e });
    const [row] = await t.deps.db.select().from(events).where(eq(events.eventId, e.event_id));
    assert.equal((row!.payload as { tenant_id: string }).tenant_id, w.workspaceId);
  });
});

describe("pixel collector forward (same API, the pixel's body)", () => {
  it("takes the pixel batch: Shopify names and data, click ids in context.archway, categories as consent; ip and user agent come from the request", async () => {
    const body = {
      sentAt: "2026-12-06T10:00:01Z", consent: { analytics: true, marketing: true, preferences: true, sale_of_data: true },
      events: [{ event_id: "purchase_5001", name: "checkout_completed", timestamp: "2026-12-06T10:00:00.000Z", clientId: "cid_77", sessionId: "s_1",
        context: { document: { location: { href: "https://shop.example/thank-you?gclid=g1" } }, archway: { v: 1, clientIdSource: "cookie", clickIds: { gclid: "g1", fbp: "fb.1.2.3" } } },
        data: { checkout: { currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: "5001" }, email: "pixel@example.com" } } }],
    };
    const r = await t.call("POST", "/v1/batch", { key: w.writeKey, body, headers: { "user-agent": "Pixel-UA" } });
    assert.equal(r.status, 202, r.text);
    const [row] = await t.deps.db.select().from(events).where(eq(events.eventId, "purchase_5001"));
    const p = row!.payload as { event_name: string; context: { click_ids: { gclid?: string }; user_agent: string }; consent: { scope: string }; properties: { value_minor: number }; identity: { instance_id: string } };
    assert.deepEqual([p.event_name, p.context.click_ids.gclid, p.context.user_agent, p.consent.scope, p.properties.value_minor, p.identity.instance_id], ["purchase_observed", "g1", "Pixel-UA", "marketing", 2500, "cid_77"]);
    // Paired workspace (engine source active): browser purchase observation is held for context/attribution rather than firing an unverified sale early.
    const [held] = await t.deps.db.select().from(deliveries).where(eq(deliveries.eventId, "purchase_5001"));
    assert.equal(held?.status, "skipped");
    assert.match(held?.lastError ?? "", /paired shop/);
  });
  it("sale_of_data false lowers marketing consent to analytics: the click id is dropped and a marketing destination is blocked", async () => {
    const r = await t.call("POST", "/v1/batch", { key: w.writeKey, body: { consent: { analytics: true, marketing: true, sale_of_data: false }, events: [{ event_id: "optout_000001", name: "page_viewed", clientId: "cid_2", context: { archway: { clickIds: { gclid: "g2" } } } }] } });
    assert.equal(r.json.results[0].consent_scope, "analytics");
    const [d] = await t.deps.db.select().from(deliveries).where(eq(deliveries.eventId, "optout_000001"));
    assert.equal(d!.status, "blocked_consent");
  });
  it("with no consent in the body the source default applies (unknown here), and the event is blocked for a marketing destination", async () => {
    await t.call("POST", "/v1/batch", { key: w.writeKey, body: { events: [{ event_id: "page_view_001", name: "page_viewed", timestamp: "2026-12-06T10:00:00Z", clientId: "cid_1" }] } });
    const [d] = await t.deps.db.select().from(deliveries).where(eq(deliveries.eventId, "page_view_001"));
    assert.equal(d!.status, "blocked_consent");
  });
});

describe("engine source (signed outbox deliveries)", () => {
  const post = (topic: string, payload: unknown, o: { secret?: string; shop?: string; id?: string; sig?: string } = {}) => {
    const raw = JSON.stringify(payload);
    return t.call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": topic, "x-shopify-shop-domain": o.shop ?? "shop.example.com", "x-shopify-hmac-sha256": o.sig ?? signShopifyBody(raw, o.secret ?? w.engineSecret), "x-shopify-webhook-id": o.id ?? `wh_${Math.random().toString(36).slice(2)}` } });
  };
  it("rejects a wrong signature, a tampered body and an unknown shop with the same 401", async () => {
    const good = JSON.stringify({ id: 9001, currency: "USD", totalMinor: "1000" });
    assert.equal((await post("orders/paid", { id: 9001 }, { secret: "wrong-secret-wrong-secret" })).status, 401);
    assert.equal((await t.call("POST", "/v1/sources/engine", { raw: good.replace("1000", "9999"), headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": "shop.example.com", "x-shopify-hmac-sha256": signShopifyBody(good, w.engineSecret) } })).status, 401);
    const unknown = await post("orders/paid", { id: 9001 }, { shop: "nobody.example.com" });
    const bad = await post("orders/paid", { id: 9001 }, { secret: "wrong-secret-wrong-secret" });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.text, bad.text);
    assert.equal((await t.call("POST", "/v1/sources/engine", { raw: good, headers: { "x-shopify-topic": "orders/paid" } })).status, 401);
    assert.equal((await t.deps.db.select().from(events).where(eq(events.eventId, "purchase_9001"))).length, 0);
  });
  it("maps orders/paid to a purchase with the order's minor-unit total, purchase_<id> as the event id and the source's default consent", async () => {
    const r = await post("orders/paid", { id: 9002, number: 1002, email: "buyer@example.com", currency: "USD", totalMinor: "4250" });
    assert.equal(r.status, 202, r.text);
    const [row] = await t.deps.db.select().from(events).where(eq(events.eventId, "purchase_9002"));
    assert.equal(row!.consentScope, "unknown");
    assert.equal(row!.trust, 2);
    const p = row!.payload as { event_name: string; source: string; properties: { value_minor: number; currency: string }; traits: object };
    assert.deepEqual([p.event_name, p.source, p.properties.value_minor, p.properties.currency], ["purchase", "server", 4250, "USD"]);
    assert.deepEqual(p.traits, {}, "unknown scope: no identity is stored");
    const [d] = await t.deps.db.select().from(deliveries).where(eq(deliveries.eventId, "purchase_9002"));
    assert.equal(d!.status, "blocked_consent");
  });
  it("takes consent, client id and click ids from an Archway block, or from the browser's report of the same order", async () => {
    await t.call("POST", "/v1/batch", { key: w.writeKey, body: { consent: { analytics: true, marketing: true }, events: [{ event_id: "purchase_9003", name: "checkout_completed", clientId: "cid_browser", context: { archway: { clickIds: { gclid: "g9" } } }, data: { checkout: { currencyCode: "USD", totalPrice: { amount: 10, currencyCode: "USD" }, order: { id: "9003" } } } }] } });
    const r = await post("orders/paid", { id: 9003, currency: "USD", totalMinor: "1000", email: "buyer3@example.com" });
    assert.equal(r.status, 202, r.text);
    const rows = await t.deps.db.select().from(events).where(eq(events.eventId, "purchase_9003"));
    const server = rows.find((x) => x.trust === 2)!;
    const p = server.payload as { identity: { instance_id: string }; context: { click_ids: { gclid: string } }; traits: { email: string } };
    assert.equal(server.consentScope, "marketing");
    assert.deepEqual([p.identity.instance_id, p.context.click_ids.gclid, p.traits.email], ["cid_browser", "g9", "buyer3@example.com"]);
  });
  it("at analytics consent the server copy borrows the browser's _ga client id and nothing else from its click ids", async () => {
    await t.call("POST", "/v1/batch", { key: w.writeKey, body: { consent: { analytics: true, marketing: false }, events: [{ event_id: "purchase_9105", name: "checkout_completed", clientId: "cid_analytics", context: { archway: { clickIds: { ga: "GA1.1.5005.1700000005", gclid: "g_must_not_survive", fbp: "fb.1.2.3" } } }, data: { checkout: { currencyCode: "USD", totalPrice: { amount: 10, currencyCode: "USD" }, order: { id: "9105" } } } }] } });
    const r = await post("orders/paid", { id: 9105, currency: "USD", totalMinor: "1000", email: "buyer105@example.com" });
    assert.equal(r.status, 202, r.text);
    const rows = await t.deps.db.select().from(events).where(eq(events.eventId, "purchase_9105"));
    const browser = rows.find((x) => x.trust === 1)!.payload as { context: { click_ids: object } };
    const server = rows.find((x) => x.trust === 2)!;
    const p = server.payload as { context: { click_ids: object }; identity: { instance_id: string } };
    assert.equal(server.consentScope, "analytics");
    assert.deepEqual(browser.context.click_ids, { ga: "GA1.1.5005.1700000005" });
    assert.deepEqual(p.context.click_ids, { ga: "GA1.1.5005.1700000005" });
    assert.equal(p.identity.instance_id, "cid_analytics");
  });
  it("maps refunds, customers and abandoned checkouts; ignores other topics; answers 2xx for a payload that does not map (the engine retries every non-2xx)", async () => {
    const archway = { consent_scope: "analytics" };
    assert.equal((await post("refunds/create", { id: 9004, currency: "USD", refundedMinor: "500", stripeRefundId: "re_1", archway })).status, 202);
    assert.equal((await t.deps.db.select().from(events).where(eq(events.eventId, "refund_9004_re_1"))).length, 1);
    assert.equal((await post("customers/create", { id: 31, email: "c@example.com", first_name: "C", accepts_marketing: true, archway })).status, 202);
    assert.equal((await t.deps.db.select().from(events).where(eq(events.eventId, "customer_31"))).length, 1);
    assert.equal((await post("checkouts/abandoned", { cartId: "cart_9", checkoutId: "ck_9", lastActivityAt: "2026-12-06T09:00:00Z", archway })).status, 202);
    const [ab] = await t.deps.db.select().from(events).where(eq(events.eventId, "checkout_abandoned_cart_9"));
    assert.equal(ab!.eventName, "checkout_abandoned");
    const ignored = await post("products/update", { id: 1 });
    assert.deepEqual([ignored.status, ignored.json.status], [200, "ignored"]);
    const bad = await post("orders/paid", { no_id: true });
    assert.deepEqual([bad.status, bad.json.status], [200, "rejected"]);
  });
  it("a redelivery with the same webhook id and order is a duplicate: one event, one delivery", async () => {
    await post("orders/paid", { id: 9005, currency: "USD", totalMinor: "100" }, { id: "wh_same" });
    const again = await post("orders/paid", { id: 9005, currency: "USD", totalMinor: "100" }, { id: "wh_same" });
    assert.equal(again.json.status, "duplicate");
    assert.equal((await t.deps.db.select().from(events).where(eq(events.eventId, "purchase_9005"))).length, 1);
  });
});

describe("admin API and cron", () => {
  it("needs the admin key", async () => {
    assert.equal((await t.call("GET", "/admin/v1/workspaces")).status, 401);
    assert.equal((await t.call("GET", "/admin/v1/workspaces", { key: "wrong" })).status, 401);
    assert.equal((await t.call("GET", "/admin/v1/workspaces", { admin: true })).status, 200);
  });
  it("validates a destination's config against its adapter and refuses unknown types", async () => {
    assert.equal((await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations`, { admin: true, body: { type: "nope", name: "x" } })).status, 400);
    const bad = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations`, { admin: true, body: { type: "fake_marketing", name: "y", config: { eventMap: 3 } } });
    assert.equal(bad.status, 400);
    const cat = await t.call("GET", "/admin/v1/destinations/catalog", { admin: true });
    assert.equal(cat.json.destinations[0].type, "fake_marketing");
  });
  it("configures a destination: filter, consent category stricter, disable", async () => {
    const id = w.dests.ads!;
    const r = await t.call("PATCH", `/admin/v1/workspaces/${w.slug}/destinations/${id}`, { admin: true, body: { event_filter: { exclude: ["page_view"] }, enabled: false } });
    assert.equal(r.status, 200);
    assert.deepEqual([r.json.event_filter, r.json.enabled], [{ exclude: ["page_view"] }, false]);
    await t.call("PATCH", `/admin/v1/workspaces/${w.slug}/destinations/${id}`, { admin: true, body: { enabled: true, event_filter: {} } });
  });
  it("test-send runs the adapter in test mode and returns summaries with no secret or raw personal value", async () => {
    const r = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads}/test-send`, { admin: true, body: {} });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.test_mode, true);
    assert.equal(r.json.outcomes[0].ok, true);
    for (const secret of ["tok_marketing_secret_123", "test.shopper@example.com", "+15555550123"]) assert.ok(!r.text.includes(secret), `${secret} in the response`);
  });
  it("inspector lists recent events with identity masked and the delivery status per destination; the log lists attempts", async () => {
    await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: "inspect_0001", consent: { scope: "marketing" }, traits: { email: "inspect.me@example.com", phone: "+15557654321" }, context: { ip: "203.0.113.55", click_ids: { gclid: "secretgclid" } } }) });
    await (await import("../src/worker.ts")).drain(t.deps);
    const ev = await t.call("GET", `/admin/v1/workspaces/${w.slug}/events?destination_id=${w.dests.ads}&limit=5`, { admin: true });
    assert.equal(ev.status, 200);
    const mine = ev.json.find((e: { event_id: string }) => e.event_id === "inspect_0001");
    assert.equal(mine.deliveries[0].status, "delivered");
    for (const raw of ["inspect.me@example.com", "+15557654321", "203.0.113.55", "secretgclid"]) assert.ok(!JSON.stringify(mine).includes(raw), `${raw} is not masked`);
    const log = await t.call("GET", `/admin/v1/workspaces/${w.slug}/log?destination_id=${w.dests.ads}&event_id=inspect_0001`, { admin: true });
    assert.equal(log.json.entries[0].outcome, "delivered");
  });
  it("health reports counts, success rate, last error and the identity inputs present", async () => {
    const h = await t.call("GET", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.ads}/health?hours=24`, { admin: true });
    assert.equal(h.status, 200);
    assert.ok(h.json.counts.delivered >= 1);
    assert.ok(h.json.success_rate > 0);
    assert.ok(h.json.match_inputs.present.em >= 1);
  });
  it("the cron route runs a drain with the cron secret and refuses without", async () => {
    assert.equal((await t.call("GET", "/internal/cron/deliver")).status, 401);
    const r = await t.call("GET", "/internal/cron/deliver", { headers: { authorization: "Bearer cron-secret-abcdef" } });
    assert.equal(r.status, 200);
    assert.ok("delivered" in r.json);
  });
});

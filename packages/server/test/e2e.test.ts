// The end-to-end run: an engine-style signed outbox POST -> router -> the five real adapters -> the fake vendor servers on loopback.
// Asserts what each vendor received, what was blocked for consent, that nothing leaked into any stored column or the process output, and that the
// vendor saw each event once.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { sql } from "drizzle-orm";
import { drain } from "../src/worker.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { startFakeVendors } from "./fake-vendors.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const CREDS = {
  CONNECTIONS_META_ACCESS_TOKEN: "EAAfakeMetaToken1234567890",
  CONNECTIONS_GA4_API_SECRET: "fakeGa4ApiSecret1234",
  CONNECTIONS_GOOGLE_ADS_CLIENT_ID: "fake-client-id.apps.googleusercontent.com",
  CONNECTIONS_GOOGLE_ADS_CLIENT_SECRET: "GOCSPX-fakeClientSecret99",
  CONNECTIONS_GOOGLE_ADS_REFRESH_TOKEN: "1//fakeRefreshToken777",
  CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_CLIENT_ID: "fake-dm-client-id.apps.googleusercontent.com",
  CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_CLIENT_SECRET: "GOCSPX-fakeDataManagerSecret88",
  CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_REFRESH_TOKEN: "1//fakeDataManagerRefresh555",
  CONNECTIONS_KLAVIYO_PRIVATE_API_KEY: "pk_fakeKlaviyoKey0123456789",
};
const RAW_PII = ["e2e.buyer@example.com", "+14155550133", "203.0.113.77", "Ada", "Lovelace"];

let t: TestApp;
let vendors: Awaited<ReturnType<typeof startFakeVendors>>;
let w: Awaited<ReturnType<typeof seedWorkspace>>;

before(async () => {
  vendors = await startFakeVendors();
  t = await createTestApp({ adapters: ADAPTERS, fetch: vendors.fetch, credentials: new EnvCredentialSource(CREDS) });
  w = await seedWorkspace(t, {
    slug: "e2e", shop: "e2e-shop.example.com", scope: "unknown",
    destinations: [
      { type: "meta", name: "meta", config: { pixelId: "123456789012345" } },
      { type: "ga4", name: "ga4", config: { measurementId: "G-E2ETEST1" } },
      { type: "google_ads", name: "google_ads", config: { customerId: "1234567890", conversionActions: { purchase: "987654321" } } },
      { type: "google_ads_data_manager", name: "google_ads_data_manager", config: { customerId: "1234567890", conversionActions: { purchase: "987654321" } } },
      { type: "klaviyo", name: "klaviyo", config: {} },
    ],
  });
});
after(async () => { await vendors.close(); await t.drop(); });

const outbox = (topic: string, payload: unknown, webhookId: string, shop = "e2e-shop.example.com") => {
  const raw = JSON.stringify(payload);
  return t.call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": topic, "x-shopify-shop-domain": shop, "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret), "x-shopify-webhook-id": webhookId } });
};
const order = (id: number, archway?: object) => ({
  id, number: 1000 + id, email: "e2e.buyer@example.com", currency: "USD", totalMinor: "4999", created_at: new Date(Date.now() - 60_000).toISOString(),
  customer: { id: 555, first_name: "Ada", last_name: "Lovelace", phone: "+14155550133" },
  billing_address: { city: "San Francisco", province_code: "CA", zip: "94105", country_code: "US" },
  line_items: [{ product_id: 11, variant_id: 22, sku: "BOOK-1", title: "Storybook", quantity: 1, price: "49.99" }],
  ...(archway ? { archway } : {}),
});
const MARKETING = { consent_scope: "marketing", client_id: "cid_e2e_1", session_id: "s_e2e_1", click_ids: { ga: "GA1.1.2002.1700000001", gclid: "Cj0KCQiAe2eTest", fbp: "fb.1.1733500000000.123456789", fbc: "fb.1.1733500000000.AbCdEf" }, ip: "203.0.113.77", user_agent: "Mozilla/5.0 (E2E)", landing_site: "https://e2e-shop.example.com/products/storybook" };

describe("engine outbox delivery to five fake vendors", () => {
  it("a marketing-consent order reaches Meta, GA4, Google Ads (both APIs) and Klaviyo, each mapped to its own API, exactly once", async () => {
    const res = await outbox("orders/paid", order(7001, MARKETING), "wh_7001");
    assert.equal(res.status, 202, res.text);
    const why = (await t.deps.db.execute<{ type: string; status: string; last_error: string | null }>(sql`select x.type, d.status, d.last_error from deliveries d join destinations x on x.id = d.destination_id where d.event_id = 'purchase_7001'`)).rows;
    assert.deepEqual(Object.values(res.json.routed).sort(), ["pending", "pending", "pending", "pending", "pending"], JSON.stringify(why));
    const r = await drain(t.deps);
    const st = (await t.deps.db.execute(sql`select x.type, d.status, d.last_error, d.last_error_class from deliveries d join destinations x on x.id = d.destination_id where d.event_id = 'purchase_7001'`)).rows;
    assert.equal(r.delivered, 5, JSON.stringify(r) + JSON.stringify(st));
    // Run the worker again: nothing is sent twice.
    await drain(t.deps);

    const meta = vendors.by("meta");
    assert.equal(meta.length, 1);
    assert.match(meta[0]!.path, /^\/v\d+\.\d+\/123456789012345\/events$/);
    const mBody = JSON.parse(meta[0]!.body);
    const mEvent = mBody.data[0];
    assert.equal(mEvent.event_name, "Purchase");
    assert.equal(mEvent.event_id, "purchase_7001");
    assert.equal(mEvent.custom_data.value, 49.99);
    assert.equal(mEvent.custom_data.currency, "USD");
    assert.match(mEvent.user_data.em[0], /^[a-f0-9]{64}$/, "email is hashed");
    assert.equal(mEvent.user_data.fbp, "fb.1.1733500000000.123456789");

    const ga4 = vendors.by("ga4");
    assert.equal(ga4.length, 1);
    assert.equal(ga4[0]!.path, "/mp/collect");
    const gBody = JSON.parse(ga4[0]!.body);
    assert.equal(gBody.client_id, "2002.1700000001", "GA4 client_id is the _ga value, not the instance id");
    assert.equal(gBody.events[0].name, "purchase");
    assert.equal(gBody.events[0].params.transaction_id, "7001");
    assert.equal(gBody.events[0].params.value, 49.99);

    const oauth = vendors.by("google_oauth");
    assert.equal(oauth.length, 2, "one token request for each Google Ads API");
    const ads = vendors.by("google_ads");
    assert.equal(ads.length, 1);
    assert.match(ads[0]!.path, /customers\/1234567890:uploadClickConversions$/);
    const aBody = JSON.parse(ads[0]!.body);
    assert.equal(aBody.conversions[0].gclid, "Cj0KCQiAe2eTest");
    assert.equal(aBody.conversions[0].orderId, "7001");
    assert.equal(aBody.conversions[0].conversionValue, 49.99);
    assert.equal(aBody.partialFailure, true);

    const dmCalls = vendors.by("google_ads_dm");
    assert.equal(dmCalls.length, 1);
    assert.equal(dmCalls[0]!.path, "/v1/events:ingest");
    assert.equal(dmCalls[0]!.headers.authorization, "Bearer ya29.fake-access-token");
    const dBody = JSON.parse(dmCalls[0]!.body);
    assert.deepEqual(dBody.destinations, [{ operatingAccount: { accountType: "GOOGLE_ADS", accountId: "1234567890" }, productDestinationId: "987654321" }]);
    assert.equal(dBody.encoding, "HEX");
    assert.equal(dBody.events.length, 1);
    assert.equal(dBody.events[0].adIdentifiers.gclid, "Cj0KCQiAe2eTest");
    assert.equal(dBody.events[0].transactionId, "7001");
    assert.equal(dBody.events[0].conversionValue, 49.99);
    assert.equal(dBody.events[0].eventSource, "WEB");
    assert.match(dBody.events[0].userData.userIdentifiers[0].emailAddress, /^[a-f0-9]{64}$/, "email is hashed");

    const kl = vendors.by("klaviyo");
    assert.equal(kl.length, 1);
    assert.equal(kl[0]!.path, "/api/events");
    assert.ok(kl[0]!.headers.revision);
    const kBody = JSON.parse(kl[0]!.body);
    assert.equal(kBody.data.attributes.metric.data.attributes.name, "Placed Order");
    assert.equal(kBody.data.attributes.unique_id, "purchase_7001");
    assert.equal(kBody.data.attributes.value, 49.99);
    assert.equal(kBody.data.attributes.profile.data.attributes.email, "e2e.buyer@example.com");
  });

  it("the same order without consent in the payload (source default unknown) is blocked_consent at all five, and no vendor is called", async () => {
    vendors.reset();
    const res = await outbox("orders/paid", order(7002), "wh_7002");
    assert.equal(res.status, 202);
    assert.deepEqual(Object.values(res.json.routed), ["blocked_consent", "blocked_consent", "blocked_consent", "blocked_consent", "blocked_consent"]);
    await drain(t.deps);
    assert.equal(vendors.seen.length, 0);
    const log = await t.deps.db.execute<{ n: number }>(sql`select count(*)::int as n from delivery_log where outcome = 'blocked_consent' and event_id = 'purchase_7002'`);
    assert.equal(log.rows[0]!.n, 5);
  });

  it("analytics-only consent reaches GA4 alone", async () => {
    vendors.reset();
    const res = await outbox("orders/paid", order(7003, { consent_scope: "analytics", client_id: "cid_e2e_2", click_ids: { ga: "GA1.1.3003.1700000002", gclid: "g_gone", fbp: "fb.1.2.3" } }), "wh_7003");
    assert.deepEqual(Object.values(res.json.routed).sort(), ["blocked_consent", "blocked_consent", "blocked_consent", "blocked_consent", "pending"]);
    await drain(t.deps);
    assert.deepEqual([...new Set(vendors.seen.map((s) => s.vendor))], ["ga4"]);
    assert.equal(JSON.parse(vendors.seen[0]!.body).client_id, "3003.1700000002", "the _ga value survives analytics consent");
    assert.ok(!vendors.seen[0]!.body.includes("g_gone") && !vendors.seen[0]!.body.includes("fb.1.2.3"), "ad click ids do not");
  });

  it("analytics-only consent with no _ga value: GA4 skips the event with 'no ga client id' and sends nothing, instance id or not", async () => {
    vendors.reset();
    const res = await outbox("orders/paid", order(7004, { consent_scope: "analytics", client_id: "cid_e2e_4" }), "wh_7004");
    assert.equal(res.status, 202, res.text);
    await drain(t.deps);
    assert.equal(vendors.seen.length, 0, "no vendor is called");
    const row = await t.deps.db.execute<{ status: string; last_error: string }>(sql`select d.status, d.last_error from deliveries d join destinations x on x.id = d.destination_id where d.event_id = 'purchase_7004' and x.type = 'ga4'`);
    assert.equal(row.rows[0]?.status, "skipped");
    assert.match(row.rows[0]?.last_error ?? "", /^no ga client id/);
  });

  it("a refund, a new customer and an abandoned checkout map to their vendor events", async () => {
    vendors.reset();
    const archway = { consent_scope: "marketing", client_id: "cid_e2e_3", click_ids: { ga: "GA1.1.4004.1700000003" }, ip: "203.0.113.77", user_agent: "Mozilla/5.0 (E2E)", landing_site: "https://e2e-shop.example.com/" };
    await outbox("refunds/create", { id: 7001, currency: "USD", refundedMinor: "1000", stripeRefundId: "re_e2e", email: "e2e.buyer@example.com", archway }, "wh_r1");
    await outbox("customers/create", { id: 555, email: "e2e.buyer@example.com", first_name: "Ada", last_name: "Lovelace", accepts_marketing: true, archway }, "wh_c1");
    await outbox("checkouts/abandoned", { cartId: "cart_e2e", checkoutId: "ck_e2e", lastActivityAt: new Date(Date.now() - 3_600_000).toISOString(), archway }, "wh_a1");
    await drain(t.deps);
    const names = (v: string) => vendors.by(v).map((s) => { try { const b = JSON.parse(s.body); return b.data?.[0]?.event_name ?? b.events?.[0]?.name ?? b.data?.attributes?.metric?.data?.attributes?.name ?? b.data?.type; } catch { return s.path; } });
    const dbg = (await t.deps.db.execute(sql`select d.event_id, x.type, d.status, d.last_error from deliveries d join destinations x on x.id = d.destination_id where d.event_id not like 'purchase_%' order by 1,2`)).rows;
    assert.ok(names("meta").includes("Refund"), JSON.stringify(dbg));
    assert.ok(names("ga4").includes("refund"));
    assert.ok(names("klaviyo").includes("Refunded Order"));
    assert.ok(vendors.by("klaviyo").some((s) => s.path === "/api/profile-import"), "customers/create becomes a profile import");
    // The abandoned checkout has no identity: Klaviyo skips it and records why.
    const skipped = await t.deps.db.execute<{ last_error: string }>(sql`select d.last_error from deliveries d join destinations x on x.id = d.destination_id where d.event_id = 'checkout_abandoned_cart_e2e' and x.type = 'klaviyo'`);
    assert.equal(skipped.rows[0]?.last_error?.length ? true : false, true);
  });

  it("the engine as it is today (no archway block): browser reports $48.99 and drains before Commerce confirms $49.99; zero early sales fire and Meta/Klaviyo get one $49.99 Purchase", async () => {
    vendors.reset();
    const key = (await t.call("POST", "/admin/v1/workspaces/e2e/sources", { admin: true, body: { kind: "pixel", name: "pixel" } })).json.write_key as string;
    const px = await t.call("POST", "/v1/batch", { key, headers: { "user-agent": "Mozilla/5.0 (Pixel)" }, body: { consent: { analytics: true, marketing: true }, events: [{ event_id: "purchase_7100", name: "checkout_completed", clientId: "cid_px", context: { document: { location: { href: "https://e2e-shop.example.com/thank-you" } }, archway: { clickIds: { fbp: "fb.1.1733500000000.555" } } }, data: { checkout: { currencyCode: "USD", totalPrice: { amount: 48.99, currencyCode: "USD" }, order: { id: "7100" } } } }] } });
    assert.equal(px.status, 202, px.text);
    // Drain BETWEEN arrivals: browser $48.99 observation must NOT fire as a sale while paired with Commerce!
    await drain(t.deps);
    assert.equal(vendors.seen.length, 0, "no vendor receives an unverified browser purchase before Commerce confirms");
    const res = await outbox("orders/paid", order(7100), "wh_7100");
    assert.equal(res.status, 202, res.text);
    await drain(t.deps);
    const metaCalls = vendors.by("meta").filter((s) => s.body.includes("purchase_7100"));
    assert.equal(metaCalls.length, 1, "Meta receives the order once");
    const e = JSON.parse(metaCalls[0]!.body).data[0];
    assert.deepEqual([e.event_name, e.event_id, e.custom_data.value, e.event_source_url, e.user_data.client_user_agent], ["Purchase", "purchase_7100", 49.99, "https://e2e-shop.example.com/thank-you", "Mozilla/5.0 (Pixel)"]);
    const klCalls = vendors.by("klaviyo").filter((s) => s.body.includes("purchase_7100"));
    assert.equal(klCalls.length, 1);
    assert.equal(JSON.parse(klCalls[0]!.body).data.attributes.value, 49.99);
    const trace = await t.call("GET", "/admin/v1/workspaces/e2e/orders/7100/trace", { admin: true });
    assert.equal(trace.status, 200, trace.text);
    assert.equal(trace.json.verified_purchase.value_minor, 4999);
    assert.equal(trace.json.browser_observations[0].value_minor, 4899);
    for (const secret of [...Object.values(CREDS), ...RAW_PII]) assert.ok(!trace.text.includes(secret), `"${secret}" leaked in order trace`);
  });

  it("a replay of the day re-sends nothing that was delivered, and test-send reaches a vendor's test mode", async () => {
    vendors.reset();
    const rep = await t.call("POST", `/admin/v1/workspaces/e2e/destinations/${w.dests.meta}/replay`, { admin: true, body: { from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString() } });
    assert.equal(rep.status, 200);
    await drain(t.deps);
    assert.equal(vendors.by("meta").filter((s) => s.body.includes("purchase_7001")).length, 0);
    const ts = await t.call("POST", `/admin/v1/workspaces/e2e/destinations/${w.dests.ga4}/test-send`, { admin: true, body: {} });
    assert.equal(ts.status, 200, ts.text);
    assert.ok(vendors.by("ga4").some((s) => s.path.startsWith("/debug/mp/collect")), "GA4 test-send uses the debug endpoint");
  });

  it("nothing secret or personal is stored in any log column, delivery row, health or inspector response", async () => {
    const dump = JSON.stringify([
      (await t.deps.db.execute(sql`select * from delivery_log`)).rows,
      (await t.deps.db.execute(sql`select id, status, last_error, last_error_class, match_inputs from deliveries`)).rows,
      (await t.call("GET", `/admin/v1/workspaces/e2e/events?limit=50`, { admin: true })).json,
      (await t.call("GET", `/admin/v1/workspaces/e2e/log?limit=500`, { admin: true })).json,
      (await t.call("GET", `/admin/v1/workspaces/e2e/destinations/${w.dests.meta}/health`, { admin: true })).json,
    ]);
    for (const secret of [...Object.values(CREDS), ...RAW_PII]) assert.ok(!dump.includes(secret), `"${secret}" appears in stored or served diagnostics`);
    const health = await t.call("GET", `/admin/v1/workspaces/e2e/destinations/${w.dests.meta}/health`, { admin: true });
    assert.ok(health.json.match_inputs.present.em >= 1);
    assert.ok(health.json.match_inputs.present.fbp >= 1);
    assert.equal(health.json.success_rate, 1);
  });
});

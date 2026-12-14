// TDD Alignment Suite: proves real-world paired-shop purchase accuracy ($24 browser vs $25 Commerce),
// reverse arrival & late context, standalone browser-only preservation, real Commerce ce9934d4 refunds
// ($5 + $7 = $12 across retries, split tenders, pending, failure, pending-to-success, mixed currency),
// and PII-safe order trace explainability across Meta, GA4, Google Ads, Google Ads Data Manager, and Klaviyo.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { eq, sql } from "drizzle-orm";
import { events } from "../src/db/schema.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { drain } from "../src/worker.ts";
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

describe("Router alignment: paired purchases, real Commerce refunds, standalone shops & order traces", () => {
  let t: TestApp;
  let vendors: Awaited<ReturnType<typeof startFakeVendors>>;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let pixelKey: string;
  let clock = new Date("2026-12-13T12:00:00Z");

  before(async () => {
    vendors = await startFakeVendors();
    t = await createTestApp({
      adapters: ADAPTERS,
      fetch: vendors.fetch,
      credentials: new EnvCredentialSource(CREDS),
      now: () => clock,
    });
    w = await seedWorkspace(t, {
      slug: "paired-shop",
      shop: "paired.example.com",
      scope: "unknown",
      destinations: [
        { type: "meta", name: "meta", config: { pixelId: "123456789012345" } },
        { type: "ga4", name: "ga4", config: { measurementId: "G-ALIGN001" } },
        { type: "google_ads", name: "google_ads", config: { customerId: "1234567890", conversionActions: { purchase: "987654321" } } },
        { type: "google_ads_data_manager", name: "google_ads_dm", config: { customerId: "1234567890", conversionActions: { purchase: "987654321" } } },
        { type: "klaviyo", name: "klaviyo", config: {} },
      ],
    });
    const pxSrc = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, {
      admin: true,
      body: { kind: "pixel", name: "storefront-pixel", default_consent_scope: "unknown" },
    });
    assert.equal(pxSrc.status, 201, pxSrc.text);
    pixelKey = pxSrc.json.write_key as string;
  });

  after(async () => {
    await vendors.close();
    await t.drop();
  });

  beforeEach(async () => {
    vendors.reset();
    await t.deps.db.execute(sql`delete from rate_buckets`);
  });

  const postEngine = (topic: string, payload: unknown, webhookId: string) => {
    const raw = JSON.stringify(payload);
    return t.call("POST", "/v1/sources/engine", {
      raw,
      headers: {
        "x-shopify-topic": topic,
        "x-shopify-shop-domain": "paired.example.com",
        "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret),
        "x-shopify-webhook-id": webhookId,
      },
    });
  };

  const pixelPurchaseObserved = (orderId: string, opts: { eventId: string; amountMinor?: number; consentScope?: string; occurredAt?: string; ga?: string } ) => ({
    protocol_version: "archway.event.v1",
    request_id: `req_${opts.eventId}`,
    sent_at: opts.occurredAt ?? clock.toISOString(),
    consent: {
      consent_scope: opts.consentScope ?? "marketing",
      analytics_storage: opts.consentScope === "denied" ? "denied" : "granted",
      ad_storage: opts.consentScope === "marketing" || !opts.consentScope ? "granted" : "denied",
      ad_user_data: opts.consentScope === "marketing" || !opts.consentScope ? "granted" : "denied",
      ad_personalization: opts.consentScope === "marketing" || !opts.consentScope ? "granted" : "denied",
      source: "cmp",
    },
    events: [
      {
        protocol_version: "archway.event.v1",
        event_id: opts.eventId,
        type: "track",
        event_name: "purchase_observed",
        occurred_at: opts.occurredAt ?? clock.toISOString(),
        source: "web",
        identity: { instance_id: `cid_${orderId}`, session_id: `sess_${orderId}`, user_id: null },
        context: {
          page_url: `https://paired.example.com/thank-you?order=${orderId}`,
          user_agent: "Mozilla/5.0 (Storefront Pixel)",
          click_ids: {
            ...(opts.ga !== "" ? { ga: opts.ga ?? "GA1.1.8005.1700000001" } : {}),
            gclid: `gclid_${orderId}`,
            fbp: `fb.1.1733500000000.${orderId}`,
            fbc: `fb.1.1733500000000.Abc${orderId}`,
          },
        },
        properties: {
          order_id: orderId,
          currency: "USD",
          value_minor: opts.amountMinor ?? 2400,
          items: [{ item_id: "sku_1", quantity: 1, price_minor: opts.amountMinor ?? 2400, name: "Mug" }],
        },
      },
    ],
  });

  const commercePaid = (orderId: number, opts: { amountMinor?: string; archway?: object; occurredAt?: string } = {}) => ({
    id: orderId,
    number: 1000 + orderId,
    email: `buyer.${orderId}@example.com`,
    currency: "USD",
    totalMinor: opts.amountMinor ?? "2500",
    total_price: "25.00",
    checkout_token: `ck_${orderId}`,
    processed_at: opts.occurredAt ?? clock.toISOString(),
    created_at: opts.occurredAt ?? clock.toISOString(),
    customer: { id: 9000 + orderId, first_name: "Ada", last_name: "Lovelace", phone: "+14155550133" },
    billing_address: { city: "Austin", province_code: "TX", zip: "78701", country_code: "US" },
    line_items: [{ product_id: 11, variant_id: 22, sku: "MUG-1", title: "Mug", quantity: 1, price: "25.00" }],
    ...(opts.archway ? { archway: opts.archway } : {}),
  });

  /** Exact Shopify REST Refund shape rendered by archway-commerce `src/events/shopify/orders.ts:342-351` (ce9934d4). */
  const commerceRefund = (params: {
    refundId: number;
    orderId: number;
    createdAt?: string;
    transactions: Array<{ id: number; status: "success" | "pending" | "failure"; amount: string; currency: string; gateway?: string; kind?: string }>;
  }) => ({
    id: params.refundId,
    order_id: params.orderId,
    created_at: params.createdAt ?? clock.toISOString(),
    processed_at: params.createdAt ?? clock.toISOString(),
    note: "partial refund",
    user_id: null,
    duties: [],
    return: null,
    refund_shipping_lines: [],
    restock: false,
    admin_graphql_api_id: `gid://shopify/Refund/${params.refundId}`,
    order_adjustments: [],
    refund_line_items: [],
    transactions: params.transactions.map((tx) => ({
      id: tx.id,
      order_id: params.orderId,
      kind: tx.kind ?? "refund",
      gateway: tx.gateway ?? "stripe",
      status: tx.status,
      amount: tx.amount,
      currency: tx.currency,
      created_at: params.createdAt ?? clock.toISOString(),
      processed_at: params.createdAt ?? clock.toISOString(),
      admin_graphql_api_id: `gid://shopify/OrderTransaction/${tx.id}`,
    })),
  });

  const vendorValues = () => ({
    meta: vendors.by("meta").flatMap((r) => (JSON.parse(r.body).data as Array<{ event_name: string; custom_data?: { value?: number } }>).filter((e) => e.event_name === "Purchase").map((e) => e.custom_data?.value)),
    ga4: vendors.by("ga4").flatMap((r) => (JSON.parse(r.body).events as Array<{ name: string; params?: { value?: number } }>).filter((e) => e.name === "purchase").map((e) => e.params?.value)),
    google_ads: vendors.by("google_ads").flatMap((r) => (JSON.parse(r.body).conversions as Array<{ conversionValue?: number }>).map((c) => c.conversionValue)),
    google_ads_dm: vendors.by("google_ads_dm").flatMap((r) => (JSON.parse(r.body).events as Array<{ conversionValue?: number }>).map((e) => e.conversionValue)),
    klaviyo: vendors.by("klaviyo").filter((r) => r.path === "/api/events").map((r) => JSON.parse(r.body).data.attributes).filter((a: { metric: { data: { attributes: { name: string } } } }) => a.metric.data.attributes.name === "Placed Order").map((a: { value?: number }) => a.value),
  });

  it("paired shop (independent browser UUID + early drain between arrivals): browser $24 never fires a sale; Commerce $25 delivers $25 once to all destinations and retries add nothing", async () => {
    vendors.reset();
    clock = new Date("2026-12-13T12:00:00Z");

    // 1. Pixel sends $24 observation with its own independent UUID event_id (NO shared purchase_8005 id).
    const px = await t.call("POST", "/v1/batch", {
      key: pixelKey,
      headers: { "user-agent": "Mozilla/5.0 (Storefront Pixel)", "x-forwarded-for": "203.0.113.50" },
      body: pixelPurchaseObserved("8005", { eventId: "px_obs_8005_uuid", amountMinor: 2400 }),
    });
    assert.equal(px.status, 202, px.text);

    // 2. Worker drains BEFORE Commerce confirms payment: ZERO sales must leave!
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [], ga4: [], google_ads: [], google_ads_dm: [], klaviyo: [] });

    // 3. Commerce confirms $25 with NO archway block (inherits consent & click IDs by order_id from Pixel!).
    clock = new Date("2026-12-13T12:00:20Z");
    const srv = await postEngine("orders/paid", commercePaid(8005, { amountMinor: "2500" }), "wh_8005_1");
    assert.equal(srv.status, 202, srv.text);

    // 4. Worker drains: EVERY destination receives $25 ONCE!
    await drain(t.deps);
    assert.deepEqual(vendorValues(), {
      meta: [25],
      ga4: [25],
      google_ads: [25],
      google_ads_dm: [25],
      klaviyo: [25],
    });

    // 5. Duplicate Commerce webhook retry adds NOTHING!
    const retry = await postEngine("orders/paid", commercePaid(8005, { amountMinor: "2500" }), "wh_8005_retry");
    assert.equal(retry.status, 202);
    assert.equal(retry.json.status, "duplicate");
    await drain(t.deps);
    assert.deepEqual(vendorValues(), {
      meta: [25],
      ga4: [25],
      google_ads: [25],
      google_ads_dm: [25],
      klaviyo: [25],
    });

    // 6. Order trace explains browser $24 held + Commerce $25 delivered without leaking PII!
    const trace = await t.call("GET", `/admin/v1/workspaces/${w.slug}/orders/8005/trace`, { admin: true });
    assert.equal(trace.status, 200, trace.text);
    assert.equal(trace.json.order_id, "8005");
    assert.equal(trace.json.verified_purchase?.value_minor, 2500);
    assert.equal(trace.json.browser_observations.length, 1);
    assert.equal(trace.json.browser_observations[0].value_minor, 2400);
    assert.equal(trace.json.deliveries.filter((d: { status: string; event_name: string }) => d.event_name === "purchase" && d.status === "delivered").length, 5);
    assert.ok(!trace.text.includes("buyer.8005@example.com"), "order trace must never expose raw PII");
  });

  it("paired shop (shared event_id + early drain): browser $24 does NOT win; Commerce $25 replaces held delivery and sends $25 once", async () => {
    vendors.reset();
    clock = new Date("2026-12-13T12:05:00Z");

    const px = await t.call("POST", "/v1/batch", {
      key: pixelKey,
      headers: { "user-agent": "Mozilla/5.0 (Pixel)", "x-forwarded-for": "203.0.113.51" },
      body: pixelPurchaseObserved("8006", { eventId: "purchase_8006", amountMinor: 2400 }),
    });
    assert.equal(px.status, 202, px.text);

    // Drain BEFORE Commerce arrives: must send ZERO sales!
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [], ga4: [], google_ads: [], google_ads_dm: [], klaviyo: [] });

    // Commerce confirms $25 -> replaces the skipped browser row and delivers $25 once!
    clock = new Date("2026-12-13T12:05:15Z");
    const srv = await postEngine("orders/paid", commercePaid(8006, { amountMinor: "2500" }), "wh_8006_1");
    assert.equal(srv.status, 202, srv.text);
    await drain(t.deps);
    assert.deepEqual(vendorValues(), {
      meta: [25],
      ga4: [25],
      google_ads: [25],
      google_ads_dm: [25],
      klaviyo: [25],
    });
  });

  it("paired shop (no confirmed order + browser spoofed purchase): zero sales fire, browsing analytics still flow", async () => {
    vendors.reset();
    clock = new Date("2026-12-13T12:10:00Z");

    // Browser sends a normal page_view + purchase_observed + a spoofed `event_name: "purchase", source: "server"` via pixel key!
    const res = await t.call("POST", "/v1/batch", {
      key: pixelKey,
      headers: { "user-agent": "Mozilla/5.0 (Pixel)" },
      body: {
        consent: { scope: "marketing" },
        events: [
          {
            event_id: "pg_browse_8007",
            event_name: "page_view",
            occurred_at: clock.toISOString(),
            identity: { instance_id: "cid_8007" },
            context: { page_url: "https://paired.example.com/products/mug", click_ids: { ga: "GA1.1.8007.1700000001", fbp: "fb.1.1733500000000.8007" } },
          },
          {
            event_id: "fake_purchase_8007",
            event_name: "purchase",
            source: "server",
            occurred_at: clock.toISOString(),
            identity: { instance_id: "cid_8007" },
            traits: { email: "spoof@example.com" },
            context: { page_url: "https://paired.example.com/fake", click_ids: { ga: "GA1.1.8007.1700000001", gclid: "g_spoof", fbp: "fb.1.1733500000000.8007" } },
            properties: { order_id: "8007", currency: "USD", value_minor: 9999 },
          },
        ],
      },
    });
    assert.equal(res.status, 202, res.text);
    await drain(t.deps);

    // Zero sales at any destination!
    assert.deepEqual(vendorValues(), { meta: [], ga4: [], google_ads: [], google_ads_dm: [], klaviyo: [] });
    // Permitted browsing analytics (page_view) STILL reached Meta & GA4!
    assert.ok(vendors.by("meta").some((r) => r.body.includes("PageView")), "page_view must still reach Meta");
    assert.ok(vendors.by("ga4").some((r) => r.body.includes("page_view")), "page_view must still reach GA4");
  });

  it("paired shop (server arrives first): late timely browser _ga unlocks skipped GA4 without re-sending Meta/Klaviyo; timely browser consent unlocks unknown server order with Commerce's $25; future grants and withdrawals stay blocked", async () => {
    vendors.reset();
    clock = new Date("2026-12-13T12:15:00Z");

    // Case A: Commerce arrives FIRST with marketing consent + gclid/fbp, missing _ga (so GA4 skips).
    const srvA = await postEngine(
      "orders/paid",
      commercePaid(8008, {
        amountMinor: "2500",
        archway: { consent_scope: "marketing", client_id: "cid_8008", click_ids: { gclid: "gclid_8008", fbp: "fb.1.1733500000000.8008" }, ip: "203.0.113.52", user_agent: "Mozilla/5.0", landing_site: "https://paired.example.com/checkout" },
      }),
      "wh_8008_1",
    );
    assert.equal(srvA.status, 202, srvA.text);
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [25], ga4: [], google_ads: [25], google_ads_dm: [25], klaviyo: [25] });

    // Timely browser observation arrives 15s later with _ga (and $24 observed): GA4 gets $25 once, others do NOT duplicate!
    clock = new Date("2026-12-13T12:15:15Z");
    const pxLate = await t.call("POST", "/v1/batch", {
      key: pixelKey,
      body: pixelPurchaseObserved("8008", { eventId: "px_late_8008", amountMinor: 2400, ga: "GA1.1.8008.1700000008" }),
    });
    assert.equal(pxLate.status, 202, pxLate.text);
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [25], ga4: [25], google_ads: [25], google_ads_dm: [25], klaviyo: [25] });

    // Case B: Commerce arrives FIRST with unknown consent ($25); timely browser arrives 10s later with marketing consent + $24 -> delivers Commerce's verified $25 (NEVER $24!) once!
    vendors.reset();
    clock = new Date("2026-12-13T12:20:00Z");
    const srvTimely = await postEngine("orders/paid", commercePaid(8009, { amountMinor: "2500" }), "wh_8009_1");
    assert.equal(srvTimely.status, 202);
    assert.equal(srvTimely.json.consent_scope, "unknown");
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [], ga4: [], google_ads: [], google_ads_dm: [], klaviyo: [] });

    clock = new Date("2026-12-13T12:20:10Z");
    const timelyPx = pixelPurchaseObserved("8009", { eventId: "px_timely_8009", amountMinor: 2400, ga: "GA1.1.8009.1700000009" });
    (timelyPx.events[0] as Record<string, unknown>).traits = { email: "buyer.8009@example.com" };
    await t.call("POST", "/v1/batch", { key: pixelKey, body: timelyPx });
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [25], ga4: [25], google_ads: [25], google_ads_dm: [25], klaviyo: [25] });

    // Case C: Commerce arrives FIRST with unknown consent ($25); a FUTURE browser consent grant arrives +2 hours later -> NEVER retroactively unlocks!
    vendors.reset();
    clock = new Date("2026-12-13T12:22:00Z");
    const srvFuture = await postEngine("orders/paid", commercePaid(8012, { amountMinor: "2500" }), "wh_8012_1");
    assert.equal(srvFuture.status, 202);
    assert.equal(srvFuture.json.consent_scope, "unknown");
    await drain(t.deps);

    clock = new Date("2026-12-13T14:22:00Z");
    await t.call("POST", "/v1/batch", {
      key: pixelKey,
      body: pixelPurchaseObserved("8012", { eventId: "purchase_8012", amountMinor: 2400 }),
    });
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [], ga4: [], google_ads: [], google_ads_dm: [], klaviyo: [] });

    // Case D: Browser consents marketing at 12:25:00, shopper withdraws consent at 12:25:10, Commerce orders/paid arrives at 12:25:20 -> stays blocked_consent!
    vendors.reset();
    clock = new Date("2026-12-13T12:25:00Z");
    await t.call("POST", "/v1/batch", {
      key: pixelKey,
      body: pixelPurchaseObserved("8013", { eventId: "px_obs_8013", amountMinor: 2400 }),
    });
    clock = new Date("2026-12-13T12:25:10Z");
    await t.call("POST", "/v1/consent", {
      key: pixelKey,
      body: {
        event_id: "consent_withdraw_8013",
        occurred_at: clock.toISOString(),
        identity: { instance_id: "cid_8013" },
        consent: { scope: "denied" },
      },
    });
    clock = new Date("2026-12-13T12:25:20Z");
    const srvWithdrawn = await postEngine("orders/paid", commercePaid(8013, { amountMinor: "2500" }), "wh_8013_1");
    assert.equal(srvWithdrawn.status, 202);
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [], ga4: [], google_ads: [], google_ads_dm: [], klaviyo: [] });
  });

  it("real Commerce ce9934d4 refunds/create: $5 + $7 = $12 across retries, split tenders, pending, failure, pending-to-success, mixed currency, plus legacy internal shape fix", async () => {
    vendors.reset();
    clock = new Date("2026-12-13T12:30:00Z");

    // Seed verified purchase 8010 with marketing consent & _ga so real Commerce refunds inherit order consent & identity!
    await postEngine(
      "orders/paid",
      commercePaid(8010, {
        amountMinor: "2500",
        archway: { consent_scope: "marketing", client_id: "cid_8010", click_ids: { ga: "GA1.1.8010.1700000010", fbp: "fb.1.1733500000000.8010" }, ip: "203.0.113.55", user_agent: "Mozilla/5.0", landing_site: "https://paired.example.com/" },
      }),
      "wh_8010_paid",
    );
    await drain(t.deps);
    vendors.reset();

    // 1. Real Commerce refund #1: $5.00 succeeded via Stripe.
    const r1 = await postEngine(
      "refunds/create",
      commerceRefund({
        refundId: 9101,
        orderId: 8010,
        transactions: [{ id: 5001, status: "success", amount: "5.00", currency: "USD", gateway: "stripe" }],
      }),
      "wh_ref_9101",
    );
    assert.equal(r1.status, 202, r1.text);
    assert.equal(r1.json.status, "accepted");

    // 2. Real Commerce refund #2: $7.00 split-tender ($4.00 Stripe + $3.00 gift card) both succeeded!
    const r2 = await postEngine(
      "refunds/create",
      commerceRefund({
        refundId: 9102,
        orderId: 8010,
        transactions: [
          { id: 5002, status: "success", amount: "4.00", currency: "USD", gateway: "stripe" },
          { id: 5003, status: "success", amount: "3.00", currency: "USD", gateway: "gift_card" },
        ],
      }),
      "wh_ref_9102",
    );
    assert.equal(r2.status, 202, r2.text);
    assert.equal(r2.json.status, "accepted");

    // 3. Retry of both refunds -> duplicates!
    const r1Dup = await postEngine(
      "refunds/create",
      commerceRefund({
        refundId: 9101,
        orderId: 8010,
        transactions: [{ id: 5001, status: "success", amount: "5.00", currency: "USD", gateway: "stripe" }],
      }),
      "wh_ref_9101_retry",
    );
    assert.equal(r1Dup.json.status, "duplicate");

    // 4. Pending refund -> NOT counted; rejected with inspectable code, then succeeds when settled!
    const rPending = await postEngine(
      "refunds/create",
      commerceRefund({
        refundId: 9103,
        orderId: 8010,
        transactions: [{ id: 5004, status: "pending", amount: "2.00", currency: "USD", gateway: "stripe" }],
      }),
      "wh_ref_9103_pending",
    );
    assert.equal(rPending.status, 200);
    assert.equal(rPending.json.status, "rejected");
    assert.equal(rPending.json.code, "refund_pending_settlement");

    // 5. Failed refund -> NOT counted!
    const rFailed = await postEngine(
      "refunds/create",
      commerceRefund({
        refundId: 9104,
        orderId: 8010,
        transactions: [{ id: 5005, status: "failure", amount: "3.00", currency: "USD", gateway: "stripe" }],
      }),
      "wh_ref_9104_failed",
    );
    assert.equal(rFailed.status, 200);
    assert.equal(rFailed.json.status, "rejected");

    // 6. Mixed-currency refund -> NEVER summed; fail-closed rejection!
    const rMixed = await postEngine(
      "refunds/create",
      commerceRefund({
        refundId: 9105,
        orderId: 8010,
        transactions: [
          { id: 5006, status: "success", amount: "2.00", currency: "USD", gateway: "stripe" },
          { id: 5007, status: "success", amount: "2.00", currency: "CAD", gateway: "gift_card" },
        ],
      }),
      "wh_ref_9105_mixed",
    );
    assert.equal(rMixed.status, 200);
    assert.equal(rMixed.json.status, "rejected");
    assert.equal(rMixed.json.code, "refund_mixed_currencies");

    // Verify stored refund total for order 8010 is EXACTLY 500 + 700 = 1200 ($12.00)!
    const storedRefunds = await t.deps.db.select().from(events).where(eq(events.eventName, "refund"));
    const order8010Refunds = storedRefunds.filter((e) => (e.payload as { properties?: { order_id?: string } }).properties?.order_id === "8010");
    assert.deepEqual(
      order8010Refunds.map((e) => ({ id: e.eventId, minor: (e.payload as { properties: { value_minor: number } }).properties.value_minor })).sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: "refund_8010_9101", minor: 500 },
        { id: "refund_8010_9102", minor: 700 },
      ],
    );

    // Drain -> Meta, GA4, and Klaviyo each receive $5 and $7 ($12 total)!
    await drain(t.deps);
    const metaRefunds = vendors.by("meta").flatMap((r) => (JSON.parse(r.body).data as Array<{ event_name: string; custom_data?: { value?: number } }>).filter((e) => e.event_name === "Refund").map((e) => e.custom_data?.value)).sort((a, b) => (a ?? 0) - (b ?? 0));
    const ga4Refunds = vendors.by("ga4").flatMap((r) => (JSON.parse(r.body).events as Array<{ name: string; params?: { value?: number } }>).filter((e) => e.name === "refund").map((e) => e.params?.value)).sort((a, b) => (a ?? 0) - (b ?? 0));
    const klaviyoRefunds = vendors.by("klaviyo").filter((r) => r.path === "/api/events").map((r) => JSON.parse(r.body).data.attributes).filter((a: { metric: { data: { attributes: { name: string } } } }) => a.metric.data.attributes.name === "Refunded Order").map((a: { value?: number }) => a.value).sort((a, b) => (a ?? 0) - (b ?? 0));
    assert.deepEqual(metaRefunds, [5, 7]);
    assert.deepEqual(ga4Refunds, [5, 7]);
    assert.deepEqual(klaviyoRefunds, [5, 7]);

    // 7. Pending-to-success follow-up for refund #9103 -> now accepted ONCE ($2.00)!
    const rSettled = await postEngine(
      "refunds/create",
      commerceRefund({
        refundId: 9103,
        orderId: 8010,
        transactions: [{ id: 5004, status: "success", amount: "2.00", currency: "USD", gateway: "stripe" }],
      }),
      "wh_ref_9103_settled",
    );
    assert.equal(rSettled.status, 202, rSettled.text);
    assert.equal(rSettled.json.status, "accepted");

    // 8. Legacy internal-format refund rows (`amountMinor` vs cumulative `refundedMinor` + `refundId`): $5 + $7 = $12 (NOT $17!).
    const leg1 = await postEngine("refunds/create", { id: 8011, currency: "USD", amountMinor: "500", refundedMinor: "500", refundId: "ref_a", stripeRefundId: "re_a", processed_at: clock.toISOString(), archway: { consent_scope: "marketing" } }, "wh_leg_1");
    const leg2 = await postEngine("refunds/create", { id: 8011, currency: "USD", amountMinor: "700", refundedMinor: "1200", refundId: "ref_b", stripeRefundId: "re_b", processed_at: clock.toISOString(), archway: { consent_scope: "marketing" } }, "wh_leg_2");
    assert.equal(leg1.status, 202);
    assert.equal(leg2.status, 202);
    const legRows = (await t.deps.db.select().from(events).where(eq(events.eventName, "refund"))).filter((e) => (e.payload as { properties?: { order_id?: string } }).properties?.order_id === "8011");
    const legSum = legRows.reduce((s, e) => s + Number((e.payload as { properties: { value_minor: number } }).properties.value_minor), 0);
    assert.equal(legSum, 1200, "must sum per-refund amountMinor (500 + 700 = 1200), never cumulative refundedMinor (1700)");

    // 9. Inspectable rejections surfaced via Order Trace (no silent HTTP 200 black holes!).
    const trace8010 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/orders/8010/trace`, { admin: true });
    assert.equal(trace8010.status, 200, trace8010.text);
    assert.ok(trace8010.json.engine_rejections.some((r: { code: string }) => r.code === "refund_pending_settlement"));
    assert.ok(trace8010.json.engine_rejections.some((r: { code: string }) => r.code === "refund_mixed_currencies"));
  });

  it("standalone browser-only shop (NO engine source): preserves browser purchase_observed delivery to Meta, GA4 & Klaviyo", async () => {
    vendors.reset();
    clock = new Date("2026-12-13T12:40:00Z");

    // Create a fresh workspace with ONLY a pixel source (NO engine source!).
    const wsRes = await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "browser-only", name: "Browser Only Shop" } });
    assert.equal(wsRes.status, 201);
    const srcRes = await t.call("POST", "/admin/v1/workspaces/browser-only/sources", { admin: true, body: { kind: "pixel", name: "pixel", default_consent_scope: "unknown" } });
    assert.equal(srcRes.status, 201);
    const standaloneKey = srcRes.json.write_key as string;
    for (const dest of [
      { type: "meta", name: "meta", config: { pixelId: "123456789012345" } },
      { type: "ga4", name: "ga4", config: { measurementId: "G-SOLO001" } },
      { type: "klaviyo", name: "klaviyo", config: {} },
    ]) {
      assert.equal((await t.call("POST", "/admin/v1/workspaces/browser-only/destinations", { admin: true, body: { ...dest, enabled: true } })).status, 201);
    }

    // Standalone Pixel without write key gets 401; with Connections source write key gets 202 and delivers $24!
    assert.equal((await t.call("POST", "/v1/batch", { body: pixelPurchaseObserved("9001", { eventId: "solo_9001", amountMinor: 2400 }) })).status, 401);
    const soloPayload = pixelPurchaseObserved("9001", { eventId: "solo_9001", amountMinor: 2400 });
    // Include buyer email on browser identify/event for Klaviyo match.
    (soloPayload.events[0] as Record<string, unknown>).traits = { email: "solo@example.com" };
    const ok = await t.call("POST", "/v1/batch", {
      headers: { "user-agent": "Mozilla/5.0 (Solo Pixel)" },
      body: { writeKey: standaloneKey, ...soloPayload },
    });
    assert.equal(ok.status, 202, ok.text);
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [24], ga4: [24], google_ads: [], google_ads_dm: [], klaviyo: [24] });
  });

  it("Copilot review hardening: trace allowlist, rejection ID/currency sanitization, strict refund kind, refund timestamp bound, prefix isolation, refund dedupe, backfill & concurrency", async () => {
    vendors.reset();
    clock = new Date("2026-12-13T13:00:00Z");

    // 1. Order trace allowlist: checkout_token, identity IDs, order_status_url token, arbitrary properties never leak.
    const secretToken = "tok_order_status_secret_xyz987";
    const secretNote = "private-customer-note-ada@example.com";
    const pxSafe = pixelPurchaseObserved("8020", { eventId: "px_obs_8020", amountMinor: 2400 });
    (pxSafe.events[0] as Record<string, unknown>).traits = { email: "trace.buyer@example.com", phone: "+14155550199" };
    ((pxSafe.events[0] as Record<string, unknown>).properties as Record<string, unknown>).custom_note = secretNote;
    ((pxSafe.events[0] as Record<string, unknown>).context as Record<string, unknown>).page_url = `https://paired.example.com/thank-you?secret=${secretToken}`;
    await t.call("POST", "/v1/batch", { key: pixelKey, body: pxSafe });
    await postEngine("orders/paid", { ...commercePaid(8020, { amountMinor: "2500" }), order_status_url: `https://paired.example.com/orders/8020?key=${secretToken}` }, "wh_8020_paid");
    const trace8020 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/orders/8020/trace`, { admin: true });
    assert.equal(trace8020.status, 200, trace8020.text);
    for (const forbidden of [secretToken, secretNote, "ck_8020", "cid_8020", "sess_8020", "trace.buyer@example.com", "+14155550199", "buyer.8020@example.com", "gclid_8020"]) {
      assert.ok(!trace8020.text.includes(forbidden), `trace must never expose "${forbidden}"`);
    }
    assert.deepEqual(trace8020.json.verified_purchase.payload.properties, { order_id: "8020", order_number: "9020", currency: "USD", value_minor: 2500, item_count: 1 });
    assert.ok(trace8020.json.verified_purchase.payload.identity_present.includes("instance_id"));

    // 2. Rejection sanitization: raw email in order_id and raw email/token in currency never persist or leak in rejection listings.
    const badId = await postEngine("orders/paid", { ...commercePaid(8021), id: "leak.order@example.com" }, "wh_bad_id");
    assert.equal(badId.status, 200);
    assert.equal(badId.json.status, "rejected");
    const badCur = await postEngine("refunds/create", commerceRefund({
      refundId: 9201,
      orderId: 8020,
      transactions: [
        { id: 6001, status: "success", amount: "5.00", currency: "USD", kind: "refund" },
        { id: 6002, status: "success", amount: "2.00", currency: "leak.cur@example.com", kind: "refund" },
      ],
    }), "wh_bad_cur");
    assert.equal(badCur.status, 200);
    assert.equal(badCur.json.status, "rejected");
    const rejList = await t.call("GET", `/admin/v1/workspaces/${w.slug}/engine-rejections?limit=50`, { admin: true });
    assert.equal(rejList.status, 200, rejList.text);
    assert.ok(!rejList.text.includes("leak.order@example.com"), "invalid email order_id must never persist in engine_rejections");
    assert.ok(!rejList.text.includes("leak.cur@example.com"), "invalid currency string must never persist in engine_rejections");

    // 3. Transactions without explicit `kind === "refund"` are NEVER counted as settled refunds.
    const noKindPayload = commerceRefund({
      refundId: 9202,
      orderId: 8020,
      transactions: [{ id: 6003, status: "success", amount: "5.00", currency: "USD" }],
    });
    delete (noKindPayload.transactions[0] as Record<string, unknown>).kind;
    const noKind = await postEngine("refunds/create", noKindPayload, "wh_no_kind");
    assert.equal(noKind.status, 200);
    assert.equal(noKind.json.status, "rejected");
    assert.equal(noKind.json.code, "refund_no_successful_transactions");

    // 4. Refund occurred_at BEFORE a later consented purchase MUST NOT inherit later purchase consent.
    vendors.reset();
    clock = new Date("2026-12-13T13:10:00Z");
    await postEngine("orders/paid", commercePaid(8022, {
      amountMinor: "2500",
      occurredAt: "2026-12-13T13:10:00Z",
      archway: { consent_scope: "marketing", client_id: "cid_8022", click_ids: { ga: "GA1.1.8022.1700000022", fbp: "fb.1.1733500000000.8022" } },
    }), "wh_8022_paid");
    const earlyRefund = await postEngine("refunds/create", commerceRefund({
      refundId: 9203,
      orderId: 8022,
      createdAt: "2026-12-13T13:05:00Z",
      transactions: [{ id: 6004, status: "success", amount: "5.00", currency: "USD", kind: "refund" }],
    }), "wh_8022_early_ref");
    assert.equal(earlyRefund.status, 202, earlyRefund.text);
    assert.equal(earlyRefund.json.consent_scope, "unknown", "refund earlier than purchase must not inherit later purchase consent");

    // 5. Literal prefix isolation + refund deduplication in traceOrder (8030 must not include 80301, browser+engine same refund_id counts once).
    clock = new Date("2026-12-13T13:15:00Z");
    await postEngine("orders/paid", commercePaid(8030, { amountMinor: "2500", archway: { consent_scope: "marketing", client_id: "cid_8030" } }), "wh_8030_paid");
    await postEngine("orders/paid", commercePaid(80301, { amountMinor: "2500", archway: { consent_scope: "marketing", client_id: "cid_80301" } }), "wh_80301_paid");
    await postEngine("refunds/create", commerceRefund({ refundId: 9301, orderId: 8030, transactions: [{ id: 6101, status: "success", amount: "5.00", currency: "USD", kind: "refund" }] }), "wh_8030_ref");
    await postEngine("refunds/create", commerceRefund({ refundId: 9302, orderId: 80301, transactions: [{ id: 6102, status: "success", amount: "9.00", currency: "USD", kind: "refund" }] }), "wh_80301_ref");
    // Browser also sends a duplicate trust=1 copy of refund_8030_9301.
    await t.call("POST", "/v1/batch", {
      key: pixelKey,
      body: {
        consent: { scope: "marketing" },
        events: [{
          event_id: "refund_8030_9301",
          event_name: "refund",
          occurred_at: clock.toISOString(),
          identity: { instance_id: "cid_8030" },
          properties: { order_id: "8030", refund_id: "9301", currency: "USD", value_minor: 500 },
        }],
      },
    });
    const trace8030 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/orders/8030/trace`, { admin: true });
    assert.equal(trace8030.status, 200, trace8030.text);
    assert.equal(trace8030.json.refunds.length, 1, "must exclude order 80301 refunds and deduplicate browser+engine refund_8030_9301");
    assert.equal(trace8030.json.refund_total_minor, 500, "refund_total_minor must count 500 once, not 1000 or 1400");
    assert.ok(trace8030.json.browser_observations.some((b: { event_id: string }) => b.event_id === "refund_8030_9301"));

    // 6. Real PostgreSQL concurrency: overlapping Engine + Browser arrivals NEVER strand consent as unknown, and overlapping Browser enrichments preserve BOTH _ga and fbp.
    await drain(t.deps);
    vendors.reset();
    clock = new Date("2026-12-13T13:20:00Z");
    const concurrentIds = [8040, 8041, 8042, 8043, 8044, 8045];
    await Promise.all(concurrentIds.flatMap((oid) => [
      postEngine("orders/paid", commercePaid(oid, { amountMinor: "2500" }), `wh_conc_${oid}`),
      t.call("POST", "/v1/batch", {
        key: pixelKey,
        headers: { "user-agent": "Mozilla/5.0 (Concurrent Pixel)", "x-forwarded-for": "203.0.113.60" },
        body: pixelPurchaseObserved(String(oid), { eventId: `px_conc_${oid}`, amountMinor: 2400 }),
      }),
    ]));
    await drain(t.deps);
    const concVals = vendorValues();
    assert.equal(concVals.meta.length, concurrentIds.length, "every concurrent paired order must reach Meta once (no stranded unknown consent)");
    assert.equal(concVals.ga4.length, concurrentIds.length, "every concurrent paired order must reach GA4 once");
    assert.ok(concVals.meta.every((v) => v === 25), "every concurrent Meta purchase must be authoritative $25");
    assert.ok(concVals.ga4.every((v) => v === 25), "every concurrent GA4 purchase must be authoritative $25");

    // Overlapping late browser enrichments: one carries _ga only, one carries fbp only -> BOTH survive!
    vendors.reset();
    clock = new Date("2026-12-13T13:25:00Z");
    await postEngine("orders/paid", commercePaid(8050, {
      amountMinor: "2500",
      archway: { consent_scope: "marketing", client_id: "cid_8050", ip: "203.0.113.61", user_agent: "Mozilla/5.0", landing_site: "https://paired.example.com/" },
    }), "wh_8050_paid");
    const gaOnly = pixelPurchaseObserved("8050", { eventId: "px_8050_ga", amountMinor: 2400, ga: "GA1.1.8050.1700000050" });
    ((gaOnly.events[0] as Record<string, unknown>).context as Record<string, unknown>).click_ids = { ga: "GA1.1.8050.1700000050" };
    const fbpOnly = pixelPurchaseObserved("8050", { eventId: "px_8050_fbp", amountMinor: 2400, ga: "" });
    ((fbpOnly.events[0] as Record<string, unknown>).context as Record<string, unknown>).click_ids = { fbp: "fb.1.1733500000000.8050", gclid: "gclid_8050" };
    await Promise.all([
      t.call("POST", "/v1/batch", { key: pixelKey, body: gaOnly }),
      t.call("POST", "/v1/batch", { key: pixelKey, body: fbpOnly }),
    ]);
    await drain(t.deps);
    const [srv8050] = await t.deps.db.select().from(events).where(eq(events.eventId, "purchase_8050"));
    const click8050 = ((srv8050!.payload as { context?: { click_ids?: Record<string, string> } }).context?.click_ids) ?? {};
    assert.equal(click8050.ga, "GA1.1.8050.1700000050", "concurrent browser enrichment must preserve _ga");
    assert.equal(click8050.fbp, "fb.1.1733500000000.8050", "concurrent browser enrichment must preserve fbp");
    assert.deepEqual(vendorValues().ga4, [25], "GA4 must still deliver after concurrent enrichment");

    // 7. Legacy pre-0008 migration backfill: pre-deploy browser event with marketing consent on unknown-default source is backfilled to consent_stated=true.
    clock = new Date("2026-12-13T13:30:00Z");
    await t.call("POST", "/v1/batch", { key: pixelKey, body: pixelPurchaseObserved("8060", { eventId: "px_legacy_8060", amountMinor: 2400 }) });
    // Simulate pre-0008 row state (consent_stated = false) and run the exact 0008 backfill statement.
    await t.deps.db.execute(sql`update events set consent_stated = false where event_id = 'px_legacy_8060'`);
    await t.deps.db.execute(sql`
      update events e
      set consent_stated = true
      from sources s
      where e.source_id = s.id
        and e.consent_stated = false
        and (
          e.consent_scope <> s.default_consent_scope
          or (e.payload -> 'consent' ->> 'policy_revision') is not null
          or (e.payload -> 'consent' ->> 'analytics_storage') is not null
          or (e.payload -> 'consent' ->> 'ad_storage') is not null
          or (e.payload -> 'consent' ->> 'ad_user_data') is not null
          or (e.payload -> 'consent' ->> 'ad_personalization') is not null
          or (e.payload -> 'consent' -> 'gpc') is not null
        )
    `);
    const srv8060 = await postEngine("orders/paid", commercePaid(8060, { amountMinor: "2500" }), "wh_8060_paid");
    assert.equal(srv8060.status, 202, srv8060.text);
    assert.equal(srv8060.json.consent_scope, "marketing", "backfilled pre-deploy browser purchase must authorize post-deploy orders/paid");
  });

  it("Copilot Round 2 hardening: trace lastError redaction, ClickIds rejection scrub, replay trust guard, partial-failed refund fail-closed, underscore order IDs, multi-candidate merge & late refund reconciliation", async () => {
    await drain(t.deps);
    vendors.reset();
    clock = new Date("2026-12-13T14:00:00Z");

    // 1. Producer-controlled skip error (GA4 checkout_step with email in step) is redacted in traceOrder deliveries.last_error.
    await t.call("POST", "/v1/batch", {
      key: pixelKey,
      body: {
        consent: { scope: "marketing" },
        events: [{
          event_id: "step_leak_8071",
          event_name: "checkout_step",
          occurred_at: clock.toISOString(),
          identity: { instance_id: "cid_8071" },
          context: { click_ids: { ga: "GA1.1.8071.1700000071" } },
          properties: { order_id: "8071", step: "leak.step@example.com" },
        }],
      },
    });
    const trace8071 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/orders/8071/trace`, { admin: true });
    assert.equal(trace8071.status, 200, trace8071.text);
    assert.ok(!trace8071.text.includes("leak.step@example.com"), "traceOrder deliveries.last_error must never leak producer step value");
    assert.ok(trace8071.json.deliveries.some((d: { destination_type: string; last_error: string }) => d.destination_type === "ga4" && d.last_error === "unsupported checkout step"));

    // 2. Strict ClickIds unrecognized_keys error must not store raw email key in engine_rejections.error.
    const badClickKey = await postEngine("orders/paid", commercePaid(8072, {
      archway: { consent_scope: "marketing", click_ids: { "leak.clickkey@example.com": "abc" } },
    }), "wh_8072_bad_click");
    assert.equal(badClickKey.status, 200);
    assert.equal(badClickKey.json.status, "rejected");
    const rej8072 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/engine-rejections?order_id=8072`, { admin: true });
    assert.equal(rej8072.status, 200, rej8072.text);
    assert.ok(!rej8072.text.includes("leak.clickkey@example.com"), "engine_rejections.error must not leak unrecognized ClickIds key");
    assert.ok(rej8072.json.some((r: { code: string; error: string }) => r.code === "invalid_event" && r.error.startsWith("invalid event payload")));

    // 3. Replay `force` must never downgrade a delivered trust=2 server purchase with a trust=1 browser copy of the same event_id.
    await drain(t.deps);
    vendors.reset();
    clock = new Date("2026-12-13T14:05:00Z");
    await postEngine("orders/paid", commercePaid(8073, {
      amountMinor: "2500",
      occurredAt: "2026-12-13T14:05:00Z",
      archway: { consent_scope: "marketing", client_id: "cid_8073", click_ids: { ga: "GA1.1.8073.1700000073", fbp: "fb.1.1733500000000.8073" }, ip: "203.0.113.73", user_agent: "Mozilla/5.0", landing_site: "https://paired.example.com/" },
    }), "wh_8073_paid");
    await drain(t.deps);
    assert.deepEqual(vendorValues().meta, [25]);
    // Late browser copy of same event_id arrives at 14:06:00 (different timestamp window).
    clock = new Date("2026-12-13T14:06:00Z");
    await t.call("POST", "/v1/batch", {
      key: pixelKey,
      body: pixelPurchaseObserved("8073", { eventId: "purchase_8073", amountMinor: 2400, occurredAt: "2026-12-13T14:06:00Z" }),
    });
    // Replay ONLY [14:05:30, 14:07:00] (contains trust=1 browser row, excludes trust=2 server row).
    const replayRes = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests.meta}/replay`, {
      admin: true,
      body: { from: "2026-12-13T14:05:30Z", to: "2026-12-13T14:07:00Z", mode: "all" },
    });
    assert.equal(replayRes.status, 200, replayRes.text);
    const metaRow8073 = (await t.deps.db.execute<{ status: string; trust: number }>(
      sql`select status, trust from deliveries where event_id = 'purchase_8073' and destination_id = ${w.dests.meta}::uuid`,
    )).rows[0];
    assert.equal(metaRow8073?.status, "delivered", "replay of browser row must never overwrite delivered trust=2 purchase");
    assert.equal(metaRow8073?.trust, 2);

    // 4. Split-tender refund with 1 success + 1 failure fails closed, allowing later settled retry with both legs success to record the full $7.
    clock = new Date("2026-12-13T14:10:00Z");
    const partialFail = await postEngine("refunds/create", commerceRefund({
      refundId: 9401,
      orderId: 8073,
      transactions: [
        { id: 7001, status: "success", amount: "4.00", currency: "USD", kind: "refund" },
        { id: 7002, status: "failure", amount: "3.00", currency: "USD", kind: "refund" },
      ],
    }), "wh_9401_partial_fail");
    assert.equal(partialFail.status, 200);
    assert.equal(partialFail.json.status, "rejected");
    assert.equal(partialFail.json.code, "refund_unsettled_transactions");
    const bothSettled = await postEngine("refunds/create", commerceRefund({
      refundId: 9401,
      orderId: 8073,
      transactions: [
        { id: 7001, status: "success", amount: "4.00", currency: "USD", kind: "refund" },
        { id: 7002, status: "success", amount: "3.00", currency: "USD", kind: "refund" },
      ],
    }), "wh_9401_both_settled");
    assert.equal(bothSettled.status, 202, bothSettled.text);
    assert.equal(bothSettled.json.status, "accepted");
    const trace8073 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/orders/8073/trace`, { admin: true });
    assert.equal(trace8073.json.refund_total_minor, 700, "full $7 refund recorded once both legs settle");

    // 5. Underscore order IDs (`ord_1` vs `ord_1_us`): zero cross-order bleed even for consent-gated (unknown) refunds!
    clock = new Date("2026-12-13T14:15:00Z");
    await postEngine("refunds/create", { id: "ord_1", currency: "USD", amountMinor: "500", refundId: "ref_a", processed_at: clock.toISOString() }, "wh_ord1_ref");
    await postEngine("refunds/create", { id: "ord_1_us", currency: "USD", amountMinor: "900", refundId: "9101", processed_at: clock.toISOString() }, "wh_ord1us_ref");
    const traceOrd1 = await t.call("GET", `/admin/v1/workspaces/${w.slug}/orders/ord_1/trace`, { admin: true });
    assert.equal(traceOrd1.status, 200, traceOrd1.text);
    assert.equal(traceOrd1.json.refunds.length, 1, "tracing ord_1 must exclude consent-gated refund_ord_1_us_9101");
    assert.equal(traceOrd1.json.refunds[0].event_id, "refund_ord_1_ref_a");
    assert.equal(traceOrd1.json.refund_total_minor, 500);

    // 6. Two timely browser observations BEFORE Commerce (_ga in one, fbp+gclid in the other) merge complementary attribution!
    await drain(t.deps);
    await t.deps.db.execute(sql`delete from rate_buckets`);
    vendors.reset();
    clock = new Date("2026-12-13T14:20:00Z");
    const preGa = pixelPurchaseObserved("8075", { eventId: "px_8075_pre_ga", amountMinor: 2400, ga: "GA1.1.8075.1700000075" });
    ((preGa.events[0] as Record<string, unknown>).context as Record<string, unknown>).click_ids = { ga: "GA1.1.8075.1700000075" };
    const preFbp = pixelPurchaseObserved("8075", { eventId: "px_8075_pre_fbp", amountMinor: 2400, ga: "" });
    ((preFbp.events[0] as Record<string, unknown>).context as Record<string, unknown>).click_ids = { fbp: "fb.1.1733500000000.8075", gclid: "gclid_8075" };
    await t.call("POST", "/v1/batch", { key: pixelKey, body: preGa });
    clock = new Date("2026-12-13T14:20:05Z");
    await t.call("POST", "/v1/batch", { key: pixelKey, body: preFbp });
    clock = new Date("2026-12-13T14:20:10Z");
    const srv8075 = await postEngine("orders/paid", commercePaid(8075, { amountMinor: "2500" }), "wh_8075_paid");
    assert.equal(srv8075.status, 202, srv8075.text);
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [25], ga4: [25], google_ads: [25], google_ads_dm: [25], klaviyo: [25] });

    // 7. Late browser enrichment reconciles previously stored same-order refund blocked on unknown consent!
    await drain(t.deps);
    await t.deps.db.execute(sql`delete from rate_buckets`);
    vendors.reset();
    clock = new Date("2026-12-13T14:25:00Z");
    const srv8076 = await postEngine("orders/paid", commercePaid(8076, { amountMinor: "2500" }), "wh_8076_paid");
    assert.equal(srv8076.json.consent_scope, "unknown");
    clock = new Date("2026-12-13T14:25:05Z");
    const ref8076 = await postEngine("refunds/create", commerceRefund({
      refundId: 9406,
      orderId: 8076,
      transactions: [{ id: 7006, status: "success", amount: "5.00", currency: "USD", kind: "refund" }],
    }), "wh_8076_ref");
    assert.equal(ref8076.json.consent_scope, "unknown");
    await drain(t.deps);
    assert.equal(vendors.seen.length, 0, "both purchase and refund stay blocked before timely browser consent arrives");

    // Timely browser observation arrives 10s later -> unlocks BOTH purchase ($25) AND same-order refund ($5)!
    clock = new Date("2026-12-13T14:25:15Z");
    const latePx8076 = pixelPurchaseObserved("8076", { eventId: "px_8076_late", amountMinor: 2400, ga: "GA1.1.8076.1700000076" });
    (latePx8076.events[0] as Record<string, unknown>).traits = { email: "buyer.8076@example.com" };
    await t.call("POST", "/v1/batch", { key: pixelKey, body: latePx8076 });
    await drain(t.deps);
    assert.deepEqual(vendorValues(), { meta: [25], ga4: [25], google_ads: [25], google_ads_dm: [25], klaviyo: [25] });
    const metaRef8076 = vendors.by("meta").flatMap((r) => (JSON.parse(r.body).data as Array<{ event_name: string; custom_data?: { value?: number } }>).filter((e) => e.event_name === "Refund").map((e) => e.custom_data?.value));
    const ga4Ref8076 = vendors.by("ga4").flatMap((r) => (JSON.parse(r.body).events as Array<{ name: string; params?: { value?: number } }>).filter((e) => e.name === "refund").map((e) => e.params?.value));
    const klRef8076 = vendors.by("klaviyo").filter((r) => r.path === "/api/events").map((r) => JSON.parse(r.body).data.attributes).filter((a: { metric: { data: { attributes: { name: string } } } }) => a.metric.data.attributes.name === "Refunded Order").map((a: { value?: number }) => a.value);
    assert.deepEqual(metaRef8076, [5], "late browser enrichment must reconcile previously blocked refund to Meta");
    assert.deepEqual(ga4Ref8076, [5], "late browser enrichment must reconcile previously blocked refund to GA4");
    assert.deepEqual(klRef8076, [5], "late browser enrichment must reconcile previously blocked refund to Klaviyo");
  });
});

// Reconciliation scorecard and Data Manager diagnostics on real PostgreSQL: a paired shop's $24 browser observation, its $25 verified order and two
// partial refunds ($5 and $7, one sent twice) reconcile to $13 net; a consent-blocked order counts without any personal value in the answer.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { after, before, describe, it } from "node:test";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { eq, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { mountReconciliationRoutes } from "../src/admin/reconciliation-routes.ts";
import { scoreSignals } from "../src/admin/reconciliation.ts";
import type { WorkspaceReconciliationScorecard } from "../src/admin/reconciliation.ts";
import { workspaces } from "../src/db/schema.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { drain } from "../src/worker.ts";
import { startFakeVendors } from "./fake-vendors.ts";
import { createTestApp, fixtureCredentials, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const CREDS = {
  CONNECTIONS_META_ACCESS_TOKEN: "EAAreconMetaToken1234567890",
  CONNECTIONS_GA4_API_SECRET: "reconGa4ApiSecret1234",
  CONNECTIONS_GOOGLE_ADS_CLIENT_ID: "recon-client-id.apps.googleusercontent.com",
  CONNECTIONS_GOOGLE_ADS_CLIENT_SECRET: "GOCSPX-reconClientSecret99",
  CONNECTIONS_GOOGLE_ADS_REFRESH_TOKEN: "1//reconRefreshToken777",
  CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_CLIENT_ID: "recon-dm-client-id.apps.googleusercontent.com",
  CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_CLIENT_SECRET: "GOCSPX-reconDataManagerSecret88",
  CONNECTIONS_GOOGLE_ADS_DATA_MANAGER_REFRESH_TOKEN: "1//reconDataManagerRefresh555",
  CONNECTIONS_KLAVIYO_PRIVATE_API_KEY: "pk_reconKlaviyoKey0123456789",
};
const DM_ACCESS_TOKEN = "ya29.recon-diagnostics-token";
const SHOP = "recon.example.com";

/** Personal values and click ids the fixtures carry. None may appear in any answer. */
const PII = [
  "buyer.8005@example.com", "buyer.8006@example.com", "+14155558005", "+14155558006", "Lovelace", "Austin", "78701",
  "203.0.113.50", "203.0.113.60", "GA1.1.8005.1700000001", "GA1.1.8006.1700000006", "gclid_8005", "fb.1.1733500000000.8005", "fb.1.1733500000000.Abc8005", "cid_8005", "cid_8006",
];
function assertNoPersonalData(text: string) {
  for (const value of [...PII, ...Object.values(CREDS), DM_ACCESS_TOKEN]) assert.ok(!text.includes(value), `answer leaks ${value}`);
  assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/, "an email address");
  assert.doesNotMatch(text, /\b\d{1,3}(\.\d{1,3}){3}\b/, "an IPv4 address");
  assert.doesNotMatch(text, /gclid_|wbraid_|gbraid_|fb\.1\.|GA1\./, "a raw click id");
}

/** Loopback Google: the token endpoint and requestStatus:retrieve, with the answer set per test. */
async function startDataManager() {
  const seen: { path: string; query: string; authorization: string }[] = [];
  let answer: { status: number; body: unknown } = { status: 200, body: {} };
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://x");
      seen.push({ path: url.pathname, query: url.search, authorization: String(req.headers.authorization ?? "") });
      const a = url.pathname === "/oauth2/v3/token" ? { status: 200, body: { access_token: DM_ACCESS_TOKEN, expires_in: 3599 } } : answer;
      res.writeHead(a.status, { "content-type": "application/json" });
      res.end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    if (u.hostname !== "www.googleapis.com" && u.hostname !== "datamanager.googleapis.com") throw new Error(`unexpected host ${u.hostname}`);
    return fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
  }) as typeof fetch;
  return {
    seen, fetch: fetchImpl,
    answer: (a: typeof answer) => { answer = a; },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("reconciliation scorecard and Data Manager diagnostics (PostgreSQL)", () => {
  let t: TestApp;
  let vendors: Awaited<ReturnType<typeof startFakeVendors>>;
  let dm: Awaited<ReturnType<typeof startDataManager>>;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let routes: Hono;
  let clock = new Date("2026-12-13T12:00:00Z");

  const postEngine = (topic: string, payload: unknown, webhookId: string) => {
    const raw = JSON.stringify(payload);
    return t.call("POST", "/v1/sources/engine", {
      raw,
      headers: { "x-shopify-topic": topic, "x-shopify-shop-domain": SHOP, "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret), "x-shopify-webhook-id": webhookId },
    });
  };
  const paid = (orderId: number, o: { currency: string; totalMinor: string; archway?: object }) => ({
    id: orderId, number: 1000 + orderId, email: `buyer.${orderId}@example.com`, currency: o.currency, totalMinor: o.totalMinor, total_price: (Number(o.totalMinor) / 100).toFixed(2),
    checkout_token: `ck_${orderId}`, processed_at: clock.toISOString(), created_at: clock.toISOString(),
    customer: { id: 9000 + orderId, first_name: "Ada", last_name: "Lovelace", phone: `+1415555${orderId}` },
    billing_address: { city: "Austin", province_code: "TX", zip: "78701", country_code: "US" },
    line_items: [{ product_id: 11, variant_id: 22, sku: "MUG-1", title: "Mug", quantity: 1, price: (Number(o.totalMinor) / 100).toFixed(2) }],
    ...(o.archway ? { archway: o.archway } : {}),
  });
  const refund = (refundId: number, orderId: number, amount: string) => ({
    id: refundId, order_id: orderId, created_at: clock.toISOString(), processed_at: clock.toISOString(), note: "partial refund", user_id: null, duties: [], return: null,
    refund_shipping_lines: [], restock: false, admin_graphql_api_id: `gid://shopify/Refund/${refundId}`, order_adjustments: [], refund_line_items: [],
    transactions: [{ id: refundId + 1, order_id: orderId, kind: "refund", gateway: "stripe", status: "success", amount, currency: "USD", created_at: clock.toISOString(), processed_at: clock.toISOString(), admin_graphql_api_id: `gid://shopify/OrderTransaction/${refundId + 1}` }],
  });
  const scorecard = async (query = "") => {
    const res = await routes.request(`/workspaces/${w.slug}/reconciliation${query}`);
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as WorkspaceReconciliationScorecard, headers: res.headers };
  };
  const diagnose = async (destinationId: string, body: unknown) => {
    const res = await routes.request(`/workspaces/${w.slug}/destinations/${destinationId}/diagnostics/data-manager`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text), headers: res.headers };
  };

  before(async () => {
    vendors = await startFakeVendors();
    dm = await startDataManager();
    t = await createTestApp({ adapters: ADAPTERS, fetch: vendors.fetch, credentials: fixtureCredentials(CREDS), now: () => clock });
    w = await seedWorkspace(t, {
      slug: "recon-shop", shop: SHOP, scope: "unknown",
      destinations: [
        { type: "meta", name: "meta", config: { pixelId: "123456789012345" } },
        { type: "ga4", name: "ga4", config: { measurementId: "G-RECON0001" } },
        { type: "google_ads", name: "google_ads", config: { customerId: "1234567890", conversionActions: { purchase: "987654321" } } },
        { type: "google_ads_data_manager", name: "google_ads_dm", config: { customerId: "1234567890", conversionActions: { purchase: "987654321" } } },
        { type: "klaviyo", name: "klaviyo", config: {} },
      ],
    });
    const pixel = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, { admin: true, body: { kind: "pixel", name: "storefront-pixel", default_consent_scope: "unknown" } });
    assert.equal(pixel.status, 201, pixel.text);

    // 1. The browser sees the order at $24 and the worker drains before Commerce confirms it: nothing may be sent.
    const px = await t.call("POST", "/v1/batch", {
      key: pixel.json.write_key as string,
      headers: { "user-agent": "Mozilla/5.0 (Storefront Pixel)", "x-forwarded-for": "203.0.113.50" },
      body: {
        protocol_version: "archway.event.v1", request_id: "req_px_8005", sent_at: clock.toISOString(),
        consent: { consent_scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted", source: "cmp" },
        events: [{
          protocol_version: "archway.event.v1", event_id: "px_obs_8005_uuid", type: "track", event_name: "purchase_observed", occurred_at: clock.toISOString(), source: "web",
          identity: { instance_id: "cid_8005", session_id: "sess_8005", user_id: null },
          context: { page_url: `https://${SHOP}/thank-you`, user_agent: "Mozilla/5.0 (Storefront Pixel)", click_ids: { ga: "GA1.1.8005.1700000001", gclid: "gclid_8005", fbp: "fb.1.1733500000000.8005", fbc: "fb.1.1733500000000.Abc8005" } },
          properties: { order_id: "8005", currency: "USD", value_minor: 2400, items: [{ item_id: "sku_1", quantity: 1, price_minor: 2400, name: "Mug" }] },
        }],
      },
    });
    assert.equal(px.status, 202, px.text);
    await drain(t.deps);

    // 2. Commerce confirms $25, then refunds $5 (sent twice) and $7.
    clock = new Date("2026-12-13T12:00:20Z");
    assert.equal((await postEngine("orders/paid", paid(8005, { currency: "USD", totalMinor: "2500" }), "wh_8005")).status, 202);
    await drain(t.deps);
    clock = new Date("2026-12-13T12:10:00Z");
    assert.equal((await postEngine("refunds/create", refund(9101, 8005, "5.00"), "wh_9101")).json.status, "accepted");
    assert.equal((await postEngine("refunds/create", refund(9101, 8005, "5.00"), "wh_9101_retry")).json.status, "duplicate");
    assert.equal((await postEngine("refunds/create", refund(9102, 8005, "7.00"), "wh_9102")).json.status, "accepted");
    await drain(t.deps);

    // 3. A EUR order whose shopper allowed analytics only: every marketing destination must refuse it.
    clock = new Date("2026-12-13T12:20:00Z");
    const eur = await postEngine("orders/paid", paid(8006, {
      currency: "EUR", totalMinor: "4000",
      archway: { consent_scope: "analytics", client_id: "cid_8006", click_ids: { ga: "GA1.1.8006.1700000006" }, ip: "203.0.113.60", user_agent: "Mozilla/5.0", landing_site: `https://${SHOP}/` },
    }), "wh_8006");
    assert.equal(eur.status, 202, eur.text);
    await drain(t.deps);

    routes = new Hono();
    const workspaceOf = async (ref: string) => (await t.deps.db.select().from(workspaces).where(or(eq(workspaces.slug, ref), sql`${workspaces.id}::text = ${ref}`)))[0];
    mountReconciliationRoutes(routes, { ...t.deps, fetch: dm.fetch }, workspaceOf);
  });

  after(async () => {
    await dm?.close();
    await vendors?.close();
    await t?.drop();
  });

  const byName = (card: WorkspaceReconciliationScorecard, name: string) => card.destinations.find((d) => d.name === name)!;
  const usd = (d: WorkspaceReconciliationScorecard["destinations"][number]) => d.money.find((m) => m.currency === "USD")!;

  it("paired shop: $24 browser + $25 verified - $5 - $7 reconciles to $13 net, with the held browser fires and their $24 each counted", async () => {
    const r = await scorecard("?days=30&currency=USD");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    assert.equal(r.json.paired_shop, true);
    assert.deepEqual(r.json.window, { days: 30, from: "2026-11-13T12:20:00.000Z", to: "2026-12-13T12:20:00.000Z", currency: "USD" });
    assert.deepEqual(r.json.ledgers, [{
      currency: "USD",
      verified_orders_count: 1, verified_gross_revenue_minor: 2500, verified_order_total_minor: 2500,
      verified_refunds_count: 2, verified_refunds_minor: 1200, verified_net_revenue_minor: 1300,
      browser_observed_orders_count: 1, browser_observed_value_minor: 2400, browser_vs_verified_drift_minor: -100,
      // Meta and GA4 would each have counted the $24 observation on top of the $25 order; Google Ads, Data Manager and Klaviyo had no mapping for it.
      duplicate_browser_purchases_prevented: 2, over_reported_revenue_prevented_minor: 4800,
      consent_blocked_orders_count: 0, consent_withdrawn_orders_count: 0,
    }]);
    assert.deepEqual(r.json.destinations.map((d) => [d.name, d.browser_purchases_held]), [["ga4", 1], ["google_ads", 0], ["google_ads_dm", 0], ["klaviyo", 0], ["meta", 1]]);
  });

  it("per destination: delivered money against verified net, exact variance, order match rate", async () => {
    const r = await scorecard("?currency=USD");
    for (const name of ["meta", "ga4", "klaviyo"]) {
      assert.deepEqual(usd(byName(r.json, name)), { currency: "USD", verified_net_minor: 1300, delivered_revenue_minor: 2500, delivered_refunds_minor: 1200, net_delivered_minor: 1300, variance_vs_verified_minor: 0 }, name);
    }
    // No conversion action for refunds: Google was told $25 and never the $12 back, so it holds $12 more than verified commerce.
    for (const name of ["google_ads", "google_ads_dm"]) {
      assert.deepEqual(usd(byName(r.json, name)), { currency: "USD", verified_net_minor: 1300, delivered_revenue_minor: 2500, delivered_refunds_minor: 0, net_delivered_minor: 2500, variance_vs_verified_minor: 1200 }, name);
    }
    const meta = byName(r.json, "meta");
    assert.deepEqual(
      [meta.eligible_verified_orders, meta.orders_delivered, meta.orders_pending, meta.orders_failed_or_dead, meta.orders_blocked_consent, meta.orders_skipped, meta.order_match_rate, meta.money_mode],
      [1, 1, 0, 0, 0, 0, 1, { purchase: "legacy", refund: "legacy" }],
    );
  });

  it("consent: the analytics-only EUR order counts as blocked at the four marketing destinations, and nothing personal is in the answer", async () => {
    const r = await scorecard();
    assert.deepEqual(r.json.ledgers.map((l) => l.currency), ["EUR", "USD"]);
    const eur = r.json.ledgers[0]!;
    assert.deepEqual([eur.verified_orders_count, eur.verified_net_revenue_minor, eur.consent_blocked_orders_count, eur.consent_withdrawn_orders_count], [1, 4000, 1, 0]);
    for (const name of ["meta", "google_ads", "google_ads_dm", "klaviyo"]) {
      const d = byName(r.json, name);
      assert.deepEqual([d.eligible_verified_orders, d.orders_delivered, d.orders_blocked_consent, d.order_match_rate], [2, 1, 1, 0.5], name);
      assert.equal(d.money.find((m) => m.currency === "EUR")!.variance_vs_verified_minor, -4000, name);
    }
    assert.deepEqual([byName(r.json, "ga4").orders_delivered, byName(r.json, "ga4").order_match_rate], [2, 1]);
    assertNoPersonalData(r.text);
  });

  it("signal quality: coverage of each match input, the 0-10 score and recommendations come from the deliveries' match_inputs", async () => {
    const r = await scorecard("?currency=USD");
    const meta = byName(r.json, "meta").signal;
    assert.equal(meta.purchases_with_inputs, 1);
    assert.deepEqual(meta.coverage, { em: 1, ph: 1, external_id: 1, fbc: 1, fbp: 1, gclid: 0, wbraid: 0, gbraid: 0, ga: 0, client_ip_address: 1, client_user_agent: 1 });
    assert.deepEqual([meta.profile, meta.score, meta.recommendations], ["meta", 10, []]);
    assert.deepEqual([byName(r.json, "google_ads_dm").signal.coverage.gclid, byName(r.json, "google_ads_dm").signal.score], [1, 10]);
    assert.deepEqual([byName(r.json, "ga4").signal.coverage.ga, byName(r.json, "ga4").signal.score], [1, 10]);
    const klaviyo = byName(r.json, "klaviyo").signal;
    assert.deepEqual([klaviyo.profile, klaviyo.score], ["default", 8], "em 4 + ph 2 + external_id 2; no click id, IP or user agent");
    assert.deepEqual(klaviyo.recommendations, ["ad click id missing on 100% of verified purchases — check @archwayai/pixel cart-attribute bridging of landing-page click ids"]);
  });

  it("signal quality score is the weighted coverage, with advice ordered by points lost", () => {
    const ga4 = scoreSignals("ga4", [{ inputs: ["ga", "user_id"], n: 78 }, { inputs: ["user_id"], n: 22 }]);
    assert.deepEqual([ga4.coverage.ga, ga4.coverage.external_id, ga4.score], [0.78, 1, 8.2]);
    assert.deepEqual(ga4.recommendations, ["_ga missing on 22% of verified purchases — check @archwayai/pixel cart-attribute bridging"]);
    const google = scoreSignals("google_ads_data_manager", [{ inputs: ["wbraid", "hashed_email"], n: 1 }, { inputs: ["hashed_email", "hashed_phone_number"], n: 3 }]);
    assert.deepEqual([google.coverage.wbraid, google.coverage.em, google.coverage.ph, google.score], [0.25, 1, 0.75, 5.8], "5 x 0.25 + 3 x 1 + 2 x 0.75 = 5.75");
    assert.deepEqual(google.recommendations.map((x) => x.split(" missing")[0]), ["Google click id (gclid, wbraid or gbraid)", "phone"]);
    assert.deepEqual([scoreSignals("meta", []).score, scoreSignals("meta", []).recommendations], [null, []]);
  });

  it("a refusal that hides an order's attribution counts the order as withdrawn", async () => {
    await t.deps.db.execute(sql`
      insert into attribution_refusals (workspace_id, kind, subject_hash, scope, source, covers_until)
      select workspace_id, 'closed', order_hash, 'analytics', 'reconciliation-test', 'infinity' from order_attribution where order_id = '8006'`);
    const r = await scorecard("?currency=EUR");
    assert.deepEqual([r.json.ledgers[0]!.consent_blocked_orders_count, r.json.ledgers[0]!.consent_withdrawn_orders_count], [1, 1]);
    assertNoPersonalData(r.text);
  });

  it("rejects a bad window or currency, and an unknown workspace", async () => {
    for (const q of ["?days=0", "?days=91", "?days=abc", "?currency=usd", "?other=1"]) assert.equal((await scorecard(q)).status, 400, q);
    assert.equal((await routes.request("/workspaces/nope/reconciliation")).status, 404);
  });

  it("Data Manager diagnostics: reads requestStatus for the request id the delivery logged, over loopback HTTP, and answers with counts only", async () => {
    const destId = w.dests.google_ads_dm!;
    const logged = await t.deps.db.execute<{ response_excerpt: string }>(sql`select response_excerpt from delivery_log where destination_id = ${destId}::uuid and outcome = 'delivered' order by id limit 1`);
    const requestId = JSON.parse(logged.rows[0]!.response_excerpt).requestId as string;
    assert.equal(requestId, "fake-request-id-0001");

    dm.answer({ status: 200, body: { requestStatusPerDestination: [{
      requestStatus: "PARTIAL_SUCCESS", eventsIngestionStatus: { recordCount: "5" },
      errorInfo: { errorCounts: [{ recordCount: "2", reason: "PROCESSING_ERROR_REASON_EXPIRED_CLICK" }, { recordCount: "1", reason: "PROCESSING_ERROR_REASON_CLICK_NOT_FOUND" }] },
    }] } });
    const r = await diagnose(destId, { request_id: requestId });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(r.json, {
      destination_id: destId,
      summary: {
        requestId, overallStatus: "PARTIAL", recordsReceived: 5, recordsMatched: 2, recordsFailed: 3, warnings: [],
        clickDiagnostics: { EXPIRED_CLICK: 2, CLICK_NOT_FOUND: 1, CONVERSION_BEFORE_CLICK: 0, INVALID_AD_IDENTIFIER: 0, OTHER: 0 },
      },
    });
    const call = dm.seen.find((s) => s.path === "/v1/requestStatus:retrieve")!;
    assert.deepEqual([call.query, call.authorization], [`?requestId=${requestId}`, `Bearer ${DM_ACCESS_TOKEN}`]);
    assertNoPersonalData(r.text);

    dm.answer({ status: 403, body: { error: { code: 403, status: "PERMISSION_DENIED", message: `token ${DM_ACCESS_TOKEN} refused` } } });
    const denied = await diagnose(destId, { request_id: requestId });
    assert.equal(denied.status, 502);
    assert.deepEqual(denied.json, { error: "data_manager_status_failed", class: "reauth", code: "PERMISSION_DENIED", http_status: 403, retry_after_ms: null });
    assertNoPersonalData(denied.text);
  });

  it("Data Manager diagnostics refuse other destinations, unknown ones and bad bodies before calling Google", async () => {
    const before = dm.seen.length;
    const meta = await diagnose(w.dests.meta!, { request_id: "r1" });
    assert.deepEqual([meta.status, meta.json.error], [400, "unsupported_destination"]);
    assert.equal((await diagnose("00000000-0000-4000-8000-000000000000", { request_id: "r1" })).status, 404);
    assert.equal((await diagnose("not-a-uuid", { request_id: "r1" })).status, 404);
    for (const body of [{}, { request_id: "a@b.com" }, { request_id: "r1", extra: 1 }]) assert.equal((await diagnose(w.dests.google_ads_dm!, body)).status, 400, JSON.stringify(body));
    assert.equal(dm.seen.length, before);
  });
});

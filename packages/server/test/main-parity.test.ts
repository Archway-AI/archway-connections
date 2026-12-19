// No cart attributes and no ad fields: the stored events, the deliveries, the sent requests and the responses are those of `main`.
// The fixture in fixtures/main-parity.json was recorded by running this same scenario on `main` (commit d3b7d81).
// To record it again, run this file on a checkout of main with PARITY_RECORD=<path>. The scenario holds the consent cases in which an event's own consent, a nested consent and a batch consent meet.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { after, before, it } from "node:test";
import { sql } from "drizzle-orm";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { createHmac } from "node:crypto";
import { MAX_BODY_BYTES } from "../src/app.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";

const CLOCK = new Date("2026-12-06T12:00:00Z");
let t: Awaited<ReturnType<typeof createTestApp>>;
let w: Awaited<ReturnType<typeof seedWorkspace>>;
let marketingDefault: Awaited<ReturnType<typeof seedWorkspace>>;
let deniedDefault: Awaited<ReturnType<typeof seedWorkspace>>;
before(async () => {
  t = await createTestApp({
    adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing"), fake_analytics: fakeAdapter("fake_analytics", "analytics") }, now: () => CLOCK,
    credentials: new EnvCredentialSource({ CONNECTIONS_SHOP_FAKE_MARKETING_TOKEN: "tok_m", CONNECTIONS_SHOP_FAKE_ANALYTICS_TOKEN: "tok_a" }),
  });
  const destinations = [{ type: "fake_marketing", name: "ads", credentialRef: "shop" }, { type: "fake_analytics", name: "ga", credentialRef: "shop" }];
  w = await seedWorkspace(t, { scope: "unknown", destinations });
  marketingDefault = await seedWorkspace(t, { slug: "shop-marketing", scope: "marketing", destinations });
  deniedDefault = await seedWorkspace(t, { slug: "shop-denied", scope: "denied", destinations });
});
after(async () => { await t.drop(); });

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const clean = (value: unknown): unknown => JSON.parse(JSON.stringify(value).replace(UUID, "<uuid>"));

const sortedItems = (body: unknown): unknown => {
  const parsed = typeof body === "string" ? JSON.parse(body) : body;
  return parsed && Array.isArray(parsed.items) ? { ...parsed, items: [...parsed.items].sort((x: { id: string }, y: { id: string }) => x.id.localeCompare(y.id)) } : parsed;
};

/**
 * Bodies that a sender can post and that no honest sender does: a stale order whose line item makes the mapper throw, a body that is not an object, a body that is not JSON, a batch whose envelope fails,
 * a source that is out of allowance, and bodies over the size cap, on each route family. Every answer is the one that main gives, and so is what stays stored.
 */
async function hostile(call: (method: string, path: string, init: Parameters<typeof t.call>[2]) => Promise<unknown>, engine: (topic: string, payload: unknown) => Promise<void>, key: string) {
  const big = "x".repeat(MAX_BODY_BYTES + 1024);
  const throwing = { product_id: "p1", quantity: { toString: null } };
  const order = (id: string, extra: Record<string, unknown>) => ({ id, currency: "USD", totalMinor: "4250", ...extra });
  // The text of a body nested `levels` deep. It is built as text: a value that deep cannot be written with JSON.stringify.
  const deepText = (levels: number): string => `${'{"a":'.repeat(levels)}{"leaf":1}${"}".repeat(levels)}`;
  // The engine route.
  await engine("orders/paid", order("par_h_stale", { processed_at: "2026-10-01T00:00:00Z", line_items: [throwing] }));
  await engine("orders/paid", order("par_h_fresh", { processed_at: "2026-12-06T11:00:00Z", line_items: [throwing] }));
  await engine("orders/paid", [1, 2, 3]);
  await engine("orders/paid", { id: "par_h_nested", processed_at: "2026-12-06T11:00:00Z", customer: { email: ["a", { email: "par.h@example.test" }], id: { id: 1 } }, line_items: "none" });
  await engine("products/update", { id: "par_h_topic" });
  await engine("refunds/create", { order_id: "par_h_ref", refundId: "re_h", amountMinor: "1", currency: "USD", processed_at: "2026-10-01T00:00:00Z", transactions: [{ toString: null }] });
  const raw = "{not json";
  await call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret) } });
  const bigRaw = JSON.stringify({ id: "par_h_big", pad: big });
  await call("POST", "/v1/sources/engine", { raw: bigRaw, headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(bigRaw, w.engineSecret) } });
  // A body nested 10,000 deep on the engine route: the answer and what stays stored are those of main.
  const deepRaw = `{"id":"par_h_deep","currency":"USD","totalMinor":"4250","processed_at":"2026-12-06T11:00:00Z","extra":${deepText(10_000)}}`;
  await call("POST", "/v1/sources/engine", { raw: deepRaw, headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(deepRaw, w.engineSecret) } });
  // A consent that a sender nests in a Pixel's context, or states for the event, or states for a batch, with a value inside it nested 9,000 deep: the answer is main's, whatever it is.
  const deepArray = (levels: number): string => `${"[".repeat(levels)}0${"]".repeat(levels)}`;
  const nestedDeep = deepArray(9_000);
  await call("POST", "/v1/track", { key, raw: `{"event_id":"par_h_nest_deep","event_name":"page_view","context":{"archway":{"consent":{"scope":"unknown","source":${nestedDeep}}}}}` });
  await call("POST", "/v1/track", { key, raw: `{"event_id":"par_h_own_deep","event_name":"page_view","consent":{"scope":"unknown","source":${nestedDeep}}}` });
  await call("POST", "/v1/b", { key, raw: `{"events":[{"event_id":"par_h_batch_deep","event_name":"page_view"}],"consent":{"scope":"unknown","source":${nestedDeep}}}` });
  // The collection routes.
  await call("POST", "/v1/track", { key, raw: "{not json" });
  await call("POST", "/v1/track", { key, raw: "null" });
  await call("POST", "/v1/track", { key, raw: "[1,2]" });
  await call("POST", "/v1/track", { key, body: { event: [1], integrations: { toString: null } } });
  await call("POST", "/v1/track", { key, body: { event_id: "par_h_track1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: { toString: null } }, consent: { scope: "marketing", toString: null } } });
  await call("POST", "/v1/track", { key, body: { event_id: "par_h_track2", event_name: "purchase", occurred_at: "not a time", consent: { scope: "denied" }, properties: { order_id: "par_h_o", value_minor: "x" } } });
  await call("POST", "/v1/b", { key, body: {} });
  await call("POST", "/v1/b", { key, body: { events: [] } });
  await call("POST", "/v1/b", { key, body: { events: [null, 1, "x", [], { event_id: "par_h_batch1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "cid_h" }, consent: { scope: "denied" }, properties: { order_id: "par_h_o2" } }], consent: { scope: "bogus" } } });
  await call("POST", "/v1/b", { key, body: { events: [{ event_id: "par_h_batch2", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "cid_h" } }], integrations: { toString: null } } });
  await call("POST", "/v1/b", { key, body: { events: Array.from({ length: 101 }, (_, i) => ({ event_id: `par_h_many_${i}`, event_name: "page_view", identity: { instance_id: "cid_h" } })) } });
  await call("POST", "/v1/consent", { key, raw: "[]" });
  await call("POST", "/v1/p", { key, raw: "null" });
  await call("POST", "/v1/track", { key, raw: JSON.stringify({ event_id: "par_h_big", pad: big }) });
  await call("POST", "/v1/b", { key, raw: JSON.stringify({ events: [{ event_id: "par_h_bigb", pad: big }] }) });
  // A source that is out of allowance: the answer is 429 before any body is looked at.
  const limited = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, { admin: true, body: { kind: "http", name: "parity one a minute", rate_limit_per_minute: 1 } });
  const limitedKey = limited.json.write_key as string;
  await call("POST", "/v1/track", { key: limitedKey, body: { event_id: "par_h_lim1", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "cid_h" } } });
  await call("POST", "/v1/track", { key: limitedKey, raw: "{not json" });
  await call("POST", "/v1/b", { key: limitedKey, body: { events: [{ event_id: "par_h_lim2", event_name: "page_view", consent: { scope: "denied" }, properties: { order_id: "par_h_o3" } }], consent: { scope: "bogus" } } });
  // A signed webhook.
  const secret = "whsec_parity_secret_for_the_test";
  const made = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, { admin: true, body: { kind: "shopify", name: "parity webhook", hmac_secret: secret, default_consent_scope: "marketing" } });
  const hook = (body: string) => call("POST", `/v1/sources/webhooks/shopify/${made.json.id as string}`, { raw: body, headers: { "x-shopify-hmac-sha256": createHmac("sha256", secret).update(body).digest("base64"), "x-shopify-topic": "orders/paid", "x-shopify-webhook-id": "wh_parity" } });
  await hook(JSON.stringify({ id: "par_h_hook", updated_at: "2026-12-06T11:59:00Z", total_price: "42.50", currency: "USD", line_items: [throwing] }));
  await hook(JSON.stringify([1]));
  await hook(JSON.stringify({ id: "par_h_hook2", updated_at: "2026-12-06T11:59:00Z", total_price: "42.50", currency: "USD", customer: { id: { x: 1 }, email: 5 } }));
  await hook(JSON.stringify({ id: "par_h_hook_big", pad: big }));
  await hook(`{"id":"par_h_hook_deep","updated_at":"2026-12-06T11:59:00Z","total_price":"42.50","currency":"USD","extra":${deepText(10_000)}}`);
}

async function scenario() {
  const responses: unknown[] = [];
  const call = async (method: string, path: string, init: Parameters<typeof t.call>[2]) => { const r = await t.call(method, path, init); responses.push({ method, path, status: r.status, json: r.json }); return r; };
  const key = w.writeKey;
  const at = "2026-12-06T10:00:00Z";
  const order = (id: string, extra: Record<string, unknown> = {}) => ({ id, currency: "USD", totalMinor: "4250", processed_at: "2026-12-06T11:00:00Z", ...extra });
  const engine = async (topic: string, payload: unknown) => {
    const raw = JSON.stringify(payload);
    await call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": topic, "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret), "x-shopify-webhook-id": `wh_${topic}_${responses.length}` } });
  };
  await call("POST", "/v1/track", { key, body: evt({ event_id: "par_page_0001", occurred_at: at }) });
  await call("POST", "/v1/track", { key, body: evt({ event_id: "par_page_0001", occurred_at: at }) });
  await call("POST", "/v1/b", { key, body: { events: [
    evt({ event_id: "par_buy_00001", event_name: "purchase", occurred_at: at, consent: { scope: "marketing" }, properties: { order_id: "p1", checkout_id: "co_p1", currency: "USD", value_minor: 4250 }, traits: { email: "par.one@example.test" } }),
    evt({ event_id: "par_buy_00002", event_name: "purchase", occurred_at: at, consent: { scope: "analytics" }, properties: { order_id: "p2", currency: "USD", value_minor: 100 } }),
    evt({ event_id: "par_buy_00003", event_name: "purchase", occurred_at: at, consent: { scope: "denied" }, properties: { order_id: "p3", currency: "USD", value_minor: 100 } }),
    evt({ event_id: "par_ident_001", event_name: "identify", type: "identify", occurred_at: at, consent: { scope: "marketing" }, traits: { email: "par.two@example.test" } }),
  ] } });
  await call("POST", "/v1/b", { key, body: { events: [evt({ event_id: "par_batch_001", occurred_at: at, consent: { scope: "analytics" } })], consent: { scope: "analytics" } } });
  await call("POST", "/v1/b", { key, body: { events: [evt({ event_id: "par_gpc_00001", occurred_at: at, consent: { scope: "marketing", gpc: true } })] } });
  await call("POST", "/v1/consent", { key, body: { event_id: "par_cons_0001", occurred_at: "2026-12-06T10:30:00Z", identity: { instance_id: "cid_1" }, consent: { scope: "denied" } } });
  await call("POST", "/v1/track", { key, body: evt({ event_id: "par_after_001", occurred_at: "2026-12-06T10:45:00Z", consent: { scope: "marketing" } }) });
  await call("POST", "/v1/track", { key, body: { bad: "body" } });
  // Consent that an event states itself, that a Pixel nests in its context, and that a batch decides, in the cases where they disagree.
  await call("POST", "/v1/b", { key, body: { events: [evt({ event_id: "par_own_mkt_01", occurred_at: at, consent: { scope: "marketing" }, context: { click_ids: { gclid: "g_par_own" } } })], consent: { scope: "denied" } } });
  await call("POST", "/v1/track", { key: marketingDefault.writeKey, body: evt({ event_id: "par_nest_den_1", occurred_at: at, context: { archway: { consent: { scope: "denied" }, ad: { ad_id: "ad_par" } } } }) });
  await call("POST", "/v1/track", { key: deniedDefault.writeKey, body: evt({ event_id: "par_nest_mkt_1", event_name: "identify", type: "identify", occurred_at: at, traits: { email: "par.five@example.test" }, context: { archway: { consent: { scope: "marketing" } } } }) });
  await call("POST", "/v1/track", { key, body: evt({ event_id: "par_camp_den_1", occurred_at: at, consent: { scope: "denied" }, context: { campaign: {} } }) });
  await call("POST", "/v1/track", { key, body: evt({ event_id: "par_props_den_1", occurred_at: at, consent: { scope: "denied" }, properties: { visitor_id: "v_par_own", touches: [{ source: "own" }], touches_truncated: false } }) });
  await call("POST", "/v1/b", { key, body: { events: [evt({ event_id: "par_nest_gpc_1", occurred_at: at, context: { archway: { consent: { scope: "unknown", gpc: true }, click_ids: { gclid: "g_par_gpc" } } } })], consent: { scope: "marketing" } } });
  await call("POST", "/v1/b", { key, body: { events: [evt({ event_id: "par_nest_gpc_2", occurred_at: at, context: { archway: { consent: { scope: "marketing", gpc: true }, click_ids: { gclid: "g_par_gpc2" } } } })], consent: { scope: "marketing" } } });
  // A consent that vetoes one purpose and decides no scope, nested in a Pixel's context or decided for a batch: the stored event is as on main.
  const veto = { scope: "unknown", analytics_storage: "unknown", ad_storage: "denied" };
  await call("POST", "/v1/track", { key: marketingDefault.writeKey, body: evt({ event_id: "par_nest_veto_1", occurred_at: at, traits: { email: "par.six@example.test" }, context: { archway: { consent: veto, click_ids: { gclid: "g_par_veto" } } } }) });
  await call("POST", "/v1/b", { key: marketingDefault.writeKey, body: { events: [evt({ event_id: "par_batch_veto1", occurred_at: at, consent: { scope: "marketing" }, traits: { email: "par.seven@example.test" } })], consent: veto } });
  await call("POST", "/v1/page", { key: marketingDefault.writeKey, body: { event_id: "par_page_veto_1", occurred_at: at, identity: { instance_id: "cid_veto" }, context: { archway: { consent: { scope: "unknown", sale_of_data: "denied" } } } } });
  await engine("orders/paid", order("par_o1", { email: "par.three@example.test", archway: { client_id: "cid_par", consent_scope: "marketing" } }));
  await engine("orders/paid", order("par_o1", { email: "par.three@example.test", archway: { client_id: "cid_par", consent_scope: "marketing" } }));
  await engine("orders/paid", order("par_o2"));
  await engine("orders/paid", order("par_o3", { archway: { client_id: "cid_par", consent_scope: "denied" } }));
  await engine("refunds/create", { order_id: "par_o2", refundId: "re_par_1", currency: "USD", refundedMinor: "500", processed_at: "2026-12-06T11:30:00Z" });
  await engine("customers/create", { id: "cu_par_1", email: "par.four@example.test" });
  await engine("orders/paid", order("par_o4", { processed_at: "2026-11-01T00:00:00Z" }));
  await hostile(call, engine, key);
  await runWorkerOnce(t.deps);
  const q = async (text: ReturnType<typeof sql>) => (await t.deps.db.execute(text)).rows;
  return clean({
    responses,
    events: await q(sql`select event_id, event_name, type, consent_scope, consent_stated, trust, person_keys, payload, occurred_at, received_at from events order by event_id`),
    deliveries: await q(sql`select d.event_id, x.name, d.status, d.attempts, d.last_error, d.last_error_class, d.trust, d.match_inputs, d.ordering_key from deliveries d join destinations x on x.id = d.destination_id order by d.event_id, x.name, d.status, d.last_error`),
    // The worker takes events with equal receipt time in any order, on main too: compare the items of a request as a set.
    sent: t.vendor.requests.map((r) => ({ url: r.url, body: sortedItems(r.body) })).sort((x, y) => x.url.localeCompare(y.url) || JSON.stringify(x.body).localeCompare(JSON.stringify(y.body))),
    log: await q(sql`select l.event_id, l.outcome, l.error from delivery_log l order by l.event_id, l.outcome, l.error`),
    withdrawals: await q(sql`select person_key, scope, effective_at from consent_withdrawals order by person_key, scope, effective_at`),
  });
}

it("stores, delivers and answers exactly as main does, with no cart attributes and no ad fields", async () => {
  const got = await scenario();
  if (process.env.PARITY_RECORD) { writeFileSync(process.env.PARITY_RECORD, `{\n${Object.entries(got as Record<string, unknown[]>).map(([k, rows]) => ` ${JSON.stringify(k)}: [\n${rows.map((r) => `  ${JSON.stringify(r)}`).join(",\n")}\n ]`).join(",\n")}\n}\n`); return; }
  const recorded = JSON.parse(readFileSync(new URL("./fixtures/main-parity.json", import.meta.url), "utf8"));
  assert.deepEqual(got, recorded);
});

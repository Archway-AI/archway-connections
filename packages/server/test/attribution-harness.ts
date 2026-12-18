// Shared setup for the order attribution tests. Everything goes through the public ingest routes, erasePerson, pruneOnce and the attribution app's read route.
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { createHmac } from "node:crypto";
import { signShopifyBody } from "../src/sources/engine.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

export type Workspace = Awaited<ReturnType<typeof seedWorkspace>>;
export const CLOCK = new Date("2026-12-06T12:00:00Z");
/** The clock of the test app. A test moves it with setClock; reset puts it back. */
let current = CLOCK;
export const setClock = (at: Date | string): void => { current = new Date(at); };
export const PROCESSED_AT = "2026-12-06T11:00:00Z";
export const CID = "cid_attr_1";
export const MARKETING = { scope: "marketing" };
export const ANALYTICS = { scope: "analytics" };
export const DENIED = { scope: "denied" };

export const touches = { v: 1, truncated: false, items: [{ ts: "2026-12-06T09:00:00Z", us: "example", um: "paid", uc: "spring", aid: "ad_123", lp: "/p", ref: "https://ads.example.test/x?y=1", dir: 0 }] };
export const TOUCH_ROW = { at: "2026-12-06T09:00:00.000Z", direct: false, utm_source: "example", utm_medium: "paid", utm_campaign: "spring", ad_id: "ad_123", landing_path: "/p", referrer_origin: "https://ads.example.test" };

export const attrs = (consent: string, o: { cid?: string; touches?: unknown; clicks?: unknown } = {}) => [
  { name: "__archway_consent", value: consent },
  { name: "__archway_cid", value: o.cid ?? CID },
  { name: "__archway_touches", value: JSON.stringify(o.touches ?? touches) },
  { name: "__archway_click_ids", value: JSON.stringify(o.clicks ?? { gclid: "g1" }) },
];

export type ReadRow = { order_id: string; visitor_id: string | null; consent_scope: string; touches: unknown[]; click_ids: Record<string, string>; ordered_at: string; received_at: string };

export async function startAttribution() {
  const t = await createTestApp({
    adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing"), fake_analytics: fakeAdapter("fake_analytics", "analytics") }, now: () => current,
    credentials: new EnvCredentialSource({ CONNECTIONS_SHOP_FAKE_MARKETING_TOKEN: "tok_m", CONNECTIONS_SHOP_FAKE_ANALYTICS_TOKEN: "tok_a" }),
    // Two event names that the guard drops before storage, for the tests of what a dropped event still states.
    ingressGuard: { dropBotUserAgents: false, dropEventNames: new Set(["probe_dropped"]), sampleRates: { probe_sampled: 0 } },
  });
  const w = await seedWorkspace(t, { scope: "unknown", destinations: [{ type: "fake_marketing", name: "ads", credentialRef: "shop" }, { type: "fake_analytics", name: "ga", credentialRef: "shop" }] });
  const other = await seedWorkspace(t, { slug: "other", scope: "unknown" });
  const mk = await seedWorkspace(t, { slug: "mk", scope: "marketing" });
  return { t, w, other, mk };
}

/** Clears everything a test can leave behind. Tables that the build under test does not have are skipped. */
export async function reset(t: TestApp): Promise<void> {
  current = CLOCK;
  await t.deps.db.execute(sql`drop trigger if exists fail_attribution on order_attribution`);
  await t.deps.db.execute(sql`drop trigger if exists fail_attribution on attribution_refusals`);
  await t.deps.db.execute(sql`drop trigger if exists fail_attribution on attribution_links`);
  await t.deps.db.execute(sql`truncate order_attribution, attribution_refusals, attribution_links, delivery_log, deliveries, events, consent_withdrawals, privacy_erasure_tombstones, privacy_erasure_pending_sinks, tracking_plans, tracking_plan_windows restart identity cascade`);
  await t.deps.db.execute(sql`delete from rate_buckets`);
  await t.deps.db.execute(sql`delete from source_rate_windows`);
  await t.deps.db.execute(sql`delete from destination_runtime`);
  t.vendor.requests.length = 0; t.vendor.received.clear(); t.vendor.respond = () => ({ status: 200 });
  t.deps.log = undefined;
}

export function api(t: TestApp, home: Workspace) {
  /** `payload` is sent as it is when it is a string (a body with a number that a JavaScript object could not hold), else as JSON. */
  const post = (topic: string, payload: unknown, ws: Workspace = home) => {
    const raw = typeof payload === "string" ? payload : JSON.stringify(payload);
    return t.call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": topic, "x-shopify-shop-domain": `${ws.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, ws.engineSecret), "x-shopify-webhook-id": `wh_${Math.random().toString(36).slice(2)}` } });
  };
  const order = (id: string, note_attributes?: unknown, extra: Record<string, unknown> = {}) =>
    ({ id, currency: "USD", totalMinor: "4250", processed_at: PROCESSED_AT, ...(note_attributes ? { note_attributes } : {}), ...extra });
  /** Posts a paid order and expects the engine to accept it. */
  const postOrder = async (id: string, note_attributes?: unknown, extra: Record<string, unknown> = {}, ws: Workspace = home) => {
    const r = await post("orders/paid", order(id, note_attributes, extra), ws);
    assert.equal(r.status, 202, r.text);
    return r;
  };
  const track = async (over: Record<string, unknown>, ws: Workspace = home) => {
    const r = await t.call("POST", "/v1/track", { key: ws.writeKey, body: evt(over) });
    assert.equal(r.status, 202, r.text);
    return r;
  };
  const batch = async (events: Record<string, unknown>[], ws: Workspace = home) => {
    const r = await t.call("POST", "/v1/b", { key: ws.writeKey, body: { batch: events.map((e) => evt(e)) } });
    assert.equal(r.status, 202, r.text);
    return r;
  };
  const browserPurchase = (id: string, consent: unknown, over: Record<string, unknown> = {}) =>
    ({ event_id: `purchase_${id}`, event_name: "purchase", occurred_at: "2026-12-06T10:59:30Z", identity: { instance_id: CID }, consent, properties: { order_id: id, currency: "USD", value_minor: 4250 }, ...over });
  const consentEvent = (scope: string, at: string, cid = CID) => ({ event_name: "consent_updated", occurred_at: at, identity: { instance_id: cid }, consent: { scope } });
  /** What the attribution app reads. */
  const read = async (ws: Workspace = home): Promise<ReadRow[]> => {
    const r = await t.call("GET", `/admin/v1/workspaces/${ws.slug}/order-attribution?limit=500`, { admin: true });
    assert.equal(r.status, 200, r.text);
    return r.json.rows as ReadRow[];
  };
  const shape = async (ws: Workspace = home) => (await read(ws)).map((r) => [r.order_id, r.consent_scope, r.click_ids]);
  return { post, order, postOrder, track, batch, browserPurchase, consentEvent, read, shape };
}

const WEBHOOK_SECRET = "whsec_attribution_secret_for_the_tests";
const webhookSources = new WeakMap<TestApp, Map<string, string>>();
/**
 * A signed webhook source of one provider for the workspace (a workspace has one source of each kind), made once for each app, and a function that posts a body to it under a topic.
 * The clock of the harness decides what is fresh: a body of the shop provider must carry `updated_at` within five minutes of it.
 */
export async function webhook(t: TestApp, ws: Workspace, provider: "shopify" | "stripe" = "shopify") {
  const mine = webhookSources.get(t) ?? new Map<string, string>();
  webhookSources.set(t, mine);
  const key = `${ws.slug}:${provider}`;
  if (!mine.has(key)) {
    const created = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, { admin: true, body: { kind: provider, name: `attribution ${provider}`, hmac_secret: WEBHOOK_SECRET, default_consent_scope: "marketing" } });
    assert.equal(created.status, 201, created.text);
    mine.set(key, created.json.id as string);
  }
  const id = mine.get(key)!;
  return (topic: string, body: Record<string, unknown> | string) => {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    const headers: Record<string, string> = provider === "shopify"
      ? { "x-shopify-hmac-sha256": createHmac("sha256", WEBHOOK_SECRET).update(raw).digest("base64"), "x-shopify-topic": topic, "x-shopify-webhook-id": `wh_${Math.random().toString(36).slice(2)}` }
      : { "stripe-signature": `t=${Math.floor(current.getTime() / 1000)},v1=${createHmac("sha256", WEBHOOK_SECRET).update(`${Math.floor(current.getTime() / 1000)}.`).update(raw).digest("hex")}` };
    return t.call("POST", `/v1/sources/webhooks/${provider}/${id}`, { raw, headers });
  };
}
/** The time of a fresh body of the shop provider. */
export const FRESH_AT = "2026-12-06T11:59:00Z";

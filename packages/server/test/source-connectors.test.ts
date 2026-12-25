// Source connector routes on Hono directly, with an in-memory store: no PostgreSQL. The store deduplicates on event_id as ingest does.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { DECLARATIVE_SOURCE_CONNECTORS, mapConnectorWebhook } from "@archwayai/connections-sdk";
import type { ConnectorMappedEvent } from "@archwayai/connections-sdk";
import { STUDIO_CONNECTOR_SAMPLES } from "@archwayai/connections-studio";
import { EventEnvelope } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { getTableColumns } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { PgDialect } from "drizzle-orm/pg-core";
import { Hono } from "hono";
import { consentStatementsOf, needsOrderedChannelProjection, projectChannelEffects } from "../src/cdp/channel-projection.ts";
import * as schema from "../src/db/schema.ts";
import type { Deps } from "../src/deps.ts";
import type { SourceRow } from "../src/ingest.ts";
import { seal } from "../src/secrets.ts";
import { mountSourceConnectorRoutes } from "../src/sources/connector-routes.ts";
import { canonicalConnectorEvent, connectorAad, planConnectorReplay, reconcileStripeAfterIngest } from "../src/sources/connector-runtime.ts";
import type { CanonicalConnectorEvent, ConnectorIngestStatus, ConnectorStore } from "../src/sources/connector-runtime.ts";
import { webhookAad } from "../src/sources/providers.ts";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const NOW_SEC = NOW.getTime() / 1000;
const SECRET_KEY = randomBytes(32).toString("base64");
const SIGNING = "whsec_route_test_signing_secret_42";
const ADMIN = "admin-key-route-test-0123456789";
const WS = "11111111-1111-4111-8111-111111111111";
const OTHER_WS = "22222222-2222-4222-8222-222222222222";
const EMAIL = "grace.hopper@example.com";
const PHONE = "+14155550199";
/** Providers whose sample payloads live in the Studio package. The commerce and lead connectors are covered by source-connectors-commerce-lead.test.ts. */
const providers = ["stripe", "hubspot", "recharge", "klaviyo", "attentive", "gorgias"] as const;
const catalog = [...providers, "skio", "loop_subscriptions", "okendo", "yotpo", "smile_loyalty", "meta_lead_ads", "tiktok_lead_ads"];

function sourceRow(provider: typeof providers[number], over: Partial<SourceRow> = {}): SourceRow {
  const id = over.id ?? randomUUID();
  const workspaceId = over.workspaceId ?? WS;
  return {
    id, workspaceId, kind: `connector_${provider}`, name: `${provider}-${id.slice(0, 8)}`, keyPrefix: null, keyHash: null,
    hmacSecretSealed: seal(SIGNING, SECRET_KEY, { aad: connectorAad(workspaceId, id, provider) }),
    defaultConsentScope: "marketing", environment: "production", rateLimitPerMinute: 600, disabledAt: null, createdAt: NOW,
    ...over,
  };
}

function setup(opts: { trustProxy?: boolean } = {}) {
  const rows = new Map<string, SourceRow>();
  const ingested: { source: SourceRow; event: CanonicalConnectorEvent }[] = [];
  const store: ConnectorStore = {
    findSource: async (id) => rows.get(id),
    ingest: async (source, events): Promise<ConnectorIngestStatus[]> => events.map((event) => {
      if (ingested.some((x) => x.event.event.event_id === event.event.event_id)) return "deduplicated";
      if (!EventEnvelope.safeParse(event.event).success) return "rejected";
      ingested.push({ source, event });
      return "accepted";
    }),
  };
  const logs: Record<string, unknown>[] = [];
  const deps = { db: {} as Deps["db"], secretKey: SECRET_KEY, now: () => NOW, log: (l: Record<string, unknown>) => logs.push(l), trustProxy: opts.trustProxy } as unknown as Deps;
  const app = new Hono();
  const admin = new Hono();
  // The real admin app authenticates before any route it mounts. This stands in for it.
  admin.use("*", async (c, next) => (c.req.header("authorization") === `Bearer ${ADMIN}` ? next() : c.json({ error: "unauthorized" }, 401)));
  mountSourceConnectorRoutes(app, admin, deps, async (ref) => (ref === WS || ref === "acme" ? { id: WS } : ref === OTHER_WS ? { id: OTHER_WS } : undefined), store);
  app.route("/admin/v1", admin);
  const add = (row: SourceRow) => (rows.set(row.id, row), row);
  const transcript: string[] = [];
  const request = async (path: string, init: RequestInit = {}) => {
    const res = await app.request(path, init);
    const text = await res.text();
    transcript.push(text);
    return { status: res.status, text, json: text ? JSON.parse(text) : undefined };
  };
  const adminPost = (path: string, body: unknown) => request(`/admin/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { add, ingested, logs, request, adminPost, transcript };
}

const webhookPath = (provider: string, id: string) => `/v1/sources/connectors/${provider}/${id}/webhook`;
const stripeHeader = (body: string, t = NOW_SEC) => `t=${t},v1=${createHmac("sha256", SIGNING).update(`${t}.${body}`).digest("hex")}`;
const stripeBody = (type: string, object: Record<string, unknown>, id = "evt_1") => JSON.stringify({ id, object: "event", type, created: NOW_SEC - 5, data: { object } });
const purchase = stripeBody("payment_intent.succeeded", { id: "pi_1", object: "payment_intent", currency: "usd", amount_received: 2599, customer: "cus_7", receipt_email: EMAIL, customer_email: EMAIL, metadata: { order_id: "9001" } });
const hubspotHeaders = (url: string, body: string, ts = String(NOW.getTime())) => ({
  "x-hubspot-signature-v3": createHmac("sha256", SIGNING).update("POST" + url + body + ts).digest("base64"), "x-hubspot-request-timestamp": ts,
});
const rechargeSign = (body: string) => createHash("sha256").update(SIGNING + body).digest("hex");

/** No signing secret, sealed secret or trait value in any answer or log line. */
function assertScrubbed(t: ReturnType<typeof setup>, rows: SourceRow[]) {
  const all = [...t.transcript, ...t.logs.map((l) => JSON.stringify(l))].join("\n");
  for (const value of [SIGNING, SECRET_KEY, EMAIL, PHONE, ...rows.map((r) => r.hmacSecretSealed!)]) assert.ok(!all.includes(value), `leaked ${value.slice(0, 12)}…`);
}

describe("connector catalog and admin auth", () => {
  it("lists all thirteen connector specs without secrets, only to an admin", async () => {
    const t = setup();
    assert.equal((await t.request("/admin/v1/sources/connectors")).status, 401);
    const res = await t.request("/admin/v1/sources/connectors", { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.connectors.map((c: { provider: string }) => c.provider), catalog);
    assert.equal((await t.request(`/admin/v1/workspaces/${WS}/sources/connectors/stripe/preview`, { method: "POST", body: "{}" })).status, 401);
    assertScrubbed(t, []);
  });
});

describe("connector webhook", () => {
  it("answers 404 for an unknown provider and the same 401 for every unknown or unopenable source", async () => {
    const t = setup();
    const stripe = t.add(sourceRow("stripe"));
    const wrongAad = t.add(sourceRow("stripe", { hmacSecretSealed: undefined }));
    wrongAad.hmacSecretSealed = seal(SIGNING, SECRET_KEY, { aad: webhookAad(WS, wrongAad.id, "stripe") });
    const noSecret = t.add(sourceRow("stripe", { hmacSecretSealed: null }));
    const headers = { "stripe-signature": stripeHeader(purchase) };
    assert.deepEqual((await t.request(webhookPath("shopify", stripe.id), { method: "POST", headers, body: purchase })).json, { error: "unknown_provider" });
    assert.equal((await t.request(webhookPath("constructor", stripe.id), { method: "POST", headers, body: purchase })).status, 404);
    for (const id of [randomUUID(), "not-a-uuid", wrongAad.id, noSecret.id]) {
      const res = await t.request(webhookPath("stripe", id), { method: "POST", headers, body: purchase });
      assert.deepEqual([res.status, res.json], [401, { error: "unauthorized" }], id);
    }
    // A Stripe secret does not open as HubSpot's: the provider is in the AAD.
    const hub = await t.request(webhookPath("hubspot", stripe.id), { method: "POST", headers: hubspotHeaders(`http://localhost${webhookPath("hubspot", stripe.id)}`, "[]"), body: "[]" });
    assert.equal(hub.status, 401);
    assert.equal(t.ingested.length, 0);
  });

  it("rejects bad and stale signatures with 401 and logs only the reason", async () => {
    const t = setup();
    const stripe = t.add(sourceRow("stripe"));
    const hubspot = t.add(sourceRow("hubspot"));
    const recharge = t.add(sourceRow("recharge"));
    const post = (provider: string, id: string, headers: Record<string, string>, body: string) => t.request(webhookPath(provider, id), { method: "POST", headers, body });

    assert.equal((await post("stripe", stripe.id, { "stripe-signature": stripeHeader(purchase) }, purchase.replace("2599", "1"))).status, 401);
    assert.equal((await post("stripe", stripe.id, { "stripe-signature": stripeHeader(purchase, NOW_SEC - 301) }, purchase)).status, 401);
    assert.equal((await post("stripe", stripe.id, {}, purchase)).status, 401);
    const hubBody = JSON.stringify([{ eventId: 1, subscriptionType: "contact.creation", objectId: 5, occurredAt: NOW.getTime() }]);
    const url = `http://localhost${webhookPath("hubspot", hubspot.id)}`;
    assert.equal((await post("hubspot", hubspot.id, hubspotHeaders(url, hubBody, String(NOW.getTime() - 301_000)), hubBody)).status, 401);
    assert.equal((await post("hubspot", hubspot.id, { "x-hubspot-signature-v3": hubspotHeaders(url, hubBody)["x-hubspot-signature-v3"] }, hubBody)).status, 401);
    const stale = JSON.stringify({ charge: { id: 1, updated_at: new Date(NOW.getTime() - 400_000).toISOString() } });
    assert.equal((await post("recharge", recharge.id, { "x-recharge-hmac-sha256": rechargeSign(stale), "x-recharge-topic": "charge/paid" }, stale)).status, 401);

    assert.deepEqual(t.logs.map((l) => l.reason), ["signature_mismatch", "stale_timestamp", "missing_signature", "stale_timestamp", "missing_timestamp", "stale_timestamp"]);
    assert.equal(t.ingested.length, 0);
    assertScrubbed(t, [stripe, hubspot, recharge]);
  });

  it("accepts a signed Stripe purchase as a canonical event and deduplicates its redelivery", async () => {
    const t = setup();
    const stripe = t.add(sourceRow("stripe"));
    const send = () => t.request(webhookPath("stripe", stripe.id), { method: "POST", headers: { "stripe-signature": stripeHeader(purchase) }, body: purchase });
    const first = await send();
    assert.equal(first.status, 202);
    assert.equal(first.json.status, "accepted");
    assert.equal(first.json.events[0].status, "accepted");
    const key = first.json.events[0].idempotency_key;
    assert.equal(key, createHash("sha256").update(`${WS}:${stripe.id}:stripe:purchase:pi_1`).digest("hex"));
    const parsed = EventEnvelope.parse(t.ingested[0]!.event.event);
    assert.equal(parsed.event_id, key);
    assert.equal(parsed.event_name, "purchase");
    assert.equal(parsed.properties.value_minor, 2599);
    assert.equal(parsed.properties.currency, "USD");
    assert.equal(parsed.identity.user_id, `stripe:${stripe.id}:cus_7`);
    assert.equal(parsed.traits.email, EMAIL);
    const again = await send();
    assert.deepEqual([again.status, again.json.events[0].status], [202, "deduplicated"]);
    assert.equal(t.ingested.length, 1);
    assertScrubbed(t, [stripe]);
  });

  it("accepts a signed HubSpot batch, signed over the forwarded URL behind a trusted proxy", async () => {
    const t = setup({ trustProxy: true });
    const hubspot = t.add(sourceRow("hubspot"));
    const body = JSON.stringify([
      { eventId: 1, subscriptionType: "contact.propertyChange", objectId: 5, occurredAt: NOW.getTime() - 1000, propertyName: "hs_email_optout", propertyValue: "true" },
      { eventId: 2, subscriptionType: "deal.propertyChange", objectId: 9, occurredAt: NOW.getTime() - 500, propertyName: "dealstage", propertyValue: "closedwon", properties: { amount: "1500.25", deal_currency_code: "EUR" } },
      { eventId: 3, subscriptionType: "company.creation", objectId: 1, occurredAt: NOW.getTime() },
    ]);
    const signed = `https://hooks.example.com${webhookPath("hubspot", hubspot.id)}`;
    const res = await t.request(webhookPath("hubspot", hubspot.id), {
      method: "POST", body, headers: { ...hubspotHeaders(signed, body), "x-forwarded-proto": "https", "x-forwarded-host": "hooks.example.com" },
    });
    assert.equal(res.status, 202);
    assert.deepEqual([res.json.received, res.json.ignored, res.json.events.length], [3, 1, 2]);
    const [optOut, won] = t.ingested.map((x) => x.event);
    assert.equal(optOut!.scope, "analytics", "an email opt-out narrows a marketing source to analytics for that event");
    assert.deepEqual([won!.scope, (won!.event.properties as Record<string, unknown>).value_minor, (won!.event.properties as Record<string, unknown>).currency], ["marketing", 150025, "EUR"]);
  });

  it("accepts a signed Recharge delivery by its topic header", async () => {
    const t = setup();
    const recharge = t.add(sourceRow("recharge"));
    const body = JSON.stringify({ customer: { id: 77, email: EMAIL, phone: PHONE, accepts_marketing: true, updated_at: new Date(NOW.getTime() - 30_000).toISOString() } });
    const res = await t.request(webhookPath("recharge", recharge.id), { method: "POST", body, headers: { "x-recharge-hmac-sha256": rechargeSign(body), "x-recharge-topic": "customer/updated" } });
    assert.equal(res.status, 202);
    assert.equal(res.json.events[0].event_name, "identify");
    const event = EventEnvelope.parse(t.ingested[0]!.event.event);
    assert.deepEqual([event.type, event.traits.email, event.traits.phone], ["identify", EMAIL, PHONE]);
    const untopiced = await t.request(webhookPath("recharge", recharge.id), { method: "POST", body, headers: { "x-recharge-hmac-sha256": rechargeSign(body) } });
    assert.deepEqual([untopiced.status, untopiced.json], [400, { error: "invalid_webhook" }]);
    assertScrubbed(t, [recharge]);
  });

  it("caps the body at 512 KiB before reading the source", async () => {
    const t = setup();
    const stripe = t.add(sourceRow("stripe"));
    const res = await t.request(webhookPath("stripe", stripe.id), { method: "POST", headers: { "stripe-signature": "t=1,v1=00" }, body: "x".repeat(512 * 1024 + 1) });
    assert.equal(res.status, 413);
  });
});

describe("connector preview", () => {
  it("maps a sample and checks an optional signature without writing", async () => {
    const t = setup();
    const stripe = t.add(sourceRow("stripe"));
    const mapped = await t.adminPost(`/workspaces/acme/sources/connectors/stripe/preview`, { payload: JSON.parse(purchase) });
    assert.equal(mapped.status, 200);
    assert.deepEqual(mapped.json.signature, { checked: false });
    const [e] = mapped.json.mapped.events;
    assert.deepEqual([e.event_name, e.properties.value_minor, e.trait_keys, e.canonical_issues, e.idempotency_key], ["purchase", 2599, ["email"], [], null]);

    const signed = await t.adminPost(`/workspaces/${WS}/sources/connectors/stripe/preview`, { signature: { source_id: stripe.id, raw_body: purchase, headers: { "Stripe-Signature": stripeHeader(purchase) } } });
    assert.deepEqual(signed.json.signature, { checked: true, ok: true });
    assert.match(signed.json.mapped.events[0].idempotency_key, /^[0-9a-f]{64}$/);
    const tampered = await t.adminPost(`/workspaces/${WS}/sources/connectors/stripe/preview`, { signature: { source_id: stripe.id, raw_body: purchase, headers: { "stripe-signature": stripeHeader(purchase, NOW_SEC - 900) } } });
    assert.deepEqual(tampered.json.signature, { checked: true, ok: false, reason: "stale_timestamp" });

    assert.equal(t.ingested.length, 0, "preview writes nothing");
    assertScrubbed(t, [stripe]);
  });

  it("refuses unknown providers, foreign sources and bad bodies", async () => {
    const t = setup();
    const foreign = t.add(sourceRow("stripe", { workspaceId: OTHER_WS }));
    assert.equal((await t.adminPost(`/workspaces/${WS}/sources/connectors/shopify/preview`, { payload: {} })).status, 404);
    assert.equal((await t.adminPost(`/workspaces/nope/sources/connectors/stripe/preview`, { payload: {} })).status, 404);
    assert.equal((await t.adminPost(`/workspaces/${WS}/sources/connectors/stripe/preview`, { signature: { source_id: foreign.id, raw_body: purchase, headers: {} } })).status, 404);
    assert.equal((await t.adminPost(`/workspaces/${WS}/sources/connectors/stripe/preview`, {})).status, 400);
    const unmapped = await t.adminPost(`/workspaces/${WS}/sources/connectors/stripe/preview`, { payload: { nope: true } });
    assert.deepEqual([unmapped.status, unmapped.json.mapped.ok], [200, false]);
  });
});

describe("connector replay plan", () => {
  const refund = (eventId: string, refundId: string, created: number) => ({
    payload: { id: eventId, object: "event", type: "refund.updated", created, data: { object: { id: refundId, object: "refund", status: "succeeded", amount: 300, currency: "usd", payment_intent: "pi_1" } } },
  });
  const deliveries = [refund("evt_3", "re_c", NOW_SEC - 10), refund("evt_1", "re_a", NOW_SEC - 30), refund("evt_2", "re_b", NOW_SEC - 20), refund("evt_1b", "re_a", NOW_SEC - 25)];

  it("plans a deterministic slice, and the returned checkpoint makes a re-run emit nothing", async () => {
    const t = setup();
    const stripe = t.add(sourceRow("stripe"));
    const path = `/workspaces/${WS}/sources/connectors/stripe/replay-plan`;
    const first = await t.adminPost(path, { source_id: stripe.id, deliveries });
    assert.equal(first.status, 200);
    assert.equal(first.json.mode, "dry_run");
    assert.deepEqual(first.json.plan.emit.map((e: { idempotency_key: string }) => e.idempotency_key), ["re_a", "re_b", "re_c"].map((r) => createHash("sha256").update(`${WS}:${stripe.id}:stripe:refund:${r}`).digest("hex")));
    assert.deepEqual(first.json.plan.suppressed.map((s: { reason: string }) => s.reason), ["duplicate"]);
    assert.equal(first.json.checkpoint_digest, first.json.checkpoint.digest);
    assert.equal(first.json.ingest, null);
    assert.equal(t.ingested.length, 0, "a dry run writes nothing");
    const again = await t.adminPost(path, { source_id: stripe.id, deliveries, checkpoint: first.json.checkpoint });
    assert.deepEqual([again.json.plan.emit.length, again.json.plan.suppressed.length], [0, 4]);
    assert.deepEqual((await t.adminPost(path, { source_id: stripe.id, deliveries })).json, first.json, "same input, same plan");
    const text = JSON.stringify(first.json.checkpoint);
    assert.ok(!text.includes("re_a") && !text.includes("pi_1") && !text.includes("evt_"), "the checkpoint holds hashes only");
  });

  it("ingests the emitted slice in live mode and honours the window", async () => {
    const t = setup();
    const stripe = t.add(sourceRow("stripe"));
    const path = `/workspaces/${WS}/sources/connectors/stripe/replay-plan`;
    const live = await t.adminPost(path, { source_id: stripe.id, deliveries, mode: "live", window: { limit: 2 } });
    assert.deepEqual([live.json.plan.emit.length, live.json.plan.deferred], [2, 1]);
    assert.deepEqual(live.json.ingest.map((i: { status: string }) => i.status), ["accepted", "accepted"]);
    const rest = await t.adminPost(path, { source_id: stripe.id, deliveries, mode: "live", checkpoint: live.json.checkpoint });
    assert.deepEqual(rest.json.ingest.map((i: { status: string }) => i.status), ["accepted"]);
    assert.equal(t.ingested.length, 3);
    const windowed = await t.adminPost(path, { source_id: stripe.id, deliveries, window: { since: new Date((NOW_SEC - 22) * 1000).toISOString() } });
    assert.equal(windowed.json.plan.emit.length, 2);
  });

  it("refuses tampered, foreign, cross-kind and mismatched checkpoints", async () => {
    const t = setup();
    const stripe = t.add(sourceRow("stripe"));
    const other = t.add(sourceRow("stripe"));
    const hubspot = t.add(sourceRow("hubspot"));
    const httpSource = t.add(sourceRow("stripe", { kind: "http" }));
    const path = `/workspaces/${WS}/sources/connectors/stripe/replay-plan`;
    const { json } = await t.adminPost(path, { source_id: stripe.id, deliveries });
    const tampered = await t.adminPost(path, { source_id: stripe.id, deliveries, checkpoint: { ...json.checkpoint, cursorTimestamp: "2020-01-01T00:00:00.000Z" } });
    assert.deepEqual([tampered.status, tampered.json], [400, { error: "checkpoint_tampered" }]);
    const foreign = await t.adminPost(path, { source_id: other.id, deliveries, checkpoint: json.checkpoint });
    assert.deepEqual([foreign.status, foreign.json], [409, { error: "checkpoint_scope_mismatch" }]);
    assert.equal((await t.adminPost(path, { source_id: randomUUID(), deliveries })).status, 404);
    assert.equal((await t.adminPost(path, { source_id: httpSource.id, deliveries })).status, 404);
    assert.equal((await t.adminPost(path, { source_id: hubspot.id, deliveries })).status, 404);
    assert.equal((await t.adminPost(`/workspaces/${WS}/sources/connectors/stripe/preview`, { signature: { source_id: httpSource.id, raw_body: purchase, headers: {} } })).status, 404);
    assert.equal((await t.adminPost(`/workspaces/${WS}/sources/connectors/stripe/preview`, { signature: { source_id: hubspot.id, raw_body: purchase, headers: {} } })).status, 404);
    assert.equal((await t.adminPost(path, { source_id: stripe.id, deliveries: [] })).status, 400);
    assert.equal((await t.adminPost(path, { source_id: stripe.id, deliveries, window: { since: "2026-06-02T00:00:00Z", until: "2026-06-01T00:00:00Z" } })).status, 400);

    // Defensive check in planConnectorReplay directly rejects cross-kind sources with 400.
    const dummyStore: ConnectorStore = { findSource: async () => undefined, ingest: async () => [] };
    for (const mismatched of [httpSource, hubspot]) {
      const direct = await planConnectorReplay(dummyStore, { provider: "stripe", source: mismatched, deliveries, mode: "dry_run" });
      assert.deepEqual(direct, { ok: false, status: 400, error: "source_kind_mismatch" });
    }
    assert.equal(t.ingested.length, 0);
  });
});

describe("canonical events", () => {
  it("every connector event maps to a valid archway.event.v1 payload", async () => {
    const source = sourceRow("stripe");
    const e = canonicalConnectorEvent(source, {
      provider: "stripe", eventKey: "refund:re_1", eventName: "refund", type: "track", occurredAt: NOW.toISOString(), cursorAt: NOW.toISOString(),
      traits: {}, properties: { currency: "USD", order_id: "pi_1", value_minor: 100 },
    });
    assert.equal(EventEnvelope.safeParse(e.event).success, true);
    assert.equal((e.event.identity as { user_id: unknown }).user_id, null);
  });
});

describe("Klaviyo spam and bounce projection", () => {
  const source = sourceRow("klaviyo");
  /** One Klaviyo entry through the real connector map and canonical envelope, as ingest projects it. */
  const project = (topic: string, extra: Record<string, unknown> = {}) => {
    const mapped = mapConnectorWebhook("klaviyo", { payload: { topic, id: `evt_${randomUUID()}`, occurred_at: NOW.toISOString(), profile: { id: "p1", email: EMAIL }, ...extra } });
    assert.ok(mapped.ok && mapped.events.length === 1, JSON.stringify(mapped));
    return EventEnvelope.parse(canonicalConnectorEvent(source, mapped.events[0]!).event);
  };
  /** The statements projectChannelEffects sends, with their bound values. Every write reports one row changed. */
  const effects = async (event: ArchwayEvent) => {
    const dialect = new PgDialect();
    const sent: { sql: string; params: unknown[] }[] = [];
    const tx = { db: { execute: async (q: SQL) => { sent.push(dialect.sqlToQuery(q)); return { rows: [], rowCount: 1 }; } } } as unknown as Deps;
    await projectChannelEffects(tx, { workspaceId: WS, profileId: randomUUID(), event, eventId: randomUUID(), trusted: true, effectiveAt: NOW.toISOString(), now: NOW.toISOString() });
    return {
      endpointBounce: sent.some((s) => /UPDATE cdp_channel_endpoints SET status = 'bounced'/.test(s.sql)),
      ledger: sent.filter((s) => s.sql.includes("INSERT INTO cdp_consent_ledger")).map((s) => s.params.filter((p) => p === "subscribed" || p === "unsubscribed" || p === "suppressed")),
    };
  };

  it("projects Marked Email as Spam as suppressed in the consent ledger, narrows marketing scope, and never writes subscribed", async () => {
    const mapped = mapConnectorWebhook("klaviyo", {
      payload: { topic: "Marked Email as Spam", id: `evt_${randomUUID()}`, occurred_at: NOW.toISOString(), profile: { id: "p1", email: EMAIL }, consent_status: "subscribed", properties: { consent: "subscribed" } },
    });
    assert.ok(mapped.ok && mapped.events.length === 1);
    const canonical = canonicalConnectorEvent(sourceRow("klaviyo", { defaultConsentScope: "marketing" }), mapped.events[0]!);
    assert.equal(canonical.scope, "analytics", "spam suppression narrows a marketing-default connector source to analytics");
    const e = EventEnvelope.parse(canonical.event);
    assert.equal(e.event_name, "consent_updated");
    assert.equal(e.properties?.consent_status, "suppressed");
    assert.deepEqual(consentStatementsOf(e, true), [{ channel: "email", status: "suppressed", source: "klaviyo", onChange: false }]);
    assert.equal(needsOrderedChannelProjection(e), true);
    assert.deepEqual(await effects(e), { endpointBounce: false, ledger: [["suppressed"]] });
  });

  it("a hard or unclassified Bounced Email bounces the email endpoint and writes no consent", async () => {
    for (const extra of [{}, { bounce_type: "hard" }, { properties: { type: "Hard Bounce" } }]) {
      const e = project("Bounced Email", extra);
      assert.deepEqual([e.event_name, e.properties?.bounce_type, e.properties?.channel], ["message_bounced", "hard", "email"], JSON.stringify(extra));
      assert.deepEqual(consentStatementsOf(e, true), []);
      assert.equal(needsOrderedChannelProjection(e), true);
      assert.deepEqual(await effects(e), { endpointBounce: true, ledger: [] });
    }
  });

  it("a soft Bounced Email neither bounces the endpoint nor opts the profile out", async () => {
    for (const extra of [{ bounce_type: "soft" }, { type: "SOFT_BOUNCE" }, { properties: { bounce_type: "soft-bounce" } }]) {
      const e = project("Bounced Email", extra);
      assert.deepEqual([e.event_name, e.properties?.bounce_type], ["message_bounced", "soft"], JSON.stringify(extra));
      assert.deepEqual(consentStatementsOf(e, true), []);
      assert.equal(needsOrderedChannelProjection(e), false);
      assert.deepEqual(await effects(e), { endpointBounce: false, ledger: [] });
    }
  });
});

// Post-commit Stripe reconciliation against a fake pg client under the real Drizzle session. It holds `events` rows only and records
// every statement, so the tests can read the lock order and the stored rows. Unknown statements return no rows.
type EventRow = typeof schema.events.$inferSelect;
const eventColumnKeys = new Map(Object.entries(getTableColumns(schema.events)).map(([key, col]) => [col.name, key as keyof EventRow]));

function fakeEventsDb(rows: EventRow[], hooks: { onUnlockedRead?: (row: EventRow) => void } = {}) {
  const statements: string[] = [];
  const locks: string[][] = [];
  const keysOf = (list: string) => list.split(", ").map((name) => eventColumnKeys.get(name.replace(/"/g, "").replace(/^events\./, ""))!);
  const toDriver = (row: EventRow, keys: (keyof EventRow)[]) => keys.map((k) => (row[k] instanceof Date ? (row[k] as Date).toISOString() : row[k]));
  const pgArray = (v: unknown) => (Array.isArray(v) ? v.map(String) : String(v).replace(/^\{|\}$/g, "").split(",").filter(Boolean).map((s) => s.replace(/^"|"$/g, "")));
  const answer = (text: string, p: unknown[]): unknown[] => {
    const select = /^select (.+?) from "events"/.exec(text);
    if (select) {
      const keys = keysOf(select[1]!);
      const matched = rows.filter((r) => p.includes(r.eventId) ||
        (r.eventName === "stripe_checkout_completed" && p.includes("stripe_checkout_completed") && p.includes((r.payload.properties as Record<string, unknown>).payment_intent_id)));
      const result = matched.slice(0, 1).map((r) => toDriver(r, keys));
      // A concurrent writer changes the row right after the unlocked read returned it.
      if (!/ for update$/.test(text) && keys.length === eventColumnKeys.size) matched.forEach((r) => hooks.onUnlockedRead?.(r));
      return result;
    }
    if (text.includes("pg_advisory_xact_lock")) {
      locks.push(p[0] as string[]);
      return [];
    }
    const update = /^update "events" set (.+) where "events"\."id" = \$(\d+) returning (.+)$/.exec(text);
    if (update) {
      const row = rows.find((r) => r.id === p[Number(update[2]) - 1]);
      if (!row) return [];
      for (const [, name, idx] of update[1]!.matchAll(/"(\w+)" = \$(\d+)/g)) {
        const value = p[Number(idx) - 1];
        if (name === "payload") row.payload = JSON.parse(String(value));
        else if (name === "person_keys") row.personKeys = pgArray(value);
        else if (name === "consent_scope") row.consentScope = String(value);
      }
      return [toDriver(row, keysOf(update[3]!))];
    }
    if (/UPDATE events\s+SET payload = jsonb_set\(payload, '\{properties,order_id\}'/.test(text)) {
      const [orderId, ws, sourceId, pi] = p as string[];
      for (const r of rows) {
        const props = r.payload.properties as Record<string, unknown>;
        if (r.workspaceId === ws && r.sourceId === sourceId && r.eventName === "refund" && props.payment_intent_id === pi && props.order_id === pi) props.order_id = orderId;
      }
      return [];
    }
    return [];
  };
  const client = {
    query: async (config: string | { text: string }, params: unknown[] = []) => {
      const text = typeof config === "string" ? config : config.text;
      statements.push(text);
      const result = answer(text, params);
      return { rows: result, rowCount: result.length, command: "", fields: [] };
    },
  };
  const db = drizzle({ client: client as never, schema });
  const deps = { db, now: () => NOW, cdpEnabled: false, adapters: {}, secretKey: SECRET_KEY, log: () => {} } as unknown as Deps;
  return { deps, statements, locks };
}

describe("Stripe post-commit reconciliation", () => {
  const PI = "pi_1";
  const emKey = `em:${createHash("sha256").update(EMAIL).digest("hex")}`;
  const mapped = (eventKey: string, eventName: string, properties: ConnectorMappedEvent["properties"], traits: ConnectorMappedEvent["traits"] = {}, userId?: string): ConnectorMappedEvent =>
    ({ provider: "stripe", eventKey, eventName, type: "track", occurredAt: NOW.toISOString(), cursorAt: NOW.toISOString(), traits, properties, ...(userId ? { userId } : {}) });
  const purchaseItem = (s: SourceRow, traits: Record<string, unknown> = {}, orderId = "9001") =>
    canonicalConnectorEvent(s, mapped(`purchase:${PI}`, "purchase", { currency: "USD", value_minor: 2599, order_id: orderId, payment_intent_id: PI }, traits, "cus_7"));
  const refundItem = (s: SourceRow, orderId = PI) =>
    canonicalConnectorEvent(s, mapped("refund:re_1", "refund", { currency: "USD", value_minor: 300, order_id: orderId, payment_intent_id: PI }));
  const checkoutItem = (s: SourceRow) =>
    canonicalConnectorEvent(s, mapped("checkout:cs_1", "stripe_checkout_completed", { payment_intent_id: PI }, { email: EMAIL }));
  /** The row ingest stored for `item`. */
  const storedFor = (s: SourceRow, item: CanonicalConnectorEvent): EventRow => {
    const userId = (item.event.identity as { user_id: string | null }).user_id;
    return {
      id: randomUUID(), workspaceId: WS, sourceId: s.id, eventId: item.idempotencyKey, eventName: String(item.event.event_name), type: "track",
      occurredAt: NOW, receivedAt: NOW, trust: 1, consentScope: item.scope, consentStated: false,
      payload: structuredClone(item.event), personKeys: userId ? [`uid:${userId}`] : [], checkoutRef: null, customerRef: null,
    };
  };
  const traitsOf = (row: EventRow) => row.payload.traits as Record<string, unknown>;
  const orderIdOf = (row: EventRow) => (row.payload.properties as Record<string, unknown>).order_id;

  it("repairs the stored email when a purchase retry is deduplicated after a first delivery committed without it", async () => {
    const s = sourceRow("stripe");
    const purchaseRow = storedFor(s, purchaseItem(s));
    const db = fakeEventsDb([purchaseRow]);
    // reconcileStripeBeforeIngest put the checkout email on the retry in memory. The stored row from the first delivery has none.
    await reconcileStripeAfterIngest(db.deps, s, purchaseItem(s, { email: EMAIL }), "deduplicated");
    assert.equal(traitsOf(purchaseRow).email, EMAIL);
    assert.ok(purchaseRow.personKeys.includes(emKey));
    assert.ok(purchaseRow.personKeys.includes(`uid:stripe:${s.id}:cus_7`), "existing keys are kept");
    // Idempotent: another deduplicated retry finds the email and writes nothing.
    const before = db.statements.length;
    await reconcileStripeAfterIngest(db.deps, s, purchaseItem(s, { email: EMAIL }), "deduplicated");
    assert.ok(!db.statements.slice(before).some((q) => q.startsWith("update")));
  });

  it("repairs a deduplicated purchase from the stored checkout when the retry has no email in memory either", async () => {
    const s = sourceRow("stripe");
    const purchaseRow = storedFor(s, purchaseItem(s));
    const db = fakeEventsDb([purchaseRow, storedFor(s, checkoutItem(s))]);
    await reconcileStripeAfterIngest(db.deps, s, purchaseItem(s), "deduplicated");
    assert.equal(traitsOf(purchaseRow).email, EMAIL);
  });

  it("leaves an accepted purchase that already carried its email alone", async () => {
    const s = sourceRow("stripe");
    const db = fakeEventsDb([storedFor(s, purchaseItem(s, { email: EMAIL }))]);
    await reconcileStripeAfterIngest(db.deps, s, purchaseItem(s, { email: EMAIL }), "accepted");
    assert.ok(!db.statements.some((q) => /from "events"|pg_advisory/.test(q)), "no lookup, no lock");
  });

  it("aligns a refund stored before its purchase when the purchase arrives", async () => {
    const s = sourceRow("stripe");
    const refundRow = storedFor(s, refundItem(s));
    const db = fakeEventsDb([refundRow]);
    await reconcileStripeAfterIngest(db.deps, s, purchaseItem(s, { email: EMAIL }), "accepted");
    assert.equal(orderIdOf(refundRow), "9001");
  });

  it("aligns a refund whose purchase committed while the refund was being ingested", async () => {
    const s = sourceRow("stripe");
    // Before ingest the refund saw no purchase and fell back to the payment intent. The purchase committed before the post-commit check.
    const refundRow = storedFor(s, refundItem(s));
    const db = fakeEventsDb([storedFor(s, purchaseItem(s, { email: EMAIL })), refundRow]);
    await reconcileStripeAfterIngest(db.deps, s, refundItem(s), "accepted");
    assert.equal(orderIdOf(refundRow), "9001");
    // A refund that already carries the real order id needs no lookup.
    const aligned = fakeEventsDb([]);
    await reconcileStripeAfterIngest(aligned.deps, s, refundItem(s, "9001"), "accepted");
    assert.equal(aligned.statements.length, 0);
  });

  it("keeps a refund on the payment intent when the stored purchase has no other order id", async () => {
    const s = sourceRow("stripe");
    const refundRow = storedFor(s, refundItem(s));
    const db = fakeEventsDb([storedFor(s, purchaseItem(s, {}, PI)), refundRow]);
    await reconcileStripeAfterIngest(db.deps, s, refundItem(s), "accepted");
    assert.equal(orderIdOf(refundRow), PI);
    assert.ok(!db.statements.some((q) => q.includes("jsonb_set")));
  });

  /** The statements of each transaction, from begin to commit. */
  const transactions = (statements: string[]) => {
    const out: string[][] = [];
    for (const q of statements) {
      if (/^begin/.test(q)) out.push([]);
      else out.at(-1)?.push(q);
    }
    return out;
  };

  it("takes erasure locks before the purchase row lock, as erasePerson does, covering the new email key and the stored keys", async () => {
    const s = sourceRow("stripe");
    const purchaseRow = storedFor(s, purchaseItem(s));
    const db = fakeEventsDb([purchaseRow]);
    await reconcileStripeAfterIngest(db.deps, s, checkoutItem(s), "accepted");
    assert.equal(traitsOf(purchaseRow).email, EMAIL);
    const [tx] = transactions(db.statements);
    const lock = tx!.findIndex((q) => q.includes("pg_advisory_xact_lock"));
    const rowLock = tx!.findIndex((q) => / for update$/.test(q));
    assert.ok(lock >= 0 && rowLock >= 0, "both locks were taken");
    assert.ok(lock < rowLock, "acquireErasureLocks runs before SELECT ... FOR UPDATE");
    assert.ok(tx!.slice(0, lock).some((q) => /^select .* from "events"/.test(q) && !/ for update$/.test(q)), "an unlocked read names the keys first");
    assert.ok(!tx!.slice(rowLock).some((q) => q.includes("pg_advisory_xact_lock")), "no lock after the row lock");
    const [lockKeys] = db.locks;
    assert.ok(lockKeys!.includes(`${WS}:key:${emKey}`), "the candidate email key is locked");
    assert.ok(lockKeys!.includes(`${WS}:key:uid:stripe:${s.id}:cus_7`), "the stored person key is locked");
    assert.deepEqual(lockKeys, [...lockKeys!].sort(), "in one sorted order");
  });

  it("starts over instead of locking late when the row gains a person key between the unlocked read and the row lock", async () => {
    const s = sourceRow("stripe");
    const purchaseRow = storedFor(s, purchaseItem(s));
    let raced = false;
    const db = fakeEventsDb([purchaseRow], {
      onUnlockedRead: (row) => {
        if (raced) return;
        raced = true;
        row.personKeys = [...row.personKeys, "uid:late_writer"];
      },
    });
    await reconcileStripeAfterIngest(db.deps, s, checkoutItem(s), "accepted");
    const txs = transactions(db.statements);
    assert.equal(txs.length, 2, "the first attempt ended without writing and the second one wrote");
    assert.ok(!txs[0]!.some((q) => q.startsWith("update")));
    for (const tx of txs) {
      const rowLock = tx.findIndex((q) => / for update$/.test(q));
      assert.ok(tx.findIndex((q) => q.includes("pg_advisory_xact_lock")) < rowLock);
      assert.ok(!tx.slice(rowLock).some((q) => q.includes("pg_advisory_xact_lock")));
    }
    assert.equal(traitsOf(purchaseRow).email, EMAIL);
    assert.ok(purchaseRow.personKeys.includes("uid:late_writer") && purchaseRow.personKeys.includes(emKey));
  });

  it("repairs a stored refund order_id on a deduplicated refund retry even after pre-ingest mutated in-memory order_id", async () => {
    const s = sourceRow("stripe");
    const purchaseRow = storedFor(s, purchaseItem(s));
    const refundItem = canonicalConnectorEvent(s, {
      provider: "stripe",
      eventName: "refund",
      type: "track",
      eventKey: "refund:re_retry_1",
      occurredAt: NOW.toISOString(),
      cursorAt: NOW.toISOString(),
      traits: {},
      properties: { provider: "stripe", payment_intent_id: PI, order_id: PI, value_minor: 500, currency: "USD" },
    });
    const refundRow = storedFor(s, refundItem);
    // Simulate pre-ingest mutating in-memory order_id from PI -> ORDER while stored row still holds PI.
    (refundItem.event.properties as Record<string, unknown>).order_id = "9001";
    const db = fakeEventsDb([purchaseRow, refundRow]);
    await reconcileStripeAfterIngest(db.deps, s, refundItem, "deduplicated");
    assert.equal(orderIdOf(refundRow), "9001");
  });

  it("maps every Studio connector sample payload through its real SDK mapper", () => {
    for (const spec of DECLARATIVE_SOURCE_CONNECTORS.filter((s) => (providers as readonly string[]).includes(s.provider))) {
      const sample = STUDIO_CONNECTOR_SAMPLES[spec.provider];
      assert.ok(sample, `missing STUDIO_CONNECTOR_SAMPLES entry for ${spec.provider}`);
      const mapped = mapConnectorWebhook(spec.provider, {
        payload: sample.payload,
        ...(sample.topic ? { topic: sample.topic } : {}),
      });
      assert.equal(mapped.ok, true, `${spec.provider}: ${!mapped.ok ? mapped.reason : ""}`);
      if (mapped.ok) assert.ok(mapped.events.length > 0, `${spec.provider} sample mapped 0 events`);
    }
  });
});

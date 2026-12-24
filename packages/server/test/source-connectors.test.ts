// Source connector routes on Hono directly, with an in-memory store: no PostgreSQL. The store deduplicates on event_id as ingest does.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { EventEnvelope } from "@archwayai/connections-spec";
import { Hono } from "hono";
import type { Deps } from "../src/deps.ts";
import type { SourceRow } from "../src/ingest.ts";
import { seal } from "../src/secrets.ts";
import { mountSourceConnectorRoutes } from "../src/sources/connector-routes.ts";
import { canonicalConnectorEvent, connectorAad, planConnectorReplay } from "../src/sources/connector-runtime.ts";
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
const providers = ["stripe", "hubspot", "recharge"] as const;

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
  it("lists the three connector specs without secrets, only to an admin", async () => {
    const t = setup();
    assert.equal((await t.request("/admin/v1/sources/connectors")).status, 401);
    const res = await t.request("/admin/v1/sources/connectors", { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.connectors.map((c: { provider: string }) => c.provider), providers);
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

import assert from "node:assert/strict";
import { randomBytes, createHmac, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { serve } from "@hono/node-server";
import { eq, sql } from "drizzle-orm";
import { ADAPTERS, verifyWebhookSignature } from "@archwayai/connections-destinations";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { MAX_BODY_BYTES } from "../src/app.ts";
import { destinations, events, sources } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const now = new Date("2026-12-15T10:00:00Z");
const at = now.toISOString();
const seconds = now.getTime() / 1000;
const iso = (offset: number) => new Date(now.getTime() + offset * 1000).toISOString();
const mmps = ["appsflyer", "adjust", "branch", "airbridge"];
const providers = ["shopify", "stripe", "zendesk", "gorgias", ...mmps];
type Hook = { kind: string; id: string; secret: string };
type Payload = Record<string, unknown>;

function sign(h: Hook, raw: string, date = at): Record<string, string> {
  const mac = (prefix = "", encoding: "hex" | "base64" = "hex") =>
    createHmac("sha256", h.secret).update(prefix).update(raw).digest(encoding);
  const ts = Date.parse(date) / 1000;
  switch (h.kind) {
    case "shopify": return { "x-shopify-hmac-sha256": mac("", "base64"), "x-shopify-topic": "orders/paid", "x-shopify-webhook-id": randomUUID() };
    case "stripe": return { "stripe-signature": `t=${ts},v1=${"0".repeat(64)},v1=${mac(ts + ".")}` };
    case "zendesk": return { "x-zendesk-webhook-signature": mac(date, "base64"), "x-zendesk-webhook-signature-timestamp": date };
    default: return { ["x-" + h.kind + "-signature"]: mac() };
  }
}

const order = {
  id: 512, updated_at: at, order_number: 123, total_price: "34.00", subtotal_price: "30.01", currency: "USD",
  customer: { id: 819, email: "buyer@example.test" },
  line_items: [{ product_id: 27, variant_id: 52, quantity: 2, price: "15.00", title: "Café", private_note: "unmapped" }],
};
const ticket = (id: string, event = "ticket.created") =>
  ({ event_id: id, event, timestamp: at, ticket: { id: 12345, status: "open", requester: { id: "owner" } } });
const stripe = (id: string, type = "invoice.paid", fields: Payload = {}) =>
  ({ id, type, created: seconds, data: { object: { id: "obj_21", amount_paid: 581, currency: "usd", customer: "cus_921", ...fields } } });
const postback = (id: string, event = "install") => ({
  event_id: id, event, timestamp: at, campaign: "Summer", media_source: "paid", device_id: "device_111", extra: "unmapped",
});
const fixture = (kind: string, id: string) => {
  if (kind === "shopify") return { ...order, id };
  if (kind === "stripe") return stripe(id);
  return mmps.includes(kind) ? postback(id) : ticket(id);
};

for (const cdpEnabled of [false, true]) describe(`signed webhook sources, CDP=${Number(cdpEnabled)}`, () => {
  let t: TestApp;
  let origin: string;
  let server: ReturnType<typeof serve>;
  const hooks: Record<string, Hook> = {};
  const adminPath = "/admin/v1/workspaces/shop/sources";

  async function provision(kind: string, options: Payload = {}) {
    const secret = randomBytes(24).toString("hex");
    const res = await t.call("POST", adminPath, { admin: true, body: {
      kind, name: randomUUID(), hmac_secret: secret, default_consent_scope: "marketing", ...options,
    } });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.json.kind, kind);
    assert.ok(!res.text.includes(secret) && !res.json.write_key && !res.json.hmac_secret);
    return { id: res.json.id as string, kind, secret };
  }

  before(async () => {
    t = await createTestApp({ cdpEnabled, now: () => now, adapters: { ads: fakeAdapter("ads", "marketing") },
      ingressGuard: { dropBotUserAgents: true, dropEventNames: new Set(), sampleRates: {} } });
    await seedWorkspace(t, { destinations: [{ type: "ads", name: "ads" }] });
    await new Promise<void>((resolve) => {
      server = serve({ fetch: t.app.fetch, hostname: "127.0.0.1", port: 0 }, ({ port }) => {
        origin = "http://127.0.0.1:" + port;
        resolve();
      });
    });
    for (const kind of providers) hooks[kind] = await provision(kind);
  });
  after(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    await t?.drop();
  });

  async function send(h: Hook, body: Payload, options: { date?: string; headers?: Record<string, string>; raw?: string } = {}) {
    const raw = JSON.stringify(body, null, 2);
    const headers = { ...sign(h, raw, options.date), ...options.headers };
    const res = await fetch(`${origin}/v1/sources/webhooks/${h.kind}/${h.id}`, { method: "POST", body: options.raw ?? raw, headers });
    const text = await res.text();
    assert.ok(!text.includes(h.secret));
    return { code: res.status, text, json: JSON.parse(text) };
  }
  async function accept(h: Hook, body: Payload, name: string, topic?: string) {
    const res = await send(h, body, { headers: topic ? { "x-shopify-topic": topic } : {} });
    assert.equal(res.code, 202, res.text);
    assert.equal(res.json.status, "accepted", res.text);
    const rows = await t.db.select().from(events).where(eq(events.eventId, res.json.event_id));
    assert.equal(rows.length, 1);
    const row = rows[0]!;
    assert.equal(row.sourceId, h.id);
    assert.equal(row.trust, 2);
    assert.equal(row.eventName, name);
    const event = row.payload as ArchwayEvent;
    assert.equal(event.protocol_version, "archway.event.v1");
    assert.equal(event.source, "server");
    assert.ok(!JSON.stringify(event).includes("unmapped"));
    return event;
  }

  it("binds sealed secrets to one source, excludes write-key auth and never returns credentials", async () => {
    const list = await t.call("GET", adminPath, { admin: true });
    for (const hook of Object.values(hooks)) {
      const [row] = await t.db.select().from(sources).where(eq(sources.id, hook.id));
      assert.match(row!.hmacSecretSealed!, /^v2\./);
      assert.ok(!JSON.stringify(row).includes(hook.secret));
      assert.ok(!list.text.includes(hook.secret) && !list.text.includes(row!.hmacSecretSealed!));
      assert.equal((await t.call("POST", "/v1/track", { key: hook.secret, body: order })).status, 401);
    }
    assert.equal((await t.call("POST", adminPath, { admin: true, body: { kind: "shopify", name: "no-secret" } })).status, 400);
    const copy = await t.call("POST", adminPath, { admin: true, body: { kind: "gorgias", name: "reused", hmac_secret: hooks.shopify!.secret } });
    assert.equal(copy.status, 409);
    const other = await provision("shopify");
    const [old] = await t.db.select().from(sources).where(eq(sources.id, hooks.shopify!.id));
    await t.db.update(sources).set({ hmacSecretSealed: old!.hmacSecretSealed }).where(eq(sources.id, other.id));
    assert.equal((await send({ ...other, secret: hooks.shopify!.secret }, order)).code, 401);
    assert.equal((await send({ ...hooks.shopify!, kind: "gorgias" }, ticket("wrong"))).code, 401);
  });

  for (const kind of providers) it(kind + " verifies exact bytes, freshness, and atomic replay on concurrent delivery", async () => {
    const hook = hooks[kind]!;
    const body = fixture(kind, "evt_" + kind);
    assert.equal((await send(hook, body, { raw: JSON.stringify(body) })).code, 401);
    assert.equal((await send({ ...hook, secret: "not-the-signing-secret" }, body)).code, 401);
    for (const delta of [-301, 301]) {
      assert.equal((await send(hook, { ...body, updated_at: iso(delta), timestamp: iso(delta) }, { date: iso(delta) })).code, 401);
    }
    const results = await Promise.all([send(hook, body), send(hook, body)]);
    assert.deepEqual(results.map(r => r.json.status).sort(), ["accepted", "deduplicated"], JSON.stringify(results));
    assert.equal(results[0]!.json.event_id, results[1]!.json.event_id);
    const rows = await t.db.select().from(events).where(eq(events.eventId, results[0]!.json.event_id));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.eventName, kind === "shopify" || kind === "stripe" ? "purchase" :
      mmps.includes(kind) ? "application_installed" : "support_ticket_created");
  });

  it("limits size, checks signed timestamps, rejects malformed signatures and changed unsigned topics", async () => {
    const hook = hooks.shopify!;
    assert.equal((await send(hook, order, { raw: "x".repeat(MAX_BODY_BYTES + 1) })).code, 413);
    assert.equal((await send(hook, { ...order, updated_at: undefined })).code, 401);
    assert.equal((await send(hook, order, { headers: { "x-shopify-topic": "customers/create" } })).code, 400);
    const mac = createHmac("sha256", hook.secret).update(JSON.stringify(order, null, 2)).digest("base64");
    assert.equal((await send(hook, order, { headers: { "x-shopify-hmac-sha256": mac + "!" } })).code, 401);
    const body = stripe("evt_bad_ts");
    const stripeHook = hooks.stripe!;
    const sig = sign(stripeHook, JSON.stringify(body, null, 2))["stripe-signature"];
    assert.equal((await send(stripeHook, body, { headers: { "stripe-signature": sig + ",t=" + seconds } })).code, 401);
  });

  it("normalizes Shopify net money, customer, lines, refund legs and checkouts", async () => {
    const h = hooks.shopify!;
    const event = await accept(h, order, "purchase", "orders/create");
    assert.equal(event.properties.value_minor, 3001);
    assert.equal(event.properties.subtotal_minor, 3001);
    assert.equal(event.properties.order_total_minor, 3400);
    assert.equal(event.properties.revenue_minor, undefined);
    assert.equal(event.properties.currency, "USD");
    assert.equal(event.traits.email, "buyer@example.test");
    assert.equal(event.identity.user_id, `shopify:${h.id}:819`);
    assert.equal(event.properties.customer_id, "819");
    assert.deepEqual(event.properties.items, [{ item_id: "27", variant_id: "52", quantity: 2, price_minor: 1500, name: "Café" }]);
    assert.equal((await send(h, order)).json.status, "deduplicated");
    const tx = { kind: "refund", status: "success", amount: "1.55", currency: "USD" };
    const refund = { id: 42, order_id: 512, created_at: at, transactions: [tx, tx, { ...tx, kind: "sale" }] };
    const refunded = await accept(h, refund, "refund", "refunds/create");
    assert.equal(refunded.properties.order_id, "512");
    assert.equal(refunded.properties.value_minor, 310);
    assert.equal(refunded.properties.refund_minor, 310);
    for (const invalid of [{ ...tx, status: "pending" }, { ...tx, currency: "EUR" }]) {
      assert.equal((await send(h, { ...refund, transactions: [tx, invalid] }, { headers: { "x-shopify-topic": "refunds/create" } })).code, 400);
    }
    for (const op of ["create", "update"]) {
      const checkout = { id: 839, token: "opaque", currency: "USD", subtotal_price: "9.99", updated_at: op === "create" ? iso(-10) : at };
      assert.equal((await accept(h, checkout, "checkout_started", "checkouts/" + op)).properties.checkout_id, "839");
    }
  });

  it("stores order webhooks under the canonical purchase and refund names the CDP bridge reads", async () => {
    const shopify = hooks.shopify!;
    const purchase = await accept(shopify, { ...order, id: 9001 }, "purchase", "orders/paid");
    assert.equal(purchase.event_name, "purchase");
    assert.equal(purchase.properties.order_id, "9001");
    const tx = { kind: "refund", status: "success", amount: "2.00", currency: "USD" };
    const refund = await accept(shopify, { id: 9002, order_id: 9001, created_at: at, transactions: [tx] }, "refund", "refunds/create");
    assert.equal(refund.event_name, "refund");
    assert.equal(refund.properties.order_id, "9001");
    const paid = await accept(hooks.stripe!, stripe("evt_canonical_paid"), "purchase");
    assert.equal(paid.event_name, "purchase");
    const names = await t.db.select({ name: events.eventName }).from(events).where(eq(events.sourceId, shopify.id));
    assert.ok(!names.some((row) => row.name === "order_completed" || row.name === "order_refunded"));
  });

  it("stores an order with 200 items and 20 codes of the longest length", async () => {
    const codes = Array.from({ length: 20 }, (_, i) => `${String.fromCharCode(0x4e00 + i)}`.repeat(255));
    const purchase = await accept(hooks.shopify!, {
      ...order, id: 9004, line_items: Array.from({ length: 200 }, (_, i) => ({ ...order.line_items[0], variant_id: i + 1, quantity: 1 })),
      discount_applications: codes.map((code) => ({ type: "discount_code", code })),
    }, "purchase", "orders/paid");
    assert.deepEqual(purchase.properties.discount_codes, codes);
    assert.equal((purchase.properties.items as unknown[]).length, 200);
  });

  it("stores a paid order with the discount codes that were entered, also one too long for `coupon`", async () => {
    // As in the samples of https://shopify.dev/docs/api/admin-rest/latest/resources/order (retrieved 2026-12-24).
    const long = "L".repeat(200);
    const purchase = await accept(hooks.shopify!, {
      ...order, id: 9003,
      discount_applications: [{ type: "discount_code", code: long }, { type: "manual", title: "FAKE30" }],
      discount_codes: [{ code: long }, { code: "FAKE30" }],
    }, "purchase", "orders/paid");
    assert.deepEqual(purchase.properties.discount_codes, [long]);
    assert.equal(purchase.properties.coupon, undefined);
    assert.equal(purchase.properties.value_minor, 3001);
    assert.equal(purchase.properties.order_total_minor, 3400);
  });

  it("keeps Shopify channel states separate and never turns a partial opt-in into marketing permission", async () => {
    const customer = { id: 919, updated_at: at, email: "customer@example.test",
      email_marketing_consent: { state: "subscribed" }, sms_marketing_consent: { state: "unsubscribed" } };
    const ev = await accept(hooks.shopify!, customer, "identify", "customers/update");
    assert.equal(ev.type, "identify");
    assert.equal(ev.properties.email_marketing_consent, "subscribed");
    assert.equal(ev.properties.sms_marketing_consent, "unsubscribed");
    assert.equal(ev.consent.scope, "analytics");
    const restricted = await provision("shopify", { default_consent_scope: "unknown" });
    const hidden = await accept(restricted, { ...customer, sms_marketing_consent: { state: "subscribed" } }, "identify", "customers/create");
    assert.equal(hidden.consent.scope, "unknown");
    assert.equal(hidden.identity.user_id, null);
    assert.deepEqual(hidden.traits, {});
    const denied = await provision("shopify", { default_consent_scope: "denied" });
    const res = await send(denied, order);
    assert.equal(res.json.consent_scope, "denied");
    assert.deepEqual(Object.values(res.json.routed), ["blocked_consent"]);
    const [row] = await t.db.select().from(events).where(eq(events.sourceId, denied.id));
    assert.ok(!JSON.stringify(row!.payload).includes("buyer@example.test"));
  });

  it("does not collapse two same-second Shopify revisions or trust an unsigned delivery UUID", async () => {
    const h = hooks.shopify!;
    const customer = { id: 4651, email: "update@example.test", updated_at: at, sms_marketing_consent: { state: "subscribed" } };
    const first = { ...customer, email_marketing_consent: { state: "subscribed" } };
    const second = { ...customer, email_marketing_consent: { state: "unsubscribed" } };
    const a = await accept(h, first, "identify", "customers/create");
    const b = await accept(h, second, "identify", "customers/update");
    assert.notEqual(a.event_id, b.event_id);
    assert.equal(a.consent.scope, "marketing");
    assert.equal(b.consent.scope, "analytics");
    const replay = await send(h, second, { headers: { "x-shopify-topic": "customers/create" } });
    assert.equal(replay.json.status, "deduplicated");
    assert.equal(replay.json.event_id, b.event_id);
  });

  it("rejects ambiguous Shopify payloads and ignores untrusted consent fields", async () => {
    const h = hooks.shopify!;
    const ambiguous = { ...order, admin_graphql_api_id: "gid://shopify/Customer/123", email: "someone@example.test" };
    assert.equal((await send(h, ambiguous)).code, 400);
    const restricted = await provision("branch", { default_consent_scope: "unknown" });
    const e = await accept(restricted, { ...postback("private"), customer_user_id: "sensitive", consent: { scope: "marketing" } }, "application_installed");
    assert.equal(e.consent.scope, "unknown");
    assert.equal(e.identity.user_id, null);
    assert.equal(e.context.device?.id, undefined);
  });

  it("uses signed event ids across new delivery times and rejects disabled sources", async () => {
    const h = await provision("stripe");
    const ev = stripe("evt_redelivery");
    const a = await send(h, ev, { date: iso(-300) });
    assert.equal(a.json.status, "accepted");
    const b = await send(h, ev, { date: iso(300) });
    assert.equal(b.json.status, "deduplicated");
    assert.equal(a.json.event_id, b.json.event_id);
    await t.db.update(sources).set({ disabledAt: now }).where(eq(sources.id, h.id));
    assert.equal((await send(h, ev)).code, 401);
  });

  it("strips provider record references on unknown and denied consent", async () => {
    for (const scope of ["unknown", "denied"]) {
      const options = { default_consent_scope: scope };
      const shop = await provision("shopify", options);
      const payments = await provision("stripe", options);
      const helpdesk = await provision("zendesk", options);
      const refund = await accept(shop, { id: "ref_private", order_id: 511, created_at: at, transactions: [
        { status: "success", kind: "refund", amount: "1.00", currency: "USD" },
      ] }, "refund", "refunds/create");
      const sub = await accept(payments, stripe("sub_evt", "customer.subscription.deleted"), "subscription_cancelled");
      const support = await accept(helpdesk, ticket("evt_ticket"), "support_ticket_created");
      assert.deepEqual([refund.properties.refund_id, sub.properties.subscription_id, support.properties.ticket_id],
        [undefined, undefined, undefined]);
    }
  });

  it("separates provider-local customer keys without elevating poison identifiers", async () => {
    const h = hooks.gorgias!;
    const other = await provision("gorgias");
    const sample = { ...ticket("overlap"), ticket: { id: 791, requester_id: "819" } };
    const one = await accept(h, sample, "support_ticket_created");
    const two = await accept(other, sample, "support_ticket_created");
    assert.equal(one.identity.user_id, `gorgias:${h.id}:819`);
    assert.notEqual(one.identity.user_id, two.identity.user_id);
    const empty = await accept(h, { ...ticket("missing"), ticket: { id: 792, requester_id: "guest" } }, "support_ticket_created");
    assert.equal(empty.identity.user_id, null);
  });

  it("deduplicates equivalent signed Shopify revisions regardless of JSON formatting", async () => {
    const h = hooks.shopify!;
    const a = { id: 7881, updated_at: at, token: "key", currency: "USD", subtotal_price: "1.50" };
    const b = { currency: "USD", subtotal_price: "1.50", updated_at: at, id: 7881, token: "key" };
    const initial = await accept(h, a, "checkout_started", "checkouts/create");
    const raw = JSON.stringify(b);
    const replay = await send(h, b, { raw, headers: { ...sign(h, raw), "x-shopify-topic": "checkouts/update" } });
    assert.equal(replay.json.status, "deduplicated");
    assert.equal(replay.json.event_id, initial.event_id);
  });

  it("preserves large integer Shopify order, item and customer identifiers", async () => {
    const h = hooks.shopify!;
    const raw = JSON.stringify(order).replace('"id":512', '"id":9012345678901234567')
      .replace('"id":819', '"id":9012345678901234568').replace('"product_id":27', '"product_id":9012345678901234569');
    const response = await send(h, {}, { raw, headers: sign(h, raw) });
    assert.equal(response.json.status, "accepted");
    const [row] = await t.db.select().from(events).where(eq(events.eventId, response.json.event_id));
    const event = row!.payload as ArchwayEvent;
    assert.equal(event.properties.order_id, "9012345678901234567");
    assert.equal(event.properties.customer_id, "9012345678901234568");
    assert.equal((event.properties.items as Payload[])[0]!.item_id, "9012345678901234569");
  });

  const refund = (eventId: string, type: string, fields: Payload = {}) => ({
    id: eventId, type, created: seconds, data: { object: {
      object: "refund", id: "re_one", amount: 700, currency: "usd", status: "succeeded",
      payment_intent: "pi_order", charge: "ch_order", ...fields,
    } },
  });

  it("deduplicates simultaneous Stripe success notifications by refund ID across event types", async () => {
    const h = await provision("stripe");
    const replies = await Promise.all(["refund.created", "refund.updated", "charge.refund.updated"]
      .map((type) => send(h, refund("evt_" + type, type))));
    assert.deepEqual(replies.map((r) => r.json.status).sort(), ["accepted", "deduplicated", "deduplicated"]);
    const rows = await t.db.select().from(events).where(eq(events.sourceId, h.id));
    assert.equal(rows.length, 1);
    assert.equal((rows[0]!.payload as ArchwayEvent).properties.value_minor, 700);
  });

  it("counts each Stripe refund once across creation, updates and cumulative charge notifications", async () => {
    const h = hooks.stripe!;
    const charge = stripe("evt_charge", "charge.refunded", {
      id: "ch_order", object: "charge", amount_refunded: 850, payment_intent: "pi_order",
    });
    const aggregate = await send(h, charge);
    assert.deepEqual([aggregate.code, aggregate.json.status], [202, "ignored"]);
    const first = await accept(h, refund("evt_first", "refund.created"), "refund");
    assert.deepEqual([first.properties.refund_id, first.properties.order_id, first.properties.currency,
      first.properties.value_minor], ["re_one", "pi_order", "USD", 700]);
    const next = { id: "re_two", amount: 150, payment_intent: { id: "pi_order" } };
    const second = await accept(h, refund("evt_next", "charge.refund.updated", next), "refund");
    assert.equal(second.properties.value_minor, 150);
    assert.equal(second.properties.refund_minor, 150);
    assert.equal(second.properties.order_id, "pi_order");
    assert.notEqual(first.event_id, second.event_id);
    for (const type of ["refund.created", "refund.updated", "charge.refund.updated"]) {
      const replay = await send(h, refund("evt_replay_" + type, type, next));
      assert.deepEqual([replay.code, replay.json.status, replay.json.event_id], [202, "deduplicated", second.event_id]);
    }
  });

  it("waits for signed Stripe refund success without reserving the refund ID", async () => {
    const h = await provision("stripe");
    for (const status of ["pending", "requires_action", "failed", "canceled"]) {
      const res = await send(h, refund("evt_" + status, "refund.created", { status }));
      assert.deepEqual([res.code, res.json.status], [202, "ignored"]);
    }
    assert.equal((await t.db.select().from(events).where(eq(events.sourceId, h.id))).length, 0);
    const settled = refund("evt_success", "refund.updated", { payment_intent: null, charge: { id: "ch_order" } });
    const first = await accept(h, settled, "refund");
    assert.equal(first.properties.order_id, "ch_order");
    const other = await accept(h, refund("evt_other", "refund.created", {
      id: "re_other", metadata: { order_id: "merchant-order" },
    }), "refund");
    assert.equal(other.properties.order_id, "merchant-order");
    const denied = await provision("stripe", { default_consent_scope: "denied" });
    const gated = await accept(denied, settled, "refund");
    assert.equal(gated.properties.refund_id, undefined);
    assert.equal(gated.properties.order_id, undefined);
  });

  it("rejects malformed Stripe refund objects without inferring amounts from the charge", async () => {
    const h = hooks.stripe!;
    for (const fields of [
      { amount: 0 }, { amount: 0.5 }, { amount: "850" }, { amount: -1 },
      { amount: undefined, amount_refunded: 850 }, { object: "charge" }, { status: "other" },
      { currency: "US" }, { id: "" }, { payment_intent: null, charge: null },
    ]) {
      const res = await send(h, refund("evt_bad", "refund.created", fields));
      assert.equal(res.code, 400);
    }
  });

  it("maps Stripe checkout, invoice and subscription events", async () => {
    const h = hooks.stripe!;
    for (const [kind, name, fields, amount] of [
      ["checkout.session.completed", "purchase", { amount_total: 203 }, 203],
      ["invoice.paid", "purchase", {}, 581],
      ["customer.subscription.updated", "subscription_updated", {}, undefined],
      ["customer.subscription.deleted", "subscription_cancelled", {}, undefined],
    ] as const) {
      const body = stripe("evt_" + kind, kind, fields);
      const event = await accept(h, body, name);
      assert.equal(event.properties.value_minor, amount);
      assert.equal(event.properties.order_total_minor, kind === "checkout.session.completed" ? amount : undefined);
      assert.equal(event.properties.revenue_minor, undefined);
      assert.equal(event.identity.user_id, `stripe:${h.id}:cus_921`);
    }
  });

  it("maps helpdesk transitions and the four providers' re-engagements", async () => {
    for (const kind of ["gorgias", "zendesk"]) {
      const h = hooks[kind]!;
      await accept(h, ticket("created"), "support_ticket_created");
      for (const event of ["ticket.updated", "ticket.solved"]) {
        const body = ticket(event, event);
        await accept(h, { ...body, ticket: { ...body.ticket, status: "solved" } }, "support_ticket_resolved");
      }
    }
    for (const kind of mmps) {
      const e = await accept(hooks[kind]!, postback("retarget", "re-engagement"), "campaign_attributed");
      assert.equal(e.context.campaign?.name, "Summer");
      assert.equal(e.context.device?.id, "device_111");
    }
  });

  it("shares the source rate gate, ingress guard and tracking plan, with no implicit CDP DDL", async () => {
    const h = await provision("stripe", { rate_limit_per_minute: 1 });
    assert.equal((await send({ ...h, secret: "bad" }, stripe("rate"))).code, 401);
    assert.equal((await send(h, stripe("rate"))).code, 202);
    assert.equal((await send(h, stripe("second"))).code, 429);
    const guard = t.deps.ingressGuard!;
    t.deps.ingressGuard = { ...guard, sampleRates: { purchase: 0 } };
    assert.equal((await send(hooks.stripe!, stripe("guard"))).json.status, "dropped_guardrail");
    t.deps.ingressGuard = guard;
    const plan = await t.call("PUT", "/admin/v1/workspaces/shop/tracking-plans", { admin: true, body: {
      name: "orders", enforcement_mode: "quarantine", rules: { allow_unlisted_events: false, events: { page_view: {} } },
    } });
    assert.equal(plan.status, 200, plan.text);
    assert.equal((await send(hooks.stripe!, stripe("contract"))).json.status, "quarantined_contract");
    const tables = await t.db.execute(sql`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'cdp_%'`);
    assert.equal(tables.rows.length > 0, cdpEnabled);
    if (cdpEnabled) assert.ok((await t.db.execute(sql`SELECT 1 FROM cdp_events WHERE event_name='identify'`)).rows.length > 0);
  });
});

it("isolates webhook signing by workspace even when two destinations share a credential ref", async (ctx) => {
  const secret = randomBytes(24).toString("hex");
  const env: Record<string, string> = { CONNECTIONS_SHARED_WEBHOOK_SIGNING_SECRET: secret };
  const t = await createTestApp({ adapters: ADAPTERS, now: () => now, credentials: new EnvCredentialSource(env, { requireRef: true }) });
  ctx.after(() => t.drop());
  const provision = (slug: string) => seedWorkspace(t, { slug, scope: "marketing", destinations: [
    { type: "webhook", name: "hook", credentialRef: "shared", config: { url: `https://hooks.example.com/${slug}` } },
  ] });
  const owner = await provision("owner");
  const other = await provision("other");
  env[`CONNECTIONS_WS_${owner.workspaceId.toUpperCase().replaceAll("-", "_")}_SHARED_WEBHOOK_SIGNING_SECRET`] = secret;
  for (const workspace of [owner, other]) {
    const res = await t.call("POST", "/v1/track", { key: workspace.writeKey, body: evt({ occurred_at: at }) });
    assert.equal(res.json.results[0].status, "accepted");
  }

  await runWorkerOnce(t.deps);
  assert.deepEqual(t.vendor.requests.map(r => r.url), ["https://hooks.example.com/owner"]);
  const req = t.vendor.requests[0]!;
  assert.ok(verifyWebhookSignature(req.body, req.headers["x-archway-signature"], secret, { nowSec: seconds }).ok);
  const [blocked] = await t.db.select().from(destinations).where(eq(destinations.id, other.dests.hook!));
  assert.match(blocked!.pausedReason ?? "", /missing credentials/);
});

import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import {
  advanceCursorCheckpoint, connectorEventIdempotencyKey, createInitialCursor, CursorCheckpointSchema, DECLARATIVE_SOURCE_CONNECTORS,
  getSourceConnectorSpec, mapConnectorWebhook, planCursorReplay, SourceConnectorSpecSchema, verifyConnectorWebhook, verifyCursorCheckpoint,
} from "./index.ts";
import type { ConnectorMappedEvent, ConnectorMapResult, CursorCheckpoint, ReplayPlanResult, ReplayRecord } from "./index.ts";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const NOW_SEC = NOW.getTime() / 1000;
const SECRET = "whsec_connector_test_secret_0123456789";
const EMAIL = "ada.lovelace@example.com";
const PHONE = "+14155550123";

const stripeHeader = (body: string, t = NOW_SEC, secret = SECRET) =>
  `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const hubspotSign = (method: string, uri: string, body: string, ts: string, secret = SECRET) =>
  createHmac("sha256", secret).update(method + uri + body + ts).digest("base64");
const rechargeSign = (body: string, secret = SECRET) => createHash("sha256").update(secret + body).digest("hex");

function events(result: ConnectorMapResult): ConnectorMappedEvent[] {
  assert.ok(result.ok, result.ok ? "" : result.reason);
  return result.events;
}
function only(result: ConnectorMapResult): ConnectorMappedEvent {
  const list = events(result);
  assert.equal(list.length, 1);
  return list[0]!;
}
/** Raw identity data may appear in traits only. */
function assertPropertiesClean(list: ConnectorMappedEvent[]) {
  for (const e of list) {
    const text = JSON.stringify(e.properties);
    assert.ok(!text.includes("@"), `email in properties of ${e.eventName}`);
    assert.ok(!text.includes(PHONE) && !text.includes("Lovelace"), `PII in properties of ${e.eventName}`);
    for (const v of Object.values(e.properties)) assert.ok(v === null || ["string", "number", "boolean"].includes(typeof v));
  }
}

const stripeEvent = (type: string, object: Record<string, unknown>, id = "evt_" + type.replaceAll(".", "_")) =>
  ({ id, object: "event", type, created: NOW_SEC - 10, data: { object } });

describe("declarative specs", () => {
  it("every spec parses, and lookups refuse non-providers", () => {
    assert.deepEqual(DECLARATIVE_SOURCE_CONNECTORS.map((s) => s.provider), ["stripe", "hubspot", "recharge", "klaviyo", "attentive", "gorgias", "skio", "loop_subscriptions", "okendo", "yotpo", "smile_loyalty", "meta_lead_ads", "tiktok_lead_ads"]);
    for (const spec of DECLARATIVE_SOURCE_CONNECTORS) {
      SourceConnectorSpecSchema.parse(spec);
      assert.ok(spec.signature.toleranceSec <= 300);
    }
    assert.equal(getSourceConnectorSpec("hubspot")?.signature.scheme, "hubspot_v3");
    assert.equal(getSourceConnectorSpec("constructor"), undefined);
    assert.equal(getSourceConnectorSpec("shopify"), undefined);
  });
});

describe("stripe signature", () => {
  const body = JSON.stringify(stripeEvent("invoice.paid", { id: "in_1", object: "invoice", currency: "usd", amount_paid: 1200 }));
  const verify = (headers: Record<string, string>, raw = body, secret = SECRET) =>
    verifyConnectorWebhook("stripe", { secret, headers, rawBody: raw, now: NOW });

  it("accepts a valid signature and reports the signed time", () => {
    assert.deepEqual(verify({ "Stripe-Signature": stripeHeader(body) }), { ok: true, signedAt: NOW.toISOString() });
    assert.equal(verify({ "stripe-signature": stripeHeader(body, NOW_SEC - 300) }).ok, true);
  });
  it("accepts one valid v1 among several during a secret roll", () => {
    const valid = stripeHeader(body).split(",")[1]!;
    assert.equal(verify({ "stripe-signature": `t=${NOW_SEC},v1=${"0".repeat(64)},${valid}` }).ok, true);
  });
  it("rejects tampered, stale, missing, misencoded and unsigned deliveries", () => {
    assert.deepEqual(verify({ "stripe-signature": stripeHeader(body) }, body.replace("1200", "9900")), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify({ "stripe-signature": stripeHeader(body, NOW_SEC - 301) }), { ok: false, reason: "stale_timestamp" });
    assert.deepEqual(verify({ "stripe-signature": stripeHeader(body, NOW_SEC + 301) }), { ok: false, reason: "stale_timestamp" });
    assert.deepEqual(verify({}), { ok: false, reason: "missing_signature" });
    assert.deepEqual(verify({ "stripe-signature": "v1=" + "a".repeat(64) }), { ok: false, reason: "missing_timestamp" });
    const base64 = createHmac("sha256", SECRET).update(`${NOW_SEC}.${body}`).digest("base64");
    assert.deepEqual(verify({ "stripe-signature": `t=${NOW_SEC},v1=${base64}` }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ "stripe-signature": `t=${NOW_SEC},t=${NOW_SEC},v1=${"a".repeat(64)}` }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ "stripe-signature": stripeHeader(body, NOW_SEC, "other") }), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify({ "stripe-signature": stripeHeader(body) }, body, ""), { ok: false, reason: "missing_secret" });
  });
});

describe("stripe mapping", () => {
  const map = (payload: unknown) => mapConnectorWebhook("stripe", { payload });

  it("maps a succeeded payment intent to a purchase in minor units, email only in traits", () => {
    const e = only(map(stripeEvent("payment_intent.succeeded", {
      id: "pi_1", object: "payment_intent", currency: "eur", amount: 4999, amount_received: 4999, customer: "cus_1",
      receipt_email: EMAIL, customer_email: EMAIL, metadata: { order_id: "1001" },
    })));
    assert.equal(e.eventName, "purchase");
    assert.equal(e.eventKey, "purchase:pi_1");
    assert.deepEqual(e.properties, { currency: "EUR", order_id: "1001", value_minor: 4999, order_total_minor: 4999, customer_id: "cus_1", payment_intent_id: "pi_1" });
    assert.deepEqual(e.traits, { email: EMAIL });
    assert.equal(e.userId, "cus_1");
    assert.equal(e.occurredAt, new Date((NOW_SEC - 10) * 1000).toISOString());
    assertPropertiesClean([e]);
  });

  it("maps only settled refunds, keyed by refund so create and update are one fact", () => {
    const refund = (status: string, amount: unknown = 500) => ({ id: "re_1", object: "refund", status, amount, currency: "usd", payment_intent: "pi_9" });
    const a = only(map(stripeEvent("refund.updated", refund("succeeded"), "evt_a")));
    const b = only(map(stripeEvent("charge.refund.updated", refund("succeeded"), "evt_b")));
    assert.equal(a.eventKey, "refund:re_1");
    assert.equal(b.eventKey, a.eventKey);
    assert.deepEqual(a.properties, { currency: "USD", order_id: "pi_9", refund_id: "re_1", payment_intent_id: "pi_9", value_minor: 500, refund_minor: 500 });
    for (const status of ["pending", "failed", "canceled", "requires_action"]) {
      const r = map(stripeEvent("refund.updated", refund(status)));
      assert.ok(r.ok && r.events.length === 0 && r.ignored.length === 1, status);
    }
    assert.equal(map(stripeEvent("refund.updated", refund("succeeded", 12.5))).ok, false, "fractional minor units");
    assert.equal(map(stripeEvent("refund.updated", refund("succeeded", 0))).ok, false);
    assert.equal(map(stripeEvent("refund.updated", { ...refund("succeeded"), currency: undefined })).ok, false, "currency invariant");
    const withMetaOrder = only(map(stripeEvent("refund.updated", { ...refund("succeeded"), metadata: { order_id: "1001" } })));
    assert.equal(withMetaOrder.properties.order_id, "1001");
    assert.equal(withMetaOrder.properties.payment_intent_id, "pi_9");
  });

  it("emits exactly one purchase per sale across payment_intent, checkout.session, and minimal Basil+ invoice.paid", () => {
    const pi = only(map(stripeEvent("payment_intent.succeeded", {
      id: "pi_5000", object: "payment_intent", currency: "usd", amount_received: 5000, customer: "cus_1",
    })));
    assert.equal(pi.eventName, "purchase");
    assert.equal(pi.eventKey, "purchase:pi_5000");

    // Case 1: Checkout with client_reference_id emits stripe_checkout_completed (outside alias tables, no value_minor) without a second purchase.
    const checkoutClientRef = only(map(stripeEvent("checkout.session.completed", {
      id: "cs_1", object: "checkout.session", mode: "payment", payment_status: "paid",
      currency: "usd", amount_total: 5000, payment_intent: "pi_5000", client_reference_id: "order-77",
      customer_details: { email: EMAIL },
    })));
    assert.equal(checkoutClientRef.eventName, "stripe_checkout_completed");
    assert.equal(checkoutClientRef.eventKey, "checkout:cs_1");
    assert.deepEqual(checkoutClientRef.traits, { email: EMAIL });
    assert.equal(checkoutClientRef.properties.client_reference_id, "order-77");
    assert.equal(checkoutClientRef.properties.payment_intent_id, "pi_5000");
    assert.equal(checkoutClientRef.properties.session_amount_minor, 5000);
    assert.equal("value_minor" in checkoutClientRef.properties, false);
    const parsedCheckout = parseEvent({
      event_id: "checkout_cs_1", event_name: checkoutClientRef.eventName, type: checkoutClientRef.type,
      source: "server", occurred_at: checkoutClientRef.occurredAt, identity: {}, traits: checkoutClientRef.traits, properties: checkoutClientRef.properties,
    }, { now: NOW });
    assert.equal(parsedCheckout.ok, true);
    if (parsedCheckout.ok) assert.equal(parsedCheckout.event.event_name, "stripe_checkout_completed", "must not alias to purchase_observed");

    // Case 2: Checkout with metadata.order_id on session only emits stripe_checkout_completed, never a second purchase.
    const checkoutMetaOrder = only(map(stripeEvent("checkout.session.completed", {
      id: "cs_2", object: "checkout.session", mode: "payment", payment_status: "paid",
      currency: "usd", amount_total: 5000, payment_intent: "pi_5000", metadata: { order_id: "77" },
    })));
    assert.equal(checkoutMetaOrder.eventName, "stripe_checkout_completed");

    // Case 3: Subscription checkout + minimal 2025-03-31.basil+ invoice.paid (NO payment_intent, NO payments array!)
    // emits stripe_checkout_completed + invoice_paid (with invoice_amount_minor, no value_minor) + ONE purchase (from payment_intent.succeeded).
    const subCheckout = only(map(stripeEvent("checkout.session.completed", {
      id: "cs_sub_1", object: "checkout.session", mode: "subscription", payment_status: "paid",
      currency: "usd", amount_total: 5000, subscription: "sub_1", invoice: "in_1",
    })));
    assert.equal(subCheckout.eventName, "stripe_checkout_completed");
    const minimalBasilInvoice = only(map(stripeEvent("invoice.paid", {
      id: "in_basil_1", object: "invoice", currency: "usd", amount_paid: 5000, customer: "cus_1",
      parent: { type: "subscription_details", subscription_details: { subscription: "sub_basil_1" } },
    })));
    assert.equal(minimalBasilInvoice.eventName, "invoice_paid");
    assert.equal(minimalBasilInvoice.eventKey, "invoice:in_basil_1");
    assert.equal(minimalBasilInvoice.properties.subscription_id, "sub_basil_1");
    assert.equal(minimalBasilInvoice.properties.invoice_amount_minor, 5000);
    assert.equal("value_minor" in minimalBasilInvoice.properties, false);

    // Guest PaymentIntent with receipt_email carries buyer email in traits.
    const piReceipt = only(map(stripeEvent("payment_intent.succeeded", {
      id: "pi_guest_rcpt", object: "payment_intent", currency: "usd", amount_received: 2500, receipt_email: EMAIL,
    })));
    assert.deepEqual(piReceipt.traits, { email: EMAIL });

    const allEvents = [pi, checkoutClientRef, checkoutMetaOrder, subCheckout, minimalBasilInvoice];
    assert.equal(allEvents.filter((e) => e.eventName === "purchase").length, 1);

    // Refund without metadata.order_id matches payment_intent.succeeded's order_id.
    const refund = only(map(stripeEvent("refund.updated", {
      id: "re_5000", object: "refund", status: "succeeded", amount: 5000, currency: "usd", payment_intent: "pi_5000",
    })));
    assert.equal(refund.properties.order_id, pi.properties.order_id);
  });

  it("maps invoices, subscriptions and paid checkout sessions", () => {
    const invoice = only(map(stripeEvent("invoice.paid", { id: "in_1", object: "invoice", currency: "usd", amount_paid: 1200, subscription: "sub_1", customer: "cus_1" })));
    assert.deepEqual([invoice.eventName, invoice.properties.invoice_amount_minor, invoice.properties.subscription_id], ["invoice_paid", 1200, "sub_1"]);

    const sub = { id: "sub_1", object: "subscription", status: "active", customer: "cus_1", items: { data: [{ price: { recurring: { interval: "month", interval_count: 1 } } }] } };
    assert.deepEqual(
      ["created", "updated", "deleted"].map((k) => only(map(stripeEvent(`customer.subscription.${k}`, sub))).eventName),
      ["subscription_created", "subscription_updated", "subscription_cancelled"],
    );
    assert.deepEqual(only(map(stripeEvent("customer.subscription.created", sub))).properties, { subscription_id: "sub_1", customer_id: "cus_1", status: "active", interval: "month", interval_count: 1 });

    const session = { id: "cs_1", object: "checkout.session", currency: "jpy", amount_total: 3000, payment_status: "paid", payment_intent: "pi_2", customer_details: { email: EMAIL, phone: PHONE } };
    const paid = only(map(stripeEvent("checkout.session.completed", session)));
    assert.deepEqual([paid.eventName, paid.eventKey, paid.properties.currency, paid.properties.session_amount_minor], ["stripe_checkout_completed", "checkout:cs_1", "JPY", 3000]);
    assert.deepEqual(paid.traits, { email: EMAIL });
    const unpaid = map(stripeEvent("checkout.session.completed", { ...session, payment_status: "unpaid" }));
    assert.ok(unpaid.ok && unpaid.events.length === 0);
    assertPropertiesClean([invoice, paid]);
  });

  it("ignores other types and rejects malformed events", () => {
    const other = map(stripeEvent("charge.succeeded", { id: "ch_1", object: "charge" }));
    assert.ok(other.ok && other.events.length === 0 && other.ignored[0]!.reason.includes("charge.succeeded"));
    assert.equal(map({ object: "event", type: "invoice.paid" }).ok, false);
    assert.equal(map([]).ok, false);
    assert.equal(map(stripeEvent("invoice.paid", { id: "in_1", object: "invoice", currency: "usd", amount_paid: "12.00" })).ok, false);
  });
});

describe("hubspot signature", () => {
  const uri = "https://hooks.example.com/v1/sources/connectors/hubspot/src?x=1";
  const body = JSON.stringify([{ eventId: 1, subscriptionType: "contact.creation", objectId: 7, occurredAt: NOW.getTime() }]);
  const ts = String(NOW.getTime());
  const verify = (headers: Record<string, string>, raw = body, extra: { uri?: string; method?: string } = {}) =>
    verifyConnectorWebhook("hubspot", { secret: SECRET, headers, rawBody: raw, now: NOW, method: extra.method ?? "POST", uri: extra.uri ?? uri });

  it("accepts a valid v3 signature", () => {
    const r = verify({ "X-HubSpot-Signature-v3": hubspotSign("POST", uri, body, ts), "X-HubSpot-Request-Timestamp": ts });
    assert.deepEqual(r, { ok: true, signedAt: NOW.toISOString() });
  });
  it("signs the decoded URI, as HubSpot does", () => {
    const encoded = "https://hooks.example.com/v1/sources%3Aa?email=a%40b";
    const decoded = "https://hooks.example.com/v1/sources:a?email=a@b";
    assert.equal(verify({ "x-hubspot-signature-v3": hubspotSign("POST", decoded, body, ts), "x-hubspot-request-timestamp": ts }, body, { uri: encoded }).ok, true);
  });
  it("fails closed on tampering, staleness, missing headers and wrong encoding", () => {
    const sig = hubspotSign("POST", uri, body, ts);
    assert.deepEqual(verify({ "x-hubspot-signature-v3": sig, "x-hubspot-request-timestamp": ts }, body.replace("7", "8")), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify({ "x-hubspot-signature-v3": sig, "x-hubspot-request-timestamp": ts }, body, { method: "PUT" }), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify({ "x-hubspot-signature-v3": sig, "x-hubspot-request-timestamp": ts }, body, { uri: uri + "&y=2" }), { ok: false, reason: "signature_mismatch" });
    const old = String(NOW.getTime() - 301_000);
    assert.deepEqual(verify({ "x-hubspot-signature-v3": hubspotSign("POST", uri, body, old), "x-hubspot-request-timestamp": old }), { ok: false, reason: "stale_timestamp" });
    assert.deepEqual(verify({ "x-hubspot-signature-v3": sig }), { ok: false, reason: "missing_timestamp" });
    assert.deepEqual(verify({ "x-hubspot-signature-v3": sig, "x-hubspot-request-timestamp": "yesterday" }), { ok: false, reason: "missing_timestamp" });
    assert.deepEqual(verify({ "x-hubspot-request-timestamp": ts }), { ok: false, reason: "missing_signature" });
    const hex = createHmac("sha256", SECRET).update("POST" + uri + body + ts).digest("hex");
    assert.deepEqual(verify({ "x-hubspot-signature-v3": hex, "x-hubspot-request-timestamp": ts }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ "x-hubspot-signature-v3": sig, "x-hubspot-request-timestamp": ts }, body, { uri: "" }), { ok: false, reason: "malformed_signature" });
  });
});

describe("hubspot mapping", () => {
  const at = NOW.getTime() - 5_000;
  const e = (over: Record<string, unknown>) => ({ eventId: 100, portalId: 9, occurredAt: at, objectId: 42, ...over });

  it("maps a batch, ignores bad or unmapped entries without failing it", () => {
    const result = mapConnectorWebhook("hubspot", { payload: [
      e({ eventId: 1, subscriptionType: "contact.creation" }),
      e({ eventId: 2, subscriptionType: "contact.propertyChange", propertyName: "email", propertyValue: EMAIL }),
      e({ eventId: 3, subscriptionType: "contact.propertyChange", propertyName: "hs_email_optout", propertyValue: "true" }),
      e({ eventId: 4, subscriptionType: "contact.propertyChange", propertyName: "hs_email_optout_12345", propertyValue: "false" }),
      e({ eventId: 5, subscriptionType: "contact.propertyChange", propertyName: "favorite_color", propertyValue: "teal" }),
      e({ eventId: 6, subscriptionType: "deal.creation", objectId: 77 }),
      "not an event",
      e({ eventId: 8, subscriptionType: "company.creation" }),
    ] });
    const list = events(result);
    assert.deepEqual(list.map((x) => x.eventName), ["customer_created", "identify", "identify", "identify", "deal_created"]);
    assert.deepEqual(list[1]!.traits, { email: EMAIL });
    assert.deepEqual(list[2]!.consent, { email_marketing: "unsubscribed" });
    assert.deepEqual(list[3]!.consent, { email_marketing: "unknown" }, "not opted out is not consent");
    assert.deepEqual(list[4]!.properties, { deal_id: "77" });
    assert.equal(list[4]!.userId, undefined, "a deal is not a person");
    assert.ok(result.ok && result.ignored.map((i) => i.index).join() === "4,6,7");
    assert.equal(list[0]!.occurredAt, new Date(at).toISOString());
    assertPropertiesClean(list);
  });

  it("converts closed-won revenue to integer minor units with its currency, once per deal", () => {
    const won = (amount: unknown, code: unknown, eventId = 9) =>
      mapConnectorWebhook("hubspot", { payload: [e({ eventId, subscriptionType: "deal.propertyChange", propertyName: "dealstage", propertyValue: "closedwon", properties: { amount, deal_currency_code: code } })] });
    const usd = only(won("1234.5", "usd"));
    assert.deepEqual(usd.properties, { currency: "USD", order_id: "hubspot_deal_42", deal_id: "42", value_minor: 123450, order_total_minor: 123450 });
    assert.equal(usd.eventKey, "deal_won:42");
    assert.equal(only(won("1234.5", "usd", 10)).eventKey, usd.eventKey);
    assert.equal(only(won(0.3, "USD")).properties.value_minor, 30, "no float drift");
    assert.equal(only(won("1234", "JPY")).properties.value_minor, 1234);
    assert.equal(only(won("1.234", "KWD")).properties.value_minor, 1234);
    for (const [amount, code] of [[undefined, "USD"], ["12.00", undefined], ["twelve", "USD"], ["-5", "USD"], ["12.00", "dollars"]]) {
      const r = won(amount, code);
      assert.ok(r.ok && r.events.length === 0 && r.ignored.length === 1, `${amount} ${code}`);
    }
    const stage = only(mapConnectorWebhook("hubspot", { payload: [e({ subscriptionType: "deal.propertyChange", propertyName: "dealstage", propertyValue: "presentationscheduled" })] }));
    assert.deepEqual([stage.eventName, stage.properties.stage], ["deal_stage_changed", "presentationscheduled"]);
  });

  it("rejects a body that is not an event list", () => {
    assert.equal(mapConnectorWebhook("hubspot", { payload: [] }).ok, false);
    assert.equal(mapConnectorWebhook("hubspot", { payload: "x" }).ok, false);
  });
});

const rechargeAt = new Date(NOW.getTime() - 60_000).toISOString();

describe("recharge signature", () => {
  const body = JSON.stringify({ charge: { id: 5, updated_at: rechargeAt, currency: "USD", total_price: "10.00" } });
  const verify = (headers: Record<string, string>, raw = body) => verifyConnectorWebhook("recharge", { secret: SECRET, headers, rawBody: raw, now: NOW });

  it("accepts a valid signature, in either hex case", () => {
    assert.deepEqual(verify({ "X-Recharge-Hmac-Sha256": rechargeSign(body) }), { ok: true, signedAt: rechargeAt });
    assert.equal(verify({ "x-recharge-hmac-sha256": rechargeSign(body).toUpperCase() }).ok, true);
    assert.equal(verifyConnectorWebhook("recharge", { secret: SECRET, headers: new Headers({ "x-recharge-hmac-sha256": rechargeSign(body) }), rawBody: new TextEncoder().encode(body), now: NOW }).ok, true);
  });
  it("reads an offsetless timestamp as UTC", () => {
    const raw = JSON.stringify({ customer: { id: 1, updated_at: rechargeAt.replace(".000Z", "") } });
    assert.deepEqual(verify({ "x-recharge-hmac-sha256": rechargeSign(raw) }, raw), { ok: true, signedAt: rechargeAt });
  });
  it("fails closed on tampering, staleness, missing header, wrong encoding and unreadable bodies", () => {
    assert.deepEqual(verify({ "x-recharge-hmac-sha256": rechargeSign(body) }, body.replace("10.00", "1.00")), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify({ "x-recharge-hmac-sha256": createHmac("sha256", SECRET).update(body).digest("hex") }), { ok: false, reason: "signature_mismatch" });
    const stale = JSON.stringify({ charge: { id: 5, updated_at: new Date(NOW.getTime() - 301_000).toISOString() } });
    assert.deepEqual(verify({ "x-recharge-hmac-sha256": rechargeSign(stale) }, stale), { ok: false, reason: "stale_timestamp" });
    const untimed = JSON.stringify({ charge: { id: 5 } });
    assert.deepEqual(verify({ "x-recharge-hmac-sha256": rechargeSign(untimed) }, untimed), { ok: false, reason: "missing_timestamp" });
    assert.deepEqual(verify({}), { ok: false, reason: "missing_signature" });
    const base64 = createHash("sha256").update(SECRET + body).digest("base64");
    assert.deepEqual(verify({ "x-recharge-hmac-sha256": base64 }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ "x-recharge-hmac-sha256": rechargeSign("not json") }, "not json"), { ok: false, reason: "invalid_payload" });
  });
});

describe("recharge mapping", () => {
  const map = (topic: string, payload: unknown) => mapConnectorWebhook("recharge", { topic, payload });
  const sub = { id: 31, customer_id: 8, status: "ACTIVE", price: "19.99", quantity: 2, currency: "usd", order_interval_unit: "month", order_interval_frequency: "1", updated_at: rechargeAt, email: EMAIL };

  it("maps subscription lifecycle with exact minor-unit money", () => {
    const created = only(map("subscription/created", { subscription: sub }));
    assert.deepEqual(created.properties, { subscription_id: "31", customer_id: "8", status: "ACTIVE", interval: "month", interval_count: 1, currency: "USD", value_minor: 3998 });
    assert.equal(created.eventKey, "subscription:31:created");
    assert.deepEqual(created.traits, { email: EMAIL });
    const updated = only(map("subscription/updated", { subscription: sub }));
    assert.equal(updated.eventKey, `subscription:31:updated:${rechargeAt}`);
    const cancelled = only(map("subscription/cancelled", { subscription: { ...sub, cancellation_reason: "Too expensive", cancelled_at: rechargeAt } }));
    assert.deepEqual([cancelled.eventName, cancelled.properties.reason], ["subscription_cancelled", "Too expensive"]);
    const cancelledByStatus = only(map("subscription/cancelled", { subscription: { ...sub, status: "CANCELLED" } }));
    assert.equal(cancelledByStatus.eventName, "subscription_cancelled");
    const spoofedCancel = map("subscription/cancelled", { subscription: sub });
    assert.ok(spoofedCancel.ok && spoofedCancel.events.length === 0 && spoofedCancel.ignored.length === 1, "active subscription without cancelled_at must be ignored");
  });

  it("maps paid and refunded charges without floating-point math", () => {
    const charge = { id: 900, customer_id: 8, currency: "USD", total_price: "0.30", subtotal_price: "0.10", total_tax: "0.20", total_refunds: "0.00", updated_at: rechargeAt, processed_at: rechargeAt, email: EMAIL, external_order_id: { ecommerce: "5551" } };
    const paid = only(map("charge/paid", { charge }));
    assert.deepEqual(paid.properties, {
      currency: "USD", order_id: "recharge_charge_900", charge_id: "900", customer_id: "8", ecommerce_order_id: "5551",
      value_minor: 30, order_total_minor: 30, subtotal_minor: 10, tax_minor: 20,
    });
    assert.equal(only(map("charge/paid", { charge: { ...charge, status: "SUCCESS" } })).eventName, "purchase");
    assert.equal(only(map("charge/paid", { charge: { ...charge, status: "paid" } })).eventName, "purchase");
    for (const nonPaidStatus of ["REFUNDED", "PARTIALLY_REFUNDED", "ERROR", "QUEUED", "SKIPPED", "FAILED"]) {
      const ignored = map("charge/paid", { charge: { ...charge, status: nonPaidStatus } });
      assert.ok(ignored.ok && ignored.events.length === 0 && ignored.ignored.length === 1, `charge/paid with status ${nonPaidStatus} must be ignored`);
    }
    const first = only(map("charge/refunded", { charge: { ...charge, status: "partially_refunded", total_refunds: "0.10" } }));
    const second = only(map("charge/refunded", { charge: { ...charge, status: "refunded", total_refunds: "0.30" } }));
    assert.deepEqual([first.properties.cumulative_refund_minor, second.properties.cumulative_refund_minor], [10, 30]);
    assert.notEqual(first.eventKey, second.eventKey);
    assert.equal(map("charge/refunded", { charge }).ok, false, "no refund yet");
    assert.equal(map("charge/paid", { charge: { ...charge, currency: undefined } }).ok, false);
    assert.equal(map("charge/paid", { charge: { ...charge, total_price: "1e3" } }).ok, false);
    assertPropertiesClean([paid, first, second]);
  });

  it("maps customer updates to traits and channel consent", () => {
    const customer = { id: 8, email: EMAIL, phone: PHONE, first_name: "Ada", last_name: "Lovelace", accepts_marketing: true, sms_marketing_consent: { state: "unsubscribed" }, updated_at: rechargeAt };
    const e = only(map("customer/updated", { customer }));
    assert.equal(e.type, "identify");
    assert.deepEqual(e.traits, { email: EMAIL, phone: PHONE, first_name: "Ada", last_name: "Lovelace" });
    assert.deepEqual(e.consent, { email_marketing: "subscribed", sms_marketing: "unsubscribed" });
    assert.deepEqual(only(map("customer/updated", { customer: { id: 8, updated_at: rechargeAt } })).consent, { email_marketing: "unknown", sms_marketing: "unknown" });
    assertPropertiesClean([e]);
  });

  it("ignores other topics and needs the topic header", () => {
    const r = map("order/created", { order: { id: 1 } });
    assert.ok(r.ok && r.events.length === 0);
    assert.equal(mapConnectorWebhook("recharge", { payload: { charge: {} } }).ok, false);
    assert.equal(map("charge/paid", { subscription: sub }).ok, false);
  });
});

describe("cursor replay", () => {
  const scope = { workspaceId: "ws_1", sourceId: "src_1", provider: "stripe" as const };
  const at = (min: number) => new Date(NOW.getTime() + min * 60_000).toISOString();
  const rec = (eventKey: string, minute: number): ReplayRecord => ({ eventKey, cursorAt: at(minute) });
  const plan = (checkpoint: CursorCheckpoint, records: ReplayRecord[], window = {}) => {
    const r = planCursorReplay({ checkpoint, records, window });
    assert.ok(r.ok, r.ok ? "" : r.reason);
    return r as Extract<ReplayPlanResult, { ok: true }>;
  };
  const keyOf = (eventKey: string) => connectorEventIdempotencyKey({ ...scope, eventKey });

  it("derives the idempotency key as sha256(workspaceId:sourceId:provider:eventKey)", () => {
    assert.equal(keyOf("refund:re_1"), createHash("sha256").update("ws_1:src_1:stripe:refund:re_1").digest("hex"));
    assert.notEqual(keyOf("refund:re_1"), connectorEventIdempotencyKey({ ...scope, sourceId: "src_2", eventKey: "refund:re_1" }));
  });

  it("re-running a window emits nothing twice", () => {
    const records = [rec("a", 1), rec("b", 2), rec("c", 3)];
    const first = plan(createInitialCursor(scope), records);
    assert.equal(first.emit.length, 3);
    const second = plan(first.nextCheckpoint, records);
    assert.equal(second.emit.length, 0);
    assert.deepEqual(second.suppressed.map((s) => s.reason), ["duplicate", "duplicate", "duplicate"]);
    assert.deepEqual(second.nextCheckpoint, first.nextCheckpoint, "a no-op replay leaves the checkpoint as it was");
  });

  it("orders out-of-order records by cursor and suppresses duplicates inside one slice", () => {
    const r = plan(createInitialCursor(scope), [rec("c", 3), rec("a", 1), rec("b", 2), rec("a", 1)]);
    assert.deepEqual(r.emit.map((e) => e.index), [1, 2, 0]);
    assert.deepEqual(r.suppressed, [{ index: 3, idempotencyKey: keyOf("a"), reason: "duplicate" }]);
    assert.equal(r.nextCheckpoint.cursorTimestamp, at(3));
    assert.equal(r.nextCheckpoint.cursorId, keyOf("c"));
  });

  it("emits a late record inside the late window once, and suppresses one behind the floor", () => {
    const start = createInitialCursor({ ...scope, lateWindowSec: 3600 });
    const first = plan(start, [rec("new", 120)]);
    const late = plan(first.nextCheckpoint, [rec("late", 90), rec("ancient", 30)]);
    assert.deepEqual(late.emit.map((e) => e.index), [0]);
    assert.deepEqual(late.suppressed.map((s) => [s.index, s.reason]), [[1, "behind_checkpoint"]]);
    assert.equal(late.nextCheckpoint.cursorTimestamp, at(120), "the cursor never moves backwards");
    assert.equal(plan(late.nextCheckpoint, [rec("late", 90), rec("new", 120)]).emit.length, 0);
  });

  it("bounds a slice by since, until and limit, and defers the rest to the next slice", () => {
    const records = [rec("a", 1), rec("b", 2), rec("c", 3), rec("d", 4), rec("e", 10)];
    const first = plan(createInitialCursor(scope), records, { since: at(1), until: at(10), limit: 2 });
    assert.deepEqual(first.emit.map((e) => e.index), [0, 1]);
    assert.deepEqual(first.deferred, [2, 3]);
    assert.deepEqual(first.suppressed.map((s) => [s.index, s.reason]), [[4, "out_of_window"]]);
    const second = plan(first.nextCheckpoint, records, { since: at(1), until: at(10), limit: 2 });
    assert.deepEqual(second.emit.map((e) => e.index), [2, 3]);
    assert.deepEqual(second.deferred, []);
    const all = [...first.emit, ...second.emit].map((e) => e.idempotencyKey);
    assert.equal(new Set(all).size, all.length);
    assert.equal(planCursorReplay({ checkpoint: createInitialCursor(scope), records, window: { since: at(5), until: at(1) } }).ok, false);
    assert.equal(planCursorReplay({ checkpoint: createInitialCursor(scope), records, window: { limit: 0 } }).ok, false);
  });

  it("marks records without a usable cursor", () => {
    const r = plan(createInitialCursor(scope), [{ eventKey: "x", cursorAt: "yesterday" }, { eventKey: "", cursorAt: at(1) }]);
    assert.deepEqual(r.suppressed.map((s) => s.reason), ["invalid_cursor", "invalid_cursor"]);
  });

  it("detects a tampered checkpoint and refuses to plan or advance from it", () => {
    const good = plan(createInitialCursor(scope), [rec("a", 1)]).nextCheckpoint;
    assert.equal(verifyCursorCheckpoint(good).ok, true);
    const rewound = { ...good, cursorTimestamp: at(-100) };
    assert.deepEqual(verifyCursorCheckpoint(rewound), { ok: false, reason: "checkpoint_tampered" });
    assert.deepEqual(verifyCursorCheckpoint({ ...good, recent: [] }), { ok: false, reason: "checkpoint_tampered" });
    assert.deepEqual(verifyCursorCheckpoint({ ...good, extra: 1 }), { ok: false, reason: "checkpoint_invalid" });
    assert.deepEqual(planCursorReplay({ checkpoint: rewound, records: [rec("a", 1)] }), { ok: false, reason: "checkpoint_tampered" });
    assert.throws(() => advanceCursorCheckpoint(rewound, []), /checkpoint_tampered/);
  });

  it("keeps the checkpoint free of provider ids and personal data", () => {
    const eventKeys = [`purchase:${EMAIL}`, "refund:re_secret_123", "customer:8:2026"];
    const checkpoint = plan(createInitialCursor(scope), eventKeys.map((k, i) => rec(k, i))).nextCheckpoint;
    const text = JSON.stringify(checkpoint);
    for (const k of [...eventKeys, EMAIL, "re_secret_123"]) assert.ok(!text.includes(k), `checkpoint leaks ${k}`);
    CursorCheckpointSchema.parse(checkpoint);
  });

  it("advances monotonically and is deterministic", () => {
    const base = createInitialCursor(scope);
    const forward = advanceCursorCheckpoint(base, [{ timestamp: at(5), id: keyOf("x") }]);
    const back = advanceCursorCheckpoint(forward, [{ timestamp: at(1), id: keyOf("y") }]);
    assert.equal(back.cursorTimestamp, at(5));
    assert.deepEqual(advanceCursorCheckpoint(base, [{ timestamp: at(5), id: keyOf("x") }]), forward);
  });
});

describe("end to end: map then replay", () => {
  it("a redelivered Stripe refund under a new event id emits once", () => {
    const refund = { id: "re_7", object: "refund", status: "succeeded", amount: 250, currency: "gbp", payment_intent: "pi_7" };
    const deliveries = [stripeEvent("refund.updated", refund, "evt_1"), stripeEvent("charge.refund.updated", refund, "evt_2")]
      .flatMap((payload) => events(mapConnectorWebhook("stripe", { payload })));
    const r = planCursorReplay({ checkpoint: createInitialCursor({ workspaceId: "w", sourceId: "s", provider: "stripe" }), records: deliveries });
    assert.ok(r.ok);
    assert.deepEqual([r.emit.length, r.suppressed[0]?.reason], [1, "duplicate"]);
  });

  it("verifies Recharge modern X-Recharge-Webhook-Signature timestamp-bound HMAC-SHA256 alongside legacy SHA-256", () => {
    const body = JSON.stringify({ subscription: { id: 99, customer_id: 7, status: "active", price: "29.00", currency: "USD", quantity: 1, updated_at: NOW.toISOString() } });
    const ts = String(Math.floor(NOW.getTime() / 1000));
    const sig = createHmac("sha256", SECRET).update(`${ts}.${body}`).digest("hex");
    const ok = verifyConnectorWebhook("recharge", {
      secret: SECRET,
      headers: { "x-recharge-webhook-signature": `t=${ts},v1=${sig}`, "x-recharge-webhook-timestamp": ts },
      rawBody: body,
      now: NOW,
    });
    assert.equal(ok.ok, true);
    const badSig = verifyConnectorWebhook("recharge", {
      secret: SECRET,
      headers: { "x-recharge-webhook-signature": `t=${ts},v1=${"0".repeat(64)}` },
      rawBody: body,
      now: NOW,
    });
    assert.deepEqual(badSig, { ok: false, reason: "signature_mismatch" });
    const staleTs = String(Math.floor(NOW.getTime() / 1000) - 600);
    const staleSig = createHmac("sha256", SECRET).update(`${staleTs}.${body}`).digest("hex");
    assert.deepEqual(
      verifyConnectorWebhook("recharge", {
        secret: SECRET,
        headers: { "x-recharge-webhook-signature": `t=${staleTs},v1=${staleSig}` },
        rawBody: body,
        now: NOW,
      }),
      { ok: false, reason: "stale_timestamp" },
    );
    assert.deepEqual(
      verifyConnectorWebhook("recharge", {
        secret: SECRET,
        headers: { "x-recharge-webhook-signature": `t=${ts},v1=${sig}`, "x-recharge-webhook-timestamp": staleTs },
        rawBody: body,
        now: NOW,
      }),
      { ok: false, reason: "malformed_signature" },
    );
  });
});

// ---- Klaviyo, Attentive and Gorgias -------------------------------------------------------------------------------------------------------

const hmacHex = (...parts: string[]) => parts.reduce((h, p) => h.update(p), createHmac("sha256", SECRET)).digest("hex");
const iso = (offsetSec: number) => new Date(NOW.getTime() + offsetSec * 1000).toISOString();
const planOf = (provider: "klaviyo" | "attentive" | "gorgias", list: ConnectorMappedEvent[]) => {
  const cp = createInitialCursor({ workspaceId: "w", sourceId: "s", provider });
  const first = planCursorReplay({ checkpoint: cp, records: list });
  assert.ok(first.ok);
  // Two topics that report one opt-out (same subscriber, channel and time) share a key and emit once.
  assert.equal(first.emit.length, new Set(list.map((e) => e.eventKey)).size);
  const again = planCursorReplay({ checkpoint: first.nextCheckpoint, records: list });
  assert.ok(again.ok);
  assert.equal(again.emit.length, 0);
};
/** Opt-out only: no mapped event may say subscribed, whatever the body claims. */
const assertNoSubscribed = (list: ConnectorMappedEvent[]) => {
  for (const e of list) for (const state of Object.values(e.consent ?? {})) assert.notEqual(state, "subscribed", e.eventName);
  assert.ok(!JSON.stringify(list.map((e) => e.properties)).includes("\"subscribed\""));
};

describe("klaviyo signature", () => {
  const body = JSON.stringify({ topic: "email.unsubscribed", id: "k1", occurred_at: iso(-5), profile: { id: "p1" } });
  const stamp = String(NOW_SEC - 10);
  const verify = (headers: Record<string, string>, raw = body) => verifyConnectorWebhook("klaviyo", { secret: SECRET, headers, rawBody: raw, now: NOW });
  const signed = (ts = stamp, raw = body) => ({ "Klaviyo-Signature": hmacHex(raw, ts), "klaviyo-timestamp": ts });

  it("accepts body + timestamp with no separator, in seconds or ISO, hex in either case", () => {
    assert.deepEqual(verify(signed()), { ok: true, signedAt: iso(-10) });
    assert.deepEqual(verify(signed(iso(-20))), { ok: true, signedAt: iso(-20) });
    assert.equal(verify({ ...signed(), "klaviyo-signature": hmacHex(body, stamp).toUpperCase() }).ok, true);
    assert.equal(verifyConnectorWebhook("klaviyo", { secret: SECRET, headers: new Headers(signed()), rawBody: new TextEncoder().encode(body), now: NOW }).ok, true);
    assert.equal(verify({ "klaviyo-signature": createHmac("sha256", SECRET).update(`${body}.${stamp}`).digest("hex"), "klaviyo-timestamp": stamp }).ok, false);
  });
  it("fails closed with the fixed reasons", () => {
    assert.deepEqual(verify(signed(), body.replace("k1", "k2")), { ok: false, reason: "signature_mismatch" });
    assert.deepEqual(verify(signed(String(NOW_SEC - 301))), { ok: false, reason: "stale_timestamp" });
    assert.deepEqual(verify(signed(String(NOW_SEC + 301))), { ok: false, reason: "stale_timestamp" });
    assert.deepEqual(verify({ "klaviyo-timestamp": stamp }), { ok: false, reason: "missing_signature" });
    assert.deepEqual(verify({ "klaviyo-signature": "zz" + "a".repeat(62), "klaviyo-timestamp": stamp }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ "klaviyo-signature": Buffer.from(hmacHex(body, stamp), "hex").toString("base64"), "klaviyo-timestamp": stamp }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ "klaviyo-signature": hmacHex(body, stamp) }), { ok: false, reason: "missing_timestamp" });
    assert.deepEqual(verify({ "klaviyo-signature": hmacHex(body, "soon"), "klaviyo-timestamp": "soon" }), { ok: false, reason: "missing_timestamp" });
    assert.deepEqual(verifyConnectorWebhook("klaviyo", { secret: "", headers: signed(), rawBody: body, now: NOW }), { ok: false, reason: "missing_secret" });
    assert.deepEqual(verify({ "klaviyo-signature": hmacHex(body, "1" + stamp), "klaviyo-timestamp": stamp }), { ok: false, reason: "signature_mismatch" });
  });
});

describe("klaviyo mapping", () => {
  const map = (payload: unknown, topic?: string) => mapConnectorWebhook("klaviyo", { payload, topic });
  const entry = (topic: string, extra: Record<string, unknown> = {}) =>
    ({ topic, id: `evt_${topic}`, occurred_at: iso(-30), profile: { id: "p1", email: EMAIL, phone_number: PHONE }, ...extra });

  it("maps every opt-out topic to consent_updated, unsubscribed only", () => {
    const email = ["email.unsubscribed", "Unsubscribed"];
    const sms = ["sms.unsubscribed", "Unsubscribed from SMS"];
    for (const t of email) {
      const e = only(map(entry(t)));
      assert.deepEqual([e.eventName, e.type, e.consent], ["consent_updated", "track", { email_marketing: "unsubscribed" }], t);
      assert.deepEqual(e.properties, { provider: "klaviyo", consent_channel: "email", consent_status: "unsubscribed", profile_id: "p1", source_event_id: `evt_${t}` });
      assert.deepEqual([e.userId, e.traits], ["p1", { email: EMAIL, phone: PHONE }]);
    }
    for (const t of sms) {
      const e = only(map(entry(t)));
      assert.deepEqual([e.eventName, e.consent, e.properties.consent_channel], ["consent_updated", { sms_marketing: "unsubscribed" }, "sms"], t);
    }
    assert.equal(only(map(entry("SMS.UNSUBSCRIBED"))).eventName, "consent_updated");
  });
  it("maps a spam complaint to consent_updated with email_marketing suppressed", () => {
    const e = only(map(entry("Marked Email as Spam")));
    assert.deepEqual([e.eventName, e.type, e.consent], ["consent_updated", "track", { email_marketing: "suppressed" }]);
    assert.deepEqual(e.properties, { provider: "klaviyo", consent_channel: "email", consent_status: "suppressed", profile_id: "p1", source_event_id: "evt_Marked Email as Spam" });
    assert.deepEqual([e.userId, e.traits], ["p1", { email: EMAIL, phone: PHONE }]);
  });
  it("maps a bounce to message_bounced with no consent: soft only when Klaviyo says soft, else hard", () => {
    const bounced = (extra: Record<string, unknown>) => only(map(entry("Bounced Email", extra)));
    for (const extra of [{ bounce_type: "soft" }, { bounce_type: "Soft Bounce" }, { type: "SOFT_BOUNCE" }, { properties: { bounce_type: "soft-bounce" } }, { properties: { "Bounce Type": "Soft" } }, { properties: { type: "softbounce" } }]) {
      const e = bounced(extra);
      assert.deepEqual([e.eventName, e.type, e.consent], ["message_bounced", "track", undefined], JSON.stringify(extra));
      assert.deepEqual(e.properties, { provider: "klaviyo", channel: "email", bounce_type: "soft", profile_id: "p1", source_event_id: "evt_Bounced Email" });
    }
    for (const extra of [{}, { bounce_type: "hard" }, { bounce_type: "hard", type: "soft" }, { type: "event" }, { properties: { bounce_type: "Hard Bounce" } }, { bounce_type: "softer" }]) {
      const e = bounced(extra);
      assert.deepEqual([e.eventName, e.consent, e.properties.bounce_type, e.properties.channel], ["message_bounced", undefined, "hard", "email"], JSON.stringify(extra));
    }
    const route = (topic: string) => getSourceConnectorSpec("klaviyo")!.events.find((r) => r.topic === topic);
    assert.equal(route("Bounced Email")?.eventName, "message_bounced");
    assert.equal(route("Marked Email as Spam")?.eventName, "consent_updated");
    assert.match(route("Marked Email as Spam")!.description, /suppressed/);
  });
  it("maps opens and clicks with their campaign, flow and message ids", () => {
    const campaign = { campaign_id: "c1", flow_id: 9, properties: { message_id: "m1" } };
    assert.deepEqual(only(map(entry("email.opened", campaign))).properties, { channel: "email", profile_id: "p1", campaign_id: "c1", flow_id: "9", message_id: "m1" });
    assert.equal(only(map(entry("email.opened"))).eventName, "message_opened");
    assert.deepEqual(only(map(entry("email.clicked"))).properties, { channel: "email", profile_id: "p1" });
    const sms = only(map(entry("sms.clicked")));
    assert.deepEqual([sms.eventName, sms.properties.channel], ["message_clicked", "sms"]);
  });
  it("reads times, attributes and the topic argument", () => {
    const secs = only(map(entry("email.opened", { occurred_at: NOW_SEC - 5 })));
    assert.equal(secs.occurredAt, iso(-5));
    assert.equal(only(map(entry("email.opened", { occurred_at: NOW.getTime() - 5000 }))).occurredAt, iso(-5));
    const nested = only(map({ data: { id: "d1", attributes: { topic: "sms.unsubscribed", occurred_at: iso(-1), profile: { id: "p2" } } } }));
    assert.deepEqual([nested.eventName, nested.userId], ["consent_updated", "p2"]);
    const { topic: _t, ...noTopic } = entry("email.clicked");
    assert.equal(only(map(noTopic, "email.clicked")).eventName, "message_clicked");
  });
  it("a retry keeps the key and a repeat opt-out is a new event", () => {
    const a = only(map(entry("email.unsubscribed")));
    assert.equal(only(map(entry("email.unsubscribed"))).eventKey, a.eventKey);
    assert.notEqual(only(map(entry("email.unsubscribed", { id: "evt_later", occurred_at: iso(-10) }))).eventKey, a.eventKey);
    const noId = (at: string) => only(map({ topic: "email.unsubscribed", occurred_at: at, profile: { id: "p1" } })).eventKey;
    assert.notEqual(noId(iso(-30)), noId(iso(-10)));
    assert.equal(noId(iso(-30)), noId(iso(-30)));
  });
  it("takes a batch and ignores bad entries by index", () => {
    const r = map({ data: [entry("email.opened"), "junk", entry("Placed Order"), { topic: "email.opened" }, entry("sms.unsubscribed")] });
    assert.ok(r.ok);
    assert.deepEqual(r.events.map((e) => e.eventName), ["message_opened", "consent_updated"]);
    assert.deepEqual(r.ignored.map((i) => i.index), [1, 2, 3]);
    assert.ok(r.ignored[1]!.reason.includes("unsupported topic placed order"));
    assert.equal(map("nope").ok, false);
    assert.equal(map({ data: [] }).ok, false);
  });
  it("is opt-out only, keeps PII out of properties and replays idempotently", () => {
    const subscribed = { consent: "subscribed", consent_status: "subscribed", properties: { subscribed: true, consent: "subscribed" } };
    const list = [
      ...["email.unsubscribed", "Unsubscribed", "Marked Email as Spam", "Bounced Email", "sms.unsubscribed", "Unsubscribed from SMS", "email.opened", "email.clicked", "sms.clicked"]
        .flatMap((t) => events(map(entry(t, subscribed)))),
    ];
    assert.equal(list.length, 9);
    assertNoSubscribed(list);
    assertPropertiesClean(list);
    planOf("klaviyo", list);
  });
});

describe("attentive signature", () => {
  const payload = (extra: Record<string, unknown> = {}) => ({ type: "sms.opt_out", timestamp: NOW.getTime() - 10_000, subscriber: { phone: PHONE, external_id: "u1" }, ...extra });
  const body = JSON.stringify(payload());
  const verify = (headers: Record<string, string>, raw = body) => verifyConnectorWebhook("attentive", { secret: SECRET, headers, rawBody: raw, now: NOW });
  const signed = (raw: string) => ({ "X-Attentive-Hmac-Sha256": hmacHex(raw) });

  it("accepts the body HMAC and reads the signed time from the payload (ms, seconds or ISO)", () => {
    assert.deepEqual(verify(signed(body)), { ok: true, signedAt: iso(-10) });
    const secs = JSON.stringify(payload({ timestamp: NOW_SEC - 10 }));
    assert.deepEqual(verify(signed(secs), secs), { ok: true, signedAt: iso(-10) });
    const text = JSON.stringify(payload({ timestamp: iso(-10) }));
    assert.deepEqual(verify(signed(text), text), { ok: true, signedAt: iso(-10) });
    assert.equal(verify({ "x-attentive-hmac-sha256": hmacHex(body).toUpperCase() }).ok, true);
  });
  it("fails closed with the fixed reasons", () => {
    assert.deepEqual(verify(signed(body), body.replace("u1", "u2")), { ok: false, reason: "signature_mismatch" });
    const stale = JSON.stringify(payload({ timestamp: NOW.getTime() - 301_000 }));
    assert.deepEqual(verify(signed(stale), stale), { ok: false, reason: "stale_timestamp" });
    assert.deepEqual(verify({}), { ok: false, reason: "missing_signature" });
    assert.deepEqual(verify({ "x-attentive-hmac-sha256": "xyz" }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ "x-attentive-hmac-sha256": Buffer.from(hmacHex(body), "hex").toString("base64") }), { ok: false, reason: "malformed_signature" });
    const untimed = JSON.stringify({ type: "sms.opt_out" });
    assert.deepEqual(verify(signed(untimed), untimed), { ok: false, reason: "missing_timestamp" });
    const bad = JSON.stringify(payload({ timestamp: "soon" }));
    assert.deepEqual(verify(signed(bad), bad), { ok: false, reason: "missing_timestamp" });
    assert.deepEqual(verify(signed("not json"), "not json"), { ok: false, reason: "invalid_payload" });
    assert.deepEqual(verify(signed("[1]"), "[1]"), { ok: false, reason: "invalid_payload" });
    assert.deepEqual(verifyConnectorWebhook("attentive", { secret: "", headers: signed(body), rawBody: body, now: NOW }), { ok: false, reason: "missing_secret" });
  });
  it("checks the signature before it reads the payload", () => {
    const untrusted = JSON.stringify({ type: "sms.opt_out", timestamp: "garbage" });
    assert.deepEqual(verify({ "x-attentive-hmac-sha256": "0".repeat(64) }, untrusted), { ok: false, reason: "signature_mismatch" });
  });
});

describe("attentive mapping", () => {
  const sub = { email: EMAIL, phone: PHONE, external_id: "u1" };
  const map = (payload: unknown, topic?: string) => mapConnectorWebhook("attentive", { payload, topic });
  const body = (type: string, extra: Record<string, unknown> = {}) => ({ type, timestamp: NOW.getTime() - 30_000, subscriber: sub, company: { id: "co1", display_name: "Acme" }, ...extra });

  it("maps every opt-out topic to consent_updated, unsubscribed only", () => {
    for (const [t, channel, key] of [["sms.opt_out", "sms", "sms_marketing"], ["sms.unsubscribed", "sms", "sms_marketing"], ["email.opt_out", "email", "email_marketing"], ["email.unsubscribed", "email", "email_marketing"]] as const) {
      const e = only(map(body(t)));
      assert.deepEqual([e.eventName, e.type, e.consent], ["consent_updated", "track", { [key]: "unsubscribed" }], t);
      assert.deepEqual(e.properties, { provider: "attentive", consent_channel: channel, consent_status: "unsubscribed", subscriber_id: "u1", company_id: "co1" });
      assert.deepEqual([e.userId, e.traits, e.occurredAt], ["u1", { email: EMAIL, phone: PHONE }, iso(-30)]);
    }
  });
  it("maps sends and clicks with their message id and channel", () => {
    const m = { message: { id: "msg1", text: `hi ${EMAIL}` } };
    for (const [t, name, channel] of [["sms.sent", "message_sent", "sms"], ["sms.link_click", "message_clicked", "sms"], ["email.sent", "message_sent", "email"]] as const) {
      const e = only(map(body(t, m)));
      assert.deepEqual([e.eventName, e.properties], [name, { channel, subscriber_id: "u1", message_id: "msg1", company_id: "co1" }], t);
    }
  });
  it("a retry keeps the key, a repeat opt-out is new, and no raw phone is in a key", () => {
    const a = only(map(body("sms.opt_out")));
    assert.equal(only(map(body("sms.opt_out"))).eventKey, a.eventKey);
    assert.notEqual(only(map(body("sms.opt_out", { timestamp: NOW.getTime() - 5000 }))).eventKey, a.eventKey);
    const anon = only(map(body("sms.opt_out", { subscriber: { phone: PHONE } })));
    assert.ok(!anon.eventKey.includes(PHONE) && anon.userId === undefined);
    assert.notEqual(only(map(body("sms.opt_out", { id: "ev1" }))).eventKey, a.eventKey);
  });
  it("ignores unknown topics and unusable bodies without failing", () => {
    const r = map(body("sms.subscribed"));
    assert.ok(r.ok && r.events.length === 0 && r.ignored[0]!.reason.includes("unsupported topic sms.subscribed"));
    const none = map(body("sms.opt_out", { subscriber: {} }));
    assert.ok(none.ok && none.events.length === 0 && none.ignored.length === 1);
    assert.equal(map([1]).ok, false);
    assert.equal(only(map({ timestamp: NOW_SEC - 5, subscriber: sub }, "sms.sent")).eventName, "message_sent");
  });
  it("is opt-out only, keeps PII out of properties and replays idempotently", () => {
    const claims = { subscribed: true, consent: "subscribed", subscriber: { ...sub, status: "subscribed", consent: "subscribed" }, message: { id: "m1" } };
    const list = ["sms.opt_out", "sms.unsubscribed", "email.opt_out", "email.unsubscribed", "sms.sent", "sms.link_click", "email.sent"]
      .flatMap((t) => events(map(body(t, claims))));
    assert.equal(list.length, 7);
    assertNoSubscribed(list);
    assertPropertiesClean(list);
    planOf("attentive", list);
  });
});

describe("gorgias signature", () => {
  const ticket = (extra: Record<string, unknown> = {}) => ({ event: "ticket-updated", id: 7, status: "open", updated_datetime: iso(-10), created_datetime: iso(-3600), ...extra });
  const body = JSON.stringify(ticket());
  const verify = (headers: Record<string, string>, raw = body) => verifyConnectorWebhook("gorgias", { secret: SECRET, headers, rawBody: raw, now: NOW });
  const signed = (raw: string) => ({ "X-Gorgias-Hmac-Sha256": hmacHex(raw) });

  it("accepts the body HMAC and signs updated_datetime, else created_datetime", () => {
    assert.deepEqual(verify(signed(body)), { ok: true, signedAt: iso(-10) });
    const created = JSON.stringify({ id: 7, created_datetime: iso(-20) });
    assert.deepEqual(verify(signed(created), created), { ok: true, signedAt: iso(-20) });
    const wrapped = JSON.stringify({ event: "ticket-created", ticket: { id: 7, created_datetime: iso(-20).replace("Z", "") } });
    assert.deepEqual(verify(signed(wrapped), wrapped), { ok: true, signedAt: iso(-20) });
    assert.equal(verify({ "x-gorgias-hmac-sha256": hmacHex(body).toUpperCase() }).ok, true);
  });
  it("fails closed with the fixed reasons", () => {
    assert.deepEqual(verify(signed(body), body.replace("open", "closed")), { ok: false, reason: "signature_mismatch" });
    const stale = JSON.stringify(ticket({ updated_datetime: iso(-301) }));
    assert.deepEqual(verify(signed(stale), stale), { ok: false, reason: "stale_timestamp" });
    assert.deepEqual(verify({}), { ok: false, reason: "missing_signature" });
    assert.deepEqual(verify({ "x-gorgias-hmac-sha256": "not-hex" }), { ok: false, reason: "malformed_signature" });
    assert.deepEqual(verify({ "x-gorgias-hmac-sha256": hmacHex(body).slice(2) }), { ok: false, reason: "malformed_signature" });
    const untimed = JSON.stringify({ event: "ticket-created", id: 7 });
    assert.deepEqual(verify(signed(untimed), untimed), { ok: false, reason: "missing_timestamp" });
    assert.deepEqual(verify(signed("nope"), "nope"), { ok: false, reason: "invalid_payload" });
    assert.deepEqual(verifyConnectorWebhook("gorgias", { secret: "", headers: signed(body), rawBody: body, now: NOW }), { ok: false, reason: "missing_secret" });
  });
});

describe("gorgias mapping", () => {
  const map = (payload: unknown, topic?: string) => mapConnectorWebhook("gorgias", { payload, topic });
  const customer = { id: 55, email: EMAIL, external_id: "shopify_cust_1", firstname: "Ada", lastname: "Lovelace" };
  const ticket = (event: string, extra: Record<string, unknown> = {}) => ({
    event, id: 7, status: "open", channel: "email", tags: [{ name: "vip" }, { name: "refund" }], customer,
    created_datetime: iso(-3600), updated_datetime: iso(-60), meta: { order_id: 4242 }, ...extra,
  });

  it("maps every topic with ids, status, channel, tag count and order id", () => {
    for (const [topic, name] of [["ticket-created", "support_ticket_created"], ["ticket-updated", "support_ticket_updated"], ["ticket-closed", "support_ticket_closed"]] as const) {
      const e = only(map(ticket(topic)));
      assert.deepEqual([e.eventName, e.type, e.userId, e.traits], [name, "track", "shopify_cust_1", { email: EMAIL }], topic);
      assert.deepEqual(e.properties, { ticket_id: "7", status: "open", channel: "email", tag_count: 2, order_id: "4242", gorgias_customer_id: "55" });
      assert.equal(e.consent, undefined);
    }
    assert.equal(only(map(ticket("ticket-created"))).occurredAt, iso(-3600));
  });
  it("reads the topic from event, then type, then the argument, and accepts a ticket wrapper", () => {
    assert.equal(only(map({ ...ticket("ticket-created"), event: undefined, type: "ticket_created" })).eventName, "support_ticket_created");
    const { event: _e, ...bare } = ticket("x");
    assert.equal(only(map(bare, "ticket-closed")).eventName, "support_ticket_closed");
    assert.equal(only(map({ event: "ticket-updated", ticket: bare }, undefined)).properties.ticket_id, "7");
    assert.equal(only(map(ticket("ticket-created"), "ticket-closed")).eventName, "support_ticket_created");
  });
  it("keys updates by revision, closes by close time, and keeps a retry stable", () => {
    const a = only(map(ticket("ticket-updated")));
    assert.equal(only(map(ticket("ticket-updated"))).eventKey, a.eventKey);
    assert.notEqual(only(map(ticket("ticket-updated", { updated_datetime: iso(-30) }))).eventKey, a.eventKey);
    assert.equal(only(map(ticket("ticket-created", { updated_datetime: iso(-30) }))).eventKey, only(map(ticket("ticket-created"))).eventKey);
    const c1 = only(map(ticket("ticket-closed", { closed_datetime: iso(-50) })));
    assert.notEqual(only(map(ticket("ticket-closed", { closed_datetime: iso(-20) }))).eventKey, c1.eventKey);
    assert.equal(c1.occurredAt, iso(-50));
  });
  it("ignores unknown topics and rejects unreadable tickets", () => {
    const r = map(ticket("ticket-message-created"));
    assert.ok(r.ok && r.events.length === 0 && r.ignored[0]!.reason.includes("ticket-message-created"));
    assert.equal(map({ event: "ticket-created" }).ok, false);
    assert.equal(map(ticket("ticket-created", { id: undefined })).ok, false);
    assert.equal(map({ id: 1, updated_datetime: iso(-1) }).ok, false);
    assert.equal(map("x").ok, false);
  });
  it("is opt-out only, keeps PII out of properties and replays idempotently", () => {
    const claims = { status: "subscribed", customer: { ...customer, consent: "subscribed", accepts_marketing: true }, tags: [{ name: EMAIL }] };
    const list = ["ticket-created", "ticket-updated", "ticket-closed"].flatMap((t) => events(map(ticket(t, claims))));
    assert.equal(list.length, 3);
    for (const e of list) assert.equal(e.consent, undefined);
    assertPropertiesClean(list);
    planOf("gorgias", list);
  });
});

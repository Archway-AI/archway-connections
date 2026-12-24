import { createHmac } from "node:crypto";
import { bytes, currency, fresh, header, id, isoFromSeconds, minor, object, props, sameText, text, traits } from "./internal.ts";
import type { Obj } from "./internal.ts";
import type { ConnectorMapInput, ConnectorMapResult, ConnectorMappedEvent, ConnectorVerifyInput, ConnectorVerifyResult, SourceConnectorSpec } from "./types.ts";
import { CONNECTOR_TOLERANCE_SEC } from "./types.ts";

export const STRIPE_SOURCE_CONNECTOR = {
  provider: "stripe",
  label: "Stripe",
  version: 1,
  signature: { scheme: "stripe_v1", headers: ["stripe-signature"], encoding: "hex", timestamp: "header", toleranceSec: CONNECTOR_TOLERANCE_SEC },
  events: [
    { topic: "payment_intent.succeeded", eventName: "purchase", type: "track", description: "Single canonical purchase revenue event for captured payments. Deduplicated by payment intent id; order_id uses metadata.order_id when set, else the payment intent." },
    { topic: "refund.updated", eventName: "refund", type: "track", description: "A settled refund (status succeeded). Pending, failed and canceled refunds are ignored." },
    { topic: "charge.refund.updated", eventName: "refund", type: "track", description: "The legacy name of refund.updated. Same rules." },
    { topic: "invoice.paid", eventName: "invoice_paid", type: "track", description: "Subscription and billing invoice payment metadata (uses invoice_amount_minor rather than value_minor and does not emit purchase, so Basil+ minimal invoices never double-count payment_intent.succeeded)." },
    { topic: "customer.subscription.created", eventName: "subscription_created", type: "track", description: "A new subscription." },
    { topic: "customer.subscription.updated", eventName: "subscription_updated", type: "track", description: "A subscription change, with its status." },
    { topic: "customer.subscription.deleted", eventName: "subscription_cancelled", type: "track", description: "A cancelled subscription." },
    { topic: "checkout.session.completed", eventName: "stripe_checkout_completed", type: "track", description: "A paid or no-payment-required Checkout session carrying customer email and reference metadata without aliasing to purchase_observed or double-counting payment_intent.succeeded." },
  ],
  consent: [],
} as const satisfies SourceConnectorSpec;

/** `stripe-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.body">[,v1=...]`. Several v1 values occur during a secret roll. */
export function verifyStripeConnectorSignature(input: ConnectorVerifyInput): ConnectorVerifyResult {
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  const value = header(input.headers, "stripe-signature");
  if (!value) return { ok: false, reason: "missing_signature" };
  const fields = value.split(",").map((s) => s.trim());
  const dates = fields.filter((s) => s.startsWith("t="));
  if (dates.length === 0) return { ok: false, reason: "missing_timestamp" };
  if (dates.length !== 1 || !/^t=\d{1,12}$/.test(dates[0]!)) return { ok: false, reason: "malformed_signature" };
  const signatures = fields.filter((s) => s.startsWith("v1=")).map((s) => s.slice(3));
  if (signatures.length === 0 || signatures.some((s) => !/^[0-9a-f]{64}$/.test(s))) return { ok: false, reason: "malformed_signature" };
  const timestamp = dates[0]!.slice(2);
  const signedAt = isoFromSeconds(Number(timestamp));
  if (!signedAt || !fresh(Date.parse(signedAt), input.now, STRIPE_SOURCE_CONNECTOR.signature.toleranceSec)) return { ok: false, reason: "stale_timestamp" };
  const expected = createHmac("sha256", input.secret).update(timestamp + ".").update(bytes(input.rawBody)).digest("hex");
  // Compare every candidate so the time taken does not say which one matched.
  let matched = false;
  for (const s of signatures) matched = sameText(expected, s) || matched;
  return matched ? { ok: true, signedAt } : { ok: false, reason: "signature_mismatch" };
}

const SETTLE_PENDING = new Set(["pending", "requires_action", "failed", "canceled"]);

function customerOf(record: Obj) {
  const customer = object(record.customer);
  return {
    userId: id(customer?.id) ?? id(record.customer),
    traits: traits({
      email: text(record.customer_email, 320)
        ?? text(record.receipt_email, 320)
        ?? text(object(record.customer_details)?.email, 320)
        ?? text(customer?.email, 320),
    }),
  };
}

type One = ConnectorMappedEvent | { ignored: string } | { invalid: string };

function mapOne(p: Obj): One {
  const eventId = id(p.id);
  const type = text(p.type);
  const occurredAt = isoFromSeconds(p.created);
  const record = object(object(p.data)?.object);
  const objectId = id(record?.id);
  if (!eventId || !type || !occurredAt || !record || !objectId) return { invalid: "stripe event needs id, type, created and data.object.id" };
  const base = { provider: "stripe" as const, occurredAt, cursorAt: occurredAt, ...customerOf(record) };

  if (type.startsWith("customer.subscription.")) {
    const name = { created: "subscription_created", updated: "subscription_updated", deleted: "subscription_cancelled" }[type.slice(22)];
    if (!name || record.object !== "subscription") return name ? { invalid: "not a subscription object" } : { ignored: `unsupported type ${type}` };
    const items = object(record.items)?.data;
    const recurring = object(object(object(Array.isArray(items) ? items[0] : undefined)?.price)?.recurring);
    const count = recurring?.interval_count;
    return {
      ...base, eventKey: eventId, eventName: name, type: "track",
      properties: props({
        subscription_id: objectId, customer_id: base.userId, status: text(record.status, 64),
        interval: text(recurring?.interval, 32), interval_count: minor(count) && count > 0 ? count : undefined,
      }),
    };
  }

  const code = currency(record.currency);
  const invoicePayments = object(record.payments)?.data;
  const firstInvoicePayment = Array.isArray(invoicePayments) ? object(invoicePayments[0]) : undefined;
  const nestedPaymentIntent = id(object(object(firstInvoicePayment?.payment)?.payment_intent)?.id)
    ?? id(object(firstInvoicePayment?.payment)?.payment_intent);
  const payment = id(object(record.payment_intent)?.id) ?? id(record.payment_intent) ?? nestedPaymentIntent;
  const metadataOrder = id(object(record.metadata)?.order_id);

  if (type === "refund.updated" || type === "charge.refund.updated") {
    if (record.object !== "refund") return { invalid: "not a refund object" };
    if (typeof record.status === "string" && SETTLE_PENDING.has(record.status)) return { ignored: `refund ${record.status}` };
    if (record.status !== "succeeded") return { invalid: "refund status must be succeeded" };
    if (!code || !minor(record.amount) || record.amount === 0) return { invalid: "refund needs a currency and a positive integer amount" };
    const orderId = metadataOrder ?? payment ?? id(object(record.charge)?.id) ?? id(record.charge);
    if (!orderId) return { invalid: "refund names no order, payment intent or charge" };
    // The refund id, not the event id: a refund's create and later updates are one fact.
    return {
      ...base, eventKey: "refund:" + objectId, eventName: "refund", type: "track",
      properties: props({
        currency: code, order_id: orderId, refund_id: objectId, payment_intent_id: payment,
        value_minor: record.amount, refund_minor: record.amount,
      }),
    };
  }

  if (type === "payment_intent.succeeded") {
    if (record.object !== "payment_intent") return { invalid: "not a payment intent" };
    const amount = record.amount_received ?? record.amount;
    if (!code || !minor(amount)) return { invalid: "purchase needs a currency and an integer minor-unit amount" };
    // Single canonical revenue topic: deduplicated by payment intent id; order_id preserves metadata.order_id for browser order-id matching.
    const orderId = metadataOrder ?? objectId;
    return {
      ...base, eventKey: "purchase:" + objectId, eventName: "purchase", type: "track",
      properties: props({
        currency: code, order_id: orderId, value_minor: amount, order_total_minor: amount,
        customer_id: base.userId, payment_intent_id: objectId,
      }),
    };
  }

  if (type === "invoice.paid") {
    if (record.object !== "invoice") return { invalid: "not an invoice" };
    const amount = record.amount_paid;
    if (!code || !minor(amount)) return { invalid: "invoice needs a currency and an integer minor-unit amount" };
    // Stripe 2025-03-31.basil+ moved subscription under parent.subscription_details and omitted payment_intent from minimal webhooks.
    // Emit invoice_paid (not purchase) so subscription payments never double-count payment_intent.succeeded on any API version.
    const subscriptionId = id(object(record.subscription)?.id)
      ?? id(record.subscription)
      ?? id(object(object(record.parent)?.subscription_details)?.subscription);
    return {
      ...base, eventKey: "invoice:" + objectId, eventName: "invoice_paid", type: "track",
      properties: props({
        currency: code, invoice_id: objectId, invoice_amount_minor: amount,
        customer_id: base.userId, subscription_id: subscriptionId, payment_intent_id: payment,
        external_order_id: metadataOrder,
      }),
    };
  }

  if (type === "checkout.session.completed") {
    if (record.object !== "checkout.session") return { invalid: "not a checkout session" };
    const mode = text(record.mode, 32)?.toLowerCase();
    if (mode === "setup") return { ignored: "setup checkout has no purchase" };
    if (record.payment_status !== "paid" && record.payment_status !== "no_payment_required") return { ignored: "checkout session not paid yet" };
    const amount = record.amount_total;
    if (!code || !minor(amount)) return { invalid: "checkout session needs a currency and an integer minor-unit amount" };
    const clientRef = id(record.client_reference_id);
    const orderId = metadataOrder ?? clientRef ?? payment ?? objectId;
    // Use `stripe_checkout_completed` (outside SHOPIFY_EVENT_ALIASES where `checkout_completed` aliases to `purchase_observed`)
    // and `session_amount_minor` (not `value_minor`) so ad/analytics adapters never double-count purchases or revenue.
    return {
      ...base, eventKey: "checkout:" + objectId, eventName: "stripe_checkout_completed", type: "track",
      properties: props({
        currency: code, checkout_id: objectId, order_id: orderId, session_amount_minor: amount,
        mode, payment_status: text(record.payment_status, 32),
        customer_id: base.userId, payment_intent_id: payment,
        subscription_id: id(object(record.subscription)?.id) ?? id(record.subscription),
        invoice_id: id(object(record.invoice)?.id) ?? id(record.invoice),
        client_reference_id: clientRef,
      }),
    };
  }

  return { ignored: `unsupported type ${type}` };
}

export function mapStripeConnectorEvent(input: ConnectorMapInput): ConnectorMapResult {
  const p = object(input.payload);
  if (!p || p.object !== "event") return { ok: false, reason: "stripe body must be an event object" };
  const one = mapOne(p);
  if ("invalid" in one) return { ok: false, reason: one.invalid };
  if ("ignored" in one) return { ok: true, events: [], ignored: [{ index: 0, reason: one.ignored }] };
  return { ok: true, events: [one], ignored: [] };
}

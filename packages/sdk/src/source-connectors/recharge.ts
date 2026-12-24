import { createHash, createHmac } from "node:crypto";
import { toMinor } from "@archwayai/connections-spec";
import { bytes, consentFromFlag, currency, fresh, header, id, isoFromText, minor, object, parseJson, props, sameText, text, traits } from "./internal.ts";
import type { Obj } from "./internal.ts";
import type { ConnectorMapInput, ConnectorMapResult, ConnectorMappedEvent, ConnectorVerifyInput, ConnectorVerifyResult, ConsentState, SourceConnectorSpec } from "./types.ts";
import { CONNECTOR_TOLERANCE_SEC } from "./types.ts";

export const RECHARGE_SOURCE_CONNECTOR = {
  provider: "recharge",
  label: "Recharge",
  version: 1,
  signature: { scheme: "recharge_sha256", headers: ["x-recharge-webhook-signature", "x-recharge-hmac-sha256"], encoding: "hex", timestamp: "payload", toleranceSec: CONNECTOR_TOLERANCE_SEC },
  topicHeader: "x-recharge-topic",
  events: [
    { topic: "subscription/created", eventName: "subscription_created", type: "track", description: "A new subscription." },
    { topic: "subscription/updated", eventName: "subscription_updated", type: "track", description: "A subscription change, once per revision (updated_at)." },
    { topic: "subscription/cancelled", eventName: "subscription_cancelled", type: "track", description: "A cancelled subscription, with its cancellation_reason." },
    { topic: "charge/paid", eventName: "purchase", type: "track", description: "A paid charge, for its total_price." },
    { topic: "charge/refunded", eventName: "refund", type: "track", description: "A refunded charge. total_refunds is cumulative, so the event carries cumulative_refund_minor." },
    { topic: "customer/updated", eventName: "identify", type: "identify", description: "Email, phone and name as traits, with email and SMS marketing consent." },
  ],
  consent: ["email_marketing", "sms_marketing"],
} as const satisfies SourceConnectorSpec;

const RESOURCES = ["subscription", "charge", "customer"] as const;

function resourceOf(payload: unknown): Obj | undefined {
  const p = object(payload);
  if (!p) return undefined;
  const found = RESOURCES.map((k) => object(p[k])).filter((r) => r !== undefined);
  return found.length === 1 ? found[0] : undefined;
}

/**
 * Verifies Recharge webhooks using either:
 * 1. Modern timestamp-bound HMAC-SHA256 (`X-Recharge-Webhook-Signature: t=<epoch>,v1=<hex>`, `HMAC-SHA256(secret, t + "." + rawBody)`), or
 * 2. Legacy `X-Recharge-Hmac-Sha256` (hex SHA-256 of secret + rawBody) with signed body `updated_at`/`created_at` freshness within 5 minutes.
 */
export function verifyRechargeConnectorSignature(input: ConnectorVerifyInput): ConnectorVerifyResult {
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  const raw = bytes(input.rawBody);
  const modern = header(input.headers, "x-recharge-webhook-signature");
  if (modern) {
    const fields = modern.split(",").map((s) => s.trim()).filter(Boolean);
    const tsFields = fields.filter((s) => s.startsWith("t="));
    const v1Fields = fields.filter((s) => s.startsWith("v1="));
    if (tsFields.length !== 1 || v1Fields.length === 0) return { ok: false, reason: "malformed_signature" };
    const tsStr = tsFields[0]!.slice(2);
    if (!/^\d{1,12}$/.test(tsStr)) return { ok: false, reason: "malformed_signature" };
    const headerTs = header(input.headers, "x-recharge-webhook-timestamp");
    if (headerTs !== undefined && headerTs !== tsStr) return { ok: false, reason: "malformed_signature" };
    const tsMs = Number(tsStr) * 1000;
    if (!fresh(tsMs, input.now, RECHARGE_SOURCE_CONNECTOR.signature.toleranceSec)) return { ok: false, reason: "stale_timestamp" };
    const expected = createHmac("sha256", input.secret).update(`${tsStr}.`).update(raw).digest("hex");
    // Check every v1 candidate in constant time so timing does not reveal which rotated secret matched.
    let matched = false;
    for (const field of v1Fields) {
      const candidate = field.slice(3);
      if (/^[0-9a-fA-F]{64}$/.test(candidate)) matched = sameText(expected, candidate.toLowerCase()) || matched;
    }
    if (!matched) {
      return { ok: false, reason: "signature_mismatch" };
    }
    return { ok: true, signedAt: new Date(tsMs).toISOString() };
  }
  const signature = header(input.headers, "x-recharge-hmac-sha256");
  if (!signature) return { ok: false, reason: "missing_signature" };
  if (!/^[0-9a-fA-F]{64}$/.test(signature)) return { ok: false, reason: "malformed_signature" };
  const expected = createHash("sha256").update(input.secret, "utf8").update(raw).digest("hex");
  if (!sameText(expected, signature.toLowerCase())) return { ok: false, reason: "signature_mismatch" };
  const resource = resourceOf(parseJson(raw));
  if (!resource) return { ok: false, reason: "invalid_payload" };
  const signedAt = isoFromText(resource.updated_at) ?? isoFromText(resource.created_at);
  if (!signedAt) return { ok: false, reason: "missing_timestamp" };
  if (!fresh(Date.parse(signedAt), input.now, RECHARGE_SOURCE_CONNECTOR.signature.toleranceSec)) return { ok: false, reason: "stale_timestamp" };
  return { ok: true, signedAt };
}

/** A decimal amount to minor units through the spec's string arithmetic. Numbers are read by their shortest decimal form. */
const minorOf = (v: unknown, code: string | undefined): number | undefined => {
  if (!code) return undefined;
  const amount = toMinor(typeof v === "number" ? String(v) : text(v, 32), code);
  return minor(amount) ? amount : undefined;
};

/** A boolean flag or a `{ state }` block. */
const channel = (flag: unknown, block: unknown): ConsentState => {
  const state = text(object(block)?.state, 32)?.toLowerCase();
  if (state === "subscribed") return "subscribed";
  if (state === "unsubscribed" || state === "not_subscribed") return "unsubscribed";
  return consentFromFlag(flag);
};

type One = ConnectorMappedEvent | { ignored: string } | { invalid: string };

function mapOne(topic: string, r: Obj): One {
  const recordId = id(r.id);
  const updatedAt = isoFromText(r.updated_at) ?? isoFromText(r.created_at);
  if (!recordId || !updatedAt) return { invalid: "recharge resource needs id and updated_at or created_at" };
  const userId = id(r.customer_id) ?? id(object(r.customer)?.id);
  const base = { provider: "recharge" as const, cursorAt: updatedAt, occurredAt: updatedAt, userId, traits: traits({ email: text(r.email, 320) }) };
  const code = currency(r.currency ?? r.presentment_currency);

  if (topic.startsWith("subscription/")) {
    const name = { "subscription/created": "subscription_created", "subscription/updated": "subscription_updated", "subscription/cancelled": "subscription_cancelled" }[topic];
    if (!name) return { ignored: `unsupported topic ${topic}` };
    const cancelledAt = isoFromText(r.cancelled_at);
    const statusLower = text(r.status, 64)?.toLowerCase();
    if (topic === "subscription/cancelled" && !cancelledAt && statusLower !== "cancelled") {
      return { ignored: "subscription/cancelled payload has no cancelled_at or cancelled status" };
    }
    const unit = minorOf(r.price, code);
    const quantity = typeof r.quantity === "number" ? r.quantity : Number(text(r.quantity, 8));
    const value = unit !== undefined && Number.isSafeInteger(quantity) && quantity >= 1 && Number.isSafeInteger(unit * quantity) ? unit * quantity : undefined;
    const frequency = Number(typeof r.order_interval_frequency === "number" ? r.order_interval_frequency : text(r.order_interval_frequency, 8));
    return {
      ...base,
      eventKey: topic === "subscription/updated" ? `subscription:${recordId}:updated:${updatedAt}` : `subscription:${recordId}:${topic.slice(13)}`,
      eventName: name, type: "track",
      occurredAt: topic === "subscription/cancelled" ? cancelledAt ?? updatedAt : updatedAt,
      properties: props({
        subscription_id: recordId, customer_id: userId, status: text(r.status, 64),
        interval: text(r.order_interval_unit, 32), interval_count: Number.isSafeInteger(frequency) && frequency >= 1 && frequency <= 1000 ? frequency : undefined,
        currency: value !== undefined ? code : undefined, value_minor: value,
        reason: topic === "subscription/cancelled" ? text(r.cancellation_reason, 256) : undefined,
      }),
    };
  }

  if (topic === "charge/paid" || topic === "charge/refunded") {
    if (!code) return { invalid: "charge needs a currency" };
    const orderId = `recharge_charge_${recordId}`;
    const ecommerceOrder = id(object(r.external_order_id)?.ecommerce) ?? id(r.shopify_order_id);
    if (topic === "charge/paid") {
      const chargeStatus = text(r.status, 64)?.toLowerCase();
      if (chargeStatus !== undefined && chargeStatus !== "success" && chargeStatus !== "paid") {
        return { ignored: `charge/paid ignored for non-paid status ${chargeStatus}` };
      }
      const total = minorOf(r.total_price, code);
      if (total === undefined) return { invalid: "charge needs total_price as a decimal amount" };
      return {
        ...base, eventKey: `charge:${recordId}:paid`, eventName: "purchase", type: "track",
        occurredAt: isoFromText(r.processed_at) ?? updatedAt,
        properties: props({
          currency: code, order_id: orderId, charge_id: recordId, customer_id: userId, ecommerce_order_id: ecommerceOrder,
          value_minor: total, order_total_minor: total, subtotal_minor: minorOf(r.subtotal_price, code),
          tax_minor: minorOf(r.total_tax, code), discount_minor: minorOf(r.total_discounts, code),
        }),
      };
    }
    const refunded = minorOf(r.total_refunds, code);
    if (refunded === undefined || refunded === 0) return { invalid: "refunded charge needs a positive total_refunds" };
    // total_refunds is a running total. Key by it so each further partial refund is a new event and a retry of one is not.
    return {
      ...base, eventKey: `charge:${recordId}:refunded:${refunded}`, eventName: "refund", type: "track",
      properties: props({ currency: code, order_id: orderId, charge_id: recordId, customer_id: userId, value_minor: refunded, cumulative_refund_minor: refunded }),
    };
  }

  if (topic === "customer/updated") {
    const email = channel(r.accepts_marketing, r.email_marketing_consent);
    const sms = channel(r.accepts_sms_marketing, r.sms_marketing_consent);
    return {
      ...base, userId: recordId, eventKey: `customer:${recordId}:${updatedAt}`, eventName: "identify", type: "identify",
      traits: traits({ email: text(r.email, 320), phone: text(r.phone, 40), first_name: text(r.first_name, 100), last_name: text(r.last_name, 100) }),
      properties: { customer_id: recordId, email_marketing_consent: email, sms_marketing_consent: sms },
      consent: { email_marketing: email, sms_marketing: sms },
    };
  }
  return { ignored: `unsupported topic ${topic}` };
}

export function mapRechargeConnectorEvent(input: ConnectorMapInput): ConnectorMapResult {
  const topic = text(input.topic, 64)?.toLowerCase();
  if (!topic) return { ok: false, reason: "recharge delivery needs the x-recharge-topic header" };
  if (!RECHARGE_SOURCE_CONNECTOR.events.some((e) => e.topic === topic)) return { ok: true, events: [], ignored: [{ index: 0, reason: `unsupported topic ${topic}` }] };
  const resource = object(object(input.payload)?.[topic.split("/")[0]!]);
  if (!resource) return { ok: false, reason: `recharge body has no ${topic.split("/")[0]} object` };
  const one = mapOne(topic, resource);
  if ("invalid" in one) return { ok: false, reason: one.invalid };
  if ("ignored" in one) return { ok: true, events: [], ignored: [{ index: 0, reason: one.ignored }] };
  return { ok: true, events: [one], ignored: [] };
}

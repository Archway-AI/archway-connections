import { createHmac } from "node:crypto";
import { toMinor } from "@archwayai/connections-spec";
import { bytes, currency, fresh, header, id, isoFromMillis, minor, object, props, sameText, text, traits } from "./internal.ts";
import type { Obj } from "./internal.ts";
import type { ConnectorMapInput, ConnectorMapResult, ConnectorMappedEvent, ConnectorVerifyInput, ConnectorVerifyResult, ConsentState, SourceConnectorSpec } from "./types.ts";
import { CONNECTOR_TOLERANCE_SEC } from "./types.ts";

export const HUBSPOT_SOURCE_CONNECTOR = {
  provider: "hubspot",
  label: "HubSpot",
  version: 1,
  signature: { scheme: "hubspot_v3", headers: ["x-hubspot-signature-v3", "x-hubspot-request-timestamp"], encoding: "base64", timestamp: "header", toleranceSec: CONNECTOR_TOLERANCE_SEC },
  events: [
    { topic: "contact.creation", eventName: "customer_created", type: "track", description: "A new contact. HubSpot sends the id only." },
    { topic: "contact.propertyChange", eventName: "identify", type: "identify", description: "Email, phone or name changes become traits. hs_email_optout* becomes email marketing consent." },
    { topic: "deal.creation", eventName: "deal_created", type: "track", description: "A new deal." },
    { topic: "deal.propertyChange", eventName: "purchase", type: "track", description: "dealstage closedwon, with amount and deal_currency_code in the event's properties. Once per deal." },
    { topic: "deal.propertyChange", eventName: "deal_stage_changed", type: "track", description: "Any other dealstage value." },
  ],
  consent: ["email_marketing"],
} as const satisfies SourceConnectorSpec;

// HubSpot decodes these escapes before it signs the URI.
const URI_DECODE: Record<string, string> = {
  "%3A": ":", "%2F": "/", "%3F": "?", "%40": "@", "%21": "!", "%24": "$", "%27": "'", "%28": "(", "%29": ")", "%2A": "*", "%2C": ",", "%3B": ";",
};
const decodeUri = (uri: string) => uri.replace(/%(3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi, (m) => URI_DECODE[m.toUpperCase()]!);

/** v3: base64 HMAC-SHA256 of method + uri + body + timestamp, the timestamp in milliseconds in X-HubSpot-Request-Timestamp. */
export function verifyHubspotConnectorSignature(input: ConnectorVerifyInput): ConnectorVerifyResult {
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  const signature = header(input.headers, "x-hubspot-signature-v3");
  if (!signature) return { ok: false, reason: "missing_signature" };
  const timestamp = header(input.headers, "x-hubspot-request-timestamp");
  if (!timestamp) return { ok: false, reason: "missing_timestamp" };
  const signedAt = /^\d{1,15}$/.test(timestamp) ? isoFromMillis(timestamp) : undefined;
  if (!signedAt) return { ok: false, reason: "missing_timestamp" };
  if (!fresh(Date.parse(signedAt), input.now, HUBSPOT_SOURCE_CONNECTOR.signature.toleranceSec)) return { ok: false, reason: "stale_timestamp" };
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature) || !input.method || !input.uri) return { ok: false, reason: "malformed_signature" };
  const expected = createHmac("sha256", input.secret)
    .update(input.method.toUpperCase()).update(decodeUri(input.uri)).update(bytes(input.rawBody)).update(timestamp)
    .digest("base64");
  return sameText(expected, signature) ? { ok: true, signedAt } : { ok: false, reason: "signature_mismatch" };
}

const TRAIT_PROPERTIES: Record<string, "email" | "phone" | "first_name" | "last_name"> = {
  email: "email", phone: "phone", mobilephone: "phone", firstname: "first_name", lastname: "last_name",
};
const OPT_OUT = /^hs_email_optout(_\d{1,20})?$/;

/** Opting out is explicit. Not being opted out is no consent, so `false` stays unknown. */
const optOut = (v: unknown): ConsentState => (v === true || v === "true" ? "unsubscribed" : "unknown");

type One = ConnectorMappedEvent | { ignored: string };

function mapOne(e: Obj): One {
  const eventId = id(e.eventId);
  const objectId = id(e.objectId);
  const type = text(e.subscriptionType, 128);
  const occurredAt = isoFromMillis(e.occurredAt);
  if (!eventId || !objectId || !type || !occurredAt) return { ignored: "invalid: hubspot event needs eventId, objectId, subscriptionType and occurredAt" };
  const base = { provider: "hubspot" as const, occurredAt, cursorAt: occurredAt, traits: {} };
  const property = text(e.propertyName, 128);

  switch (type) {
    case "contact.creation":
      return { ...base, eventKey: `contact:${objectId}:created`, eventName: "customer_created", type: "track", userId: objectId, properties: { customer_id: objectId } };
    case "contact.propertyChange": {
      if (!property) return { ignored: "invalid: propertyChange needs propertyName" };
      const contact = { ...base, eventKey: `contact.propertyChange:${eventId}`, eventName: "identify", type: "identify" as const, userId: objectId };
      if (OPT_OUT.test(property)) {
        const state = optOut(e.propertyValue);
        const enrichedEmail = text(object(e.properties)?.email, 320);
        return {
          ...contact,
          ...(enrichedEmail ? { traits: traits({ email: enrichedEmail }) } : {}),
          properties: { customer_id: objectId, email_marketing_consent: state },
          consent: { email_marketing: state },
        };
      }
      const trait = TRAIT_PROPERTIES[property];
      const value = text(e.propertyValue, trait === "email" ? 320 : trait === "phone" ? 40 : 100);
      if (!trait || !value) return { ignored: `unmapped contact property ${property}` };
      return { ...contact, traits: traits({ [trait]: value }), properties: { customer_id: objectId } };
    }
    case "deal.creation":
      return { ...base, eventKey: `deal:${objectId}:created`, eventName: "deal_created", type: "track", properties: { deal_id: objectId } };
    case "deal.propertyChange": {
      if (property !== "dealstage") return { ignored: `unmapped deal property ${property ?? "(none)"}` };
      const stage = text(e.propertyValue, 128);
      if (!stage) return { ignored: "invalid: dealstage change without a value" };
      if (stage !== "closedwon") {
        return { ...base, eventKey: `deal.propertyChange:${eventId}`, eventName: "deal_stage_changed", type: "track", properties: { deal_id: objectId, stage } };
      }
      // The webhook names the stage only. Amount and currency come from HubSpot's own deal properties, added to the event by the sender.
      const deal = object(e.properties);
      const code = currency(deal?.deal_currency_code);
      const amount = code ? toMinor(typeof deal?.amount === "number" ? String(deal.amount) : text(deal?.amount, 32), code) : undefined;
      if (!code || !minor(amount)) return { ignored: "closed-won deal without amount and deal_currency_code" };
      const orderId = `hubspot_deal_${objectId}`;
      return {
        ...base, eventKey: `deal_won:${objectId}`, eventName: "purchase", type: "track",
        properties: props({ currency: code, order_id: orderId, deal_id: objectId, value_minor: amount, order_total_minor: amount }),
      };
    }
    default:
      return { ignored: `unsupported subscriptionType ${type}` };
  }
}

export function mapHubspotConnectorEvent(input: ConnectorMapInput): ConnectorMapResult {
  const list = Array.isArray(input.payload) ? input.payload : object(input.payload) ? [input.payload] : undefined;
  if (!list || list.length === 0 || list.length > 1000) return { ok: false, reason: "hubspot body must be an array of 1 to 1000 events" };
  const result: ConnectorMapResult = { ok: true, events: [], ignored: [] };
  // One bad entry must not fail the batch: HubSpot would retry all of it for days.
  list.forEach((entry, index) => {
    const e = object(entry);
    const one = e ? mapOne(e) : { ignored: "invalid: not an object" };
    if ("ignored" in one) result.ignored.push({ index, reason: one.ignored });
    else result.events.push(one);
  });
  return result;
}

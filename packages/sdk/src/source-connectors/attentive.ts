import { createHash, createHmac } from "node:crypto";
import { bytes, fresh, header, id, isoFromMillis, isoFromSeconds, isoFromText, object, parseJson, props, sameText, text, traits } from "./internal.ts";
import type { Obj } from "./internal.ts";
import type { ConnectorMapInput, ConnectorMapResult, ConnectorMappedEvent, ConnectorPropertyValue, ConnectorVerifyInput, ConnectorVerifyResult, SourceConnectorSpec } from "./types.ts";
import { CONNECTOR_TOLERANCE_SEC } from "./types.ts";

type Ctx = {
  /** The payload's own `id` or `event_id`. */
  eventId?: string;
  at: string;
  /** The event id, else the subscriber's external id (or a hash of their email or phone) + time. Raw email and phone never enter a key. */
  unique?: string;
  subscriberId?: string;
  messageId?: string;
  companyId?: string;
};
type Built = { eventKey: string; properties: Record<string, ConnectorPropertyValue>; consent?: ConnectorMappedEvent["consent"] };
type Route = { topic: string; eventName: string; description: string; build: (c: Ctx) => Built | string };

/** Opt-out only. An Attentive delivery never makes anyone `subscribed`, whatever its body says. */
const optOut = (channel: "email" | "sms"): Route["build"] => (c) => {
  if (!c.unique) return "invalid: opt-out needs an event id or a subscriber identity";
  return {
    eventKey: `consent:${channel}:${c.unique}`,
    properties: props({ provider: "attentive", consent_channel: channel, consent_status: "unsubscribed", subscriber_id: c.subscriberId, message_id: c.messageId, company_id: c.companyId }),
    consent: channel === "email" ? { email_marketing: "unsubscribed" } : { sms_marketing: "unsubscribed" },
  };
};

const message = (eventName: string, channel: "email" | "sms"): Route["build"] => (c) => {
  if (!c.unique) return "invalid: message event needs an event id or a subscriber identity";
  return {
    eventKey: `${eventName}:${channel}:${c.messageId ?? "none"}:${c.unique}`,
    properties: props({ channel, subscriber_id: c.subscriberId, message_id: c.messageId, company_id: c.companyId }),
  };
};

const ROUTES: readonly Route[] = [
  { topic: "sms.opt_out", eventName: "consent_updated", description: "A text STOP. Emits sms_marketing unsubscribed only.", build: optOut("sms") },
  { topic: "sms.unsubscribed", eventName: "consent_updated", description: "An SMS unsubscribe. Emits sms_marketing unsubscribed only.", build: optOut("sms") },
  { topic: "email.opt_out", eventName: "consent_updated", description: "An email opt-out. Emits email_marketing unsubscribed only.", build: optOut("email") },
  { topic: "email.unsubscribed", eventName: "consent_updated", description: "An email unsubscribe. Emits email_marketing unsubscribed only.", build: optOut("email") },
  { topic: "sms.sent", eventName: "message_sent", description: "A text sent, with its message id.", build: message("message_sent", "sms") },
  { topic: "sms.link_click", eventName: "message_clicked", description: "A text link click.", build: message("message_clicked", "sms") },
  { topic: "email.sent", eventName: "message_sent", description: "An email sent, with its message id.", build: message("message_sent", "email") },
];
const BY_TOPIC: ReadonlyMap<string, Route> = new Map(ROUTES.map((r) => [r.topic, r]));

export const ATTENTIVE_SOURCE_CONNECTOR: SourceConnectorSpec = {
  provider: "attentive",
  label: "Attentive",
  version: 1,
  signature: { scheme: "attentive_hmac_sha256", headers: ["x-attentive-hmac-sha256"], encoding: "hex", timestamp: "payload", toleranceSec: CONNECTOR_TOLERANCE_SEC },
  events: ROUTES.map((r) => ({ topic: r.topic, eventName: r.eventName, type: "track" as const, description: r.description })),
  consent: ["email_marketing", "sms_marketing"],
};

/** Digits at or above 1e11 are milliseconds (1973 as ms, year 5138 as seconds). Below that they are seconds. Text is ISO 8601. */
const looseTime = (v: unknown): string | undefined => {
  const n = typeof v === "string" && /^\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : v;
  if (typeof n === "number") return n >= 1e11 ? isoFromMillis(n) : isoFromSeconds(n);
  return isoFromText(v);
};

/**
 * `x-attentive-hmac-sha256` is the hex HMAC-SHA256 of the exact raw body. The body's own `timestamp` is the signed time, read only after the
 * signature matches. A body that is not a JSON object is `invalid_payload`. A missing or unreadable `timestamp` is `missing_timestamp`.
 */
export function verifyAttentiveConnectorSignature(input: ConnectorVerifyInput): ConnectorVerifyResult {
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  const signature = header(input.headers, "x-attentive-hmac-sha256");
  if (!signature) return { ok: false, reason: "missing_signature" };
  if (!/^[0-9a-fA-F]{64}$/.test(signature)) return { ok: false, reason: "malformed_signature" };
  const raw = bytes(input.rawBody);
  const expected = createHmac("sha256", input.secret).update(raw).digest("hex");
  if (!sameText(expected, signature.toLowerCase())) return { ok: false, reason: "signature_mismatch" };
  const body = object(parseJson(raw));
  if (!body) return { ok: false, reason: "invalid_payload" };
  const signedAt = looseTime(body.timestamp);
  if (!signedAt) return { ok: false, reason: "missing_timestamp" };
  if (!fresh(Date.parse(signedAt), input.now, ATTENTIVE_SOURCE_CONNECTOR.signature.toleranceSec)) return { ok: false, reason: "stale_timestamp" };
  return { ok: true, signedAt };
}

const fingerprint = (s: string) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);

function mapOne(p: Obj, fallbackTopic: string | undefined): ConnectorMappedEvent | { ignored: string } {
  const topic = (text(p.type, 64) ?? text(fallbackTopic, 64))?.toLowerCase();
  if (!topic) return { ignored: "invalid: attentive body needs a type" };
  const route = BY_TOPIC.get(topic);
  if (!route) return { ignored: `unsupported topic ${topic}` };
  const at = looseTime(p.timestamp);
  if (!at) return { ignored: "invalid: attentive body needs a timestamp" };
  const subscriber = object(p.subscriber);
  const externalId = id(subscriber?.external_id);
  const email = text(subscriber?.email, 320);
  const phone = text(subscriber?.phone, 40);
  const eventId = id(p.id) ?? id(p.event_id);
  const who = externalId ?? (email || phone ? fingerprint(`${email ?? ""}|${phone ?? ""}`) : undefined);
  const company = object(p.company);
  const built = route.build({
    eventId, at, unique: eventId ?? (who ? `${who}:${at}` : undefined), subscriberId: externalId,
    messageId: id(object(p.message)?.id), companyId: id(company?.id) ?? id(p.company),
  });
  if (typeof built === "string") return { ignored: built };
  return {
    provider: "attentive", eventName: route.eventName, type: "track", occurredAt: at, cursorAt: at, userId: externalId,
    traits: traits({ email, phone }), ...built,
  };
}

/** One event object. The topic is the body's `type`, else `input.topic`. The body is signed, the topic argument is not, so the body wins. */
export function mapAttentiveConnectorEvent(input: ConnectorMapInput): ConnectorMapResult {
  const body = object(input.payload);
  if (!body) return { ok: false, reason: "attentive body must be an event object" };
  const one = mapOne(body, input.topic);
  if ("ignored" in one) return { ok: true, events: [], ignored: [{ index: 0, reason: one.ignored }] };
  return { ok: true, events: [one], ignored: [] };
}

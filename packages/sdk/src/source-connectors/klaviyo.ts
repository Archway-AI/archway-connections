import { createHmac } from "node:crypto";
import { bytes, fresh, header, id, isoFromMillis, isoFromSeconds, isoFromText, object, props, sameText, text, traits } from "./internal.ts";
import type { Obj } from "./internal.ts";
import type { ConnectorMapInput, ConnectorMapResult, ConnectorMappedEvent, ConnectorPropertyValue, ConnectorVerifyInput, ConnectorVerifyResult, SourceConnectorSpec } from "./types.ts";
import { CONNECTOR_TOLERANCE_SEC } from "./types.ts";

/** What a topic's builder reads from one delivery entry. Every field came from the entry's own body. */
type Ctx = {
  eventId?: string;
  profileId?: string;
  /** The event's time, ISO. */
  at: string;
  /** The event id, else profile id + time. A retry of one delivery keeps it. A later opt-out has another id or time. */
  unique?: string;
  /** The entry, with its `attributes` block merged over it. */
  a: Obj;
};
type Built = { eventKey: string; properties: Record<string, ConnectorPropertyValue>; consent?: ConnectorMappedEvent["consent"] };
type Route = { topic: string; eventName: string; description: string; build: (c: Ctx) => Built | string };

/** Opt-out only. A Klaviyo delivery never makes anyone `subscribed`, whatever its body says. A spam complaint suppresses the channel. */
const optOut = (channel: "email" | "sms", status: "unsubscribed" | "suppressed" = "unsubscribed"): Route["build"] => (c) => {
  if (!c.unique) return "invalid: opt-out needs an event id or a profile id";
  return {
    eventKey: `consent:${channel}:${c.unique}`,
    properties: props({ provider: "klaviyo", consent_channel: channel, consent_status: status, profile_id: c.profileId, source_event_id: c.eventId }),
    consent: channel === "email" ? { email_marketing: status } : { sms_marketing: status },
  };
};

/**
 * A bounce is about the address, not consent: it states no opt-out. Only an explicit soft bounce stays soft.
 * A hard or unclassified bounce is `hard`, which retires the email endpoint on projection.
 */
const bounce: Route["build"] = (c) => {
  if (!c.unique) return "invalid: bounce needs an event id or a profile id";
  const extra = object(c.a.properties);
  // Prefer explicit bounce_type fields over generic `type` (which can be a JSON:API resource type or unrelated field).
  const explicitBounceType = [c.a.bounce_type, extra?.bounce_type, extra?.["Bounce Type"]]
    .map((v) => text(v, 64))
    .find((v): v is string => v !== undefined);
  const fallbackType = [c.a.type, extra?.type]
    .map((v) => text(v, 64))
    .find((v): v is string => v !== undefined && /^(?:soft|hard)(?:[_ -]?bounce)?$/i.test(v));
  const soft = /^soft(?:[_ -]?bounce)?$/i.test(explicitBounceType ?? fallbackType ?? "");
  return {
    eventKey: `message_bounced:email:${c.unique}`,
    properties: props({ provider: "klaviyo", channel: "email", bounce_type: soft ? "soft" : "hard", profile_id: c.profileId, source_event_id: c.eventId }),
  };
};

const message = (eventName: string, channel: "email" | "sms"): Route["build"] => (c) => {
  if (!c.unique) return "invalid: message event needs an event id or a profile id";
  const extra = object(c.a.properties);
  const pick = (key: string) => id(c.a[key]) ?? id(extra?.[key]);
  return {
    eventKey: `${eventName}:${channel}:${c.unique}`,
    properties: props({ channel, profile_id: c.profileId, campaign_id: pick("campaign_id"), flow_id: pick("flow_id"), message_id: pick("message_id") }),
  };
};

/** The registry. Topics match case-insensitively. Klaviyo names system topics in dotted form and metrics in plain words. */
const ROUTES: readonly Route[] = [
  { topic: "email.unsubscribed", eventName: "consent_updated", description: "An email unsubscribe. Emits email_marketing unsubscribed only.", build: optOut("email") },
  { topic: "Unsubscribed", eventName: "consent_updated", description: "The Unsubscribed metric, read as an email unsubscribe.", build: optOut("email") },
  { topic: "Marked Email as Spam", eventName: "consent_updated", description: "A spam complaint. Emits email_marketing suppressed only.", build: optOut("email", "suppressed") },
  { topic: "Bounced Email", eventName: "message_bounced", description: "An email bounce, bounce_type soft only when Klaviyo says soft, else hard. States no consent.", build: bounce },
  { topic: "sms.unsubscribed", eventName: "consent_updated", description: "An SMS unsubscribe. Emits sms_marketing unsubscribed only.", build: optOut("sms") },
  { topic: "Unsubscribed from SMS", eventName: "consent_updated", description: "The SMS unsubscribe metric.", build: optOut("sms") },
  { topic: "email.opened", eventName: "message_opened", description: "An email open, with campaign_id, flow_id and message_id when present.", build: message("message_opened", "email") },
  { topic: "email.clicked", eventName: "message_clicked", description: "An email click.", build: message("message_clicked", "email") },
  { topic: "sms.clicked", eventName: "message_clicked", description: "An SMS click.", build: message("message_clicked", "sms") },
];
const BY_TOPIC: ReadonlyMap<string, Route> = new Map(ROUTES.map((r) => [r.topic.toLowerCase(), r]));

export const KLAVIYO_SOURCE_CONNECTOR: SourceConnectorSpec = {
  provider: "klaviyo",
  label: "Klaviyo",
  version: 1,
  signature: { scheme: "klaviyo_hmac_sha256", headers: ["klaviyo-signature", "klaviyo-timestamp"], encoding: "hex", timestamp: "header", toleranceSec: CONNECTOR_TOLERANCE_SEC },
  events: ROUTES.map((r) => ({ topic: r.topic, eventName: r.eventName, type: "track" as const, description: r.description })),
  consent: ["email_marketing", "sms_marketing"],
};

/** The timestamp header: unix seconds as digits, or ISO 8601. Anything else is no usable time. */
const headerTime = (v: string): string | undefined => (/^\d{1,12}$/.test(v) ? isoFromSeconds(Number(v)) : isoFromText(v));

/**
 * `klaviyo-signature` is the hex HMAC-SHA256 of the raw body bytes followed at once, with no separator, by the exact `klaviyo-timestamp` string.
 * An unreadable timestamp is `missing_timestamp`: the delivery has no usable signed time.
 */
export function verifyKlaviyoConnectorSignature(input: ConnectorVerifyInput): ConnectorVerifyResult {
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  const signature = header(input.headers, "klaviyo-signature");
  if (!signature) return { ok: false, reason: "missing_signature" };
  if (!/^[0-9a-fA-F]{64}$/.test(signature)) return { ok: false, reason: "malformed_signature" };
  const stamp = header(input.headers, "klaviyo-timestamp");
  if (!stamp) return { ok: false, reason: "missing_timestamp" };
  const signedAt = headerTime(stamp);
  if (!signedAt) return { ok: false, reason: "missing_timestamp" };
  if (!fresh(Date.parse(signedAt), input.now, KLAVIYO_SOURCE_CONNECTOR.signature.toleranceSec)) return { ok: false, reason: "stale_timestamp" };
  const expected = createHmac("sha256", input.secret).update(bytes(input.rawBody)).update(stamp).digest("hex");
  return sameText(expected, signature.toLowerCase()) ? { ok: true, signedAt } : { ok: false, reason: "signature_mismatch" };
}

/** Digits at or above 1e11 are milliseconds (1973 as ms, year 5138 as seconds). Below that they are seconds. Text is ISO 8601. */
const looseTime = (v: unknown): string | undefined => {
  const n = typeof v === "string" && /^\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : v;
  if (typeof n === "number") return n >= 1e11 ? isoFromMillis(n) : isoFromSeconds(n);
  return isoFromText(v);
};

type One = ConnectorMappedEvent | { ignored: string };

function mapOne(e: Obj, fallbackTopic: string | undefined): One {
  // JSON:API style bodies keep fields in `attributes`. Flat bodies keep them on the entry. The attributes win.
  const a: Obj = { ...e, ...object(e.attributes) };
  const topic = (text(a.topic, 128) ?? text(a.event, 128) ?? text(a.metric_name, 128) ?? text(fallbackTopic, 128) ?? text(a.type, 128))?.toLowerCase();
  if (!topic) return { ignored: "invalid: klaviyo entry names no topic (topic, event, metric_name or type)" };
  const route = BY_TOPIC.get(topic);
  if (!route) return { ignored: `unsupported topic ${topic}` };
  const at = looseTime(a.occurred_at) ?? looseTime(a.timestamp) ?? looseTime(a.datetime) ?? looseTime(a.time);
  if (!at) return { ignored: "invalid: klaviyo entry needs occurred_at, timestamp, datetime or time" };
  const profile = object(a.profile) ?? object(a.person);
  const profileId = id(profile?.id) ?? id(a.profile_id);
  const eventId = id(a.id) ?? id(a.event_id);
  const built = route.build({ eventId, profileId, at, unique: eventId ?? (profileId ? `${profileId}:${at}` : undefined), a });
  if (typeof built === "string") return { ignored: built };
  return {
    provider: "klaviyo", eventName: route.eventName, type: "track", occurredAt: at, cursorAt: at, userId: profileId,
    traits: traits({ email: text(profile?.email ?? a.email, 320), phone: text(profile?.phone_number ?? profile?.phone ?? a.phone_number, 40) }),
    ...built,
  };
}

/** A single event object, or `{ data: [...] }` for a batch (`{ data: {...} }` is one event). One bad entry is ignored by index. */
export function mapKlaviyoConnectorEvent(input: ConnectorMapInput): ConnectorMapResult {
  const body = object(input.payload);
  if (!body) return { ok: false, reason: "klaviyo body must be an event object or { data: [...] }" };
  const list = Array.isArray(body.data) ? body.data : [object(body.data) ?? body];
  if (list.length === 0 || list.length > 1000) return { ok: false, reason: "klaviyo batch must hold 1 to 1000 events" };
  const result: ConnectorMapResult = { ok: true, events: [], ignored: [] };
  list.forEach((entry, index) => {
    const e = object(entry);
    const one = e ? mapOne(e, input.topic) : { ignored: "invalid: not an object" };
    if ("ignored" in one) result.ignored.push({ index, reason: one.ignored });
    else result.events.push(one);
  });
  return result;
}

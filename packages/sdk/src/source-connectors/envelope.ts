// The shared shape of the commerce webhooks (Skio, Loop, Okendo, Yotpo, Smile): one JSON object with a topic, an optional event id, a time,
// and the record under `data`. A connector is a signing header and a table of routes. Verify and map are written once, here.
import { z } from "zod";
import {
  bytes, fresh, header, id, isSignatureShaped, hmacDigest, looseTime, object, parseJson, pick, sameSignature, text,
} from "./internal.ts";
import type { Obj, SignatureEncoding } from "./internal.ts";
import type {
  ConnectorMapInput, ConnectorMapResult, ConnectorMappedEvent, ConnectorPropertyValue, ConnectorVerifyInput, ConnectorVerifyResult,
  SourceConnectorProvider, SourceConnectorSpec,
} from "./types.ts";
import { CONNECTOR_TOLERANCE_SEC } from "./types.ts";

export type Delivery = {
  /** Normalized: lower case, runs of `/ _ - :` and spaces become one dot (`Subscription_Created` is `subscription.created`). */
  topic: string;
  /** The delivery's own `id` or `event_id`. */
  eventId?: string;
  /** The delivery's time, from the signed body. */
  at: string;
  /** The record: `data`, else `payload`, else `object`, else the body itself. */
  data: Obj;
  body: Obj;
};

export type Built = {
  /** The provider's id for the thing the event is about. Keys the event when the route is `once`, else keys it with the time when the delivery has no id. */
  objectId?: string;
  occurredAt?: string;
  userId?: string;
  traits?: ConnectorMappedEvent["traits"];
  properties: Record<string, ConnectorPropertyValue>;
};

export type EnvelopeRoute = {
  /** Every spelling the provider may send. Each is listed in the spec. */
  topics: readonly string[];
  eventName: string;
  description: string;
  /** One fact per object: redeliveries under a new delivery id still dedupe. Without it a delivery id (else object + time) keys the event. */
  once?: boolean;
  /** A string is the reason the delivery cannot be mapped. */
  build: (d: Delivery) => Built | string;
};

export type EnvelopeDefinition = {
  provider: SourceConnectorProvider;
  label: string;
  scheme: SourceConnectorSpec["signature"]["scheme"];
  /** Lowercase header name. The one place a vendor's header is named. */
  header: string;
  encoding: SignatureEncoding;
  routes: readonly EnvelopeRoute[];
};

export const normalizeTopic = (s: string): string => s.trim().toLowerCase().replace(/[\s/_\-:]+/g, ".");

const TIME_KEYS = ["created_at", "createdAt", "occurred_at", "occurredAt", "timestamp", "triggered_at", "triggeredAt", "event_time", "eventTime"] as const;
export const deliveryTime = (body: Obj): string | undefined => looseTime(pick(body, ...TIME_KEYS));

const opt = <T extends z.ZodType>(t: T) => t.optional().catch(undefined);
const scalar = z.union([z.string().max(256), z.number()]);
const record = z.record(z.string(), z.unknown());
/** The parts of a delivery the router reads. A field of the wrong type is as good as absent. */
const EnvelopeSchema = z.looseObject({
  topic: opt(z.string().max(128)), type: opt(z.string().max(128)), event: opt(z.string().max(128)),
  event_type: opt(z.string().max(128)), eventType: opt(z.string().max(128)),
  id: opt(scalar), event_id: opt(scalar), eventId: opt(scalar),
  data: opt(record), payload: opt(record), object: opt(record),
});

export function createEnvelopeConnector(def: EnvelopeDefinition) {
  const byTopic: ReadonlyMap<string, EnvelopeRoute> = new Map(def.routes.flatMap((r) => r.topics.map((t) => [normalizeTopic(t), r] as const)));
  const spec: SourceConnectorSpec = {
    provider: def.provider, label: def.label, version: 1,
    signature: { scheme: def.scheme, headers: [def.header], encoding: def.encoding, timestamp: "payload", toleranceSec: CONNECTOR_TOLERANCE_SEC },
    events: def.routes.flatMap((r) => r.topics.map((topic) => ({ topic, eventName: r.eventName, type: "track" as const, description: r.description }))),
    consent: [],
  };

  /** The header is the HMAC-SHA256 of the exact raw body. The body's own time is the signed time, read only after the signature matches. */
  function verify(input: ConnectorVerifyInput): ConnectorVerifyResult {
    if (!input.secret) return { ok: false, reason: "missing_secret" };
    const supplied = header(input.headers, def.header)?.trim();
    if (!supplied) return { ok: false, reason: "missing_signature" };
    if (!isSignatureShaped(def.encoding, supplied)) return { ok: false, reason: "malformed_signature" };
    const raw = bytes(input.rawBody);
    if (!sameSignature(def.encoding, hmacDigest(input.secret, [raw], def.encoding), supplied)) return { ok: false, reason: "signature_mismatch" };
    const body = object(parseJson(raw));
    if (!body) return { ok: false, reason: "invalid_payload" };
    const signedAt = deliveryTime(body);
    if (!signedAt) return { ok: false, reason: "missing_timestamp" };
    if (!fresh(Date.parse(signedAt), input.now, spec.signature.toleranceSec)) return { ok: false, reason: "stale_timestamp" };
    return { ok: true, signedAt };
  }

  /** The topic is the body's `topic`, `type`, `event`, `event_type` or `eventType`, else `input.topic`. The body is signed, the topic argument is not, so the body wins. */
  function map(input: ConnectorMapInput): ConnectorMapResult {
    const body = object(input.payload);
    const parsed = body && EnvelopeSchema.safeParse(body);
    if (!body || !parsed?.success) return { ok: false, reason: `${def.label} body must be an event object` };
    const e = parsed.data;
    const rawTopic = e.topic ?? e.type ?? e.event ?? e.event_type ?? e.eventType ?? text(input.topic, 128);
    const topic = rawTopic ? normalizeTopic(rawTopic) : undefined;
    if (!topic) return { ok: false, reason: `${def.label} delivery needs a topic, type or event field` };
    const route = byTopic.get(topic);
    if (!route) return { ok: true, events: [], ignored: [{ index: 0, reason: `unsupported topic ${topic}` }] };
    const ignore = (reason: string): ConnectorMapResult => ({ ok: true, events: [], ignored: [{ index: 0, reason }] });
    const at = deliveryTime(body);
    if (!at) return ignore(`invalid: ${def.label} delivery needs a time`);
    const eventId = id(e.id ?? e.event_id ?? e.eventId);
    const built = route.build({ topic, eventId, at, data: e.data ?? e.payload ?? e.object ?? body, body });
    if (typeof built === "string") return ignore(built.startsWith("invalid") ? built : `invalid: ${built}`);
    const ref = route.once ? built.objectId ?? eventId : eventId ?? (built.objectId ? `${built.objectId}:${at}` : undefined);
    if (!ref) return ignore(`invalid: ${def.label} ${route.eventName} needs an id`);
    const occurredAt = built.occurredAt ?? at;
    const event: ConnectorMappedEvent = {
      provider: def.provider, eventKey: `${route.eventName}:${ref}`, eventName: route.eventName, type: "track", occurredAt, cursorAt: occurredAt,
      userId: built.userId, traits: built.traits ?? {}, properties: built.properties,
    };
    return { ok: true, events: [event], ignored: [] };
  }

  return { spec, verify, map };
}

import { createHmac } from "node:crypto";
import { bytes, fresh, header, id, isoFromText, object, parseJson, props, sameText, text, traits } from "./internal.ts";
import type { Obj } from "./internal.ts";
import type { ConnectorMapInput, ConnectorMapResult, ConnectorMappedEvent, ConnectorPropertyValue, ConnectorVerifyInput, ConnectorVerifyResult, SourceConnectorSpec } from "./types.ts";
import { CONNECTOR_TOLERANCE_SEC } from "./types.ts";

type Ctx = {
  ticket: Obj;
  ticketId: string;
  /** updated_datetime, else created_datetime. */
  at: string;
};
type Built = { eventKey: string; occurredAt: string; properties: Record<string, ConnectorPropertyValue> };
type Route = { topic: string; eventName: string; description: string; build: (c: Ctx) => Built };

/** Properties are scalars. Tag names are free text an agent typed, so only their count is kept. */
const common = (c: Ctx): Record<string, ConnectorPropertyValue> => {
  const customer = object(c.ticket.customer);
  const meta = object(c.ticket.meta);
  return props({
    ticket_id: c.ticketId,
    status: text(c.ticket.status, 32),
    channel: text(c.ticket.channel, 32),
    tag_count: Array.isArray(c.ticket.tags) ? c.ticket.tags.length : undefined,
    order_id: id(c.ticket.order_id) ?? id(meta?.order_id),
    gorgias_customer_id: id(customer?.id),
  });
};

const ROUTES: readonly Route[] = [
  {
    topic: "ticket-created", eventName: "support_ticket_created", description: "A new ticket. Keyed once per ticket.",
    build: (c) => ({ eventKey: `ticket:${c.ticketId}:created`, occurredAt: isoFromText(c.ticket.created_datetime) ?? c.at, properties: common(c) }),
  },
  {
    topic: "ticket-updated", eventName: "support_ticket_updated", description: "A ticket change. Keyed by updated_datetime, so each revision is a new event.",
    build: (c) => ({ eventKey: `ticket:${c.ticketId}:updated:${c.at}`, occurredAt: c.at, properties: common(c) }),
  },
  {
    topic: "ticket-closed", eventName: "support_ticket_closed", description: "A closed ticket. Keyed by closed_datetime (else updated_datetime), so a reopened and re-closed ticket is a new event.",
    build: (c) => {
      const closedAt = isoFromText(c.ticket.closed_datetime) ?? c.at;
      return { eventKey: `ticket:${c.ticketId}:closed:${closedAt}`, occurredAt: closedAt, properties: common(c) };
    },
  },
];
const BY_TOPIC: ReadonlyMap<string, Route> = new Map(ROUTES.map((r) => [r.topic, r]));

export const GORGIAS_SOURCE_CONNECTOR: SourceConnectorSpec = {
  provider: "gorgias",
  label: "Gorgias",
  version: 1,
  signature: { scheme: "gorgias_hmac_sha256", headers: ["x-gorgias-hmac-sha256"], encoding: "hex", timestamp: "payload", toleranceSec: CONNECTOR_TOLERANCE_SEC },
  events: ROUTES.map((r) => ({ topic: r.topic, eventName: r.eventName, type: "track" as const, description: r.description })),
  consent: [],
};

/** The ticket is the body, or the body's `ticket` object. */
const ticketOf = (body: Obj): Obj => object(body.ticket) ?? body;
const signedTime = (ticket: Obj): string | undefined => isoFromText(ticket.updated_datetime) ?? isoFromText(ticket.created_datetime);

/**
 * `x-gorgias-hmac-sha256` is the hex HMAC-SHA256 of the exact raw body. The signed time is the ticket's `updated_datetime`, else `created_datetime`,
 * read only after the signature matches.
 */
export function verifyGorgiasConnectorSignature(input: ConnectorVerifyInput): ConnectorVerifyResult {
  if (!input.secret) return { ok: false, reason: "missing_secret" };
  const signature = header(input.headers, "x-gorgias-hmac-sha256");
  if (!signature) return { ok: false, reason: "missing_signature" };
  if (!/^[0-9a-fA-F]{64}$/.test(signature)) return { ok: false, reason: "malformed_signature" };
  const raw = bytes(input.rawBody);
  const expected = createHmac("sha256", input.secret).update(raw).digest("hex");
  if (!sameText(expected, signature.toLowerCase())) return { ok: false, reason: "signature_mismatch" };
  const body = object(parseJson(raw));
  if (!body) return { ok: false, reason: "invalid_payload" };
  const signedAt = signedTime(ticketOf(body));
  if (!signedAt) return { ok: false, reason: "missing_timestamp" };
  if (!fresh(Date.parse(signedAt), input.now, GORGIAS_SOURCE_CONNECTOR.signature.toleranceSec)) return { ok: false, reason: "stale_timestamp" };
  return { ok: true, signedAt };
}

/** The topic is the body's `event`, else its `type`, else `input.topic`. The body is signed, the topic argument is not, so the body wins. `ticket_created` reads as `ticket-created`. */
export function mapGorgiasConnectorEvent(input: ConnectorMapInput): ConnectorMapResult {
  const body = object(input.payload);
  if (!body) return { ok: false, reason: "gorgias body must be a ticket object" };
  const topic = (text(body.event, 64) ?? text(body.type, 64) ?? text(input.topic, 64))?.toLowerCase().replaceAll("_", "-");
  if (!topic) return { ok: false, reason: "gorgias delivery needs an event or type field, or a topic" };
  const route = BY_TOPIC.get(topic);
  if (!route) return { ok: true, events: [], ignored: [{ index: 0, reason: `unsupported topic ${topic}` }] };
  const ticket = ticketOf(body);
  const ticketId = id(ticket.id);
  const at = signedTime(ticket);
  if (!ticketId || !at) return { ok: false, reason: "gorgias ticket needs id and updated_datetime or created_datetime" };
  const customer = object(ticket.customer);
  const externalId = id(customer?.external_id);
  const event: ConnectorMappedEvent = {
    provider: "gorgias", eventName: route.eventName, type: "track", cursorAt: at, userId: externalId,
    traits: traits({ email: text(customer?.email, 320) }),
    ...route.build({ ticket, ticketId, at }),
  };
  return { ok: true, events: [event], ignored: [] };
}

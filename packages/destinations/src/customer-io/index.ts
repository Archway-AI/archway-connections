// Customer.io Track API v2 destination (actions: identify, track_event, group). Contract cited 2026-12-23 from docs.customer.io:
//   Endpoint   POST https://track.customer.io/api/v2/batch (US) or https://track-eu.customer.io/api/v2/batch (EU), Authorization: Basic base64(site_id:api_key),
//              body { batch: [...] }. A batch is at most 500 KB and each entry at most 32 KB. https://docs.customer.io/api/track/#operation/batch
//   Entries    person identify: { type: "person", identifiers: { id } | { email }, action: "identify", timestamp (Unix seconds), attributes }.
//              person event:    { type: "person", identifiers, action: "event", name, id (a ULID; Customer.io deduplicates on it), timestamp, attributes }.
//              object identify: { type: "object", identifiers: { object_type_id, object_id }, action: "identify", timestamp, attributes,
//                                 cio_relationships: [{ identifiers: { id } }] } relates the person to a company/account object (Archway `group`).
//   Answer     200 {} when every entry is accepted. 207 { errors: [{ batch_index, reason, field, message }] } names rejected entries; the others are accepted.
//   Test mode  The Track API has no validate-only flag: testMode is a local dry run.
import { createHash } from "node:crypto";
import { classifyByStatus, defineActionDestination, failAll, httpError, makeScrubber, MONEY_EVENT_NAMES, MoneyMappingSchema, okAll, request, selectDestinationMoney } from "@archwayai/connections-sdk";
import type { ActionDestinationAdapter, ActionMappedItem, ItemOutcome, SendContext, SendResult } from "@archwayai/connections-sdk";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { z } from "zod";

export const CUSTOMER_IO_ENDPOINTS = { us: "https://track.customer.io/api/v2/batch", eu: "https://track-eu.customer.io/api/v2/batch" } as const;

export const CustomerIoConfig = z.object({
  region: z.enum(["us", "eu"]).default("us"),
  /** The object type id that Archway `group` events identify (Customer.io's first object type is "1"). */
  objectTypeId: z.string().regex(/^\d{1,8}$/).default("1"),
  /** Event renames; null skips an event. */
  eventMap: z.record(z.string(), z.string().min(1).max(100).nullable()).default({}),
  money: MoneyMappingSchema.optional(),
});
export type CustomerIoConfig = z.infer<typeof CustomerIoConfig>;

const Scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const PersonIds = z.union([z.object({ id: z.string().min(1).max(150) }), z.object({ email: z.string().min(3).max(320) })]);
const EntrySchema = z.union([
  z.object({ type: z.literal("person"), identifiers: PersonIds, action: z.literal("identify"), timestamp: z.number().int(), attributes: z.record(z.string(), Scalar) }),
  z.object({ type: z.literal("person"), identifiers: PersonIds, action: z.literal("event"), name: z.string().min(1).max(100), id: z.string().length(26), timestamp: z.number().int(), attributes: z.record(z.string(), Scalar) }),
  z.object({
    type: z.literal("object"),
    identifiers: z.object({ object_type_id: z.string(), object_id: z.string().min(1).max(150) }),
    action: z.literal("identify"),
    timestamp: z.number().int(),
    attributes: z.record(z.string(), Scalar),
    cio_relationships: z.array(z.object({ identifiers: PersonIds })),
  }),
]);
export type CustomerIoEntry = z.infer<typeof EntrySchema>;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A ULID whose time part is the event time and whose random part is derived from event_id, so a resend carries the same dedup id. */
export function eventUlid(eventId: string, occurredAt: string): string {
  let ms = Math.max(0, Date.parse(occurredAt));
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[ms % 32]! + time;
    ms = Math.floor(ms / 32);
  }
  const bytes = createHash("sha256").update(`archway:connections:customer_io:${eventId}`).digest();
  let bits = 0n;
  for (let i = 0; i < 10; i++) bits = (bits << 8n) | BigInt(bytes[i]!);
  let rand = "";
  for (let i = 0; i < 16; i++) {
    rand = CROCKFORD[Number(bits & 31n)]! + rand;
    bits >>= 5n;
  }
  return time + rand;
}

function personIds(event: ArchwayEvent): { id: string } | { email: string } | undefined {
  if (event.identity.user_id) return { id: event.identity.user_id };
  const email = event.traits.email?.trim().toLowerCase();
  return email ? { email } : undefined;
}
const matchInputsOf = (ids: { id: string } | { email: string }): string[] => ("id" in ids ? ["id"] : ["email"]);
const NO_ID = "Customer.io needs identity.user_id or traits.email";
const seconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

function scalarProps(src: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "string" || typeof v === "boolean" || v === null || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  return out;
}

const ENTRY_REJECTED = "customer_io_entry_rejected";
const EMAIL_SHAPE = /[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+\.[A-Za-z]{2,}/g;

function idValues(entry: CustomerIoEntry): (string | undefined)[] {
  const own = "object_id" in entry.identifiers ? [entry.identifiers.object_id] : Object.values(entry.identifiers);
  const related = entry.type === "object" ? entry.cio_relationships.flatMap((r) => Object.values(r.identifiers)) : [];
  return [...own, ...related];
}

async function batch(items: ActionMappedItem<CustomerIoEntry>[], ctx: SendContext<CustomerIoConfig>): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const url = CUSTOMER_IO_ENDPOINTS[ctx.config.region];
  const summary = { region: ctx.config.region, entries: items.length, names: items.map((i) => i.vendorEventName), event_ids: items.map((i) => i.eventId) };
  if (ctx.testMode) return { http: [{ method: "POST", url, durationMs: 0, request: summary }], outcomes: okAll(items.length), dryRun: true };
  const site = ctx.credentials.site_id ?? "";
  const key = ctx.credentials.api_key ?? "";
  const basic = Buffer.from(`${site}:${key}`).toString("base64");
  const known = makeScrubber([key, site, basic, ...items.flatMap((i) => idValues(i.payload))]);
  // Customer.io error messages can quote attribute values, so any email-shaped text goes too.
  const scrub = (text: string): string => known(text).replace(EMAIL_SHAPE, "[redacted]");
  const res = await request({ fetch: ctx.fetch, method: "POST", url, headers: { authorization: `Basic ${basic}` }, json: { batch: items.map((i) => i.payload) }, signal: ctx.signal, summary });
  if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
  if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
  let body: { errors?: { batch_index?: unknown; reason?: unknown; field?: unknown; message?: unknown }[]; meta?: { error?: unknown } } | undefined;
  try {
    body = JSON.parse(res.text) as typeof body;
  } catch {
    body = undefined;
  }
  if (res.status === 207 || (res.status === 200 && Array.isArray(body?.errors) && body.errors.length > 0)) {
    const rejected = new Map<number, string>();
    for (const e of body?.errors ?? []) {
      if (typeof e.batch_index === "number") rejected.set(e.batch_index, [e.reason, e.field, e.message].filter((x) => typeof x === "string").join(" "));
    }
    const outcomes: ItemOutcome[] = items.map((_, idx) => {
      const why = rejected.get(idx);
      return why === undefined ? { ok: true } : { ok: false, error: { message: scrub(`Customer.io batch[${idx}]: ${why || "rejected"}`).slice(0, 300), status: res.status, code: ENTRY_REJECTED } };
    });
    return { http: [res.record], outcomes };
  }
  if (res.status !== undefined && res.status >= 200 && res.status < 300) return { http: [res.record], outcomes: okAll(items.length) };
  const why = typeof body?.meta?.error === "string" ? `: ${body.meta.error}` : "";
  return { http: [res.record], outcomes: failAll(items.length, { ...httpError(res), message: scrub(`Customer.io ${res.status}${why}`).slice(0, 300) }) };
}

export const customerIoAdapter: ActionDestinationAdapter<CustomerIoConfig> = defineActionDestination<CustomerIoConfig>({
  type: "customer_io",
  label: "Customer.io",
  category: "marketing",
  ordering: "person",
  limits: { maxBatchSize: 100, requestsPerSecond: 10 },
  credentialKeys: ["site_id", "api_key"],
  configSchema: CustomerIoConfig,
  classify(error) {
    if (error.code === ENTRY_REJECTED) return "drop";
    return classifyByStatus(error);
  },
  actions: {
    identify: {
      key: "identify",
      name: "Identify Person",
      description: "Creates or updates a Customer.io person on identify events.",
      category: "marketing",
      defaultTrigger: 'type == "identify"',
      fieldsSchema: EntrySchema,
      map(event) {
        const ids = personIds(event);
        if (!ids) return { kind: "skip", reason: NO_ID };
        const t = event.traits;
        const attributes = {
          ...(t.email ? { email: t.email.trim().toLowerCase() } : {}),
          ...(t.first_name ? { first_name: t.first_name } : {}),
          ...(t.last_name ? { last_name: t.last_name } : {}),
          ...(t.phone ? { phone: t.phone } : {}),
          ...(t.city ? { city: t.city } : {}),
          ...(t.country ? { country: t.country } : {}),
          ...scalarProps(t.extra ?? {}),
        };
        return { kind: "item", payload: { type: "person", identifiers: ids, action: "identify", timestamp: seconds(event.occurred_at), attributes }, matchInputs: matchInputsOf(ids), vendorEventName: "identify" };
      },
      perform: batch,
    },
    track_event: {
      key: "track_event",
      name: "Track Event",
      description: "Sends track events as Customer.io person events, deduplicated by a ULID derived from event_id.",
      category: "marketing",
      defaultTrigger: 'type == "track"',
      fieldsSchema: EntrySchema,
      map(event, { config }) {
        const name = Object.hasOwn(config.eventMap, event.event_name) ? config.eventMap[event.event_name] : event.event_name;
        if (name === null || name === undefined) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
        const ids = personIds(event);
        if (!ids) return { kind: "skip", reason: NO_ID };
        const money = MONEY_EVENT_NAMES.includes(event.event_name) ? selectDestinationMoney(event, config.money) : ({ kind: "event", event } as const);
        if (money.kind === "skip") return money;
        return {
          kind: "item",
          payload: { type: "person", identifiers: ids, action: "event", name, id: eventUlid(event.event_id, event.occurred_at), timestamp: seconds(event.occurred_at), attributes: scalarProps(money.event.properties) },
          matchInputs: matchInputsOf(ids),
          vendorEventName: name,
        };
      },
      perform: batch,
    },
    group: {
      key: "group",
      name: "Identify Object",
      description: "Identifies a Customer.io object for a group event and relates the person to it.",
      category: "marketing",
      defaultTrigger: 'type == "group"',
      fieldsSchema: EntrySchema,
      map(event, { config }) {
        const groupId = typeof event.properties.group_id === "string" ? event.properties.group_id.trim() : "";
        if (!groupId) return { kind: "skip", reason: "Customer.io group needs properties.group_id" };
        const ids = personIds(event);
        if (!ids) return { kind: "skip", reason: NO_ID };
        const { group_id: _omit, ...rest } = event.properties;
        return {
          kind: "item",
          payload: {
            type: "object",
            identifiers: { object_type_id: config.objectTypeId, object_id: groupId },
            action: "identify",
            timestamp: seconds(event.occurred_at),
            attributes: scalarProps(rest),
            cio_relationships: [{ identifiers: ids }],
          },
          matchInputs: matchInputsOf(ids),
          vendorEventName: "group",
        };
      },
      perform: batch,
    },
  },
});

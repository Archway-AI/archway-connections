// Amplitude HTTP V2 API destination (actions: identify, track_event). Contract cited 2026-12-23 from amplitude.com/docs:
//   Endpoint   POST https://api2.amplitude.com/2/httpapi (US) or https://api.eu.amplitude.com/2/httpapi (EU residency), body { api_key, events: [...] }.
//              The project API key travels in the body, never in a header or the URL. https://amplitude.com/docs/apis/analytics/http-v2
//   Event      { user_id | device_id (5+ characters each by default), event_type, time (epoch ms), insert_id (deduplicated for 7 days),
//              event_properties, user_properties, price, quantity, revenue, revenueType, productId }. revenue = price x quantity when both are sent.
//   Identify   event_type "$identify" with user_properties { $set: {...} } updates the user without counting an event.
//   Answer     200 { code: 200, events_ingested }. 400 rejects the whole batch and names the bad events:
//              { error, events_with_invalid_fields: { field: [index] }, events_with_missing_fields: { field: [index] } }. 413 too large, 429 throttled.
//   Test mode  The HTTP V2 API has no validate-only flag: testMode is a local dry run.
import { classifyByStatus, defineActionDestination, failAll, httpError, makeScrubber, MONEY_EVENT_NAMES, MoneyMappingSchema, okAll, request, selectDestinationMoney } from "@archwayai/connections-sdk";
import type { ActionDestinationAdapter, ActionMappedItem, DeliveryError, ItemOutcome, SendContext, SendResult } from "@archwayai/connections-sdk";
import { Item, toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { z } from "zod";

export const AMPLITUDE_ENDPOINTS = { us: "https://api2.amplitude.com/2/httpapi", eu: "https://api.eu.amplitude.com/2/httpapi" } as const;

export const AmplitudeConfig = z.object({
  region: z.enum(["us", "eu"]).default("us"),
  /** event_type renames; null skips an event. */
  eventMap: z.record(z.string(), z.string().min(1).max(1024).nullable()).default({}),
  money: MoneyMappingSchema.optional(),
});
export type AmplitudeConfig = z.infer<typeof AmplitudeConfig>;

const Scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const AmplitudeEventSchema = z.object({
  user_id: z.string().min(5).max(1024).optional(),
  device_id: z.string().min(5).max(1024).optional(),
  event_type: z.string().min(1).max(1024),
  time: z.number().int(),
  insert_id: z.string().min(1).max(128),
  event_properties: z.record(z.string(), Scalar).optional(),
  user_properties: z.record(z.string(), z.unknown()).optional(),
  price: z.number().optional(),
  quantity: z.number().int().optional(),
  revenue: z.number().optional(),
  revenueType: z.string().optional(),
  productId: z.string().optional(),
});
export type AmplitudeEvent = z.infer<typeof AmplitudeEventSchema>;

const PURCHASE_NAMES = new Set(["purchase", "purchase_observed", "order_completed"]);

function idsOf(event: ArchwayEvent): { user_id?: string; device_id?: string } | undefined {
  const user = event.identity.user_id && event.identity.user_id.length >= 5 ? event.identity.user_id : undefined;
  const device = event.identity.instance_id && event.identity.instance_id.length >= 5 ? event.identity.instance_id : undefined;
  if (!user && !device) return undefined;
  return { ...(user ? { user_id: user } : {}), ...(device ? { device_id: device } : {}) };
}
const matchInputsOf = (ids: { user_id?: string; device_id?: string }): string[] => [...(ids.user_id ? ["user_id"] : []), ...(ids.device_id ? ["device_id"] : [])];
const NO_ID = "Amplitude needs identity.user_id or identity.instance_id of 5+ characters";

function scalarProps(src: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "string" || typeof v === "boolean" || v === null || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  return out;
}

/** price/quantity/revenue for a money event; a refund is negative revenue with revenueType "refund". */
function revenueFields(event: ArchwayEvent): Pick<AmplitudeEvent, "price" | "quantity" | "revenue" | "revenueType"> {
  const p = event.properties;
  if (typeof p.currency !== "string" || typeof p.value_minor !== "number" || p.value_minor < 0) return {};
  const major = toMajor(p.value_minor, p.currency);
  if (PURCHASE_NAMES.has(event.event_name)) return { price: major, quantity: 1, revenue: major, revenueType: "purchase" };
  if (event.event_name === "refund" || event.event_name === "order_refunded") return { price: -major, quantity: 1, revenue: -major, revenueType: "refund" };
  return {};
}

const BATCH_REJECTED = "amplitude_batch_rejected";
const EVENT_INVALID = "amplitude_event_invalid";

async function post(items: ActionMappedItem<AmplitudeEvent>[], ctx: SendContext<AmplitudeConfig>): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const url = AMPLITUDE_ENDPOINTS[ctx.config.region];
  const summary = { region: ctx.config.region, events: items.length, event_types: items.map((i) => i.vendorEventName), event_ids: items.map((i) => i.eventId) };
  if (ctx.testMode) return { http: [{ method: "POST", url, durationMs: 0, request: summary }], outcomes: okAll(items.length), dryRun: true };
  const key = ctx.credentials.api_key ?? "";
  const scrub = makeScrubber([key, ...items.flatMap((i) => [i.payload.user_id, i.payload.device_id])]);
  const res = await request({ fetch: ctx.fetch, method: "POST", url, json: { api_key: key, events: items.map((i) => i.payload) }, signal: ctx.signal, summary });
  if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
  if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
  if (res.status !== undefined && res.status >= 200 && res.status < 300) return { http: [res.record], outcomes: okAll(items.length) };
  let body: { error?: unknown; events_with_invalid_fields?: unknown; events_with_missing_fields?: unknown } | undefined;
  try {
    body = JSON.parse(res.text) as typeof body;
  } catch {
    body = undefined;
  }
  const why = typeof body?.error === "string" ? `: ${body.error}` : "";
  const base: DeliveryError = { ...httpError(res), message: scrub(`Amplitude ${res.status}${why}`).slice(0, 300) };
  if (res.status !== 400) return { http: [res.record], outcomes: failAll(items.length, base) };
  // A 400 rejects the whole batch. The named events are bad and drop; the others were never ingested and go again (insert_id keeps that safe).
  const bad = new Set<number>();
  for (const group of [body?.events_with_invalid_fields, body?.events_with_missing_fields]) {
    if (!group || typeof group !== "object") continue;
    for (const list of Object.values(group as Record<string, unknown>)) if (Array.isArray(list)) for (const i of list) if (typeof i === "number") bad.add(i);
  }
  if (bad.size === 0) return { http: [res.record], outcomes: failAll(items.length, base) };
  const outcomes: ItemOutcome[] = items.map((_, idx) =>
    bad.has(idx) ? { ok: false, error: { ...base, code: EVENT_INVALID } } : { ok: false, error: { ...base, code: BATCH_REJECTED, message: "Amplitude rejected the batch for another event" } },
  );
  return { http: [res.record], outcomes };
}

export const amplitudeAdapter: ActionDestinationAdapter<AmplitudeConfig> = defineActionDestination<AmplitudeConfig>({
  type: "amplitude",
  label: "Amplitude",
  category: "analytics",
  limits: { maxBatchSize: 1000, requestsPerSecond: 10 },
  credentialKeys: ["api_key"],
  configSchema: AmplitudeConfig,
  classify(error) {
    if (error.code === BATCH_REJECTED) return "retry";
    if (error.code === EVENT_INVALID) return "drop";
    return classifyByStatus(error);
  },
  actions: {
    identify: {
      key: "identify",
      name: "Identify User",
      description: "Sets Amplitude user properties with a $identify event.",
      category: "analytics",
      defaultTrigger: 'type == "identify"',
      fieldsSchema: AmplitudeEventSchema,
      map(event) {
        const ids = idsOf(event);
        if (!ids) return { kind: "skip", reason: NO_ID };
        const t = event.traits;
        const set: Record<string, unknown> = {
          ...(t.email ? { email: t.email.trim().toLowerCase() } : {}),
          ...(t.first_name ? { first_name: t.first_name } : {}),
          ...(t.last_name ? { last_name: t.last_name } : {}),
          ...(t.city ? { city: t.city } : {}),
          ...(t.region ? { region: t.region } : {}),
          ...(t.country ? { country: t.country } : {}),
          ...scalarProps(t.extra ?? {}),
        };
        return {
          kind: "item",
          payload: { ...ids, event_type: "$identify", time: Date.parse(event.occurred_at), insert_id: event.event_id, user_properties: { $set: set } },
          matchInputs: matchInputsOf(ids),
          vendorEventName: "$identify",
        };
      },
      perform: post,
    },
    track_event: {
      key: "track_event",
      name: "Track Event",
      description: "Sends track, page and screen events, with revenue fields on purchases and refunds.",
      category: "analytics",
      defaultTrigger: 'type in ["track", "page", "screen"]',
      fieldsSchema: AmplitudeEventSchema,
      map(event, { config }) {
        const name = Object.hasOwn(config.eventMap, event.event_name) ? config.eventMap[event.event_name] : event.event_name;
        if (name === null || name === undefined) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
        const ids = idsOf(event);
        if (!ids) return { kind: "skip", reason: NO_ID };
        const money = MONEY_EVENT_NAMES.includes(event.event_name) ? selectDestinationMoney(event, config.money) : ({ kind: "event", event } as const);
        if (money.kind === "skip") return money;
        const props = scalarProps(money.event.properties);
        const items = Item.array().safeParse(money.event.properties.items);
        if (items.success && items.data.length > 0) props.item_ids = items.data.map((i) => i.item_id).join(",");
        return {
          kind: "item",
          payload: { ...ids, event_type: name, time: Date.parse(event.occurred_at), insert_id: event.event_id, event_properties: props, ...revenueFields(money.event) },
          matchInputs: matchInputsOf(ids),
          vendorEventName: name,
        };
      },
      perform: post,
    },
  },
});

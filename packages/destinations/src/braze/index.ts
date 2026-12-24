// Braze /users/track destination (actions: identify_user, track_purchase, track_event). Contract cited 2026-12-23 from braze.com/docs:
//   Endpoint   POST {rest_endpoint}/users/track, Authorization: Bearer <REST API key with users.track>, body { attributes?, events?, purchases? }.
//              Each array takes at most 75 objects per request. https://www.braze.com/docs/api/endpoints/user_data/post_user_track/
//   Endpoints  The REST endpoint is per instance: https://rest.iad-01.braze.com ... https://rest.fra-02.braze.eu. Only that shape is accepted (SSRF guard).
//              https://www.braze.com/docs/api/basics/#endpoints
//   Objects    attributes { external_id | email, first_name, last_name, email, phone, country, home_city, ...custom }.
//              events { external_id | email, name, time (ISO 8601), properties }.
//              purchases { external_id | email, product_id, currency, price (major units), quantity, time, properties }.
//   Answer     201 { message: "success", attributes_processed?, events_processed?, purchases_processed?, errors?: [{ type, input_array, index }] }.
//              An object listed in errors was rejected; the others were processed. 429 carries X-RateLimit-Reset / Retry-After.
//   Dedup      /users/track has no deduplication key for events or purchases, so those actions are not idempotent: the worker never resends one whose answer was lost.
//   Test mode  Braze has no sandbox flag on /users/track: testMode is a local dry run.
import { classifyByStatus, defineActionDestination, failAll, httpError, isBlockedHostname, makeScrubber, MONEY_EVENT_NAMES, MoneyMappingSchema, okAll, request, selectDestinationMoney } from "@archwayai/connections-sdk";
import type { ActionDestinationAdapter, ActionMappedItem, DeliveryError, ItemOutcome, SendContext, SendResult } from "@archwayai/connections-sdk";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { Item, toMajor } from "@archwayai/connections-spec";
import { z } from "zod";

export const BRAZE_REST_ENDPOINT = /^https:\/\/rest\.[a-z]{2,4}-\d{2}\.braze\.(?:com|eu)$/;
const PURCHASE_NAMES = ["purchase", "purchase_observed", "order_completed"];

export const BrazeConfig = z.object({
  /** The instance REST endpoint, e.g. https://rest.iad-01.braze.com (no path, no trailing slash). */
  restEndpoint: z.string().regex(BRAZE_REST_ENDPOINT, "restEndpoint must be https://rest.<instance>.braze.com or .braze.eu"),
  /** Custom event renames for track_event; null skips an event. */
  eventMap: z.record(z.string(), z.string().min(1).max(255).nullable()).default({}),
  /** product_id for purchases (Braze groups revenue by product id). */
  purchaseProductId: z.string().regex(/^[A-Za-z0-9_.:-]{1,255}$/).default("order"),
  money: MoneyMappingSchema.optional(),
});
export type BrazeConfig = z.infer<typeof BrazeConfig>;

/** The SSRF check, run when a destination is saved and again before every send. */
export function brazeEndpointProblem(config: Pick<BrazeConfig, "restEndpoint">): string | undefined {
  if (!BRAZE_REST_ENDPOINT.test(config.restEndpoint)) return "restEndpoint must be https://rest.<instance>.braze.com or .braze.eu";
  let url: URL;
  try {
    url = new URL(config.restEndpoint);
  } catch {
    return "restEndpoint is not a URL";
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/" || url.search || url.hash || isBlockedHostname(url.hostname)) {
    return "restEndpoint must be a bare https Braze origin";
  }
  return undefined;
}

const Identifier = { external_id: z.string().min(1).max(512).optional(), email: z.string().min(3).max(320).optional() };
const Props = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]));
const AttributesSchema = z.object({ ...Identifier, first_name: z.string().optional(), last_name: z.string().optional(), phone: z.string().optional(), country: z.string().optional(), home_city: z.string().optional() }).catchall(z.union([z.string(), z.number(), z.boolean(), z.null()]));
const EventSchema = z.object({ ...Identifier, name: z.string().min(1).max(255), time: z.string(), properties: Props.optional() });
const PurchaseSchema = z.object({ ...Identifier, product_id: z.string().min(1), currency: z.string().regex(/^[A-Z]{3}$/), price: z.number().nonnegative(), quantity: z.number().int().positive(), time: z.string(), properties: Props.optional() });
export type BrazeAttributes = z.infer<typeof AttributesSchema>;
export type BrazeEvent = z.infer<typeof EventSchema>;
export type BrazePurchase = z.infer<typeof PurchaseSchema>;

function identifierOf(event: ArchwayEvent): { external_id: string } | { email: string } | undefined {
  if (event.identity.user_id) return { external_id: event.identity.user_id };
  const email = event.traits.email?.trim().toLowerCase();
  return email ? { email } : undefined;
}
const matchInputsOf = (id: { external_id: string } | { email: string }): string[] => ("external_id" in id ? ["external_id"] : ["email"]);

function scalarProps(src: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "string" || typeof v === "boolean" || v === null || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  return out;
}

const OBJECT_REJECTED = "braze_object_rejected";
const EMAIL_SHAPE = /[^\s@"'<>(),;:]+@[^\s@"'<>(),;:]+\.[A-Za-z]{2,}/g;

type BrazeArray = "attributes" | "events" | "purchases";

async function track<P extends { external_id?: string; email?: string }>(array: BrazeArray, items: ActionMappedItem<P>[], ctx: SendContext<BrazeConfig>): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const problem = brazeEndpointProblem(ctx.config);
  if (problem) return { http: [], outcomes: failAll(items.length, { message: problem, code: "config_invalid" }) };
  const url = `${ctx.config.restEndpoint}/users/track`;
  const summary = { array, count: items.length, names: items.map((i) => i.vendorEventName), event_ids: items.map((i) => i.eventId) };
  if (ctx.testMode) return { http: [{ method: "POST", url, durationMs: 0, request: summary }], outcomes: okAll(items.length), dryRun: true };
  const key = ctx.credentials.api_key ?? "";
  const known = makeScrubber([key, ...items.flatMap((i) => [i.payload.external_id, i.payload.email])]);
  // Braze can echo profile data the request did not carry, so any email-shaped text goes too.
  const scrub = (text: string): string => known(text).replace(EMAIL_SHAPE, "[redacted]");
  const res = await request({
    fetch: ctx.fetch,
    method: "POST",
    url,
    headers: { authorization: `Bearer ${key}` },
    json: { [array]: items.map((i) => i.payload) },
    signal: ctx.signal,
    summary,
  });
  if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
  if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
  let body: { message?: unknown; errors?: { type?: unknown; input_array?: unknown; index?: unknown }[] } | undefined;
  try {
    body = JSON.parse(res.text) as typeof body;
  } catch {
    body = undefined;
  }
  if (res.status === undefined || res.status < 200 || res.status >= 300) {
    const why = typeof body?.message === "string" ? `: ${body.message}` : "";
    return { http: [res.record], outcomes: failAll(items.length, { ...httpError(res), message: scrub(`Braze ${res.status}${why}`).slice(0, 300) }) };
  }
  const rejected = new Map<number, string>();
  for (const e of Array.isArray(body?.errors) ? body.errors : []) {
    if (e.input_array === array && typeof e.index === "number") rejected.set(e.index, typeof e.type === "string" ? e.type : "rejected");
  }
  const outcomes: ItemOutcome[] = items.map((_, idx) => {
    const why = rejected.get(idx);
    return why === undefined ? { ok: true } : { ok: false, error: { message: scrub(`Braze ${array}[${idx}]: ${why}`).slice(0, 300), status: res.status, code: OBJECT_REJECTED } };
  });
  return { http: [res.record], outcomes };
}

export const brazeAdapter: ActionDestinationAdapter<BrazeConfig> = defineActionDestination<BrazeConfig>({
  type: "braze",
  label: "Braze",
  category: "marketing",
  ordering: "person",
  limits: { maxBatchSize: 75, requestsPerSecond: 10 },
  credentialKeys: ["api_key"],
  configSchema: BrazeConfig,
  configProblem: brazeEndpointProblem,
  classify(error: DeliveryError) {
    if (error.code === OBJECT_REJECTED || error.code === "config_invalid") return "drop";
    return classifyByStatus(error);
  },
  actions: {
    identify_user: {
      key: "identify_user",
      name: "Identify User",
      description: "Upserts Braze user attributes on identify events, keyed by external_id or email.",
      category: "marketing",
      defaultTrigger: 'type == "identify"',
      fieldsSchema: AttributesSchema,
      map(event) {
        const id = identifierOf(event);
        if (!id) return { kind: "skip", reason: "Braze needs identity.user_id or traits.email" };
        const t = event.traits;
        const attrs: BrazeAttributes = {
          ...id,
          ...(t.email ? { email: t.email.trim().toLowerCase() } : {}),
          ...(t.first_name ? { first_name: t.first_name } : {}),
          ...(t.last_name ? { last_name: t.last_name } : {}),
          ...(t.phone ? { phone: t.phone } : {}),
          ...(t.country ? { country: t.country } : {}),
          ...(t.city ? { home_city: t.city } : {}),
          ...scalarProps(t.extra ?? {}),
        };
        return { kind: "item", payload: attrs, matchInputs: matchInputsOf(id), vendorEventName: "attributes" };
      },
      perform: (items, ctx) => track("attributes", items, ctx),
    },

    track_purchase: {
      key: "track_purchase",
      name: "Track Purchase",
      description: "Records one Braze purchase per paid order, priced by the destination's money mapping.",
      category: "marketing",
      defaultTrigger: `event_name in ${JSON.stringify(PURCHASE_NAMES)}`,
      fieldsSchema: PurchaseSchema,
      idempotent: false,
      map(event, { config }) {
        const id = identifierOf(event);
        if (!id) return { kind: "skip", reason: "Braze needs identity.user_id or traits.email" };
        const money = selectDestinationMoney(event, config.money);
        if (money.kind === "skip") return money;
        const p = money.event.properties;
        if (typeof p.currency !== "string" || typeof p.value_minor !== "number") return { kind: "skip", reason: "Braze purchase needs currency and value_minor" };
        const items = Item.array().safeParse(p.items);
        const purchase: BrazePurchase = {
          ...id,
          product_id: config.purchaseProductId,
          currency: p.currency.toUpperCase(),
          price: toMajor(p.value_minor, p.currency),
          quantity: 1,
          time: event.occurred_at,
          properties: {
            ...(typeof p.order_id === "string" ? { order_id: p.order_id } : {}),
            ...(items.success && items.data.length > 0 ? { item_count: items.data.reduce((n, i) => n + i.quantity, 0) } : {}),
            archway_event_id: event.event_id,
          },
        };
        return { kind: "item", payload: purchase, matchInputs: matchInputsOf(id), vendorEventName: "purchase" };
      },
      perform: (items, ctx) => track("purchases", items, ctx),
    },

    track_event: {
      key: "track_event",
      name: "Track Custom Event",
      description: "Records a Braze custom event for each track event (purchases go to track_purchase).",
      category: "marketing",
      defaultTrigger: `type == "track" && event_name not in ${JSON.stringify(PURCHASE_NAMES)}`,
      fieldsSchema: EventSchema,
      idempotent: false,
      map(event, { config }) {
        const name = Object.hasOwn(config.eventMap, event.event_name) ? config.eventMap[event.event_name] : event.event_name;
        if (name === null || name === undefined) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
        const id = identifierOf(event);
        if (!id) return { kind: "skip", reason: "Braze needs identity.user_id or traits.email" };
        const money = MONEY_EVENT_NAMES.includes(event.event_name) ? selectDestinationMoney(event, config.money) : ({ kind: "event", event } as const);
        if (money.kind === "skip") return money;
        const payload: BrazeEvent = { ...id, name, time: event.occurred_at, properties: { ...scalarProps(money.event.properties), archway_event_id: event.event_id } };
        return { kind: "item", payload, matchInputs: matchInputsOf(id), vendorEventName: name };
      },
      perform: (items, ctx) => track("events", items, ctx),
    },
  },
});

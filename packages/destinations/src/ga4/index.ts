// Google Analytics 4 Measurement Protocol (web streams). Facts below were read on 2026-12-06 from:
//   [ref]  https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference?client_type=gtag  (last updated 2026-12-03)
//   [send] https://developers.google.com/analytics/devguides/collection/protocol/ga4/sending-events?client_type=gtag
//   [val]  https://developers.google.com/analytics/devguides/collection/protocol/ga4/validating-events?client_type=gtag
//   [evt]  https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference/events?tech=aw_measurement_protocol
//   [uid]  https://developers.google.com/analytics/devguides/collection/ga4/uid-data
//   [dedup] https://support.google.com/analytics/answer/12313109
//
// Transport [ref]: POST https://www.google-analytics.com/mp/collect?measurement_id=G-...&api_secret=..., JSON body; EU collection uses
// https://region1.google-analytics.com/mp/collect. Production answers 2xx when the request is received and returns no error for a malformed
// payload, so "delivered" means "accepted by the transport" only. The validation server is /debug/mp/collect on www [val]; its events do not
// appear in reports, it answers {validationMessages: [{fieldPath, description, validationCode}]}, and it does NOT validate api_secret.
// No regional debug host is documented, so test mode always uses the www debug URL. Test mode sends no validation_behavior, so it validates
// with RELAXED, the production default [ref]. A pass means only "not rejected as malformed". Measured 2026-12-06 on the live validation server:
// RELAXED reports NAME_INVALID and a missing client_id, but passes a purchase with value "abc" and no transaction_id; ENFORCE_RECOMMENDATIONS
// rejects the instance_id fallback client_id (it wants <number>.<number>), which RELAXED accepts.
//
// client_id: only the `_ga` cookie value (GA1.<n>.<a>.<b> or <a>.<b>, sent as <a>.<b>). An event without one is skipped with the reason "no ga client id" and is
// never sent under the Archway instance id (decided 6 Dec 2026; strict validation rejects that id and it joins no browser session). The consent gate keeps
// `click_ids.ga` at `analytics` scope, so Consent Mode `analytics_storage` is enough; ad click ids still need `marketing`.
//
// Limits [ref][send]: 25 events per request; one client_id and one user_id per request (they are request-level, as are consent and user_data);
// body under 130kB; event and parameter names <= 40 chars, alphanumeric and underscore, starting with a letter; 25 params per event;
// events can be backdated 72 hours (RELAXED clamps older timestamps to 72 hours ago); 100 million non-conversion requests per hour per property,
// above which the rest of the hour is silently ignored. No per-second rate is documented.
//
// Dedup [dedup]: GA4 deduplicates purchase events with the same transaction_id from the same user. No window is documented. There is no
// event-level dedup key, so the Archway event_id is not sent; purchase and purchase_observed carry order_id as transaction_id so a browser tag
// and this server dedupe when GA4 sees the same user.
//
// Event map (Archway -> GA4) [evt]; anything else skips unless config.eventMap names it:
//   page_view -> page_view (not on the MP events page; [send] says web streams use page_view)
//   product_view -> view_item          search -> search (needs search_term)    product_added -> add_to_cart
//   product_removed -> remove_from_cart cart_view -> view_cart                  checkout_started -> begin_checkout
//   checkout_step -> add_shipping_info (step checkout_shipping_info_submitted) or add_payment_info (step payment_info_submitted), else skip
//   purchase, purchase_observed -> purchase (needs transaction_id, value, currency)   refund -> refund (same)
//   lead -> generate_lead              sign_up -> sign_up
import { z } from "zod";
import { toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { failAll, httpError, makeScrubber, MoneyMappingSchema, regionOf, request, selectDestinationMoney, sha256Hex } from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, ErrorClass, ItemOutcome, MappedItem, MapResult, RouteCheckResult, SendResult } from "@archwayai/connections-sdk";
import { buildUserData, userDataInputs } from "./user-data.ts";
import type { Ga4UserData } from "./user-data.ts";

export const ga4ConfigSchema = z.object({
  measurementId: z.string().regex(/^G-[A-Z0-9]+$/),
  eventMap: z.record(z.string(), z.string().nullable()).default({}),
  money: MoneyMappingSchema.optional(),
  /** "eu" sends production traffic to region1.google-analytics.com [ref]. */
  regionalEndpoint: z.literal("eu").optional(),
  /** Send hashed email, phone, name and address as user_data [uid]. Off by default. */
  includeUserData: z.boolean().default(false),
  /** The shop's country (ISO 3166-1 alpha-2). Completes a phone number written without a country code when the event names no country. */
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
});
export type Ga4Config = z.infer<typeof ga4ConfigSchema>;

type ConsentValue = "GRANTED" | "DENIED";
/** Fields that GA4 applies to the whole request. Items share a request only when these are identical (see groupKey). */
export type Ga4RequestPart = {
  client_id: string;
  user_id?: string;
  consent?: { ad_user_data?: ConsentValue; ad_personalization?: ConsentValue };
  user_data?: Ga4UserData;
};
export type Ga4Event = { name: string; timestamp_micros: number; params: Record<string, unknown> };
export type Ga4Item = { request: Ga4RequestPart; event: Ga4Event };

const COLLECT_HOST = { global: "https://www.google-analytics.com", eu: "https://region1.google-analytics.com" } as const;
const DEBUG_URL = "https://www.google-analytics.com/debug/mp/collect";
/** "The post body must be smaller than 130kB" [send]. Read as 130,000 bytes, the stricter reading. */
export const MAX_BODY_BYTES = 130_000;

const DEFAULT_NAMES: Record<string, string> = {
  page_view: "page_view",
  product_view: "view_item",
  search: "search",
  product_added: "add_to_cart",
  product_removed: "remove_from_cart",
  cart_view: "view_cart",
  checkout_started: "begin_checkout",
  purchase: "purchase",
  purchase_observed: "purchase",
  refund: "refund",
  lead: "generate_lead",
  sign_up: "sign_up",
};
const CHECKOUT_STEP_NAMES: Record<string, string> = {
  checkout_shipping_info_submitted: "add_shipping_info",
  add_shipping_info: "add_shipping_info",
  payment_info_submitted: "add_payment_info",
  add_payment_info: "add_payment_info",
};
const EVENT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
/** [ref] Reserved event names, plus the three allowed only for app streams. */
const RESERVED_EVENT_NAMES = new Set([
  "ad_activeview", "ad_click", "ad_exposure", "ad_query", "ad_reward", "adunit_exposure", "app_clear_data", "app_exception", "app_install",
  "app_remove", "app_store_refund", "app_update", "app_upgrade", "dynamic_link_app_open", "dynamic_link_app_update", "dynamic_link_first_open",
  "error", "firebase_campaign", "firebase_in_app_message_action", "firebase_in_app_message_dismiss", "firebase_in_app_message_impression",
  "first_open", "first_visit", "notification_dismiss", "notification_foreground", "notification_open", "notification_receive",
  "notification_send", "os_update", "session_start", "user_engagement", "ad_impression", "in_app_purchase", "screen_view",
]);
/** Events GA4 cannot use without these params [evt]. */
const REQUIRED_PARAMS: Record<string, string[]> = {
  purchase: ["transaction_id", "value", "currency"],
  refund: ["transaction_id", "value", "currency"],
  search: ["search_term"],
};

type Obj = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** The _ga cookie (GA1.1.<random>.<timestamp>) or a bare client id. [ref] recommends "two positive numbers, joined by a period". */
const GA_CLIENT_ID = /^(?:GA\d+\.\d+\.)?(\d+\.\d+)$/;

/**
 * The GA4 client id is the browser's `_ga` value and nothing else. The Archway instance id is not a client id: it matches no browser session in GA4,
 * and strict validation rejects it (measured 2026-12-06). Decided 6 Dec 2026: an event with no usable `_ga` is skipped, never sent under the instance id.
 * The consent gate keeps `click_ids.ga` at `analytics` scope (it is an analytics identifier, not an ad click id).
 */
function clientId(event: ArchwayEvent): { id: string; input: string } | undefined {
  const ga = event.context.click_ids.ga;
  const m = ga ? GA_CLIENT_ID.exec(ga) : null;
  return m ? { id: m[1]!, input: "ga" } : undefined;
}

function vendorName(event: ArchwayEvent, eventMap: Ga4Config["eventMap"]): { name: string } | { skip: string } {
  const archway = event.event_name;
  if (Object.hasOwn(eventMap, archway)) {
    const mapped = eventMap[archway];
    return mapped ? { name: mapped } : { skip: `eventMap skips ${archway}` };
  }
  if (archway === "checkout_step") {
    const step = str(event.properties.step);
    const name = step && CHECKOUT_STEP_NAMES[step];
    return name ? { name } : { skip: `checkout_step ${step ?? "(no step)"} has no GA4 recommended event` };
  }
  const name = DEFAULT_NAMES[archway];
  return name ? { name } : { skip: `no GA4 mapping for ${archway}` };
}

function gaItems(raw: unknown, currency: string | undefined): Obj[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw.flatMap((entry): Obj[] => {
    if (!entry || typeof entry !== "object") return [];
    const i = entry as Obj;
    const id = str(i.item_id);
    const name = str(i.name);
    if (!id && !name) return [];
    const price = num(i.price_minor);
    return [{
      item_id: id,
      item_name: name,
      item_brand: str(i.brand),
      item_category: str(i.category),
      item_variant: str(i.variant),
      price: price !== undefined && currency ? toMajor(price, currency) : undefined,
      quantity: num(i.quantity),
    }];
  });
  return items.length ? items : undefined;
}

/** Params from an allowlist. Never spread event.properties: it is passthrough and may hold raw personal data. Undefined values drop out of the JSON. */
function params(event: ArchwayEvent, name: string): Obj {
  const p = event.properties;
  const currency = str(p.currency);
  const valueMinor = num(p.value_minor);
  const money = currency && valueMinor !== undefined;
  const sessionId = event.identity.session_id;
  const engagement = num(p.engagement_time_msec);
  return {
    // [ref] session_id: a positive numeric value (or a GTM / cookie value). Archway ids such as "s_1" are not, so they are left out.
    session_id: sessionId && /^\d+$/.test(sessionId) ? sessionId : undefined,
    // [ref] engagement_time_msec matters for Realtime; Archway has no such field, so it is sent only when a producer supplies it.
    engagement_time_msec: engagement !== undefined && engagement > 0 ? engagement : undefined,
    currency: money ? currency : undefined,
    value: money ? toMajor(valueMinor, currency) : undefined,
    transaction_id: str(p.order_id),
    coupon: str(p.coupon),
    shipping: currency && num(p.shipping_minor) !== undefined ? toMajor(num(p.shipping_minor)!, currency) : undefined,
    tax: currency && num(p.tax_minor) !== undefined ? toMajor(num(p.tax_minor)!, currency) : undefined,
    search_term: str(p.query),
    method: str(p.method),
    items: gaItems(p.items, currency),
    // UNVERIFIED for MP: page_location, page_referrer and page_title are gtag page_view params; the MP pages do not list page_view params.
    ...(name === "page_view" ? { page_location: event.context.page_url ?? undefined, page_referrer: event.context.referrer ?? undefined, page_title: event.context.title ?? undefined } : {}),
  };
}

function consent(event: ArchwayEvent): Ga4RequestPart["consent"] {
  const out: NonNullable<Ga4RequestPart["consent"]> = {};
  for (const key of ["ad_user_data", "ad_personalization"] as const) {
    const state = event.consent[key];
    if (state === "granted") out[key] = "GRANTED";
    else if (state === "denied") out[key] = "DENIED";
  }
  return Object.keys(out).length ? out : undefined;
}

function missingRequiredParams(event: ArchwayEvent, name: string): string[] {
  const required = REQUIRED_PARAMS[name];
  if (!required) return [];
  const p = event.properties;
  const currency = str(p.currency);
  const valueMinor = num(p.value_minor);
  const money = Boolean(currency && valueMinor !== undefined);
  const missing: string[] = [];
  for (const k of required) {
    const present =
      k === "transaction_id" ? str(p.order_id) !== undefined
        : k === "value" || k === "currency" ? money
          : k === "search_term" ? str(p.query) !== undefined
            : false;
    if (!present) missing.push(k);
  }
  return missing;
}

function route(event: ArchwayEvent, { config }: { config: Ga4Config }): RouteCheckResult {
  const resolved = vendorName(event, config.eventMap);
  if ("skip" in resolved) return { kind: "skip", reason: resolved.skip };
  const name = resolved.name;
  if (!EVENT_NAME.test(name)) return { kind: "skip", reason: `GA4 event name ${name} is invalid (letters, digits, underscore, starts with a letter, 40 chars at most)` };
  if (RESERVED_EVENT_NAMES.has(name)) return { kind: "skip", reason: `GA4 event name ${name} is reserved` };
  const client = clientId(event);
  if (!client) return { kind: "skip", reason: `no ga client id: GA4 needs the _ga cookie value as client_id and ${event.context.click_ids.ga ? "this one is not <number>.<number>" : "this event has none"}; the instance id is never sent in its place` };
  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  const missing = missingRequiredParams(money.event, name);
  if (missing.length) return { kind: "skip", reason: `GA4 ${name} needs ${missing.join(", ")}` };
  const inputs = config.includeUserData && event.consent.ad_user_data !== "denied"
    ? userDataInputs(event.traits, regionOf(event.traits.country, config.defaultCountry))
    : [];
  const matchInputs = [client.input, ...(event.identity.user_id ? ["user_id"] : []), ...inputs];
  return { kind: "item", matchInputs, vendorEventName: name };
}

function map(event: ArchwayEvent, { config }: { config: Ga4Config }): MapResult {
  const resolved = vendorName(event, config.eventMap);
  if ("skip" in resolved) return { kind: "skip", reason: resolved.skip };
  const name = resolved.name;
  if (!EVENT_NAME.test(name)) return { kind: "skip", reason: `GA4 event name ${name} is invalid (letters, digits, underscore, starts with a letter, 40 chars at most)` };
  if (RESERVED_EVENT_NAMES.has(name)) return { kind: "skip", reason: `GA4 event name ${name} is reserved` };
  const client = clientId(event);
  if (!client) return { kind: "skip", reason: `no ga client id: GA4 needs the _ga cookie value as client_id and ${event.context.click_ids.ga ? "this one is not <number>.<number>" : "this event has none"}; the instance id is never sent in its place` };
  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  const eventParams = params(money.event, name);
  const missing = (REQUIRED_PARAMS[name] ?? []).filter((k) => eventParams[k] === undefined);
  if (missing.length) return { kind: "skip", reason: `GA4 ${name} needs ${missing.join(", ")}` };

  const consentField = consent(event);
  // user_data is opt-in, and is left out when the user denied ad_user_data (Archway choice: the purpose names exactly this use).
  const userData = config.includeUserData && event.consent.ad_user_data !== "denied" ? buildUserData(event.traits, regionOf(event.traits.country, config.defaultCountry)) : undefined;
  const requestPart: Ga4RequestPart = {
    client_id: client.id,
    user_id: event.identity.user_id ?? undefined,
    consent: consentField,
    user_data: userData?.userData,
  };
  const item: Ga4Item = { request: requestPart, event: { name, timestamp_micros: Date.parse(event.occurred_at) * 1000, params: eventParams } };
  const matchInputs = [client.input, ...(requestPart.user_id ? ["user_id"] : []), ...(userData?.inputs ?? [])];
  return { kind: "item", item, matchInputs, vendorEventName: name };
}

const VALIDATION_CODE = "GA4_VALIDATION";
const PAYLOAD_TOO_LARGE = "PAYLOAD_TOO_LARGE";
const BATCH_FULL = "BATCH_FULL";
const MISSING_SECRET = "MISSING_API_SECRET";
const DEBUG_UNREADABLE = "DEBUG_RESPONSE_UNREADABLE";

type ValidationMessage = { fieldPath?: string; description?: string; validationCode?: string };

/**
 * Which events fit one request body, in order. The body must stay under MAX_BODY_BYTES: production would answer 2xx to a larger one and lose it.
 * An event too large on its own is dropped; one that only lacks room in this batch is held for retry, so it goes out in a later, smaller batch.
 */
function fitToLimit(requestPart: Ga4RequestPart, events: Ga4Event[]): { fit: number[]; held: Map<number, DeliveryError>; bytes: number } {
  const bytesOf = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
  const emptyBytes = bytesOf({ ...requestPart, events: [] });
  let bytes = emptyBytes;
  const fit: number[] = [];
  const held = new Map<number, DeliveryError>();
  events.forEach((event, i) => {
    const size = bytesOf(event);
    const added = size + (fit.length ? 1 : 0);
    if (bytes + added < MAX_BODY_BYTES) {
      fit.push(i);
      bytes += added;
    } else if (emptyBytes + size >= MAX_BODY_BYTES) {
      held.set(i, { message: `event is ${size} bytes; a GA4 request body must be under ${MAX_BODY_BYTES}`, code: PAYLOAD_TOO_LARGE });
    } else {
      held.set(i, { message: `no room left in this request (body limit ${MAX_BODY_BYTES} bytes); send again in a smaller batch`, code: BATCH_FULL });
    }
  });
  return { fit, held, bytes };
}

async function send(items: MappedItem[], ctx: Parameters<DestinationAdapter<Ga4Config>["send"]>[1]): Promise<SendResult> {
  const apiSecret = ctx.credentials.api_secret;
  if (!apiSecret) return { http: [], outcomes: failAll(items.length, { message: "missing credential api_secret", code: MISSING_SECRET }) };
  const ga4 = items.map((i) => i.item as Ga4Item);
  // One request carries one request part: the worker groups by groupKey, so the first item speaks for all.
  const requestPart = ga4[0]!.request;
  const { fit, held, bytes } = fitToLimit(requestPart, ga4.map((i) => i.event));
  const outcomes: ItemOutcome[] = items.map((_, i) => (held.has(i) ? { ok: false as const, error: held.get(i)! } : { ok: true as const }));
  if (fit.length === 0) return { http: [], outcomes };

  const base = ctx.testMode ? DEBUG_URL : `${COLLECT_HOST[ctx.config.regionalEndpoint ?? "global"]}/mp/collect`;
  const url = `${base}?measurement_id=${encodeURIComponent(ctx.config.measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`;
  const r = await request({
    fetch: ctx.fetch,
    method: "POST",
    url,
    json: { ...requestPart, events: fit.map((i) => ga4[i]!.event) },
    signal: ctx.signal,
    summary: {
      endpoint: ctx.testMode ? "debug" : "collect",
      measurementId: ctx.config.measurementId,
      events: fit.length,
      eventNames: fit.map((i) => ga4[i]!.event.name),
      eventIds: fit.map((i) => items[i]!.eventId),
      bytes,
      ...(held.size ? { heldBack: held.size } : {}),
    },
  });
  // A validation description can echo request values; keep ids out of the log and the error.
  const scrub = makeScrubber([apiSecret, ...ga4.flatMap((i) => [i.request.client_id, i.request.user_id])]);
  if (r.record.responseExcerpt) r.record.responseExcerpt = scrub(r.record.responseExcerpt);
  const failSent = (error: DeliveryError): SendResult => {
    for (const i of fit) outcomes[i] = { ok: false, error };
    return { http: [r.record], outcomes };
  };
  if (r.error) return failSent(r.error);
  if (r.status === undefined || r.status < 200 || r.status >= 300) return failSent(httpError(r));
  if (!ctx.testMode) return { http: [r.record], outcomes };

  let messages: ValidationMessage[];
  try {
    const parsed = JSON.parse(r.text) as { validationMessages?: unknown };
    if (!Array.isArray(parsed.validationMessages)) throw new Error("no validationMessages");
    messages = parsed.validationMessages as ValidationMessage[];
  } catch {
    return failSent({ message: "debug response has no validationMessages array", status: r.status, code: DEBUG_UNREADABLE });
  }
  if (messages.length === 0) return { http: [r.record], outcomes };
  return failSent({
    message: scrub(messages.map((m) => `${m.validationCode ?? "INVALID"} ${m.fieldPath ?? ""}: ${m.description ?? ""}`).join("; ")).slice(0, 500),
    status: r.status,
    code: `${VALIDATION_CODE}:${messages[0]!.validationCode ?? "UNKNOWN"}`,
  });
}

/**
 * What each class means for GA4:
 *   reauth: only a missing api_secret. GA4 has no token to expire, and [val] says the validation server does not check api_secret; production
 *           answers 2xx to a wrong secret too [ref], so a bad secret is invisible here. 401 and 403 are not documented and are dropped.
 *   drop:   debug validationMessages (test mode), one event too large for any request, and any other 4xx. None succeed on resend.
 *   retry:  network errors, 408, 425, 429, 5xx, an unreadable debug answer, and an event held back because this batch was full. Google documents no 429 or Retry-After; the worker's backoff applies.
 */
export function classify(error: DeliveryError): ErrorClass {
  if (error.code === MISSING_SECRET) return "reauth";
  if (error.code === DEBUG_UNREADABLE || error.code === BATCH_FULL) return "retry";
  if (error.code === PAYLOAD_TOO_LARGE || error.code?.startsWith(VALIDATION_CODE)) return "drop";
  if (error.network || error.status === undefined) return "retry";
  if (error.status === 408 || error.status === 425 || error.status === 429 || error.status >= 500) return "retry";
  return "drop";
}

export const ga4Adapter: DestinationAdapter<Ga4Config> = {
  type: "ga4",
  label: "Google Analytics 4",
  category: "analytics",
  // 25 events per request [ref]. The only documented rate is 100M non-conversion requests per hour per property (about 27,700 per second);
  // this per-second figure is an Archway choice well under it.
  limits: { maxBatchSize: 25, requestsPerSecond: 100 },
  credentialKeys: ["api_secret"],
  configSchema: ga4ConfigSchema,
  /** client_id, user_id, consent and user_data are request-level, so all of them form the key. Hashed: the key holds no readable id. */
  groupKey: (item) => sha256Hex(JSON.stringify((item.item as Ga4Item).request)),
  route: (event, ctx) => route(event, ctx),
  map: (event, ctx) => map(event, ctx),
  /**
   * GA4 dedups only a purchase with the same transaction_id (same user). Every other event has no dedup key, so a resend counts twice. The worker therefore never resends one of those after a lost
   * answer and records it maybe_delivered. A refund is treated the same: GA4's pages name no refund dedup.
   */
  idempotent: (item) => {
    const { event } = item.item as Ga4Item;
    return event.name === "purchase" && typeof event.params.transaction_id === "string" && event.params.transaction_id !== "";
  },
  send,
  classify,
};

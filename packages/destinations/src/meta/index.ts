// Meta Conversions API destination. Facts below were read on 2026-12-06 from developers.facebook.com (pages now live under /documentation/ads-commerce/):
//   Endpoint   POST https://graph.facebook.com/{API_VERSION}/{PIXEL_ID}/events?access_token={TOKEN}, body {data: [...], test_event_code?}, up to 1,000 events.
//              https://developers.facebook.com/documentation/ads-commerce/conversions-api/using-the-api
//   Version    v27.0 is the newest Graph API version (introduced 4 Nov 2026). https://developers.facebook.com/docs/graph-api/changelog
//   Dedup      Same event_id + event_name within 48 hours of the first: Meta keeps the first. The browser Pixel's eventID (4th fbq argument) must equal event_id.
//              https://developers.facebook.com/documentation/ads-commerce/conversions-api/deduplicate-pixel-and-server-events
//   event_time Unix seconds, at most 7 days old (62 for physical_store); one older event fails the WHOLE request ("process no events"), so stale items
//              are failed one by one here.
//              https://developers.facebook.com/documentation/ads-commerce/conversions-api/parameters/server-event
//   Website    action_source "website" requires client_user_agent and event_source_url; other action sources require only action_source.
//              https://developers.facebook.com/documentation/ads-commerce/conversions-api/parameters
//   Test mode  test_event_code is a top-level body field. Meta: test events "are not dropped" and count for targeting and measurement.
//   LDU        data_processing_options is left out, which Meta documents as "LDU not enabled". Events without marketing consent never reach this adapter.
//
// Archway event -> Meta event (config.eventMap overrides: a string renames, null skips; any other name is skipped):
//   page_view -> PageView           product_view -> ViewContent      search -> Search            product_added -> AddToCart
//   checkout_started -> InitiateCheckout                             purchase, purchase_observed -> Purchase
//   lead -> Lead                    sign_up -> CompleteRegistration  refund -> Refund (custom event; event_name accepts "a standard event or custom event name")
//
// user_data (customer-information-parameters page): em ph fn ln db ge ct st zp country external_id are normalised and SHA-256 hashed;
// client_ip_address, client_user_agent, fbc, fbp are sent raw. external_id = hash(user_id) else hash(instance_id).
import { z } from "zod";
import { classifyByStatus, failAll, httpError, makeScrubber, MoneyMappingSchema, okAll, regionOf, request, selectDestinationMoney } from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, EventMap, ItemOutcome, MapResult, RouteCheckResult } from "@archwayai/connections-sdk";
import { Item, toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import * as norm from "./normalize.ts";

export const META_API_VERSION = "v27.0";
const DAY_SECONDS = 24 * 60 * 60;
/** using-the-api: event_time at most 7 days old, else the whole request fails; physical_store events "should" be sent within 62 days (not stated as a hard limit). */
const maxAgeSeconds = (actionSource: string): number => (actionSource === "physical_store" ? 62 : 7) * DAY_SECONDS;

export const ACTION_SOURCES = ["email", "website", "app", "phone_call", "chat", "physical_store", "system_generated", "business_messaging", "other"] as const;

export const MetaConfig = z.object({
  /** The dataset (pixel) id. */
  pixelId: z.string().regex(/^\d+$/),
  apiVersion: z.string().regex(/^v\d+\.\d+$/).default(META_API_VERSION),
  actionSource: z.enum(ACTION_SOURCES).default("website"),
  /** From Events Manager > Test Events. Sent only when the delivery is in test mode. */
  testEventCode: z.string().min(1).optional(),
  eventMap: z.record(z.string(), z.string().nullable()).default({}),
  money: MoneyMappingSchema.optional(),
  /** The shop's country (ISO 3166-1 alpha-2). Completes a phone number written without a country code when the event names no country. */
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
});
export type MetaConfig = z.infer<typeof MetaConfig>;

const DEFAULT_EVENT_NAMES: Record<string, string> = {
  page_view: "PageView",
  product_view: "ViewContent",
  search: "Search",
  product_added: "AddToCart",
  checkout_started: "InitiateCheckout",
  purchase: "Purchase",
  purchase_observed: "Purchase",
  lead: "Lead",
  sign_up: "CompleteRegistration",
  refund: "Refund",
};

type UserData = Partial<Record<"em" | "ph" | "fn" | "ln" | "db" | "ge" | "ct" | "st" | "zp" | "country" | "external_id", string[]>> &
  Partial<Record<"client_ip_address" | "client_user_agent" | "fbc" | "fbp", string>>;

type CustomData = {
  currency?: string;
  value?: number;
  content_ids?: string[];
  contents?: { id: string; quantity: number; item_price?: number }[];
  content_type?: "product";
  num_items?: number;
  order_id?: string;
  search_string?: string;
};

/** One element of the request's `data` array. */
export type MetaServerEvent = {
  event_name: string;
  event_time: number;
  event_id: string;
  action_source: (typeof ACTION_SOURCES)[number];
  event_source_url?: string;
  referrer_url?: string;
  user_data: UserData;
  custom_data?: CustomData;
};

/**
 * best-practices, "Baseline requirements for matching": an event is invalid if its user_data holds only one of these combinations or a subset of one.
 * customer-information-parameters: at least one user_data field is required.
 */
const TOO_BROAD: readonly (readonly string[])[] = [["ct", "country", "st", "zp", "ge", "client_user_agent"], ["db", "client_user_agent"], ["fn", "ge"], ["ln", "ge"]];
const tooBroad = (keys: string[]): boolean => keys.length === 0 || TOO_BROAD.some((set) => keys.every((k) => set.includes(k)));

const absoluteUrl = (u: string | null | undefined): string | undefined => (u && /^https?:\/\//i.test(u) ? u : undefined);

function vendorEventName(name: string, eventMap: EventMap): string | null | undefined {
  if (Object.hasOwn(eventMap, name)) return eventMap[name];
  return Object.hasOwn(DEFAULT_EVENT_NAMES, name) ? DEFAULT_EVENT_NAMES[name] : undefined;
}

/** fbc from the _fbc cookie, else built from an fbclid as Meta documents for servers: fb.1.<ms when first seen>.<fbclid> (fbclid kept case-sensitive). */
function clickId(event: ArchwayEvent): string | undefined {
  const { click_ids, page_url } = event.context;
  if (click_ids.fbc) return click_ids.fbc;
  let fbclid = click_ids.fbclid;
  if (!fbclid && absoluteUrl(page_url)) fbclid = new URL(page_url!).searchParams.get("fbclid") ?? undefined;
  return fbclid ? `fb.1.${Date.parse(event.occurred_at)}.${fbclid}` : undefined;
}

function hasClickId(event: ArchwayEvent): boolean {
  const { click_ids, page_url } = event.context;
  if (click_ids.fbc || click_ids.fbclid) return true;
  if (page_url && page_url.includes("?") && absoluteUrl(page_url)) {
    return Boolean(new URL(page_url).searchParams.get("fbclid"));
  }
  return false;
}

function matchInputsOf(event: ArchwayEvent, now: Date, config: MetaConfig): string[] {
  const t = event.traits;
  const region = regionOf(t.country, config.defaultCountry);
  const countryCode = (t.country ? norm.country(t.country) : undefined) ?? (config.defaultCountry ? norm.country(config.defaultCountry) : undefined);
  const keys: string[] = [];
  if (norm.canHash(t.email, norm.email)) keys.push("em");
  if (norm.canHash(t.phone, (v) => norm.phone(v, region))) keys.push("ph");
  if (norm.canHash(t.first_name, norm.name)) keys.push("fn");
  if (norm.canHash(t.last_name, norm.name)) keys.push("ln");
  if (norm.canHash(t.birthdate, (v) => norm.birthdate(v, now))) keys.push("db");
  if (norm.canHash(t.gender, norm.gender)) keys.push("ge");
  if (norm.canHash(t.city, norm.place)) keys.push("ct");
  if (norm.canHash(t.region, (v) => norm.state(v, countryCode))) keys.push("st");
  if (norm.canHash(t.postal_code, (v) => norm.zip(v, countryCode))) keys.push("zp");
  if (norm.canHash(t.country ?? config.defaultCountry, norm.country)) keys.push("country");
  if (norm.canHash(event.identity.user_id ?? event.identity.instance_id, norm.externalId)) keys.push("external_id");
  if (event.context.ip) keys.push("client_ip_address");
  if (event.context.user_agent) keys.push("client_user_agent");
  if (hasClickId(event)) keys.push("fbc");
  if (event.context.click_ids.fbp) keys.push("fbp");
  return keys;
}

function userData(event: ArchwayEvent, now: Date, config: MetaConfig): UserData {
  const t = event.traits;
  const region = regionOf(t.country, config.defaultCountry);
  const countryCode = (t.country ? norm.country(t.country) : undefined) ?? (config.defaultCountry ? norm.country(config.defaultCountry) : undefined);
  const hashedFields: [keyof UserData, string | undefined][] = [
    ["em", norm.hashed(t.email, norm.email)],
    ["ph", norm.hashed(t.phone, (v) => norm.phone(v, region))],
    ["fn", norm.hashed(t.first_name, norm.name)],
    ["ln", norm.hashed(t.last_name, norm.name)],
    ["db", norm.hashed(t.birthdate, (v) => norm.birthdate(v, now))],
    ["ge", norm.hashed(t.gender, norm.gender)],
    ["ct", norm.hashed(t.city, norm.place)],
    ["st", norm.hashed(t.region, (v) => norm.state(v, countryCode))],
    ["zp", norm.hashed(t.postal_code, (v) => norm.zip(v, countryCode))],
    ["country", norm.hashed(t.country ?? config.defaultCountry, norm.country)],
    ["external_id", norm.hashed(event.identity.user_id ?? event.identity.instance_id, norm.externalId)],
  ];
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of hashedFields) if (v) out[k] = [v];
  const raw: [keyof UserData, string | null | undefined][] = [
    ["client_ip_address", event.context.ip],
    ["client_user_agent", event.context.user_agent],
    ["fbc", clickId(event)],
    ["fbp", event.context.click_ids.fbp],
  ];
  for (const [k, v] of raw) if (v) out[k] = v;
  return out as UserData;
}

const ItemsArray = Item.array();

function customData(event: ArchwayEvent, metaName: string): CustomData | undefined {
  const p = event.properties;
  const currency = typeof p.currency === "string" ? p.currency.toUpperCase() : undefined;
  const items = Array.isArray(p.items) && p.items.length > 0 ? ItemsArray.safeParse(p.items) : undefined;
  const out: CustomData = {};
  if (currency) out.currency = currency;
  if (currency && typeof p.value_minor === "number") out.value = toMajor(p.value_minor, currency);
  if (items?.success && items.data.length > 0) {
    out.content_ids = items.data.map((i) => i.item_id);
    out.contents = items.data.map((i) => ({
      id: i.item_id,
      quantity: i.quantity,
      ...(currency && i.price_minor !== undefined ? { item_price: toMajor(i.price_minor, currency) } : {}),
    }));
    out.content_type = "product";
    // custom-data page: num_items is for InitiateCheckout only.
    if (metaName === "InitiateCheckout") out.num_items = items.data.reduce((n, i) => n + i.quantity, 0);
  }
  if (typeof p.order_id === "string") out.order_id = p.order_id;
  if (metaName === "Search" && typeof p.query === "string") out.search_string = p.query;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** What classify() reads: Meta's error code, with the subcode after a slash ("190/463"). Local refusals use names. */
type MetaErrorBody = { message?: string; type?: string; code?: number; error_subcode?: number; error_user_title?: string; fbtrace_id?: string };

function metaError(status: number | undefined, text: string, base: DeliveryError, scrub: (s: string) => string): DeliveryError {
  let e: MetaErrorBody | undefined;
  try {
    e = (JSON.parse(text) as { error?: MetaErrorBody }).error;
  } catch {
    e = undefined;
  }
  if (!e || (typeof e.code !== "number" && e.type !== "OAuthException")) return base;
  const code = typeof e.code === "number" ? (e.error_subcode ? `${e.code}/${e.error_subcode}` : String(e.code)) : "OAuthException";
  const detail = e.error_user_title ?? e.message ?? "";
  return { ...base, status, code, message: scrub(`Meta ${e.type ?? "error"} ${code}: ${detail} (fbtrace_id ${e.fbtrace_id ?? "none"})`).slice(0, 300) };
}

const TEST_CODE_MISSING = "test_event_code_missing";
const EVENT_TOO_OLD = "event_time_too_old";

export const metaAdapter: DestinationAdapter<MetaConfig> = {
  type: "meta",
  label: "Meta Conversions API",
  category: "marketing",
  // 1,000 events per request (using-the-api). Meta states no Conversions API rate limit beyond Marketing API throttling; 10/s is our own conservative ceiling.
  limits: { maxBatchSize: 1000, requestsPerSecond: 10 },
  credentialKeys: ["access_token"],
  configSchema: MetaConfig,

  route(event, { config, now }): RouteCheckResult {
    const name = vendorEventName(event.event_name, config.eventMap);
    if (name === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
    if (name === undefined) return { kind: "skip", reason: `no Meta event for ${event.event_name}` };
    const eventTime = Math.floor(Date.parse(event.occurred_at) / 1000);
    if (eventTime < Math.floor(now.getTime() / 1000) - maxAgeSeconds(config.actionSource)) return { kind: "skip", reason: "event_time older than Meta accepts (Meta rejects the whole request)" };
    const event_source_url = absoluteUrl(event.context.page_url);
    if (config.actionSource === "website" && (!event.context.user_agent || !event_source_url)) {
      return { kind: "skip", reason: "website events need client_user_agent and an absolute event_source_url (Meta required parameters)" };
    }
    const matchInputs = matchInputsOf(event, now, config);
    if (tooBroad(matchInputs)) return { kind: "skip", reason: `user_data (${matchInputs.join(", ") || "empty"}) is below Meta's baseline for matching` };
    const money = selectDestinationMoney(event, config.money);
    if (money.kind === "skip") return money;
    return { kind: "item", matchInputs, vendorEventName: name };
  },

  map(event, { config, now }): MapResult {
    const name = vendorEventName(event.event_name, config.eventMap);
    if (name === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
    if (name === undefined) return { kind: "skip", reason: `no Meta event for ${event.event_name}` };
    const eventTime = Math.floor(Date.parse(event.occurred_at) / 1000);
    if (eventTime < Math.floor(now.getTime() / 1000) - maxAgeSeconds(config.actionSource)) return { kind: "skip", reason: "event_time older than Meta accepts (Meta rejects the whole request)" };
    const user_data = userData(event, now, config);
    const event_source_url = absoluteUrl(event.context.page_url);
    if (config.actionSource === "website" && (!user_data.client_user_agent || !event_source_url)) {
      return { kind: "skip", reason: "website events need client_user_agent and an absolute event_source_url (Meta required parameters)" };
    }
    const matchInputs = Object.keys(user_data);
    if (tooBroad(matchInputs)) return { kind: "skip", reason: `user_data (${matchInputs.join(", ") || "empty"}) is below Meta's baseline for matching` };
    const referrer_url = absoluteUrl(event.context.referrer);
    const money = selectDestinationMoney(event, config.money);
    if (money.kind === "skip") return money;
    const custom_data = customData(money.event, name);
    const item: MetaServerEvent = {
      event_name: name,
      event_time: eventTime,
      event_id: event.event_id,
      action_source: config.actionSource,
      ...(event_source_url ? { event_source_url } : {}),
      ...(referrer_url ? { referrer_url } : {}),
      user_data,
      ...(custom_data ? { custom_data } : {}),
    };
    return { kind: "item", item, matchInputs, vendorEventName: name };
  },

  async send(items, ctx) {
    const { config } = ctx;
    if (ctx.testMode && !config.testEventCode) return { http: [], outcomes: failAll(items.length, { message: "test mode needs testEventCode", code: TEST_CODE_MISSING }) };
    // A queued item can age past Meta's limit between map and send; sent along, it would fail every other event in the request.
    const nowSeconds = Math.floor(ctx.now.getTime() / 1000);
    const outcomes: ItemOutcome[] = items.map(() => ({ ok: true }));
    const live: number[] = [];
    items.forEach((it, i) => {
      const e = it.item as MetaServerEvent;
      if (e.event_time < nowSeconds - maxAgeSeconds(e.action_source)) outcomes[i] = { ok: false, error: { message: "event_time older than Meta accepts", code: EVENT_TOO_OLD } };
      else live.push(i);
    });
    if (live.length === 0) return { http: [], outcomes };
    const events = live.map((i) => items[i]!.item as MetaServerEvent);
    const token = ctx.credentials.access_token ?? "";
    const scrub = makeScrubber([token, ...events.flatMap((e) => [e.user_data.client_ip_address, e.user_data.client_user_agent, e.user_data.fbc, e.user_data.fbp])]);
    const res = await request({
      fetch: ctx.fetch,
      method: "POST",
      url: `https://graph.facebook.com/${config.apiVersion}/${config.pixelId}/events?access_token=${encodeURIComponent(token)}`,
      json: { data: events, ...(ctx.testMode ? { test_event_code: config.testEventCode } : {}) },
      signal: ctx.signal,
      summary: {
        pixel_id: config.pixelId,
        events: events.length,
        event_names: [...new Set(events.map((e) => e.event_name))],
        event_ids: events.length <= 20 ? events.map((e) => e.event_id) : events.slice(0, 20).map((e) => e.event_id),
        test_mode: ctx.testMode,
      },
    });
    if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
    const ok = !res.error && res.status !== undefined && res.status >= 200 && res.status < 300;
    // Meta answers for the request, not per event. On a 400, valid events that carry an event_id are still stored, so a resend only dedupes.
    const result = ok
      ? okAll(live.length)
      : failAll(live.length, res.error ? { ...res.error, message: scrub(res.error.message) } : metaError(res.status, res.text, httpError(res), scrub));
    live.forEach((i, k) => { outcomes[i] = result[k]!; });
    return { http: [res.record], outcomes };
  },

  // Graph API error codes: https://developers.facebook.com/docs/graph-api/guides/error-handling (read 2026-12-06),
  // Marketing API codes: https://developers.facebook.com/docs/marketing-api/error-reference and .../marketing-api/overview/rate-limiting.
  //   reauth  190 (token expired or invalid), 102 (session), OAuthException with no code, 3 (capability), 10 and 200-299 (permission missing),
  //           100/33 ("Unsupported post request"; the reference row describes a token without access to the object, written for Custom Audiences:
//           treating it as a wrong pixel id or a token without pixel access is our inference, UNVERIFIED). The destination needs a person.
  //   retry   1 and 2 (temporary downtime), 4, 17, 341, 613 and 80000, 80003, 80004, 80014 (throttling), 368 (temporary block), 32 (page request limit; UNVERIFIED,
  //           not on the pages read), 5xx and network errors. Retry-After is honoured; Meta's throttle headers are not parsed.
  //   drop    100 (invalid parameter: the event itself is wrong and resending it fails again), an event older than 7 days, test mode with no testEventCode.
  // Anything else falls back to the HTTP status.
  classify(error) {
    const [main = "", sub] = (error.code ?? "").split("/");
    if (main === TEST_CODE_MISSING || main === EVENT_TOO_OLD) return "drop";
    if (main === "OAuthException") return "reauth";
    const code = Number(main);
    if (main === "" || !Number.isInteger(code)) return classifyByStatus(error);
    if (code === 190 || code === 102 || code === 3 || code === 10 || (code >= 200 && code <= 299) || (code === 100 && sub === "33")) return "reauth";
    if ([1, 2, 4, 17, 32, 341, 368, 613, 80000, 80003, 80004, 80014].includes(code)) return "retry";
    if (code === 100) return "drop";
    return classifyByStatus(error);
  },
};

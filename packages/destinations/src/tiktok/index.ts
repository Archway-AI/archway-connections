// TikTok Events API 2.0 (Open API v1.3) destination. Contract cited 2026-12-23 from TikTok for Business API docs:
//   Endpoint   POST https://business-api.tiktok.com/open_api/v1.3/event/track/, header `Access-Token: <token>`,
//              body { event_source: web|app|crm, event_source_id, test_event_code?, data: [...] }, up to 1,000 events per request.
//              https://business-api.tiktok.com/portal/docs?id=1771100865818625
//   Event      { event, event_time (Unix seconds), event_id (dedup with the pixel), user, page, properties }.
//              user: email/phone/external_id SHA-256 hex; ttclid (click id), ttp (_ttp cookie), ip, user_agent are sent raw.
//              properties: currency, value (major units), contents[{content_id, content_name, content_category, price, quantity}], content_type, order_id, query.
//   Hashing    Email: trim + lowercase, SHA-256. Phone: E.164 with "+", SHA-256. External ID: trimmed, SHA-256.
//              https://business-api.tiktok.com/portal/docs?id=1771101151059969
//   Errors     TikTok answers HTTP 200 with a body `code`. 0 is success; 40100 is rate limiting; 40001/40102/40104/40105 are auth/permission errors;
//              5xxxx are server errors; other 4xxxx codes are request errors.
//   Test mode  `test_event_code` (Events Manager > Test Events) is sent only in testMode. With no code configured, testMode is a local dry run.
import { z } from "zod";
import {
  classifyByStatus,
  failAll,
  httpError,
  isSha256Hex,
  makeScrubber,
  MoneyMappingSchema,
  okAll,
  regionOf,
  request,
  selectDestinationMoney,
  sha256Hex,
  toE164,
  trimLower,
} from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, ErrorClass, MapResult, RouteCheckResult } from "@archwayai/connections-sdk";
import { effectiveScope, Item, satisfies, toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";

export const TIKTOK_EVENTS_URL = "https://business-api.tiktok.com/open_api/v1.3/event/track/";

export const TikTokConfig = z.object({
  /** The event_source_id: the Pixel code for `web`, the TikTok App ID for `app`, the CRM event set ID for `crm`. */
  pixelCode: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
  eventSource: z.enum(["web", "app", "crm"]).default("web"),
  /** From Events Manager > Test Events. Sent only when testMode is on. */
  testEventCode: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
  eventMap: z.record(z.string(), z.string().max(64).nullable()).default({}),
  money: MoneyMappingSchema.optional(),
  /** ISO 3166-1 alpha-2 region for completing national phone numbers when the event omits country. */
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
});
export type TikTokConfig = z.infer<typeof TikTokConfig>;

const DEFAULT_EVENT_MAP: Record<string, string> = {
  product_view: "ViewContent",
  content_view: "ViewContent",
  search: "Search",
  product_added: "AddToCart",
  product_added_to_wishlist: "AddToWishlist",
  checkout_started: "InitiateCheckout",
  purchase: "CompletePayment",
  purchase_observed: "CompletePayment",
  order_completed: "CompletePayment",
  lead: "SubmitForm",
  form_submitted: "SubmitForm",
  sign_up: "CompleteRegistration",
  file_downloaded: "Download",
  refund: "Refund",
};

export type TikTokUser = { email?: string; phone?: string; external_id?: string; ttclid?: string; ttp?: string; ip?: string; user_agent?: string };
export type TikTokContent = { content_id: string; content_name?: string; content_category?: string; price?: number; quantity: number };
export type TikTokProperties = { currency?: string; value?: number; contents?: TikTokContent[]; content_type?: "product"; order_id?: string; query?: string };
export type TikTokEvent = {
  event: string;
  event_time: number;
  event_id: string;
  user: TikTokUser;
  page?: { url?: string; referrer?: string };
  properties?: TikTokProperties;
};

const absoluteUrl = (u: string | null | undefined): string | undefined => (u && /^https?:\/\//i.test(u) ? u : undefined);

/** TikTok email normalization: trim and lowercase. */
export function normalizeTikTokEmail(raw: string): string | undefined {
  const v = trimLower(raw);
  return /^[^@\s]+@[^@\s]+$/.test(v) ? v : undefined;
}

/** TikTok phone normalization: E.164 with leading `+`. */
export const normalizeTikTokPhone = (raw: string, region?: string): string | undefined => toE164(raw, { region });

/** An already-hashed value passes through lowercased; anything else is normalized. Undefined when it cannot be used. */
function normalized(raw: string | null | undefined, normalise: (v: string) => string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return isSha256Hex(trimmed) ? trimmed.toLowerCase() : normalise(trimmed);
}
const hashOf = (v: string | undefined): string | undefined => (v === undefined ? undefined : isSha256Hex(v) ? v : sha256Hex(v));

function queryParam(url: string | null | undefined, name: string): string | undefined {
  const abs = absoluteUrl(url);
  if (!abs || !abs.includes("?")) return undefined;
  try {
    return new URL(abs).searchParams.get(name) || undefined;
  } catch {
    return undefined;
  }
}

function resolveEventName(eventName: string, eventMap: Record<string, string | null>): string | null | undefined {
  const mapped = Object.hasOwn(eventMap, eventName) ? eventMap[eventName] : Object.hasOwn(DEFAULT_EVENT_MAP, eventName) ? DEFAULT_EVENT_MAP[eventName] : undefined;
  if (mapped === undefined) return undefined;
  return mapped?.trim() || null;
}

/** Every identity signal TikTok can use, normalized but not hashed. route() and map() share it, so they cannot disagree. */
type Signals = { email?: string; phone?: string; externalId?: string; ttclid?: string; ttp?: string; ip?: string; userAgent?: string };
type Plan = { kind: "skip"; reason: string } | { kind: "ok"; vendorEventName: string; matchInputs: string[]; signals: Signals; event: ArchwayEvent };

function plan(event: ArchwayEvent, config: TikTokConfig): Plan {
  const scope = effectiveScope(event.consent);
  if (!satisfies(scope, "marketing")) return { kind: "skip", reason: `consent scope ${scope} does not allow marketing` };
  const name = resolveEventName(event.event_name, config.eventMap);
  if (name === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
  if (name === undefined) return { kind: "skip", reason: `no TikTok event for ${event.event_name}` };

  // A denied ad_user_data purpose lowers the effective scope below marketing, so the guard above already keeps user data out.
  const region = regionOf(event.traits.country, config.defaultCountry);
  const s: Signals = {};
  s.email = normalized(event.traits.email, normalizeTikTokEmail);
  s.phone = normalized(event.traits.phone, (v) => normalizeTikTokPhone(v, region));
  s.externalId = normalized(event.identity.user_id ?? event.identity.instance_id, (v) => v);
  s.ttclid = event.context.click_ids.ttclid || queryParam(event.context.page_url, "ttclid");
  s.ttp = event.context.click_ids.ttp || undefined;
  s.ip = event.context.ip || undefined;
  s.userAgent = event.context.user_agent || undefined;

  const matchInputs: string[] = [];
  if (s.email) matchInputs.push("email");
  if (s.phone) matchInputs.push("phone");
  if (s.externalId) matchInputs.push("external_id");
  if (s.ttclid) matchInputs.push("ttclid");
  if (s.ttp) matchInputs.push("ttp");
  if (s.ip) matchInputs.push("ip");
  if (s.userAgent) matchInputs.push("user_agent");
  if (!s.email && !s.phone && !s.externalId && !s.ttclid && !s.ttp && !s.ip) {
    return { kind: "skip", reason: "no TikTok match key (email, phone, external_id, ttclid, ttp, or ip)" };
  }
  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  return { kind: "ok", vendorEventName: name, matchInputs, signals: s, event: money.event };
}

function buildProperties(event: ArchwayEvent): TikTokProperties | undefined {
  const p = event.properties;
  const out: TikTokProperties = {};
  const currency = typeof p.currency === "string" && /^[A-Za-z]{3}$/.test(p.currency) ? p.currency.toUpperCase() : undefined;
  if (currency && typeof p.value_minor === "number" && p.value_minor >= 0) {
    out.currency = currency;
    out.value = toMajor(p.value_minor, currency);
  }
  const items = Item.array().safeParse(p.items);
  if (items.success && items.data.length > 0) {
    out.content_type = "product";
    out.contents = items.data.map((i) => ({
      content_id: i.item_id,
      ...(i.name ? { content_name: i.name } : {}),
      ...(i.category ? { content_category: i.category } : {}),
      ...(currency && i.price_minor !== undefined && i.price_minor >= 0 ? { price: toMajor(i.price_minor, currency) } : {}),
      quantity: i.quantity,
    }));
  }
  if (typeof p.order_id === "string" && p.order_id.trim()) out.order_id = p.order_id.trim();
  if (typeof p.query === "string" && p.query.trim()) out.query = p.query.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

const RETRY_CODES = new Set([40100, 40133, 40200, 40201, 40202]);
const REAUTH_CODES = new Set([40001, 40102, 40104, 40105, 40106]);
const TIKTOK_CODE = "tiktok_code_";

/** TikTok's body code decides the class: it can answer 200 with a failure. */
export function classifyTikTokCode(code: number): ErrorClass {
  if (RETRY_CODES.has(code) || code >= 50000) return "retry";
  if (REAUTH_CODES.has(code)) return "reauth";
  return "drop";
}

type TikTokBody = { code?: unknown; message?: unknown; request_id?: unknown };

function parseBody(text: string): TikTokBody | undefined {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as TikTokBody) : undefined;
  } catch {
    return undefined;
  }
}

export const tiktokAdapter: DestinationAdapter<TikTokConfig> = {
  type: "tiktok",
  label: "TikTok Events API",
  category: "marketing",
  limits: { maxBatchSize: 1000, requestsPerSecond: 10 },
  credentialKeys: ["access_token"],
  configSchema: TikTokConfig,

  route(event, { config }): RouteCheckResult {
    const p = plan(event, config);
    return p.kind === "skip" ? p : { kind: "item", matchInputs: p.matchInputs, vendorEventName: p.vendorEventName };
  },

  map(event, { config }): MapResult {
    const p = plan(event, config);
    if (p.kind === "skip") return p;
    const s = p.signals;
    const user: TikTokUser = {
      ...(s.email ? { email: hashOf(s.email) } : {}),
      ...(s.phone ? { phone: hashOf(s.phone) } : {}),
      ...(s.externalId ? { external_id: hashOf(s.externalId) } : {}),
      ...(s.ttclid ? { ttclid: s.ttclid } : {}),
      ...(s.ttp ? { ttp: s.ttp } : {}),
      ...(s.ip ? { ip: s.ip } : {}),
      ...(s.userAgent ? { user_agent: s.userAgent } : {}),
    };
    const url = absoluteUrl(event.context.page_url);
    const referrer = absoluteUrl(event.context.referrer);
    const properties = buildProperties(p.event);
    const item: TikTokEvent = {
      event: p.vendorEventName,
      event_time: Math.floor(Date.parse(event.occurred_at) / 1000),
      event_id: event.event_id,
      user,
      ...(url || referrer ? { page: { ...(url ? { url } : {}), ...(referrer ? { referrer } : {}) } } : {}),
      ...(properties ? { properties } : {}),
    };
    return { kind: "item", item, matchInputs: p.matchInputs, vendorEventName: p.vendorEventName };
  },

  async send(items, ctx) {
    const { config } = ctx;
    if (items.length === 0) return { http: [], outcomes: [] };
    if (ctx.testMode && !config.testEventCode) return { http: [], outcomes: okAll(items.length), dryRun: true };
    const data = items.map((i) => i.item as TikTokEvent);
    const token = ctx.credentials.access_token ?? "";
    const scrub = makeScrubber([token, ...data.flatMap((e) => Object.values(e.user))]);
    const res = await request({
      fetch: ctx.fetch,
      method: "POST",
      url: TIKTOK_EVENTS_URL,
      headers: { "access-token": token, accept: "application/json" },
      json: {
        event_source: config.eventSource,
        event_source_id: config.pixelCode,
        ...(ctx.testMode ? { test_event_code: config.testEventCode } : {}),
        data,
      },
      signal: ctx.signal,
      summary: {
        event_source: config.eventSource,
        event_source_id: config.pixelCode,
        events: data.length,
        event_names: items.map((i) => i.vendorEventName),
        event_ids: items.map((i) => i.eventId),
        test_mode: ctx.testMode,
      },
    });
    if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
    if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
    const body = parseBody(res.text);
    const ok2xx = res.status !== undefined && res.status >= 200 && res.status < 300;
    if (ok2xx && body?.code === 0) return { http: [res.record], outcomes: okAll(items.length) };
    const base: DeliveryError = ok2xx ? { message: "TikTok answered without code 0", status: res.status, retryAfterMs: httpError(res).retryAfterMs } : httpError(res);
    const error: DeliveryError =
      typeof body?.code === "number"
        ? { ...base, code: `${TIKTOK_CODE}${body.code}`, message: scrub(`TikTok ${body.code}: ${typeof body.message === "string" ? body.message : base.message}`).slice(0, 300) }
        : { ...base, message: scrub(base.message).slice(0, 300) };
    return { http: [res.record], outcomes: failAll(items.length, error) };
  },

  classify(error) {
    if (error.code?.startsWith(TIKTOK_CODE)) {
      const code = Number(error.code.slice(TIKTOK_CODE.length));
      // An HTTP-level failure keeps its HTTP class; a 200 with a failing code takes the body's class.
      if (Number.isFinite(code) && (error.status === undefined || error.status < 300)) return classifyTikTokCode(code);
    }
    return classifyByStatus(error);
  },
};

// Pinterest Conversions API (API v5) destination. Contract cited 2026-12-23 from developers.pinterest.com:
//   Endpoint   POST https://api.pinterest.com/v5/ad_accounts/{ad_account_id}/events, Authorization: Bearer <conversion token>,
//              body { data: [...] }, up to 1,000 events per request. `?test=true` validates and shows events in the test view without attributing them.
//              https://developers.pinterest.com/docs/api/v5/events-create/
//   Event      { event_name, action_source (web|app_android|app_ios|offline), event_time (Unix seconds), event_id (dedup with the Pinterest tag),
//              event_source_url, opt_out, user_data, custom_data }. event_name is one of add_to_cart, checkout, custom, lead, page_visit, search,
//              signup, view_category, watch_video. custom_data.value and contents[].item_price are strings.
//   Matching   user_data needs em, hashed_maids, or client_ip_address with client_user_agent. em/ph/external_id/ct/st/zp/country are arrays of SHA-256 hex.
//              click_id carries the `epik` click id, raw. https://developers.pinterest.com/docs/conversions/best/
//   Hashing    em: trim + lowercase. ph: digits only with country code. ct: lowercase, letters only. st: 2-letter lowercase code. zp: lowercase, no spaces
//              (US: first 5 digits). country: 2-letter lowercase ISO code. external_id: as sent. https://help.pinterest.com/en/business/article/conversions-api-hashing
//   Answer     200 { num_events_received, num_events_processed, events: [{ status: processed|failed, error_message, warning_message }] }, one per event in order.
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
import type { DestinationAdapter, ItemOutcome, MapResult, RouteCheckResult } from "@archwayai/connections-sdk";
import { effectiveScope, Item, satisfies, toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";

export const PINTEREST_API_BASE = "https://api.pinterest.com/v5";
export const PINTEREST_EVENT_NAMES = ["add_to_cart", "checkout", "custom", "lead", "page_visit", "search", "signup", "view_category", "watch_video"] as const;
export type PinterestEventName = (typeof PINTEREST_EVENT_NAMES)[number];

export const PinterestAdsConfig = z.object({
  adAccountId: z.string().regex(/^\d{1,20}$/),
  actionSource: z.enum(["web", "app_android", "app_ios", "offline"]).default("web"),
  /** null skips an event; a value names one of Pinterest's event names. */
  eventMap: z.record(z.string(), z.enum(PINTEREST_EVENT_NAMES).nullable()).default({}),
  money: MoneyMappingSchema.optional(),
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
});
export type PinterestAdsConfig = z.infer<typeof PinterestAdsConfig>;

const DEFAULT_EVENT_MAP: Record<string, PinterestEventName> = {
  page_view: "page_visit",
  product_view: "page_visit",
  content_view: "page_visit",
  collection_view: "view_category",
  search: "search",
  product_added: "add_to_cart",
  purchase: "checkout",
  purchase_observed: "checkout",
  order_completed: "checkout",
  lead: "lead",
  sign_up: "signup",
  video_started: "watch_video",
};

export type PinterestUserData = {
  em?: string[];
  ph?: string[];
  external_id?: string[];
  ct?: string[];
  st?: string[];
  zp?: string[];
  country?: string[];
  client_ip_address?: string;
  client_user_agent?: string;
  click_id?: string;
};
export type PinterestCustomData = {
  currency?: string;
  value?: string;
  content_ids?: string[];
  contents?: { id: string; item_price?: string; quantity: number }[];
  num_items?: number;
  order_id?: string;
  search_string?: string;
};
export type PinterestEvent = {
  event_name: PinterestEventName;
  action_source: PinterestAdsConfig["actionSource"];
  event_time: number;
  event_id: string;
  event_source_url?: string;
  opt_out: boolean;
  user_data: PinterestUserData;
  custom_data?: PinterestCustomData;
};

const absoluteUrl = (u: string | null | undefined): string | undefined => (u && /^https?:\/\//i.test(u) ? u : undefined);

export function normalizePinterestEmail(raw: string): string | undefined {
  const v = trimLower(raw);
  return /^[^@\s]+@[^@\s]+$/.test(v) ? v : undefined;
}
/** Digits only, with the country code: E.164 without the `+`. */
export function normalizePinterestPhone(raw: string, region?: string): string | undefined {
  return toE164(raw, { region })?.slice(1);
}
const normalizeCity = (v: string): string | undefined => trimLower(v).replace(/[^\p{L}]/gu, "") || undefined;
const normalizeState = (v: string): string | undefined => (/^[a-z]{2}$/.test(trimLower(v)) ? trimLower(v) : undefined);
const normalizeCountry = (v: string): string | undefined => (/^[a-z]{2}$/.test(trimLower(v)) ? trimLower(v) : undefined);
function normalizeZip(v: string, country: string | undefined): string | undefined {
  const z = trimLower(v).replace(/\s+/g, "");
  if (!z) return undefined;
  if (country === "us") return /^\d{5}/.test(z) ? z.slice(0, 5) : undefined;
  return z;
}

function normalized(raw: string | null | undefined, normalise: (v: string) => string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return isSha256Hex(trimmed) ? trimmed.toLowerCase() : normalise(trimmed);
}
const hashed = (v: string | undefined): string[] | undefined => (v === undefined ? undefined : [isSha256Hex(v) ? v : sha256Hex(v)]);

function queryParam(url: string | null | undefined, name: string): string | undefined {
  const abs = absoluteUrl(url);
  if (!abs || !abs.includes("?")) return undefined;
  try {
    return new URL(abs).searchParams.get(name) || undefined;
  } catch {
    return undefined;
  }
}

type Signals = { em?: string; ph?: string; externalId?: string; ct?: string; st?: string; zp?: string; country?: string; ip?: string; ua?: string; clickId?: string };
type Plan = { kind: "skip"; reason: string } | { kind: "ok"; vendorEventName: PinterestEventName; matchInputs: string[]; signals: Signals; event: ArchwayEvent };

function plan(event: ArchwayEvent, config: PinterestAdsConfig): Plan {
  const scope = effectiveScope(event.consent);
  if (!satisfies(scope, "marketing")) return { kind: "skip", reason: `consent scope ${scope} does not allow marketing` };
  const name = Object.hasOwn(config.eventMap, event.event_name)
    ? config.eventMap[event.event_name]
    : Object.hasOwn(DEFAULT_EVENT_MAP, event.event_name)
      ? DEFAULT_EVENT_MAP[event.event_name]
      : undefined;
  if (name === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
  if (name === undefined) return { kind: "skip", reason: `no Pinterest event for ${event.event_name}` };

  const t = event.traits;
  const region = regionOf(t.country, config.defaultCountry);
  const country = normalized(t.country ?? config.defaultCountry, normalizeCountry);
  const s: Signals = {
    em: normalized(t.email, normalizePinterestEmail),
    ph: normalized(t.phone, (v) => normalizePinterestPhone(v, region)),
    externalId: normalized(event.identity.user_id ?? event.identity.instance_id, (v) => v),
    ct: normalized(t.city, normalizeCity),
    st: normalized(t.region, normalizeState),
    zp: normalized(t.postal_code, (v) => normalizeZip(v, country)),
    country: t.country ? country : undefined,
    ip: event.context.ip || undefined,
    ua: event.context.user_agent || undefined,
    clickId: event.context.click_ids.epik || queryParam(event.context.page_url, "epik"),
  };
  const matchInputs = (
    [["em", s.em], ["ph", s.ph], ["external_id", s.externalId], ["ct", s.ct], ["st", s.st], ["zp", s.zp], ["country", s.country], ["client_ip_address", s.ip], ["client_user_agent", s.ua], ["click_id", s.clickId]] as const
  ).flatMap(([k, v]) => (v ? [k] : []));
  if (!s.em && !s.ph && !s.externalId && !(s.ip && s.ua)) {
    return { kind: "skip", reason: "no Pinterest match key (em, ph, external_id, or client_ip_address with client_user_agent)" };
  }
  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  return { kind: "ok", vendorEventName: name, matchInputs, signals: s, event: money.event };
}

function buildCustomData(event: ArchwayEvent): PinterestCustomData | undefined {
  const p = event.properties;
  const out: PinterestCustomData = {};
  const currency = typeof p.currency === "string" && /^[A-Za-z]{3}$/.test(p.currency) ? p.currency.toUpperCase() : undefined;
  if (currency && typeof p.value_minor === "number" && p.value_minor >= 0) {
    out.currency = currency;
    out.value = String(toMajor(p.value_minor, currency));
  }
  const items = Item.array().safeParse(p.items);
  if (items.success && items.data.length > 0) {
    out.content_ids = items.data.map((i) => i.item_id);
    out.contents = items.data.map((i) => ({
      id: i.item_id,
      ...(currency && i.price_minor !== undefined && i.price_minor >= 0 ? { item_price: String(toMajor(i.price_minor, currency)) } : {}),
      quantity: i.quantity,
    }));
    out.num_items = items.data.reduce((n, i) => n + i.quantity, 0);
  }
  if (typeof p.order_id === "string" && p.order_id.trim()) out.order_id = p.order_id.trim();
  if (typeof p.query === "string" && p.query.trim()) out.search_string = p.query.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

const EVENT_FAILED = "pinterest_event_failed";

type PinterestAnswer = { events?: { status?: unknown; error_message?: unknown }[] };

export const pinterestAdsAdapter: DestinationAdapter<PinterestAdsConfig> = {
  type: "pinterest_ads",
  label: "Pinterest Conversions API",
  category: "marketing",
  limits: { maxBatchSize: 1000, requestsPerSecond: 10 },
  credentialKeys: ["access_token"],
  configSchema: PinterestAdsConfig,

  route(event, { config }): RouteCheckResult {
    const p = plan(event, config);
    return p.kind === "skip" ? p : { kind: "item", matchInputs: p.matchInputs, vendorEventName: p.vendorEventName };
  },

  map(event, { config }): MapResult {
    const p = plan(event, config);
    if (p.kind === "skip") return p;
    const s = p.signals;
    const user_data: PinterestUserData = {
      ...(s.em ? { em: hashed(s.em) } : {}),
      ...(s.ph ? { ph: hashed(s.ph) } : {}),
      ...(s.externalId ? { external_id: hashed(s.externalId) } : {}),
      ...(s.ct ? { ct: hashed(s.ct) } : {}),
      ...(s.st ? { st: hashed(s.st) } : {}),
      ...(s.zp ? { zp: hashed(s.zp) } : {}),
      ...(s.country ? { country: hashed(s.country) } : {}),
      ...(s.ip ? { client_ip_address: s.ip } : {}),
      ...(s.ua ? { client_user_agent: s.ua } : {}),
      ...(s.clickId ? { click_id: s.clickId } : {}),
    };
    const url = config.actionSource === "web" ? absoluteUrl(event.context.page_url) : undefined;
    const custom_data = buildCustomData(p.event);
    const item: PinterestEvent = {
      event_name: p.vendorEventName,
      action_source: config.actionSource,
      event_time: Math.floor(Date.parse(event.occurred_at) / 1000),
      event_id: event.event_id,
      ...(url ? { event_source_url: url } : {}),
      opt_out: false,
      user_data,
      ...(custom_data ? { custom_data } : {}),
    };
    return { kind: "item", item, matchInputs: p.matchInputs, vendorEventName: p.vendorEventName };
  },

  async send(items, ctx) {
    if (items.length === 0) return { http: [], outcomes: [] };
    const { config } = ctx;
    const data = items.map((i) => i.item as PinterestEvent);
    const token = ctx.credentials.access_token ?? "";
    const scrub = makeScrubber([token, ...data.flatMap((e) => Object.values(e.user_data).flat())]);
    const res = await request({
      fetch: ctx.fetch,
      method: "POST",
      url: `${PINTEREST_API_BASE}/ad_accounts/${encodeURIComponent(config.adAccountId)}/events${ctx.testMode ? "?test=true" : ""}`,
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      json: { data },
      signal: ctx.signal,
      summary: { ad_account_id: config.adAccountId, events: data.length, event_names: items.map((i) => i.vendorEventName), event_ids: items.map((i) => i.eventId), test_mode: ctx.testMode },
    });
    if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
    if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
    if (res.status === undefined || res.status < 200 || res.status >= 300) {
      const base = httpError(res);
      let detail = "";
      try {
        const body = JSON.parse(res.text) as { code?: unknown; message?: unknown };
        if (typeof body.message === "string") detail = `: ${body.message}`;
      } catch {
        detail = "";
      }
      return { http: [res.record], outcomes: failAll(items.length, { ...base, message: scrub(`Pinterest ${res.status}${detail}`).slice(0, 300) }) };
    }
    // 200 answers carry one status per event, in request order: a failed one is dropped, the rest are delivered.
    let answer: PinterestAnswer | undefined;
    try {
      answer = JSON.parse(res.text) as PinterestAnswer;
    } catch {
      answer = undefined;
    }
    const perEvent = Array.isArray(answer?.events) ? answer.events : [];
    const outcomes: ItemOutcome[] = items.map((_, idx) => {
      const ev = perEvent[idx];
      if (ev?.status !== "failed") return { ok: true };
      const why = typeof ev.error_message === "string" ? ev.error_message : "event failed";
      return { ok: false, error: { message: scrub(`Pinterest event ${idx}: ${why}`).slice(0, 300), status: res.status, code: EVENT_FAILED } };
    });
    return { http: [res.record], outcomes: perEvent.length > 0 ? outcomes : okAll(items.length) };
  },

  classify(error) {
    if (error.code === EVENT_FAILED) return "drop";
    return classifyByStatus(error);
  },
};

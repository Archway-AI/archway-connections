// Snapchat Conversions API v3 destination. Contract cited 2026-12-23 from developers.snap.com:
//   Endpoint   POST https://tr.snapchat.com/v3/{pixel_id}/events, Authorization: Bearer <CAPI token>, body { data: [...] }.
//              POST https://tr.snapchat.com/v3/{pixel_id}/events/validate checks the same body without recording it (used in testMode).
//              https://developers.snap.com/api/marketing-api/Conversions-API/UsingTheAPI
//   Event      { event_name (PAGE_VIEW, VIEW_CONTENT, ADD_CART, START_CHECKOUT, PURCHASE, SIGN_UP, SEARCH, ADD_TO_WISHLIST, ...), action_source (WEB|MOBILE_APP|OFFLINE),
//              event_time (Unix seconds), event_id (dedup with the Snap Pixel), event_source_url, user_data, custom_data }.
//   user_data  em/ph/external_id: arrays of SHA-256 hex. client_ip_address and client_user_agent are sent raw, as v3 documents (v2 hashed the IP;
//              v3 does not). sc_click_id (the ScCid URL parameter) and sc_cookie1 (the _scid cookie) are raw.
//              https://developers.snap.com/api/marketing-api/Conversions-API/Parameters
//   Hashing    em: trim + lowercase. ph: digits only with country code, no leading zeros. external_id: as sent.
//   _scid      The event spec has no field for the _scid cookie yet, so sc_cookie1 comes from properties.sc_cookie1. It is read only under marketing scope.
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
import type { DestinationAdapter, MapResult, RouteCheckResult } from "@archwayai/connections-sdk";
import { effectiveScope, Item, satisfies, toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";

export const SNAPCHAT_API_BASE = "https://tr.snapchat.com/v3";

export const SnapchatAdsConfig = z.object({
  /** Snap Pixel ID (a UUID). */
  pixelId: z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/),
  actionSource: z.enum(["WEB", "MOBILE_APP", "OFFLINE"]).default("WEB"),
  /** null skips an event; a value names a Snap event (UPPER_SNAKE_CASE). */
  eventMap: z.record(z.string(), z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable()).default({}),
  money: MoneyMappingSchema.optional(),
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
});
export type SnapchatAdsConfig = z.infer<typeof SnapchatAdsConfig>;

const DEFAULT_EVENT_MAP: Record<string, string> = {
  page_view: "PAGE_VIEW",
  product_view: "VIEW_CONTENT",
  content_view: "VIEW_CONTENT",
  search: "SEARCH",
  product_added: "ADD_CART",
  product_added_to_wishlist: "ADD_TO_WISHLIST",
  checkout_started: "START_CHECKOUT",
  purchase: "PURCHASE",
  purchase_observed: "PURCHASE",
  order_completed: "PURCHASE",
  sign_up: "SIGN_UP",
};

export type SnapUserData = {
  em?: string[];
  ph?: string[];
  external_id?: string[];
  client_ip_address?: string;
  client_user_agent?: string;
  sc_click_id?: string;
  sc_cookie1?: string;
};
export type SnapCustomData = { currency?: string; value?: number; content_ids?: string[]; num_items?: number; order_id?: string; search_string?: string };
export type SnapEvent = {
  event_name: string;
  action_source: SnapchatAdsConfig["actionSource"];
  event_time: number;
  event_id: string;
  event_source_url?: string;
  user_data: SnapUserData;
  custom_data?: SnapCustomData;
};

const absoluteUrl = (u: string | null | undefined): string | undefined => (u && /^https?:\/\//i.test(u) ? u : undefined);

export function normalizeSnapEmail(raw: string): string | undefined {
  const v = trimLower(raw);
  return /^[^@\s]+@[^@\s]+$/.test(v) ? v : undefined;
}
/** Digits with the country code and no `+`. */
export const normalizeSnapPhone = (raw: string, region?: string): string | undefined => toE164(raw, { region })?.slice(1);

function normalized(raw: string | null | undefined, normalise: (v: string) => string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return isSha256Hex(trimmed) ? trimmed.toLowerCase() : normalise(trimmed);
}
const hashed = (v: string | undefined): string[] | undefined => (v === undefined ? undefined : [isSha256Hex(v) ? v : sha256Hex(v)]);

/** The ScCid URL parameter, matched without case. */
function scCidFromUrl(url: string | null | undefined): string | undefined {
  const abs = absoluteUrl(url);
  if (!abs || !abs.includes("?")) return undefined;
  try {
    for (const [k, v] of new URL(abs).searchParams) if (k.toLowerCase() === "sccid" && v) return v;
  } catch {
    return undefined;
  }
  return undefined;
}

type Signals = { em?: string; ph?: string; externalId?: string; ip?: string; ua?: string; scClickId?: string; scCookie1?: string };
type Plan = { kind: "skip"; reason: string } | { kind: "ok"; vendorEventName: string; matchInputs: string[]; signals: Signals; event: ArchwayEvent };

function plan(event: ArchwayEvent, config: SnapchatAdsConfig): Plan {
  const scope = effectiveScope(event.consent);
  if (!satisfies(scope, "marketing")) return { kind: "skip", reason: `consent scope ${scope} does not allow marketing` };
  const name = Object.hasOwn(config.eventMap, event.event_name)
    ? config.eventMap[event.event_name]
    : Object.hasOwn(DEFAULT_EVENT_MAP, event.event_name)
      ? DEFAULT_EVENT_MAP[event.event_name]
      : undefined;
  if (name === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
  if (name === undefined) return { kind: "skip", reason: `no Snapchat event for ${event.event_name}` };

  const region = regionOf(event.traits.country, config.defaultCountry);
  const cookie = event.properties.sc_cookie1;
  const s: Signals = {
    em: normalized(event.traits.email, normalizeSnapEmail),
    ph: normalized(event.traits.phone, (v) => normalizeSnapPhone(v, region)),
    externalId: normalized(event.identity.user_id ?? event.identity.instance_id, (v) => v),
    ip: event.context.ip || undefined,
    ua: event.context.user_agent || undefined,
    scClickId: event.context.click_ids.sccid || scCidFromUrl(event.context.page_url) || event.context.click_ids.sclid || undefined,
    scCookie1: typeof cookie === "string" && /^[A-Za-z0-9-]{8,64}$/.test(cookie) ? cookie : undefined,
  };
  const matchInputs = (
    [["em", s.em], ["ph", s.ph], ["external_id", s.externalId], ["client_ip_address", s.ip], ["client_user_agent", s.ua], ["sc_click_id", s.scClickId], ["sc_cookie1", s.scCookie1]] as const
  ).flatMap(([k, v]) => (v ? [k] : []));
  if (!s.em && !s.ph && !s.externalId && !s.scClickId && !s.scCookie1 && !(s.ip && s.ua)) {
    return { kind: "skip", reason: "no Snapchat match key (em, ph, external_id, sc_click_id, sc_cookie1, or client_ip_address with client_user_agent)" };
  }
  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  return { kind: "ok", vendorEventName: name, matchInputs, signals: s, event: money.event };
}

function buildCustomData(event: ArchwayEvent): SnapCustomData | undefined {
  const p = event.properties;
  const out: SnapCustomData = {};
  const currency = typeof p.currency === "string" && /^[A-Za-z]{3}$/.test(p.currency) ? p.currency.toUpperCase() : undefined;
  if (currency && typeof p.value_minor === "number" && p.value_minor >= 0) {
    out.currency = currency;
    out.value = toMajor(p.value_minor, currency);
  }
  const items = Item.array().safeParse(p.items);
  if (items.success && items.data.length > 0) {
    out.content_ids = items.data.map((i) => i.item_id);
    out.num_items = items.data.reduce((n, i) => n + i.quantity, 0);
  }
  if (typeof p.order_id === "string" && p.order_id.trim()) out.order_id = p.order_id.trim();
  if (typeof p.query === "string" && p.query.trim()) out.search_string = p.query.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

export const snapchatAdsAdapter: DestinationAdapter<SnapchatAdsConfig> = {
  type: "snapchat_ads",
  label: "Snapchat Conversions API",
  category: "marketing",
  limits: { maxBatchSize: 1000, requestsPerSecond: 10 },
  credentialKeys: ["access_token"],
  configSchema: SnapchatAdsConfig,

  route(event, { config }): RouteCheckResult {
    const p = plan(event, config);
    return p.kind === "skip" ? p : { kind: "item", matchInputs: p.matchInputs, vendorEventName: p.vendorEventName };
  },

  map(event, { config }): MapResult {
    const p = plan(event, config);
    if (p.kind === "skip") return p;
    const s = p.signals;
    const user_data: SnapUserData = {
      ...(s.em ? { em: hashed(s.em) } : {}),
      ...(s.ph ? { ph: hashed(s.ph) } : {}),
      ...(s.externalId ? { external_id: hashed(s.externalId) } : {}),
      ...(s.ip ? { client_ip_address: s.ip } : {}),
      ...(s.ua ? { client_user_agent: s.ua } : {}),
      ...(s.scClickId ? { sc_click_id: s.scClickId } : {}),
      ...(s.scCookie1 ? { sc_cookie1: s.scCookie1 } : {}),
    };
    const url = config.actionSource === "WEB" ? absoluteUrl(event.context.page_url) : undefined;
    const custom_data = buildCustomData(p.event);
    const item: SnapEvent = {
      event_name: p.vendorEventName,
      action_source: config.actionSource,
      event_time: Math.floor(Date.parse(event.occurred_at) / 1000),
      event_id: event.event_id,
      ...(url ? { event_source_url: url } : {}),
      user_data,
      ...(custom_data ? { custom_data } : {}),
    };
    return { kind: "item", item, matchInputs: p.matchInputs, vendorEventName: p.vendorEventName };
  },

  async send(items, ctx) {
    if (items.length === 0) return { http: [], outcomes: [] };
    const { config } = ctx;
    const data = items.map((i) => i.item as SnapEvent);
    const token = ctx.credentials.access_token ?? "";
    const scrub = makeScrubber([token, ...data.flatMap((e) => Object.values(e.user_data).flat())]);
    const res = await request({
      fetch: ctx.fetch,
      method: "POST",
      url: `${SNAPCHAT_API_BASE}/${encodeURIComponent(config.pixelId)}/events${ctx.testMode ? "/validate" : ""}`,
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      json: { data },
      signal: ctx.signal,
      summary: { pixel_id: config.pixelId, events: data.length, event_names: items.map((i) => i.vendorEventName), event_ids: items.map((i) => i.eventId), validate: ctx.testMode },
    });
    if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
    if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
    if (res.status !== undefined && res.status >= 200 && res.status < 300) {
      // The validate endpoint answers 200 with status INVALID and a reason when the body would be rejected.
      let invalid: string | undefined;
      try {
        const body = JSON.parse(res.text) as { status?: unknown; reason?: unknown };
        if (body.status === "INVALID") invalid = typeof body.reason === "string" ? body.reason : "INVALID";
      } catch {
        invalid = undefined;
      }
      if (invalid === undefined) return { http: [res.record], outcomes: okAll(items.length) };
      return { http: [res.record], outcomes: failAll(items.length, { message: scrub(`Snapchat INVALID: ${invalid}`).slice(0, 300), status: res.status, code: "snap_invalid" }) };
    }
    const base = httpError(res);
    let detail = "";
    try {
      const body = JSON.parse(res.text) as { reason?: unknown; message?: unknown };
      const why = typeof body.reason === "string" ? body.reason : typeof body.message === "string" ? body.message : undefined;
      if (why) detail = `: ${why}`;
    } catch {
      detail = "";
    }
    return { http: [res.record], outcomes: failAll(items.length, { ...base, message: scrub(`Snapchat ${res.status}${detail}`).slice(0, 300) }) };
  },

  classify(error) {
    if (error.code === "snap_invalid") return "drop";
    return classifyByStatus(error);
  },
};

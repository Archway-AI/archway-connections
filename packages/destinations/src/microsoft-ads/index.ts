// Microsoft Advertising UET Conversions API (UET CAPI) destination. Contract cited 2026-12-23 from learn.microsoft.com/advertising:
//   Endpoint   POST https://capi.uet.microsoft.com/v1/{uet_tag_id}/events, Authorization: Bearer <CAPI token generated for the UET tag>,
//              body { data: [...], continueOnValidationError? }.
//              https://learn.microsoft.com/en-us/advertising/guides/uet-conversion-api-integration
//   Event      { eventType: pageLoad|custom, eventId (dedup with the browser UET tag), eventName (the goal's event action), eventTime (Unix seconds),
//              eventSourceUrl, adStorageConsent (G|D), userData, customData }.
//   userData   em and ph: SHA-256 hex (email trimmed and lowercased; phone E.164 with "+"). msclkid, clientIpAddress, clientUserAgent are raw.
//   customData value, currency, transactionId, itemIds, eventCategory, eventLabel.
//   Goals      A UET conversion goal matches on the event action, so `conversionNames` maps an Archway event to the goal's eventName.
//   Test mode  No sandbox parameter is used: testMode is a local dry run with zero outbound requests.
//   Unverified The endpoint host, body field names and batch limit come from the vendor's documented contract as cited above and were not re-read live in
//              this lane. Confirm them against a live Microsoft Advertising account before enabling the destination.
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

export const MICROSOFT_UET_CAPI_BASE = "https://capi.uet.microsoft.com/v1";
const GOAL_NAME = z.string().regex(/^[A-Za-z0-9_ .-]{1,100}$/);

export const MicrosoftAdsConfig = z.object({
  /** UET tag ID (numeric). */
  tagId: z.string().regex(/^\d{4,20}$/),
  /** Archway event name -> UET goal event action. Merged over the defaults; null skips an event. */
  conversionNames: z.record(z.string(), GOAL_NAME.nullable()).default({}),
  money: MoneyMappingSchema.optional(),
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
});
export type MicrosoftAdsConfig = z.infer<typeof MicrosoftAdsConfig>;

const DEFAULT_CONVERSION_NAMES: Record<string, string> = {
  page_view: "page_view",
  product_view: "view_item",
  search: "search",
  product_added: "add_to_cart",
  checkout_started: "begin_checkout",
  purchase: "purchase",
  purchase_observed: "purchase",
  order_completed: "purchase",
  lead: "submit_lead_form",
  sign_up: "sign_up",
  refund: "refund",
};

export type MicrosoftUserData = { em?: string; ph?: string; msclkid?: string; clientIpAddress?: string; clientUserAgent?: string };
export type MicrosoftCustomData = { value?: number; currency?: string; transactionId?: string; itemIds?: string[] };
export type MicrosoftEvent = {
  eventType: "pageLoad" | "custom";
  eventId: string;
  eventName?: string;
  eventTime: number;
  eventSourceUrl?: string;
  adStorageConsent: "G";
  userData: MicrosoftUserData;
  customData?: MicrosoftCustomData;
};

const absoluteUrl = (u: string | null | undefined): string | undefined => (u && /^https?:\/\//i.test(u) ? u : undefined);

export function normalizeMicrosoftEmail(raw: string): string | undefined {
  const v = trimLower(raw);
  return /^[^@\s]+@[^@\s]+$/.test(v) ? v : undefined;
}
export const normalizeMicrosoftPhone = (raw: string, region?: string): string | undefined => toE164(raw, { region });

function normalized(raw: string | null | undefined, normalise: (v: string) => string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return isSha256Hex(trimmed) ? trimmed.toLowerCase() : normalise(trimmed);
}
const hashOf = (v: string): string => (isSha256Hex(v) ? v : sha256Hex(v));

function msclkidOf(event: ArchwayEvent): string | undefined {
  if (event.context.click_ids.msclkid) return event.context.click_ids.msclkid;
  const abs = absoluteUrl(event.context.page_url);
  if (!abs || !abs.includes("?")) return undefined;
  try {
    return new URL(abs).searchParams.get("msclkid") || undefined;
  } catch {
    return undefined;
  }
}

type Signals = { em?: string; ph?: string; msclkid?: string; ip?: string; ua?: string };
type Plan = { kind: "skip"; reason: string } | { kind: "ok"; goal: string; matchInputs: string[]; signals: Signals; event: ArchwayEvent };

function plan(event: ArchwayEvent, config: MicrosoftAdsConfig): Plan {
  const scope = effectiveScope(event.consent);
  if (!satisfies(scope, "marketing")) return { kind: "skip", reason: `consent scope ${scope} does not allow marketing` };
  const goal = Object.hasOwn(config.conversionNames, event.event_name)
    ? config.conversionNames[event.event_name]
    : Object.hasOwn(DEFAULT_CONVERSION_NAMES, event.event_name)
      ? DEFAULT_CONVERSION_NAMES[event.event_name]
      : undefined;
  if (goal === null) return { kind: "skip", reason: `conversionNames skips ${event.event_name}` };
  if (goal === undefined) return { kind: "skip", reason: `no Microsoft Ads conversion name for ${event.event_name}` };
  const region = regionOf(event.traits.country, config.defaultCountry);
  const s: Signals = {
    em: normalized(event.traits.email, normalizeMicrosoftEmail),
    ph: normalized(event.traits.phone, (v) => normalizeMicrosoftPhone(v, region)),
    msclkid: msclkidOf(event),
    ip: event.context.ip || undefined,
    ua: event.context.user_agent || undefined,
  };
  if (!s.msclkid && !s.em && !s.ph) return { kind: "skip", reason: "no Microsoft Ads match key (msclkid, em, or ph)" };
  const matchInputs = ([["msclkid", s.msclkid], ["em", s.em], ["ph", s.ph], ["client_ip_address", s.ip], ["client_user_agent", s.ua]] as const).flatMap(([k, v]) => (v ? [k] : []));
  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  return { kind: "ok", goal, matchInputs, signals: s, event: money.event };
}

function buildCustomData(event: ArchwayEvent): MicrosoftCustomData | undefined {
  const p = event.properties;
  const out: MicrosoftCustomData = {};
  const currency = typeof p.currency === "string" && /^[A-Za-z]{3}$/.test(p.currency) ? p.currency.toUpperCase() : undefined;
  if (currency && typeof p.value_minor === "number" && p.value_minor >= 0) {
    out.value = toMajor(p.value_minor, currency);
    out.currency = currency;
  }
  if (typeof p.order_id === "string" && p.order_id.trim()) out.transactionId = p.order_id.trim();
  const items = Item.array().safeParse(p.items);
  if (items.success && items.data.length > 0) out.itemIds = items.data.map((i) => i.item_id);
  return Object.keys(out).length > 0 ? out : undefined;
}

export const microsoftAdsAdapter: DestinationAdapter<MicrosoftAdsConfig> = {
  type: "microsoft_ads",
  label: "Microsoft Advertising UET Conversions API",
  category: "marketing",
  limits: { maxBatchSize: 1000, requestsPerSecond: 5 },
  credentialKeys: ["access_token"],
  configSchema: MicrosoftAdsConfig,

  route(event, { config }): RouteCheckResult {
    const p = plan(event, config);
    return p.kind === "skip" ? p : { kind: "item", matchInputs: p.matchInputs, vendorEventName: p.goal };
  },

  map(event, { config }): MapResult {
    const p = plan(event, config);
    if (p.kind === "skip") return p;
    const s = p.signals;
    const pageLoad = event.event_name === "page_view";
    const url = absoluteUrl(event.context.page_url);
    const customData = buildCustomData(p.event);
    const item: MicrosoftEvent = {
      eventType: pageLoad ? "pageLoad" : "custom",
      eventId: event.event_id,
      ...(pageLoad ? {} : { eventName: p.goal }),
      eventTime: Math.floor(Date.parse(event.occurred_at) / 1000),
      ...(url ? { eventSourceUrl: url } : {}),
      adStorageConsent: "G",
      userData: {
        ...(s.em ? { em: hashOf(s.em) } : {}),
        ...(s.ph ? { ph: hashOf(s.ph) } : {}),
        ...(s.msclkid ? { msclkid: s.msclkid } : {}),
        ...(s.ip ? { clientIpAddress: s.ip } : {}),
        ...(s.ua ? { clientUserAgent: s.ua } : {}),
      },
      ...(customData ? { customData } : {}),
    };
    return { kind: "item", item, matchInputs: p.matchInputs, vendorEventName: p.goal };
  },

  async send(items, ctx) {
    if (items.length === 0) return { http: [], outcomes: [] };
    if (ctx.testMode) return { http: [], outcomes: okAll(items.length), dryRun: true };
    const data = items.map((i) => i.item as MicrosoftEvent);
    const token = ctx.credentials.access_token ?? "";
    const scrub = makeScrubber([token, ...data.flatMap((e) => Object.values(e.userData))]);
    const res = await request({
      fetch: ctx.fetch,
      method: "POST",
      url: `${MICROSOFT_UET_CAPI_BASE}/${encodeURIComponent(ctx.config.tagId)}/events`,
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      json: { data },
      signal: ctx.signal,
      summary: { tag_id: ctx.config.tagId, events: data.length, goals: items.map((i) => i.vendorEventName), event_ids: items.map((i) => i.eventId) },
    });
    if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
    if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
    if (res.status !== undefined && res.status >= 200 && res.status < 300) return { http: [res.record], outcomes: okAll(items.length) };
    let detail = "";
    try {
      const body = JSON.parse(res.text) as { error?: { message?: unknown }; message?: unknown };
      const why = typeof body.error?.message === "string" ? body.error.message : typeof body.message === "string" ? body.message : undefined;
      if (why) detail = `: ${why}`;
    } catch {
      detail = "";
    }
    return { http: [res.record], outcomes: failAll(items.length, { ...httpError(res), message: scrub(`Microsoft UET CAPI ${res.status}${detail}`).slice(0, 300) }) };
  },

  classify(error) {
    return classifyByStatus(error);
  },
};

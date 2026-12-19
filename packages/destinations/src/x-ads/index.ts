// X (formerly Twitter) Ads Conversions API v12 destination. Facts below were read on 2026-12-19 from docs.x.com:
//   Endpoint   POST https://ads-api.x.com/{apiVersion}/measurement/conversions/{pixel_id}, body { conversions: [...] }, up to 500 events/batch.
//              https://docs.x.com/x-ads-api/measurement/web-conversions
//   Auth       Events Manager Pixel Access Token in the X-Pixel-Token header (official server-side CAPI / GTM direct token flow).
//              https://docs.x.com/x-ads-api/measurement/gtm-server-side
//   Dedup      conversion_id carries our event_id so browser X Pixel + server CAPI deduplicate within 48 hours.
//   Matching   At least one strong identifier (twclid, hashed_email, or hashed_phone_number) OR IP address + User-Agent paired together.
//              Email: trim and lowercase, SHA-256 hex. Phone: E.164 with leading "+", SHA-256 hex.
//   Test mode  X Conversions API has no dry-run or test_event_code parameter; testMode returns a local dryRun with zero outbound HTTP.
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
import { Item, toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";

export const X_ADS_API_VERSION = "12";

export const XAdsConfig = z.object({
  /** X Universal Website Tag / Pixel ID (e.g. o72ky). */
  pixelId: z.string().regex(/^[A-Za-z0-9_-]{3,64}$/),
  apiVersion: z.string().regex(/^\d+$/).default(X_ADS_API_VERSION),
  /** Archway event name -> X Events Manager conversion event_id (e.g. tw-o72ky-abc12). Events with no mapping are skipped. */
  eventIds: z.record(z.string(), z.string().regex(/^[A-Za-z0-9_-]{3,64}$/)).default({}),
  /** Standard mapping overrides: null skips an event, a string overrides the X event_id. */
  eventMap: z.record(z.string(), z.string().nullable()).default({}),
  defaultCurrency: z.string().regex(/^[A-Z]{3}$/).optional(),
  /** ISO 3166-1 alpha-2 country code for completing national phone numbers when the event omits country. */
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
  money: MoneyMappingSchema.optional(),
});
export type XAdsConfig = z.infer<typeof XAdsConfig>;

export type XIdentifier =
  | { twclid: string }
  | { hashed_email: string }
  | { hashed_phone_number: string }
  | { ip_address?: string; user_agent?: string };

export type XContent = {
  content_id: string;
  content_name?: string;
  content_type?: string;
  content_price?: number;
  num_items?: number;
};

export type XConversion = {
  event_id: string;
  conversion_time: string;
  conversion_id: string;
  event_source_url?: string;
  identifiers: XIdentifier[];
  value?: number;
  price_currency?: string;
  number_items?: number;
  contents?: XContent[];
};

const absoluteUrl = (u: string | null | undefined): string | undefined => (u && /^https?:\/\//i.test(u) ? u : undefined);

/** X email normalization (docs.x.com/x-ads-api/measurement/web-conversions): trim and lowercase. */
export function normalizeXEmail(raw: string): string | undefined {
  const n = trimLower(raw);
  return n.includes("@") ? n : undefined;
}

/** X phone normalization (docs.x.com/x-ads-api/measurement/web-conversions): E.164 with leading `+`. */
export const normalizeXPhone = (raw: string, region?: string): string | undefined => toE164(raw, { region });

function hashed(raw: string | null | undefined, normalise: (v: string) => string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (isSha256Hex(trimmed)) return trimmed.toLowerCase();
  const n = normalise(trimmed);
  return n === undefined ? undefined : sha256Hex(n);
}

function canHash(raw: string | null | undefined, normalise: (v: string) => string | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (isSha256Hex(trimmed)) return true;
  return normalise(trimmed) !== undefined;
}

function resolveXEventId(eventName: string, config: XAdsConfig): string | null | undefined {
  if (Object.hasOwn(config.eventMap, eventName)) {
    const mapped = config.eventMap[eventName];
    if (mapped === null) return null;
    const trimmed = mapped?.trim();
    return trimmed || null;
  }
  return Object.hasOwn(config.eventIds, eventName) ? config.eventIds[eventName] : undefined;
}

function resolveTwclid(event: ArchwayEvent): string | undefined {
  const { click_ids, page_url } = event.context;
  if (click_ids.twclid) return click_ids.twclid;
  if (page_url && page_url.includes("?") && absoluteUrl(page_url)) {
    return new URL(page_url).searchParams.get("twclid") ?? undefined;
  }
  return undefined;
}

function checkIdentifiers(event: ArchwayEvent, config: XAdsConfig): { matchInputs: string[]; usable: boolean } {
  const matchInputs: string[] = [];
  const hasTwclid = Boolean(resolveTwclid(event));
  const allowUserPii = event.consent.ad_user_data !== "denied";
  const region = regionOf(event.traits.country, config.defaultCountry);
  const hasEmail = allowUserPii && canHash(event.traits.email, normalizeXEmail);
  const hasPhone = allowUserPii && canHash(event.traits.phone, (v) => normalizeXPhone(v, region));
  const hasIp = Boolean(event.context.ip);
  const hasUa = Boolean(event.context.user_agent);

  const strongCount = (hasTwclid ? 1 : 0) + (hasEmail ? 1 : 0) + (hasPhone ? 1 : 0);
  const deviceCount = (hasIp ? 1 : 0) + (hasUa ? 1 : 0);
  const usable = strongCount >= 1 || deviceCount >= 2;
  if (!usable) return { matchInputs: [], usable: false };

  if (hasTwclid) matchInputs.push("twclid");
  if (hasEmail) matchInputs.push("hashed_email");
  if (hasPhone) matchInputs.push("hashed_phone_number");
  if (hasIp) matchInputs.push("ip_address");
  if (hasUa) matchInputs.push("user_agent");
  return { matchInputs, usable: true };
}

function buildIdentifiers(event: ArchwayEvent, config: XAdsConfig): { identifiers: XIdentifier[]; matchInputs: string[] } {
  const twclid = resolveTwclid(event);
  const allowUserPii = event.consent.ad_user_data !== "denied";
  const region = regionOf(event.traits.country, config.defaultCountry);
  const email = allowUserPii ? hashed(event.traits.email, normalizeXEmail) : undefined;
  const phone = allowUserPii ? hashed(event.traits.phone, (v) => normalizeXPhone(v, region)) : undefined;
  const ip = event.context.ip || undefined;
  const ua = event.context.user_agent || undefined;

  const strongCount = (twclid ? 1 : 0) + (email ? 1 : 0) + (phone ? 1 : 0);
  const deviceCount = (ip ? 1 : 0) + (ua ? 1 : 0);
  if (strongCount === 0 && deviceCount < 2) return { identifiers: [], matchInputs: [] };

  const identifiers: XIdentifier[] = [];
  const matchInputs: string[] = [];
  if (twclid) { identifiers.push({ twclid }); matchInputs.push("twclid"); }
  if (email) { identifiers.push({ hashed_email: email }); matchInputs.push("hashed_email"); }
  if (phone) { identifiers.push({ hashed_phone_number: phone }); matchInputs.push("hashed_phone_number"); }
  if (ip || ua) {
    identifiers.push({ ...(ip ? { ip_address: ip } : {}), ...(ua ? { user_agent: ua } : {}) });
    if (ip) matchInputs.push("ip_address");
    if (ua) matchInputs.push("user_agent");
  }
  return { identifiers, matchInputs };
}

type XErrorBody = { errors?: Array<{ code?: string; message?: string; parameter?: string }> };

function parseXError(status: number | undefined, text: string, base: DeliveryError, scrub: (s: string) => string): DeliveryError {
  let parsed: XErrorBody | undefined;
  try {
    parsed = JSON.parse(text) as XErrorBody;
  } catch {
    parsed = undefined;
  }
  const first = Array.isArray(parsed?.errors) ? parsed.errors[0] : undefined;
  if (!first) return { ...base, message: scrub(base.message).slice(0, 300) };
  const code = first.code ?? base.code;
  const param = first.parameter ? ` (${first.parameter})` : "";
  return {
    ...base,
    status,
    code,
    message: scrub(`X Ads ${code ?? status ?? ""}: ${first.message ?? base.message}${param}`).slice(0, 300),
  };
}

const CODE_CLASS: Record<string, ErrorClass> = {
  UNAUTHORIZED_ACCESS: "reauth",
  INVALID_TOKEN: "reauth",
  EXPIRED_TOKEN: "reauth",
  RATE_LIMIT_EXCEEDED: "retry",
  SERVICE_UNAVAILABLE: "retry",
  INTERNAL_ERROR: "retry",
  INVALID_PARAMETER: "drop",
  MISSING_PARAMETER: "drop",
};

export const xAdsAdapter: DestinationAdapter<XAdsConfig> = {
  type: "x_ads",
  label: "X Ads Conversions API",
  category: "marketing",
  limits: { maxBatchSize: 500, requestsPerSecond: 5 },
  credentialKeys: ["access_token"],
  configSchema: XAdsConfig,

  route(event, { config }): RouteCheckResult {
    const xEventId = resolveXEventId(event.event_name, config);
    if (xEventId === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
    if (xEventId === undefined) return { kind: "skip", reason: `no X Ads event_id configured for ${event.event_name}` };
    const { matchInputs, usable } = checkIdentifiers(event, config);
    if (!usable) return { kind: "skip", reason: "no X Ads identifier (needs twclid, email, phone, or ip_address + user_agent)" };
    const money = selectDestinationMoney(event, config.money);
    if (money.kind === "skip") return money;
    return { kind: "item", matchInputs, vendorEventName: xEventId };
  },

  map(event, { config }): MapResult {
    const xEventId = resolveXEventId(event.event_name, config);
    if (xEventId === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
    if (xEventId === undefined) return { kind: "skip", reason: `no X Ads event_id configured for ${event.event_name}` };
    const { identifiers, matchInputs } = buildIdentifiers(event, config);
    if (identifiers.length === 0) return { kind: "skip", reason: "no X Ads identifier (needs twclid, email, phone, or ip_address + user_agent)" };
    const money = selectDestinationMoney(event, config.money);
    if (money.kind === "skip") return money;

    const p = money.event.properties;
    const currency = typeof p.currency === "string" ? p.currency.toUpperCase() : config.defaultCurrency;
    const items = Item.array().safeParse(p.items);
    const event_source_url = absoluteUrl(event.context.page_url);
    const conv: XConversion = {
      event_id: xEventId,
      conversion_time: new Date(event.occurred_at).toISOString(),
      conversion_id: event.event_id,
      ...(event_source_url ? { event_source_url } : {}),
      identifiers,
    };
    if (currency && typeof p.value_minor === "number" && p.value_minor >= 0) {
      conv.value = toMajor(p.value_minor, currency);
      conv.price_currency = currency;
    }
    if (items.success && items.data.length > 0) {
      conv.number_items = items.data.reduce((sum, i) => sum + i.quantity, 0);
      conv.contents = items.data.map((i) => ({
        content_id: i.item_id,
        ...(i.name ? { content_name: i.name } : {}),
        ...(i.category ? { content_type: i.category } : {}),
        ...(currency && i.price_minor !== undefined && i.price_minor >= 0 ? { content_price: toMajor(i.price_minor, currency) } : {}),
        num_items: i.quantity,
      }));
    }
    return { kind: "item", item: conv, matchInputs, vendorEventName: xEventId };
  },

  async send(items, ctx) {
    if (ctx.testMode) {
      return { http: [], outcomes: okAll(items.length), dryRun: true };
    }
    const { config } = ctx;
    const conversions = items.map((it) => it.item as XConversion);
    const token = ctx.credentials.access_token ?? "";
    const scrub = makeScrubber([
      token,
      ...conversions.flatMap((c) =>
        c.identifiers.flatMap((id) => [
          "twclid" in id ? id.twclid : undefined,
          "ip_address" in id ? id.ip_address : undefined,
          "user_agent" in id ? id.user_agent : undefined,
        ]),
      ),
    ]);
    const res = await request({
      fetch: ctx.fetch,
      method: "POST",
      url: `https://ads-api.x.com/${config.apiVersion}/measurement/conversions/${encodeURIComponent(config.pixelId)}`,
      headers: {
        "x-pixel-token": token,
      },
      json: { conversions },
      signal: ctx.signal,
      summary: {
        pixel_id: config.pixelId,
        conversions: conversions.length,
        event_ids: items.map((i) => i.eventId),
        x_event_ids: conversions.map((c) => c.event_id),
      },
    });
    if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
    const ok = !res.error && res.status !== undefined && res.status >= 200 && res.status < 300;
    const outcomes = ok
      ? okAll(items.length)
      : failAll(items.length, res.error ? { ...res.error, message: scrub(res.error.message) } : parseXError(res.status, res.text, httpError(res), scrub));
    return { http: [res.record], outcomes };
  },

  classify(error) {
    return (error.code && CODE_CLASS[error.code]) || classifyByStatus(error);
  },
};

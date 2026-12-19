// Reddit Conversions API v3 destination. Facts below were read on 2026-12-19 from ads-api.reddit.com and business.reddithelp.com:
//   Endpoint   POST https://ads-api.reddit.com/api/v3/pixels/{pixel_id}/conversion_events, Authorization: Bearer <token>,
//              body { data: { test_id?, events: [...] } }, 1 to 1,000 events per request.
//              https://ads-api.reddit.com/docs/v3/api/post-conversion-events
//   User-Agent Reddit automatically 429-throttles default HTTP client User-Agent headers; send a descriptive application User-Agent.
//              https://ads-api.reddit.com/docs/v3/guides/programs/capi/error-handling
//   Schema     event_at is Unix epoch milliseconds (int64); action_source is required (WEBSITE | APP | OTHER | PHYSICAL_STORE);
//              type is { tracking_type: UPPER_SNAKE_CASE, custom_event_name? }; metadata carries conversion_id (dedup key),
//              order_id (<=100 chars), currency (ISO 4217), value (major-unit double), item_count, products[].
//   Hashing    Email: trim, lowercase, strip +alias and all dots from local part on ALL domains, then SHA-256 hex.
//              Phone: E.164 with leading "+", then SHA-256 hex. External ID: trimmed string, then SHA-256 hex.
//              https://business.reddithelp.com/s/article/advanced-matching-for-developers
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
import type { DeliveryError, DestinationAdapter, EventMap, MapResult, RouteCheckResult } from "@archwayai/connections-sdk";
import { Item, toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";

export const REDDIT_API_BASE = "https://ads-api.reddit.com/api/v3";
export const REDDIT_USER_AGENT = "archway-connections/1.0 (+https://archwayai.com)";
export const REDDIT_ACTION_SOURCES = ["WEBSITE", "APP", "OTHER", "PHYSICAL_STORE"] as const;
export const REDDIT_STANDARD_EVENTS = [
  "PAGE_VISIT",
  "VIEW_CONTENT",
  "SEARCH",
  "ADD_TO_CART",
  "ADD_TO_WISHLIST",
  "PURCHASE",
  "LEAD",
  "SIGN_UP",
] as const;

const STANDARD_SET = new Set<string>(REDDIT_STANDARD_EVENTS);

export const RedditAdsConfig = z.object({
  /** Reddit Pixel ID (e.g. a2_... or t2_...). */
  pixelId: z.string().regex(/^[A-Za-z0-9_-]{3,64}$/),
  actionSource: z.enum(REDDIT_ACTION_SOURCES).default("WEBSITE"),
  /** From Reddit Events Manager > Event Testing. Sent as data.test_id only when testMode is enabled. */
  testId: z.string().min(1).max(128).optional(),
  eventMap: z.record(z.string(), z.string().nullable()).default({}),
  money: MoneyMappingSchema.optional(),
  /** ISO 3166-1 alpha-2 country code for completing national phone numbers when the event omits country. */
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
});
export type RedditAdsConfig = z.infer<typeof RedditAdsConfig>;

const DEFAULT_EVENT_MAP: Record<string, string> = {
  page_view: "PAGE_VISIT",
  product_view: "VIEW_CONTENT",
  content_view: "VIEW_CONTENT",
  search: "SEARCH",
  product_added: "ADD_TO_CART",
  purchase: "PURCHASE",
  purchase_observed: "PURCHASE",
  lead: "LEAD",
  sign_up: "SIGN_UP",
  refund: "CUSTOM:Refund",
};

export type RedditEventType =
  | { tracking_type: (typeof REDDIT_STANDARD_EVENTS)[number] }
  | { tracking_type: "CUSTOM"; custom_event_name: string };

export type RedditProduct = {
  id: string;
  name?: string;
  category?: string;
  quantity?: number;
  item_price?: number;
};

export type RedditMetadata = {
  conversion_id: string;
  order_id?: string;
  currency?: string;
  item_count?: number;
  value?: number;
  products?: RedditProduct[];
};

export type RedditUser = {
  email?: string;
  phone_number?: string;
  external_id?: string;
  ip_address?: string;
  user_agent?: string;
};

export type RedditConversionEvent = {
  click_id?: string;
  event_at: number;
  action_source: (typeof REDDIT_ACTION_SOURCES)[number];
  event_source_url?: string;
  referrer_url?: string;
  type: RedditEventType;
  metadata: RedditMetadata;
  user?: RedditUser;
};

const absoluteUrl = (u: string | null | undefined): string | undefined => (u && /^https?:\/\//i.test(u) ? u : undefined);

/**
 * Reddit email normalization (advanced-matching-for-developers, read 2026-12-19):
 * lowercase, remove first `+` and trailing alias in local part, strip all `.` from local part (all domains).
 */
export function normalizeRedditEmail(raw: string): string | undefined {
  const lowered = trimLower(raw);
  const at = lowered.indexOf("@");
  if (at <= 0 || at !== lowered.lastIndexOf("@") || at === lowered.length - 1) return undefined;
  let local = lowered.slice(0, at);
  const domain = lowered.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus >= 0) local = local.slice(0, plus);
  local = local.replaceAll(".", "");
  if (!local || !domain) return undefined;
  return `${local}@${domain}`;
}

/** Reddit phone normalization: E.164 with leading `+`. */
export const normalizeRedditPhone = (raw: string, region?: string): string | undefined => toE164(raw, { region });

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

function resolveEventType(eventName: string, eventMap: EventMap): { type: RedditEventType; label: string } | null | undefined {
  const mapped = Object.hasOwn(eventMap, eventName) ? eventMap[eventName] : Object.hasOwn(DEFAULT_EVENT_MAP, eventName) ? DEFAULT_EVENT_MAP[eventName] : undefined;
  if (mapped === null) return null;
  if (mapped === undefined) return undefined;
  const trimmed = mapped.trim();
  if (!trimmed) return null;
  if (STANDARD_SET.has(trimmed)) {
    return { type: { tracking_type: trimmed as (typeof REDDIT_STANDARD_EVENTS)[number] }, label: trimmed };
  }
  const custom = (trimmed.startsWith("CUSTOM:") ? trimmed.slice(7).trim() : trimmed).slice(0, 64);
  if (!custom) return null;
  return { type: { tracking_type: "CUSTOM", custom_event_name: custom }, label: `CUSTOM:${custom}` };
}

function resolveClickId(event: ArchwayEvent): string | undefined {
  const { click_ids, page_url } = event.context;
  if (click_ids.rdt_cid) return click_ids.rdt_cid;
  if (page_url && page_url.includes("?") && absoluteUrl(page_url)) {
    return new URL(page_url).searchParams.get("rdt_cid") ?? undefined;
  }
  return undefined;
}

function checkMatchSignals(event: ArchwayEvent, config: RedditAdsConfig): { matchInputs: string[]; hasUsableMatch: boolean } {
  const matchInputs: string[] = [];
  const hasClick = Boolean(resolveClickId(event));
  if (hasClick) matchInputs.push("click_id");

  const allowUserPii = event.consent.ad_user_data !== "denied";
  const region = regionOf(event.traits.country, config.defaultCountry);
  const hasEmail = allowUserPii && canHash(event.traits.email, normalizeRedditEmail);
  const hasPhone = allowUserPii && canHash(event.traits.phone, (v) => normalizeRedditPhone(v, region));
  const rawExternalId = event.identity.user_id ?? event.identity.instance_id;
  const hasExternalId = allowUserPii && Boolean(rawExternalId?.trim());
  const hasIp = Boolean(event.context.ip);
  const hasUa = Boolean(event.context.user_agent);

  if (hasEmail) matchInputs.push("email");
  if (hasPhone) matchInputs.push("phone_number");
  if (hasExternalId) matchInputs.push("external_id");
  if (hasIp) matchInputs.push("ip_address");
  if (hasUa) matchInputs.push("user_agent");

  const hasUsableMatch = hasClick || hasEmail || hasPhone || hasExternalId || hasIp;
  return { matchInputs, hasUsableMatch };
}

function buildUser(event: ArchwayEvent, config: RedditAdsConfig): { user?: RedditUser; matchInputs: string[]; hasUsableMatch: boolean } {
  const click = resolveClickId(event);
  const matchInputs: string[] = click ? ["click_id"] : [];
  const user: RedditUser = {};

  const allowUserPii = event.consent.ad_user_data !== "denied";
  if (allowUserPii) {
    const region = regionOf(event.traits.country, config.defaultCountry);
    const email = hashed(event.traits.email, normalizeRedditEmail);
    const phone = hashed(event.traits.phone, (v) => normalizeRedditPhone(v, region));
    const ext = hashed(event.identity.user_id ?? event.identity.instance_id, (v) => v.trim() || undefined);
    if (email) { user.email = email; matchInputs.push("email"); }
    if (phone) { user.phone_number = phone; matchInputs.push("phone_number"); }
    if (ext) { user.external_id = ext; matchInputs.push("external_id"); }
  }
  if (event.context.ip) { user.ip_address = event.context.ip; matchInputs.push("ip_address"); }
  if (event.context.user_agent) { user.user_agent = event.context.user_agent; matchInputs.push("user_agent"); }

  const hasUsableMatch = Boolean(click || user.email || user.phone_number || user.external_id || user.ip_address);
  return { user: Object.keys(user).length > 0 ? user : undefined, matchInputs, hasUsableMatch };
}

function buildMetadata(event: ArchwayEvent): RedditMetadata {
  const p = event.properties;
  const out: RedditMetadata = { conversion_id: event.event_id };
  if (typeof p.order_id === "string" && p.order_id.trim()) out.order_id = p.order_id.trim().slice(0, 100);
  const currency = typeof p.currency === "string" ? p.currency.toUpperCase() : undefined;
  const items = Item.array().safeParse(p.items);
  if (currency) out.currency = currency;
  if (items.success && items.data.length > 0) {
    out.item_count = items.data.reduce((sum, i) => sum + i.quantity, 0);
  }
  if (currency && typeof p.value_minor === "number" && p.value_minor >= 0) {
    out.value = toMajor(p.value_minor, currency);
  }
  if (items.success && items.data.length > 0) {
    out.products = items.data.map((i) => ({
      id: i.item_id,
      ...(i.name ? { name: i.name } : {}),
      ...(i.category ? { category: i.category } : {}),
      quantity: i.quantity,
      ...(currency && i.price_minor !== undefined && i.price_minor >= 0 ? { item_price: toMajor(i.price_minor, currency) } : {}),
    }));
  }
  return out;
}

const TEST_ID_MISSING = "test_id_missing";

type RedditErrorBody = { error?: { code?: number; message?: string; fields?: Array<{ field?: string; message?: string }> } };

function parseRedditError(status: number | undefined, text: string, base: DeliveryError, scrub: (s: string) => string): DeliveryError {
  let parsed: RedditErrorBody | undefined;
  try {
    parsed = JSON.parse(text) as RedditErrorBody;
  } catch {
    parsed = undefined;
  }
  const e = parsed?.error;
  if (!e?.message) return { ...base, message: scrub(base.message).slice(0, 300) };
  const fields = Array.isArray(e.fields) && e.fields.length > 0 ? ` (${e.fields.map((f) => f.field).filter(Boolean).join(", ")})` : "";
  return {
    ...base,
    status,
    code: typeof e.code === "number" ? String(e.code) : base.code,
    message: scrub(`Reddit CAPI ${status ?? ""}: ${e.message}${fields}`).slice(0, 300),
  };
}

export const redditAdsAdapter: DestinationAdapter<RedditAdsConfig> = {
  type: "reddit_ads",
  label: "Reddit Conversions API",
  category: "marketing",
  limits: { maxBatchSize: 1000, requestsPerSecond: 10 },
  credentialKeys: ["access_token"],
  configSchema: RedditAdsConfig,

  route(event, { config }): RouteCheckResult {
    const resolved = resolveEventType(event.event_name, config.eventMap);
    if (resolved === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
    if (resolved === undefined) return { kind: "skip", reason: `no Reddit event for ${event.event_name}` };
    const { matchInputs, hasUsableMatch } = checkMatchSignals(event, config);
    if (!hasUsableMatch) return { kind: "skip", reason: "no Reddit match key (click_id, email, phone_number, external_id, or ip_address)" };
    const money = selectDestinationMoney(event, config.money);
    if (money.kind === "skip") return money;
    return { kind: "item", matchInputs, vendorEventName: resolved.label };
  },

  map(event, { config }): MapResult {
    const resolved = resolveEventType(event.event_name, config.eventMap);
    if (resolved === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
    if (resolved === undefined) return { kind: "skip", reason: `no Reddit event for ${event.event_name}` };
    const { user, matchInputs, hasUsableMatch } = buildUser(event, config);
    if (!hasUsableMatch) return { kind: "skip", reason: "no Reddit match key (click_id, email, phone_number, external_id, or ip_address)" };
    const money = selectDestinationMoney(event, config.money);
    if (money.kind === "skip") return money;

    const click_id = resolveClickId(event);
    const event_source_url = config.actionSource === "WEBSITE" ? absoluteUrl(event.context.page_url) : undefined;
    const referrer_url = absoluteUrl(event.context.referrer);
    const item: RedditConversionEvent = {
      ...(click_id ? { click_id } : {}),
      event_at: Date.parse(event.occurred_at),
      action_source: config.actionSource,
      ...(event_source_url ? { event_source_url } : {}),
      ...(referrer_url ? { referrer_url } : {}),
      type: resolved.type,
      metadata: buildMetadata(money.event),
      ...(user ? { user } : {}),
    };
    return { kind: "item", item, matchInputs, vendorEventName: resolved.label };
  },

  async send(items, ctx) {
    const { config } = ctx;
    if (ctx.testMode && !config.testId) {
      return { http: [], outcomes: failAll(items.length, { message: "test mode needs testId", code: TEST_ID_MISSING }) };
    }
    const events = items.map((it) => it.item as RedditConversionEvent);
    const token = ctx.credentials.access_token ?? "";
    const scrub = makeScrubber([
      token,
      ...events.flatMap((e) => [e.click_id, e.user?.ip_address, e.user?.user_agent]),
    ]);
    const res = await request({
      fetch: ctx.fetch,
      method: "POST",
      url: `${REDDIT_API_BASE}/pixels/${encodeURIComponent(config.pixelId)}/conversion_events`,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "user-agent": REDDIT_USER_AGENT,
      },
      json: {
        data: {
          ...(ctx.testMode ? { test_id: config.testId } : {}),
          events,
        },
      },
      signal: ctx.signal,
      summary: {
        pixel_id: config.pixelId,
        events: events.length,
        event_names: items.map((i) => i.vendorEventName),
        event_ids: items.map((i) => i.eventId),
        test_mode: ctx.testMode,
      },
    });
    if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
    const ok = !res.error && res.status !== undefined && res.status >= 200 && res.status < 300;
    const outcomes = ok
      ? okAll(items.length)
      : failAll(items.length, res.error ? { ...res.error, message: scrub(res.error.message) } : parseRedditError(res.status, res.text, httpError(res), scrub));
    return { http: [res.record], outcomes };
  },

  classify(error) {
    if (error.code === TEST_ID_MISSING) return "drop";
    return classifyByStatus(error);
  },
};

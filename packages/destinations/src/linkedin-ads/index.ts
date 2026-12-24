// LinkedIn Conversions API destination. Contract cited 2026-12-23 from learn.microsoft.com (LinkedIn Marketing API docs):
//   Endpoint   POST https://api.linkedin.com/rest/conversionEvents with Authorization: Bearer <token>, LinkedIn-Version: YYYYMM,
//              X-Restli-Protocol-Version: 2.0.0. Batches use X-RestLi-Method: BATCH_CREATE and body { elements: [...] };
//              the answer is 200 { elements: [{ status: 201 }, { status: 4xx, error }] }, one per element in request order.
//              https://learn.microsoft.com/en-us/linkedin/marketing/integrations/ads-reporting/conversions-api
//   Element    { conversion: "urn:lla:llaPartnerConversion:{id}", conversionHappenedAt (epoch ms, within 90 days), conversionValue? { currencyCode, amount (string) },
//              eventId (dedup with the Insight Tag), user: { userIds: [{ idType, idValue }], userInfo? { firstName, lastName, companyName, title, countryCode } } }.
//   Matching   userIds: SHA256_EMAIL (trim + lowercase, SHA-256 hex) and LINKEDIN_FIRST_PARTY_ADS_TRACKING_UUID (the li_fat_id URL parameter, raw).
//              An element needs at least one userId, or userInfo with firstName and lastName.
//   Test mode  The API has no sandbox flag, so testMode is a local dry run with zero outbound requests.
//   li_fat_id  The event spec has no click id field for it, so it is read from the li_fat_id parameter of the page URL. It is read only under marketing scope.
import { z } from "zod";
import {
  classifyByStatus,
  failAll,
  httpError,
  isSha256Hex,
  makeScrubber,
  MoneyMappingSchema,
  okAll,
  request,
  selectDestinationMoney,
  sha256Hex,
  trimLower,
} from "@archwayai/connections-sdk";
import type { DestinationAdapter, ItemOutcome, MapResult, RouteCheckResult } from "@archwayai/connections-sdk";
import { effectiveScope, satisfies, toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";

export const LINKEDIN_CONVERSIONS_URL = "https://api.linkedin.com/rest/conversionEvents";
export const LINKEDIN_API_VERSION = "202611";
const CONVERSION_ID = z.string().regex(/^\d{1,20}$/);

export const LinkedInAdsConfig = z.object({
  /** Archway event name -> LinkedIn conversion rule id (the number in urn:lla:llaPartnerConversion:{id}). Unmapped events skip. */
  conversions: z.record(z.string(), CONVERSION_ID).default({}),
  /** null skips an event; a value overrides its conversion rule id. */
  eventMap: z.record(z.string(), CONVERSION_ID.nullable()).default({}),
  /** LinkedIn-Version header (YYYYMM). LinkedIn retires each version about a year after release. */
  apiVersion: z.string().regex(/^20\d{2}(0[1-9]|1[0-2])$/).default(LINKEDIN_API_VERSION),
  money: MoneyMappingSchema.optional(),
});
export type LinkedInAdsConfig = z.infer<typeof LinkedInAdsConfig>;

export type LinkedInUserId = { idType: "SHA256_EMAIL" | "LINKEDIN_FIRST_PARTY_ADS_TRACKING_UUID"; idValue: string };
export type LinkedInConversionEvent = {
  conversion: string;
  conversionHappenedAt: number;
  conversionValue?: { currencyCode: string; amount: string };
  eventId: string;
  user: { userIds: LinkedInUserId[]; userInfo?: { firstName?: string; lastName?: string; countryCode?: string } };
};

export function normalizeLinkedInEmail(raw: string): string | undefined {
  const v = trimLower(raw);
  return /^[^@\s]+@[^@\s]+$/.test(v) ? v : undefined;
}

function liFatId(url: string | null | undefined): string | undefined {
  if (!url || !/^https?:\/\//i.test(url) || !url.includes("?")) return undefined;
  try {
    const v = new URL(url).searchParams.get("li_fat_id");
    return v && /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

function resolveConversion(eventName: string, config: LinkedInAdsConfig): string | null | undefined {
  if (Object.hasOwn(config.eventMap, eventName)) return config.eventMap[eventName] ?? null;
  return Object.hasOwn(config.conversions, eventName) ? config.conversions[eventName] : undefined;
}

type Signals = { email?: string; liFatId?: string; firstName?: string; lastName?: string; countryCode?: string };
type Plan = { kind: "skip"; reason: string } | { kind: "ok"; conversionId: string; matchInputs: string[]; signals: Signals; event: ArchwayEvent };

function plan(event: ArchwayEvent, config: LinkedInAdsConfig): Plan {
  const scope = effectiveScope(event.consent);
  if (!satisfies(scope, "marketing")) return { kind: "skip", reason: `consent scope ${scope} does not allow marketing` };
  const conversionId = resolveConversion(event.event_name, config);
  if (conversionId === null) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
  if (conversionId === undefined) return { kind: "skip", reason: `no LinkedIn conversion rule configured for ${event.event_name}` };
  const rawEmail = event.traits.email?.trim();
  const t = event.traits;
  const s: Signals = {
    email: rawEmail ? (isSha256Hex(rawEmail) ? rawEmail.toLowerCase() : normalizeLinkedInEmail(rawEmail)) : undefined,
    liFatId: liFatId(event.context.page_url),
    firstName: t.first_name?.trim() || undefined,
    lastName: t.last_name?.trim() || undefined,
    countryCode: t.country && /^[A-Za-z]{2}$/.test(t.country.trim()) ? t.country.trim().toUpperCase() : undefined,
  };
  const hasName = Boolean(s.firstName && s.lastName);
  if (!s.email && !s.liFatId && !hasName) return { kind: "skip", reason: "no LinkedIn match key (email, li_fat_id, or first and last name)" };
  const matchInputs: string[] = [];
  if (s.email) matchInputs.push("sha256_email");
  if (s.liFatId) matchInputs.push("li_fat_id");
  if (hasName) matchInputs.push("user_info");
  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  return { kind: "ok", conversionId, matchInputs, signals: s, event: money.event };
}

const ELEMENT_FAILED = "linkedin_element_failed";

export const linkedinAdsAdapter: DestinationAdapter<LinkedInAdsConfig> = {
  type: "linkedin_ads",
  label: "LinkedIn Conversions API",
  category: "marketing",
  limits: { maxBatchSize: 1000, requestsPerSecond: 5 },
  credentialKeys: ["access_token"],
  configSchema: LinkedInAdsConfig,

  route(event, { config }): RouteCheckResult {
    const p = plan(event, config);
    return p.kind === "skip" ? p : { kind: "item", matchInputs: p.matchInputs, vendorEventName: `conversion:${p.conversionId}` };
  },

  map(event, { config }): MapResult {
    const p = plan(event, config);
    if (p.kind === "skip") return p;
    const s = p.signals;
    const userIds: LinkedInUserId[] = [];
    if (s.email) userIds.push({ idType: "SHA256_EMAIL", idValue: isSha256Hex(s.email) ? s.email : sha256Hex(s.email) });
    if (s.liFatId) userIds.push({ idType: "LINKEDIN_FIRST_PARTY_ADS_TRACKING_UUID", idValue: s.liFatId });
    const hasName = Boolean(s.firstName && s.lastName);
    const pr = p.event.properties;
    const currency = typeof pr.currency === "string" && /^[A-Za-z]{3}$/.test(pr.currency) ? pr.currency.toUpperCase() : undefined;
    const item: LinkedInConversionEvent = {
      conversion: `urn:lla:llaPartnerConversion:${p.conversionId}`,
      conversionHappenedAt: Date.parse(event.occurred_at),
      ...(currency && typeof pr.value_minor === "number" && pr.value_minor >= 0
        ? { conversionValue: { currencyCode: currency, amount: String(toMajor(pr.value_minor, currency)) } }
        : {}),
      eventId: event.event_id,
      user: {
        userIds,
        ...(hasName ? { userInfo: { firstName: s.firstName, lastName: s.lastName, ...(s.countryCode ? { countryCode: s.countryCode } : {}) } } : {}),
      },
    };
    return { kind: "item", item, matchInputs: p.matchInputs, vendorEventName: `conversion:${p.conversionId}` };
  },

  async send(items, ctx) {
    if (items.length === 0) return { http: [], outcomes: [] };
    if (ctx.testMode) return { http: [], outcomes: okAll(items.length), dryRun: true };
    const elements = items.map((i) => i.item as LinkedInConversionEvent);
    const token = ctx.credentials.access_token ?? "";
    const scrub = makeScrubber([
      token,
      ...elements.flatMap((e) => [...e.user.userIds.map((u) => u.idValue), e.user.userInfo?.firstName, e.user.userInfo?.lastName]),
    ]);
    const res = await request({
      fetch: ctx.fetch,
      method: "POST",
      url: LINKEDIN_CONVERSIONS_URL,
      headers: {
        authorization: `Bearer ${token}`,
        "linkedin-version": ctx.config.apiVersion,
        "x-restli-protocol-version": "2.0.0",
        "x-restli-method": "BATCH_CREATE",
      },
      json: { elements },
      signal: ctx.signal,
      summary: { elements: elements.length, conversions: elements.map((e) => e.conversion), event_ids: items.map((i) => i.eventId), api_version: ctx.config.apiVersion },
    });
    if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
    if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
    if (res.status === undefined || res.status < 200 || res.status >= 300) {
      let detail = "";
      try {
        const body = JSON.parse(res.text) as { message?: unknown; code?: unknown };
        if (typeof body.message === "string") detail = `: ${body.message}`;
      } catch {
        detail = "";
      }
      return { http: [res.record], outcomes: failAll(items.length, { ...httpError(res), message: scrub(`LinkedIn ${res.status}${detail}`).slice(0, 300) }) };
    }
    let perElement: { status?: unknown; error?: { message?: unknown } }[] = [];
    try {
      const body = JSON.parse(res.text) as { elements?: unknown };
      if (Array.isArray(body.elements)) perElement = body.elements as typeof perElement;
    } catch {
      perElement = [];
    }
    const outcomes: ItemOutcome[] = items.map((_, idx) => {
      const el = perElement[idx];
      const status = typeof el?.status === "number" ? el.status : undefined;
      if (status === undefined || (status >= 200 && status < 300)) return { ok: true };
      const why = typeof el?.error?.message === "string" ? el.error.message : `element status ${status}`;
      return { ok: false, error: { message: scrub(`LinkedIn element ${idx}: ${why}`).slice(0, 300), status, code: ELEMENT_FAILED } };
    });
    return { http: [res.record], outcomes };
  },

  classify(error) {
    return classifyByStatus(error);
  },
};

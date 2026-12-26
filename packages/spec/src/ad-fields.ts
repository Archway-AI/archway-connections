// Ad ids and the touch need `analytics` consent. This file holds the rule so the consent gate changes by a few lines.
// Below `analytics` (unknown, denied) it removes: the ad fields of `context.campaign` (utm_id, ad_id, adset_id, campaign_id, placement), `context.touch`, and the query parameters
// that carry an ad id from `page_url` and `referrer`. The other UTM fields and every property of the sender stay.
import type { ArchwayEvent } from "./event.ts";

/** Query parameters that carry an ad or campaign id (matched without case). They need `analytics`. */
export const AD_ID_QUERY_PARAMS: ReadonlySet<string> = new Set(["ad_id", "fbadid", "tw_adid", "adset_id", "campaign_id", "placement", "utm_id"]);

function paramName(part: string): string {
  const name = part.split("=", 1)[0]!;
  try {
    return decodeURIComponent(name.replaceAll("+", " ")).toLowerCase();
  } catch {
    return name.toLowerCase();
  }
}

/** Removes ad and campaign id query parameters (ad_id, fbadid, tw_adid, adset_id, campaign_id, placement, utm_id) and keeps every other byte as sent. */
export function withoutAdIdParams<T extends string | null | undefined>(url: T): T {
  if (!url) return url;
  const queryStart = url.indexOf("?");
  if (queryStart < 0) return url;
  const hashStart = url.indexOf("#", queryStart);
  const queryEnd = hashStart < 0 ? url.length : hashStart;
  const parts = url.slice(queryStart + 1, queryEnd).split("&");
  const kept = parts.filter((part) => !AD_ID_QUERY_PARAMS.has(paramName(part)));
  if (kept.length === parts.length) return url;
  const query = kept.length > 0 ? `?${kept.join("&")}` : "";
  return (url.slice(0, queryStart) + query + url.slice(queryEnd)) as T;
}

/** The event without the fields that need `analytics`. Call it below `analytics`. */
export function withoutAdFields(event: ArchwayEvent): ArchwayEvent {
  const context = { ...event.context, page_url: withoutAdIdParams(event.context.page_url), referrer: withoutAdIdParams(event.context.referrer) };
  delete context.touch;
  // A `campaign` that the sender sent empty stays empty. It goes only when the removal of the ad fields emptied it.
  if (context.campaign) {
    const { utm_id: _utmId, ad_id: _adId, adset_id: _adsetId, campaign_id: _campaignId, placement: _placement, ...utm } = context.campaign;
    if (Object.keys(utm).length > 0 || Object.keys(context.campaign).length === 0) context.campaign = utm;
    else delete context.campaign;
  }
  return { ...event, context };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const AD_KEYS = ["utm_id", "ad_id", "adset_id", "campaign_id", "placement"] as const;

/**
 * The Pixel's Shopify encoder sends the ad fields and the touch in `context.archway.ad` and `context.archway.touch`. Moves them to `context.campaign` and `context.touch`.
 * A top-level `context.touch` or non-empty `context.campaign` wins whole: the ad fields are never added to a campaign the sender set itself, and its archway.touch is ignored.
 * Values are copied as given; the event schema drops a bad one and never rejects the event.
 */
export function mergeArchwayAd(ctx: Obj, archway: Obj | undefined, hasOwnCampaign: boolean): void {
  if (!archway) return;
  const ad = obj(archway.ad);
  if (ad && !hasOwnCampaign && (ctx.campaign === undefined || obj(ctx.campaign))) {
    const picked = Object.fromEntries(AD_KEYS.flatMap((key) => (typeof ad[key] === "string" ? [[key, ad[key]]] : [])));
    if (Object.keys(picked).length > 0) ctx.campaign = { ...obj(ctx.campaign), ...picked };
  }
  // A touch belongs to its campaign. archway.touch is used only when the campaign also comes from `archway`, or when there is no campaign at all.
  const own = obj(ctx.touch);
  if (!hasOwnCampaign && archway.touch !== undefined && (ctx.touch === undefined || (own && Object.keys(own).length === 0))) ctx.touch = archway.touch;
}

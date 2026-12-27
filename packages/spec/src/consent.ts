// Consent. The scope is Archway's four-value `consent_scope` (marketing, analytics, unknown, denied; the default is unknown).
// Consent gate rules:
//   * marketing identifiers (ad click ids, _fbp, _fbc, ...) need `marketing`;
//   * the `_ga` client id (`click_ids.ga`) is an analytics identifier, so it needs only `analytics` (Google Consent Mode `analytics_storage`);
//   * identity linking (customer, email, phone, order) needs `marketing` or `analytics`;
//   * `unknown` and `denied` get none of these, `_ga` included.
// The router applies it to every event before any destination mapping. Each destination then needs its own category on top.
import { z } from "zod";

export const ConsentScope = z.enum(["marketing", "analytics", "denied", "unknown"]);
export type ConsentScope = z.infer<typeof ConsentScope>;
/** The vendor-neutral purposes of archway.event.v1 (Google Consent Mode v2 names). */
export const PurposeState = z.enum(["granted", "denied", "unknown"]);
export type PurposeState = z.infer<typeof PurposeState>;

export const ConsentBlock = z.object({
  scope: ConsentScope.default("unknown"),
  policy_revision: z.string().max(128).optional(),
  analytics_storage: PurposeState.optional(),
  ad_storage: PurposeState.optional(),
  ad_user_data: PurposeState.optional(),
  ad_personalization: PurposeState.optional(),
  /** Global Privacy Control, as the server saw it. A true value caps the scope at analytics. */
  gpc: z.boolean().optional(),
  region: z.string().max(16).optional(),
});
export type ConsentBlock = z.infer<typeof ConsentBlock>;

/** What a destination needs. `service` is for destinations with no ad or analytics use (Gorgias later); it needs only identity linking. */
export type ConsentCategory = "marketing" | "analytics" | "service";

const RANK: Record<ConsentScope, number> = { denied: 0, unknown: 1, analytics: 2, marketing: 3 };

/** The scope the purposes alone support, or undefined when no purpose is given. */
export function scopeFromPurposes(c: Pick<ConsentBlock, "analytics_storage" | "ad_storage" | "ad_user_data" | "ad_personalization">): ConsentScope | undefined {
  const states = [c.analytics_storage, c.ad_storage, c.ad_user_data, c.ad_personalization].filter((s): s is PurposeState => s !== undefined);
  if (states.length === 0) return undefined;
  // The scope also governs withdrawal of queued messages. A grant cannot override an explicit veto.
  if (c.analytics_storage === "denied") return "denied";
  if (c.ad_storage === "granted" && c.ad_user_data === "granted" && c.analytics_storage !== "unknown"
    && (c.ad_personalization === undefined || c.ad_personalization === "granted")) return "marketing";
  if (c.analytics_storage === "granted") return "analytics";
  return states.every((s) => s === "denied") ? "denied" : "unknown";
}

/** The scope the router acts on: the stated scope, lowered by the purposes (never raised) and capped at analytics by GPC. */
export function effectiveScope(c: ConsentBlock | undefined): ConsentScope {
  if (!c) return "unknown";
  let scope = c.scope;
  const fromPurposes = scopeFromPurposes(c);
  if (fromPurposes && RANK[fromPurposes] < RANK[scope]) scope = fromPurposes;
  if (c.gpc && RANK[scope] > RANK.analytics) scope = "analytics";
  return scope;
}

export const allowsMarketingIdentifiers = (scope: ConsentScope): boolean => scope === "marketing";
export const allowsIdentityLinking = (scope: ConsentScope): boolean => scope === "marketing" || scope === "analytics";
/** Analytics identifiers (the `_ga` client id) need analytics storage, which `marketing` implies. */
export const allowsAnalyticsIdentifiers = (scope: ConsentScope): boolean => scope === "marketing" || scope === "analytics";

/** Does this scope satisfy a destination's category? */
export function satisfies(scope: ConsentScope, category: ConsentCategory): boolean {
  if (category === "marketing") return allowsMarketingIdentifiers(scope);
  return allowsIdentityLinking(scope);
}

/** Names of every marketing identifier (ad click ids, browser ids set by ad platforms), excluding `ga`. They need `marketing`. */
export const MARKETING_IDENTIFIER_FIELDS = [
  "gclid", "gbraid", "wbraid", "fbclid", "fbp", "fbc", "ttclid", "msclkid",
  "gcl_aw", "ttp", "sclid", "sccid", "epik", "rdt_cid", "twclid", "kx", "aleid", "alart",
] as const;
export type MarketingIdentifierField = (typeof MARKETING_IDENTIFIER_FIELDS)[number];
/** Analytics identifiers in `click_ids`. `ga` is the `_ga` cookie value (the GA4 client id), not an ad click id. They need `analytics`. */
export const ANALYTICS_IDENTIFIER_FIELDS = ["ga"] as const;
export type AnalyticsIdentifierField = (typeof ANALYTICS_IDENTIFIER_FIELDS)[number];

// Query parameters that carry the same click ids inside a URL (matched without case; Snapchat sends ScCid). Google's cross-domain `_gl` encodes the gclid cookie.
export const CLICK_ID_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "gclid", "gbraid", "wbraid", "dclid", "gclsrc", "_gl", "fbclid", "ttclid", "msclkid", "li_fat_id", "sccid", "sclid", "epik", "rdt_cid", "twclid", "_kx", "kx", "aleid", "alart",
]);

function queryPartName(part: string): string {
  const name = part.split("=", 1)[0]!;
  try {
    return decodeURIComponent(name.replaceAll("+", " ")).toLowerCase();
  } catch {
    return name.toLowerCase();
  }
}

/** Removes click-id query parameters and keeps every other byte as sent. */
export function withoutClickIdParams<T extends string | null | undefined>(url: T): T {
  if (!url) return url;
  const queryStart = url.indexOf("?");
  if (queryStart < 0) return url;
  const hashStart = url.indexOf("#", queryStart);
  const queryEnd = hashStart < 0 ? url.length : hashStart;
  const parts = url.slice(queryStart + 1, queryEnd).split("&");
  const kept = parts.filter((part) => !CLICK_ID_QUERY_PARAMS.has(queryPartName(part)));
  if (kept.length === parts.length) return url;
  const query = kept.length > 0 ? `?${kept.join("&")}` : "";
  return (url.slice(0, queryStart) + query + url.slice(queryEnd)) as T;
}

/** Property keys that link an event to a customer, email, phone, alias or order. */
export const IDENTITY_LINK_PROPERTY_KEYS = ["order_id", "orderId", "transaction_id", "conversion_key", "customer_id", "checkout_id", "previous_id", "email", "phone", "household_id"] as const;

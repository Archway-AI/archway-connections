// Google Ads: offline click conversions with enhanced-conversions-for-leads user identifiers, over the Google Ads API REST
// ConversionUploadService.UploadClickConversions (v26). Facts below were read on 2026-12-06 from developers.google.com.
//
// READ FIRST. Since 15 June 2026 Google no longer accepts NEW adopters of offline conversion import on this method. A Google Cloud project that
// did not import offline conversions between December 2025 and May 2026 gets CUSTOMER_NOT_ALLOWLISTED_FOR_THIS_FEATURE, and Google names the
// Data Manager API (events:ingest) as the primary API. This adapter is for projects already on the allowlist; the error parks the destination.
// Every other project uses the Data Manager adapter (../google-ads-data-manager/index.ts).
//   https://developers.google.com/ads/blog/posts/2026/05/changes-to-offline-click-conversion
//   https://developers.google.com/google-ads/api/docs/conversions/upload-offline ("New implementations" -> Data Manager API)
// Developer tokens were sunset on 9 September 2026: the header is optional, ignored, and will be rejected by a future major version. Access
// follows the Google Cloud project that owns the OAuth client. So this adapter sends no developer-token header and asks for no developer token.
//   https://developers.google.com/google-ads/api/docs/api-policy/developer-token
//
// Mapping (one ClickConversion per Archway event; only events named in config.conversionActions are sent):
//   conversionActions[event_name]          -> conversionAction "customers/{customerId}/conversionActions/{id}" (a full resource name is kept)
//   occurred_at                            -> conversionDateTime "yyyy-mm-dd HH:mm:ss+00:00". Any offset is valid; it need not match the account
//                                             time zone (Google recommends the account zone only so UI counts line up). It must be after the click.
//   properties.value_minor + currency      -> conversionValue (major units, toMajor) + currencyCode (config.defaultCurrency when the event has none)
//   properties.order_id, else event_id     -> orderId. "An order id can only be used for one conversion per conversion action": the dedup key.
//                                             purchase and purchase_observed for one order on one action dedupe. Dedup against a browser
//                                             Google tag is UNVERIFIED: these must be UPLOAD_CLICKS actions, and no page read shows a tag writing to one.
//   context.click_ids                      -> exactly one of gclid, wbraid, gbraid, in Google's priority (gclid, then wbraid, then gbraid).
//                                             gbraid and wbraid together are an error (GBRAID_WBRAID_BOTH_SET).
//   traits.email                           -> userIdentifiers[].hashedEmail (trim, lower-case, gmail.com/googlemail.com: drop dots and +suffix, SHA-256 hex)
//   traits.phone (with a country code)     -> userIdentifiers[].hashedPhoneNumber (E.164, SHA-256 hex). A national number is not hashed: no country is known.
//   consent.ad_user_data granted|denied    -> consent.adUserData GRANTED|DENIED (omitted when the event does not state it).
// Not sent: address_info (not supported by this method), ad_personalization (not supported by this service), custom_variables (Google then
// ignores the user data), session attributes and user_ip_address (allowlist only), cart_data.
// When only gbraid or wbraid is present (no gclid) Google ignores user_identifiers, so none are sent.
import { z } from "zod";
import { classifyByStatus, isSha256Hex, makeScrubber, MoneyMappingSchema, regionOf, request, retryAfterMs, selectDestinationMoney, sha256Hex, toE164 } from "@archwayai/connections-sdk";
import { accessToken, invalidateAccessToken, parseJson } from "../google/oauth.ts";
import type { DeliveryError, DestinationAdapter, ErrorClass, HttpRecord, ItemOutcome, MappedItem, RouteCheckResult, SendResult } from "@archwayai/connections-sdk";
import { toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";

/** Current stable major version: v26 (released 14 Oct 2026, sunset November 2027). https://developers.google.com/google-ads/api/docs/sunset-dates */
export const DEFAULT_API_VERSION = "v26";

const digits = z.string().regex(/^\d+$/, "digits only, no dashes");
const conversionActionRef = z.string().regex(/^(\d+|customers\/\d+\/conversionActions\/\d+)$/, "a conversion action id or customers/{id}/conversionActions/{id}");

export const GoogleAdsConfig = z.object({
  /** The Google Ads conversion customer (customer.conversion_tracking_setting.google_ads_conversion_customer), no dashes. */
  customerId: digits,
  /** The manager account the OAuth user signs in through, sent as login-customer-id. */
  loginCustomerId: digits.optional(),
  apiVersion: z.string().regex(/^v\d+$/).default(DEFAULT_API_VERSION),
  /** Archway event name -> conversion action (type UPLOAD_CLICKS, ENABLED). Events with no entry are skipped. */
  conversionActions: z.record(z.string(), conversionActionRef),
  defaultCurrency: z.string().regex(/^[A-Z]{3}$/).optional(),
  /** The shop's country (ISO 3166-1 alpha-2). Completes a phone number written without a country code when the event names no country. */
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
  /** The shared mapping override. Google Ads has conversion actions, not event names, so only a null value (skip the event) has an effect. */
  eventMap: z.record(z.string(), z.string().nullable()).optional(),
  money: MoneyMappingSchema.optional(),
});
export type GoogleAdsConfig = z.infer<typeof GoogleAdsConfig>;

type UserIdentifier = { userIdentifierSource: "FIRST_PARTY"; hashedEmail: string } | { userIdentifierSource: "FIRST_PARTY"; hashedPhoneNumber: string };

/** The REST JSON of one ClickConversion, as sent. https://developers.google.com/google-ads/api/reference/rpc/v26/ClickConversion */
export type ClickConversion = {
  conversionAction: string;
  conversionDateTime: string;
  orderId: string;
  conversionValue?: number;
  currencyCode?: string;
  gclid?: string;
  wbraid?: string;
  gbraid?: string;
  userIdentifiers?: UserIdentifier[];
  consent?: { adUserData: "GRANTED" | "DENIED" };
};

/** Email rule: https://developers.google.com/google-ads/api/docs/conversions/upload-offline#prepare-data (an already hashed value passes through). */
export function normalizeEmail(raw: string): string | undefined {
  const email = raw.trim().toLowerCase();
  if (isSha256Hex(email)) return email;
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return undefined;
  let user = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (domain === "gmail.com" || domain === "googlemail.com") user = user.replaceAll(".", "").replace(/\+.*$/, "");
  return user ? `${user}@${domain}` : undefined;
}

/** E.164 with the + prefix (Google Ads "Normalize and hash"; the Data Manager API page says the same). A national number is completed with `region` (the event's country, else the shop's); with none it is not used. */
export function normalizePhone(raw: string, region?: string): string | undefined {
  const trimmed = raw.trim();
  if (isSha256Hex(trimmed)) return trimmed.toLowerCase();
  return toE164(trimmed, { region });
}

const hashed = (normalized: string): string => (isSha256Hex(normalized) ? normalized.toLowerCase() : sha256Hex(normalized));

/** "2026-12-06T10:00:00.123+01:00" -> "2026-12-06 09:00:00+00:00". */
export function conversionDateTime(occurredAt: string): string {
  return `${new Date(occurredAt).toISOString().slice(0, 19).replace("T", " ")}+00:00`;
}

const resourceName = (customerId: string, ref: string): string => (ref.startsWith("customers/") ? ref : `customers/${customerId}/conversionActions/${ref}`);

function routeEvent(event: ArchwayEvent, config: GoogleAdsConfig): RouteCheckResult {
  if (config.eventMap && Object.hasOwn(config.eventMap, event.event_name) && config.eventMap[event.event_name] === null) {
    return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
  }
  const action = Object.hasOwn(config.conversionActions, event.event_name) ? config.conversionActions[event.event_name] : undefined;
  if (!action) return { kind: "skip", reason: `no conversion action configured for ${event.event_name}` };

  const { gclid, wbraid, gbraid } = event.context.click_ids;
  const matchInputs: string[] = gclid ? ["gclid"] : wbraid ? ["wbraid"] : gbraid ? ["gbraid"] : [];
  if (gclid || (!wbraid && !gbraid)) {
    if (event.traits.email && normalizeEmail(event.traits.email)) matchInputs.push("hashed_email");
    if (event.traits.phone && normalizePhone(event.traits.phone, regionOf(event.traits.country, config.defaultCountry))) matchInputs.push("hashed_phone_number");
  }
  if (matchInputs.length === 0) return { kind: "skip", reason: "no click id or identifier" };

  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  return { kind: "item", matchInputs, vendorEventName: resourceName(config.customerId, action) };
}

function mapEvent(event: ArchwayEvent, config: GoogleAdsConfig): ReturnType<DestinationAdapter<GoogleAdsConfig>["map"]> {
  if (config.eventMap && Object.hasOwn(config.eventMap, event.event_name) && config.eventMap[event.event_name] === null) {
    return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
  }
  const action = Object.hasOwn(config.conversionActions, event.event_name) ? config.conversionActions[event.event_name] : undefined;
  if (!action) return { kind: "skip", reason: `no conversion action configured for ${event.event_name}` };

  const { gclid, wbraid, gbraid } = event.context.click_ids;
  const click: Pick<ClickConversion, "gclid" | "wbraid" | "gbraid"> = gclid ? { gclid } : wbraid ? { wbraid } : gbraid ? { gbraid } : {};
  const userIdentifiers: UserIdentifier[] = [];
  const matchInputs: string[] = Object.keys(click);
  if (gclid || (!wbraid && !gbraid)) {
    const email = event.traits.email ? normalizeEmail(event.traits.email) : undefined;
    const phone = event.traits.phone ? normalizePhone(event.traits.phone, regionOf(event.traits.country, config.defaultCountry)) : undefined;
    if (email) {
      userIdentifiers.push({ userIdentifierSource: "FIRST_PARTY", hashedEmail: hashed(email) });
      matchInputs.push("hashed_email");
    }
    if (phone) {
      userIdentifiers.push({ userIdentifierSource: "FIRST_PARTY", hashedPhoneNumber: hashed(phone) });
      matchInputs.push("hashed_phone_number");
    }
  }
  if (matchInputs.length === 0) return { kind: "skip", reason: "no click id or identifier" };

  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  const { properties } = money.event;
  const conversion: ClickConversion = {
    conversionAction: resourceName(config.customerId, action),
    conversionDateTime: conversionDateTime(event.occurred_at),
    orderId: typeof properties.order_id === "string" ? properties.order_id : event.event_id,
    ...click,
  };
  const currency = typeof properties.currency === "string" ? properties.currency : config.defaultCurrency;
  if (typeof properties.value_minor === "number" && currency) {
    conversion.conversionValue = toMajor(properties.value_minor, currency);
    conversion.currencyCode = currency;
  }
  if (userIdentifiers.length) conversion.userIdentifiers = userIdentifiers;
  const adUserData = event.consent.ad_user_data;
  if (adUserData === "granted" || adUserData === "denied") conversion.consent = { adUserData: adUserData === "granted" ? "GRANTED" : "DENIED" };
  return { kind: "item", item: conversion, matchInputs, vendorEventName: conversion.conversionAction };
}

// ---- Errors -----------------------------------------------------------------------------------------------------------------------------
// What each class does for Google Ads (enum values from the v26 reference, read 2026-12-06):
//   success: the conversion is already recorded, so a resend is a no-op. ORDER_ID_ALREADY_IN_USE ("an order ID that was previously recorded"),
//            CLICK_CONVERSION_ALREADY_EXISTS (same click and conversion_date_time), CLICK_NOT_FOUND (a warning Google counts as successful).
//            https://developers.google.com/google-ads/api/reference/rpc/v26/ConversionUploadErrorEnum.ConversionUploadError
//   reauth:  the OAuth grant or the Cloud project cannot act for this account; nothing will succeed until a person fixes the connection.
//            Token endpoint invalid_grant ("Token has been expired or revoked") and invalid_client; AuthenticationError and AuthorizationError
//            values; CUSTOMER_NOT_ALLOWLISTED_FOR_THIS_FEATURE (project not on the offline-conversion allowlist).
//            https://developers.google.com/google-ads/api/docs/common-errors
//   retry:   QuotaError RESOURCE_EXHAUSTED (HTTP 429), InternalError INTERNAL_ERROR / TRANSIENT_ERROR / DEADLINE_EXCEEDED, CUSTOMER_NOT_FOUND
//            ("wait five minutes, then retry"), TOO_RECENT_EVENT and TOO_RECENT_CONVERSION_ACTION ("retry after 6 hours"; retryAfterMs is set),
//            and DUPLICATE_ORDER_ID / DUPLICATE_CLICK_CONVERSION_IN_REQUEST, which mean two conversions in ONE request clashed and neither was
//            processed: sent again alone, one lands and the other then reads ORDER_ID_ALREADY_IN_USE (success).
//            https://developers.google.com/google-ads/api/docs/best-practices/understand-api-errors
//   drop:    every other per-conversion error is a data problem a resend cannot fix: EXPIRED_EVENT, UNPARSEABLE_GCLID/GBRAID/WBRAID,
//            CONVERSION_PRECEDES_EVENT, NO_CONVERSION_ACTION_FOUND, INVALID_CONVERSION_ACTION_TYPE, INVALID_USER_IDENTIFIER, ... and any other 4xx.
const SUCCESS_CODES = new Set(["ORDER_ID_ALREADY_IN_USE", "CLICK_CONVERSION_ALREADY_EXISTS", "CLICK_NOT_FOUND"]);
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const CODE_CLASS: Record<string, ErrorClass> = {
  invalid_grant: "reauth", invalid_client: "reauth", unauthorized_client: "reauth",
  OAUTH_TOKEN_INVALID: "reauth", GOOGLE_ACCOUNT_COOKIE_INVALID: "reauth", NOT_ADS_USER: "reauth",
  USER_PERMISSION_DENIED: "reauth", CUSTOMER_NOT_ENABLED: "reauth", CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION: "reauth",
  DEVELOPER_TOKEN_NOT_APPROVED: "reauth", DEVELOPER_TOKEN_PROHIBITED: "reauth", PROJECT_DISABLED: "reauth", MISSING_TOS: "reauth", SERVICE_ACCESS_DENIED: "reauth",
  ACTION_NOT_PERMITTED: "reauth", AUTHORIZATION_ERROR: "reauth", INVALID_LOGIN_CUSTOMER_ID_SERVING_CUSTOMER_ID_COMBINATION: "reauth",
  CUSTOMER_NOT_ALLOWLISTED_FOR_THIS_FEATURE: "reauth",
  RESOURCE_EXHAUSTED: "retry", INTERNAL_ERROR: "retry", TRANSIENT_ERROR: "retry", DEADLINE_EXCEEDED: "retry",
  CUSTOMER_NOT_FOUND: "retry", TOO_RECENT_EVENT: "retry", TOO_RECENT_CONVERSION_ACTION: "retry",
  DUPLICATE_ORDER_ID: "retry", DUPLICATE_CLICK_CONVERSION_IN_REQUEST: "retry",
};

export function classify(error: DeliveryError): ErrorClass {
  return (error.code && CODE_CLASS[error.code]) || classifyByStatus(error);
}

type GoogleAdsError = { errorCode?: Record<string, string>; message?: string; location?: { fieldPathElements?: { fieldName?: string; index?: number }[] } };
type Failure = { index?: number; code: string; message: string };

/** GoogleAdsFailure errors out of a google.rpc.Status (bare, or wrapped in `error` as REST returns a failed call). `trigger` is never read: it can echo input. */
function failures(status: unknown): Failure[] {
  const s = (status && typeof status === "object" && "error" in status ? (status as { error: unknown }).error : status) as { details?: { errors?: GoogleAdsError[] }[]; status?: string; message?: string } | undefined;
  const errors = (s?.details ?? []).flatMap((d) => d.errors ?? []);
  if (errors.length === 0 && s) return [{ code: s.status ?? "UNKNOWN", message: s.message ?? "" }];
  return errors.map((e) => {
    const first = e.location?.fieldPathElements?.[0];
    return { index: first?.fieldName === "conversions" ? first.index : undefined, code: Object.values(e.errorCode ?? {})[0] ?? "UNKNOWN", message: e.message ?? "" };
  });
}

function itemError(f: Failure, status: number | undefined, scrub: (s: string) => string, headers?: Headers): DeliveryError {
  const retry = f.code === "TOO_RECENT_EVENT" || f.code === "TOO_RECENT_CONVERSION_ACTION" ? SIX_HOURS_MS : retryAfterMs(headers);
  return { message: scrub(`${f.code}: ${f.message}`).slice(0, 300), status, code: f.code, ...(retry === undefined ? {} : { retryAfterMs: retry }) };
}

// ---- Send -------------------------------------------------------------------------------------------------------------------------------
async function send(items: MappedItem[], ctx: Parameters<DestinationAdapter<GoogleAdsConfig>["send"]>[1]): Promise<SendResult> {
  const fail = (http: HttpRecord[], error: DeliveryError): SendResult => ({ http, outcomes: items.map(() => ({ ok: false as const, error })) });
  const auth = await accessToken(ctx);
  if (!auth.token) return fail([auth.record], auth.error!);

  // Two events for one (conversion action, order id) in one request would fail together as DUPLICATE_ORDER_ID, so they travel as one conversion.
  const conversions: ClickConversion[] = [];
  const slot = new Map<string, number>();
  const itemSlot = items.map((it) => {
    const c = it.item as ClickConversion;
    const key = `${c.conversionAction}|${c.orderId}`;
    if (!slot.has(key)) slot.set(key, conversions.push(c) - 1);
    return slot.get(key)!;
  });

  const { config } = ctx;
  const postConversions = (token: string) => request({
    fetch: ctx.fetch, method: "POST", signal: ctx.signal,
    url: `https://googleads.googleapis.com/${config.apiVersion}/customers/${config.customerId}:uploadClickConversions`,
    headers: { authorization: `Bearer ${token}`, ...(config.loginCustomerId ? { "login-customer-id": config.loginCustomerId } : {}) },
    json: { conversions, partialFailure: true, ...(ctx.testMode ? { validateOnly: true } : {}) },
    summary: {
      customerId: config.customerId,
      conversions: conversions.length,
      items: items.length,
      eventIds: items.length <= 20 ? items.map((i) => i.eventId) : items.slice(0, 20).map((i) => i.eventId),
      conversionActions: [...new Set(conversions.map((c) => c.conversionAction))],
      validateOnly: ctx.testMode,
    },
  });

  let r = await postConversions(auth.token);
  const http: HttpRecord[] = [auth.record, r.record];
  const tokensUsed: string[] = [auth.token];
  if (auth.cached && r.status === 401) {
    // Discard any un-scrubbed upstream 401 body before retrying with a fresh OAuth token.
    r.record.responseExcerpt = "";
    invalidateAccessToken(ctx, auth.token);
    const refreshed = await accessToken({ ...ctx, forceRefresh: true, staleToken: auth.token });
    http.push(refreshed.record);
    if (!refreshed.token) return fail(http, refreshed.error!);
    tokensUsed.push(refreshed.token);
    r = await postConversions(refreshed.token);
    http.push(r.record);
  }
  if (r.error) return fail(http, r.error);

  const scrub = makeScrubber([...tokensUsed, ...Object.values(ctx.credentials), ...conversions.flatMap((c) => [c.gclid, c.wbraid, c.gbraid, c.orderId, ...(c.userIdentifiers ?? []).map((u) => ("hashedEmail" in u ? u.hashedEmail : u.hashedPhoneNumber))])]);
  const body = parseJson(r.text);
  const ok2xx = r.status !== undefined && r.status >= 200 && r.status < 300;
  const found = ok2xx ? (body?.partialFailureError ? failures(body.partialFailureError) : []) : failures(body ?? { status: `HTTP_${r.status}`, message: "" });
  // The vendor's body echoes click ids and hashes: the log keeps a derived summary instead.
  r.record.responseExcerpt = JSON.stringify({ jobId: body?.jobId, failures: found.map((f) => ({ index: f.index, code: f.code })) }).slice(0, 500);

  if (!ok2xx) return fail(http, itemError(found[0] ?? { code: `HTTP_${r.status}`, message: "" }, r.status, scrub, r.headers));
  // A conversion fails on its first error that is not an "already recorded" code; an error with no conversions[i] path applies to all.
  const outcomes: ItemOutcome[] = itemSlot.map((s) => {
    const f = found.find((x) => (x.index === undefined || x.index === s) && !SUCCESS_CODES.has(x.code));
    return f ? { ok: false, error: itemError(f, r.status, scrub, r.headers) } : { ok: true };
  });
  return { http, outcomes };
}

export const googleAdsAdapter: DestinationAdapter<GoogleAdsConfig> = {
  type: "google_ads",
  label: "Google Ads (ClickConversion API, already-allowlisted projects only)",
  category: "marketing",
  // 2,000 click conversions per request (TOO_MANY_CONVERSIONS_IN_REQUEST): https://developers.google.com/google-ads/api/docs/best-practices/quotas
  // UNVERIFIED: Google publishes no fixed requests-per-second for this method; it throttles with RESOURCE_EXHAUSTED. 5/s is a conservative guess.
  limits: { maxBatchSize: 2000, requestsPerSecond: 5 },
  credentialKeys: ["client_id", "client_secret", "refresh_token"],
  configSchema: GoogleAdsConfig,
  route: (event, ctx) => routeEvent(event, ctx.config),
  map: (event, ctx) => mapEvent(event, ctx.config),
  send,
  classify,
};

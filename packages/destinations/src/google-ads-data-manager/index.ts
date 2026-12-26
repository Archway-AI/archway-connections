// Google Ads through the Data Manager API: offline (click) conversions and enhanced conversions for leads, over REST events:ingest.
// Facts below were read on 2026-12-06 from developers.google.com/data-manager (page dates in brackets). Items marked UNVERIFIED are not in the docs.
//   [ingest]  https://developers.google.com/data-manager/api/reference/rest/v1/events/ingest  (updated 2026-11-03): endpoint, body, Event, AdIdentifiers, scope
//   [offline] https://developers.google.com/data-manager/api/devguides/events/google-ads/offline/send-events: destination, required fields, dedup, sample body
//   [format]  https://developers.google.com/data-manager/api/devguides/concepts/formatting: identifier normalisation, SHA-256, HEX
//   [errors]  https://developers.google.com/data-manager/api/devguides/concepts/understand-errors: error envelope, retry rules
//   [reasons] https://developers.google.com/data-manager/api/reference/rest/v1/ErrorReason
//   [limits]  https://developers.google.com/data-manager/api/devguides/limits: quotas
//   [blog]    https://developers.google.com/ads/blog/posts/2026/05/changes-to-offline-click-conversion: uploadClickConversions closed to new adopters 15 Jun 2026
//
// Transport [ingest]: POST https://datamanager.googleapis.com/v1/events:ingest, OAuth scope https://www.googleapis.com/auth/datamanager, JSON body
// {destinations[], events[] (at most 2,000), consent?, validateOnly?, encoding?}. The refresh token must have been granted that scope: a token that
// only holds the Google Ads `adwords` scope is refused. The API must be enabled in the Google Cloud project. No developer token is sent: none of the
// pages above lists one (UNVERIFIED that none is ever needed). The refresh-token grant is the same as for the Google Ads API (../google/oauth.ts).
//
// Destination [offline]: operatingAccount {accountType GOOGLE_ADS, accountId = the 10-digit customer id, no dashes}; loginAccount = the account the
// credentials' Google user belongs to (the manager account when one is used; sent only when config.loginCustomerId is set); productDestinationId =
// the id of the conversion action (type UPLOAD_CLICKS). Destinations are request-level, so one request carries one conversion action: groupKey.
//
// Event mapping (one Event per Archway event; only events named in config.conversionActions are sent):
//   occurred_at                          -> eventTimestamp (RFC 3339, Z-normalised) [ingest]. Required.
//   eventSource                          -> "WEB" by default, config.eventSource otherwise. Required for offline conversions [offline].
//   properties.order_id (else event_id)  -> transactionId. Within one conversion action Google keeps the first event received for a transactionId and
//                                           treats later ones as conversion adjustments [offline]: a resend is not an error and does not double count.
//   properties.value_minor + currency    -> conversionValue (major units, toMajor) + currency (config.defaultCurrency when the event has none)
//   context.click_ids                    -> adIdentifiers: one of gclid, wbraid, gbraid, in the priority gclid, wbraid, gbraid. UNVERIFIED: whether Data
//                                           Manager rejects two of them (the Google Ads API rejects gbraid with wbraid). The docs do not say, so one is sent.
//   traits.email, traits.phone           -> userData.userIdentifiers[].emailAddress / phoneNumber: normalised per [format], SHA-256, lower-case hex
//                                           (request encoding "HEX"). A phone needs a country code (E.164); a national number is not used.
//   traits first/last name + country + postal_code -> one userIdentifiers[].address {givenName, familyName hashed; regionCode, postalCode as is}.
//                                           The online send-events guide (devguides/events/google-ads/online/send-events) says an address needs all four; the offline
//                                           guide shows the same sample. UNVERIFIED for offline: it is sent only when all four are present, as a safe default.
//   consent.ad_user_data / ad_personalization -> event.consent.adUserData / adPersonalization (CONSENT_GRANTED | CONSENT_DENIED), when the event states it.
//                                           Archway choice: when ad_user_data is denied no user data is sent at all (the click id and the denial are).
// Identifier rule [offline]: an event needs at least one of an ad identifier or userData. UNVERIFIED: that userData alone (no click id) is accepted for
// an UPLOAD_CLICKS action (enhanced conversions for leads); the API names NO_IDENTIFIERS_PROVIDED for an event with neither.
// UNVERIFIED: whether Google ignores userData when only a gbraid or wbraid is present (the Google Ads API does). userData is sent in that case.
// Not sent: cartData (needs Merchant Center ids), customVariables, sessionAttributes, userProperties, eventDeviceInfo, adIdentifiers other than the three above.
//
// "Delivered" means "accepted". A 2xx answer carries {requestId, fieldWarnings?} and nothing about the conversion itself: click-level problems (click not
// found, expired click, conversion before click) appear only in request-status diagnostics, per requestId, after processing [errors]. This adapter does not poll them.
// validateOnly: true validates and ingests nothing; only errors are returned [ingest]. Test mode sets it. Any 2xx counts as valid, because the docs do not
// show the validate-only body.
//
// Quotas [limits]: 300 requests per minute and 100,000 per day per Cloud project for ingestion, 2,000 events per request, up to 10 concurrent requests.
// Over a quota the API answers RESOURCE_EXHAUSTED (HTTP 429) with ErrorInfo.reason RATE_LIMIT_EXCEEDED and metadata.quota_limit naming the limit.
//
// Errors [errors]: a rejected request answers {error: {code, message, status, details[]}} with details of type google.rpc.ErrorInfo (reason, domain,
// metadata), google.rpc.RequestInfo (requestId) and google.rpc.BadRequest (fieldViolations[{field, description, reason}]). A field path such as
// events.events[1].user_data.user_identifiers names the failing event by index. The request fails as a whole, so events with no violation were not ingested:
// they come back as retry, and the event named by a violation comes back as the violation says.
import { z } from "zod";
import { toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { classifyByStatus, isSha256Hex, makeScrubber, MoneyMappingSchema, regionOf, request, retryAfterMs, selectDestinationMoney, sha256Hex, trimLower } from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, ErrorClass, HttpRecord, ItemOutcome, MappedItem, MapResult, RouteCheckResult, SendResult } from "@archwayai/connections-sdk";
import { accessToken, invalidateAccessToken, parseJson } from "../google/oauth.ts";
import { normalizeEmail, normalizePhone } from "../google-ads/index.ts";

export const INGEST_URL = "https://datamanager.googleapis.com/v1/events:ingest";

const digits = z.string().regex(/^\d+$/, "digits only, no dashes");
const conversionActionRef = z.string().regex(/^(\d+|customers\/\d+\/conversionActions\/\d+)$/, "a conversion action id or customers/{id}/conversionActions/{id}");

export const GoogleAdsDataManagerConfig = z.object({
  /** The Google Ads customer that owns the conversion action (the operating account), no dashes. */
  customerId: digits,
  /** The manager account the OAuth user signs in through (the login account). */
  loginCustomerId: digits.optional(),
  /** Archway event name -> conversion action (type UPLOAD_CLICKS). Events with no entry are skipped. */
  conversionActions: z.record(z.string(), conversionActionRef),
  /** Where the conversion happened. Required by the API for offline conversions. */
  eventSource: z.enum(["WEB", "APP", "IN_STORE", "PHONE", "MESSAGE", "OTHER"]).default("WEB"),
  defaultCurrency: z.string().regex(/^[A-Z]{3}$/).optional(),
  /** The shop's country (ISO 3166-1 alpha-2). Completes a phone number written without a country code when the event names no country. */
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
  /** The shared mapping override. Only a null value (skip the event) has an effect: the destination is a conversion action, not an event name. */
  eventMap: z.record(z.string(), z.string().nullable()).optional(),
  money: MoneyMappingSchema.optional(),
});
export type GoogleAdsDataManagerConfig = z.infer<typeof GoogleAdsDataManagerConfig>;

type ProductAccount = { accountType: "GOOGLE_ADS"; accountId: string };
export type DataManagerDestination = { operatingAccount: ProductAccount; loginAccount?: ProductAccount; productDestinationId: string };
type ConsentStatus = "CONSENT_GRANTED" | "CONSENT_DENIED";
type UserIdentifier = { emailAddress: string } | { phoneNumber: string } | { address: { givenName: string; familyName: string; regionCode: string; postalCode: string } };

/** The REST JSON of one Event, as sent [ingest]. */
export type DataManagerEvent = {
  eventTimestamp: string;
  eventSource: string;
  transactionId: string;
  conversionValue?: number;
  currency?: string;
  adIdentifiers?: { gclid: string } | { wbraid: string } | { gbraid: string };
  userData?: { userIdentifiers: UserIdentifier[] };
  consent?: { adUserData?: ConsentStatus; adPersonalization?: ConsentStatus };
};
export type DataManagerItem = { destination: DataManagerDestination; event: DataManagerEvent };

/** [format]: trim leading, trailing and intermediate whitespace, then the same email rule as the Google Ads API (lower-case, gmail dots and +suffix). */
export const normalizeDataManagerEmail = (raw: string): string | undefined => normalizeEmail(raw.replace(/\s+/g, ""));
const hashed = (normalized: string): string => (isSha256Hex(normalized) ? normalized.toLowerCase() : sha256Hex(normalized));

/** The conversion action's numeric id, from an id or a customers/{id}/conversionActions/{id} resource name. */
const actionId = (ref: string): string => ref.slice(ref.lastIndexOf("/") + 1);

function address(event: ArchwayEvent): { address: { givenName: string; familyName: string; regionCode: string; postalCode: string } } | undefined {
  const t = event.traits;
  const given = t.first_name ? trimLower(t.first_name) : "";
  const family = t.last_name ? trimLower(t.last_name) : "";
  const region = t.country?.trim().toUpperCase() ?? "";
  const postal = t.postal_code?.trim() ?? "";
  if (!given || !family || !/^[A-Z]{2}$/.test(region) || !postal) return undefined;
  return { address: { givenName: hashed(given), familyName: hashed(family), regionCode: region, postalCode: postal } };
}

const consentStatus = (state: string | undefined): ConsentStatus | undefined => (state === "granted" ? "CONSENT_GRANTED" : state === "denied" ? "CONSENT_DENIED" : undefined);

function hasAddress(event: ArchwayEvent): boolean {
  const t = event.traits;
  const given = t.first_name ? trimLower(t.first_name) : "";
  const family = t.last_name ? trimLower(t.last_name) : "";
  const region = t.country?.trim().toUpperCase() ?? "";
  const postal = t.postal_code?.trim() ?? "";
  return Boolean(given && family && /^[A-Z]{2}$/.test(region) && postal);
}

function routeEvent(event: ArchwayEvent, config: GoogleAdsDataManagerConfig): RouteCheckResult {
  if (config.eventMap && Object.hasOwn(config.eventMap, event.event_name) && config.eventMap[event.event_name] === null) {
    return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
  }
  const action = Object.hasOwn(config.conversionActions, event.event_name) ? config.conversionActions[event.event_name] : undefined;
  if (!action) return { kind: "skip", reason: `no conversion action configured for ${event.event_name}` };

  const { gclid, wbraid, gbraid } = event.context.click_ids;
  const matchInputs: string[] = gclid ? ["gclid"] : wbraid ? ["wbraid"] : gbraid ? ["gbraid"] : [];

  if (event.consent.ad_user_data !== "denied") {
    if (event.traits.email && normalizeDataManagerEmail(event.traits.email)) matchInputs.push("hashed_email");
    if (event.traits.phone && normalizePhone(event.traits.phone, regionOf(event.traits.country, config.defaultCountry))) matchInputs.push("hashed_phone_number");
    if (hasAddress(event)) matchInputs.push("hashed_address");
  }
  if (matchInputs.length === 0) return { kind: "skip", reason: "no click id or identifier" };

  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  return { kind: "item", matchInputs, vendorEventName: `customers/${config.customerId}/conversionActions/${actionId(action)}` };
}

function mapEvent(event: ArchwayEvent, config: GoogleAdsDataManagerConfig): MapResult {
  if (config.eventMap && Object.hasOwn(config.eventMap, event.event_name) && config.eventMap[event.event_name] === null) {
    return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
  }
  const action = Object.hasOwn(config.conversionActions, event.event_name) ? config.conversionActions[event.event_name] : undefined;
  if (!action) return { kind: "skip", reason: `no conversion action configured for ${event.event_name}` };

  const { gclid, wbraid, gbraid } = event.context.click_ids;
  const adIdentifiers: DataManagerEvent["adIdentifiers"] = gclid ? { gclid } : wbraid ? { wbraid } : gbraid ? { gbraid } : undefined;
  const matchInputs: string[] = adIdentifiers ? Object.keys(adIdentifiers) : [];

  const identifiers: UserIdentifier[] = [];
  if (event.consent.ad_user_data !== "denied") {
    const email = event.traits.email ? normalizeDataManagerEmail(event.traits.email) : undefined;
    const phone = event.traits.phone ? normalizePhone(event.traits.phone, regionOf(event.traits.country, config.defaultCountry)) : undefined;
    const addr = address(event);
    if (email) { identifiers.push({ emailAddress: hashed(email) }); matchInputs.push("hashed_email"); }
    if (phone) { identifiers.push({ phoneNumber: hashed(phone) }); matchInputs.push("hashed_phone_number"); }
    if (addr) { identifiers.push(addr); matchInputs.push("hashed_address"); }
  }
  if (matchInputs.length === 0) return { kind: "skip", reason: "no click id or identifier" };

  const money = selectDestinationMoney(event, config.money);
  if (money.kind === "skip") return money;
  const { properties } = money.event;
  const out: DataManagerEvent = {
    eventTimestamp: new Date(event.occurred_at).toISOString(),
    eventSource: config.eventSource,
    transactionId: typeof properties.order_id === "string" ? properties.order_id : event.event_id,
  };
  const currency = typeof properties.currency === "string" ? properties.currency : config.defaultCurrency;
  if (typeof properties.value_minor === "number" && currency) {
    out.conversionValue = toMajor(properties.value_minor, currency);
    out.currency = currency;
  }
  if (adIdentifiers) out.adIdentifiers = adIdentifiers;
  if (identifiers.length) out.userData = { userIdentifiers: identifiers };
  const adUserData = consentStatus(event.consent.ad_user_data);
  const adPersonalization = consentStatus(event.consent.ad_personalization);
  if (adUserData || adPersonalization) out.consent = { ...(adUserData ? { adUserData } : {}), ...(adPersonalization ? { adPersonalization } : {}) };

  const destination: DataManagerDestination = {
    operatingAccount: { accountType: "GOOGLE_ADS", accountId: config.customerId },
    ...(config.loginCustomerId ? { loginAccount: { accountType: "GOOGLE_ADS" as const, accountId: config.loginCustomerId } } : {}),
    productDestinationId: actionId(action),
  };
  const item: DataManagerItem = { destination, event: out };
  return { kind: "item", item, matchInputs, vendorEventName: `customers/${config.customerId}/conversionActions/${destination.productDestinationId}` };
}

// ---- Errors -----------------------------------------------------------------------------------------------------------------------------
// What each class does here (reasons from [reasons] and [errors]; google.rpc codes are the standard ones):
//   reauth: nothing succeeds until a person fixes the connection or the destination: OAuth grant revoked or missing the datamanager scope, UNAUTHENTICATED,
//           PERMISSION_DENIED, SERVICE_DISABLED (API not enabled in the project), NOT_ALLOWLISTED, terms not signed, an invalid or unsupported destination,
//           conversion action id or type, and a login account that does not match.
//   retry:  RESOURCE_EXHAUSTED / RATE_LIMIT_EXCEEDED, UNAVAILABLE, INTERNAL, DEADLINE_EXCEEDED, UNKNOWN, ABORTED [errors]; CONVERSION_ACTION_TOO_RECENTLY_CREATED
//           ("created too recently"); and BATCH_REJECTED, an event that was fine but travelled in a request another event made fail.
//   drop:   every other 4xx: INVALID_ARGUMENT with field violations (bad hex, bad SHA-256, EVENT_TIME_INVALID, INVALID_AD_IDENTIFIER_FOR_ACCOUNT, ...). A resend cannot fix them.
const BATCH_REJECTED = "BATCH_REJECTED";
const CODE_CLASS: Record<string, ErrorClass> = {
  invalid_grant: "reauth", invalid_client: "reauth", unauthorized_client: "reauth",
  UNAUTHENTICATED: "reauth", PERMISSION_DENIED: "reauth", SERVICE_DISABLED: "reauth", ACCESS_TOKEN_SCOPE_INSUFFICIENT: "reauth",
  NOT_ALLOWLISTED: "reauth", TERMS_AND_CONDITIONS_NOT_SIGNED: "reauth",
  DESTINATION_ACCOUNT_ENHANCED_CONVERSIONS_TERMS_NOT_SIGNED: "reauth", DESTINATION_ACCOUNT_NOT_ENABLED_ENHANCED_CONVERSIONS_FOR_LEADS: "reauth",
  DESTINATION_ACCOUNT_DATA_POLICY_PROHIBITS_ENHANCED_CONVERSIONS: "reauth", EU_POLITICAL_ADVERTISING_DECLARATION_REQUIRED: "reauth",
  INVALID_DESTINATION: "reauth", INVALID_CONVERSION_ACTION_ID: "reauth", INVALID_CONVERSION_ACTION_TYPE: "reauth",
  OPERATING_ACCOUNT_LOGIN_ACCOUNT_MISMATCH: "reauth", UNSUPPORTED_OPERATING_ACCOUNT_FOR_DATA_PARTNER: "reauth", UNSUPPORTED_LINKED_ACCOUNT_FOR_DATA_PARTNER: "reauth",
  RESOURCE_EXHAUSTED: "retry", RATE_LIMIT_EXCEEDED: "retry", UNAVAILABLE: "retry", INTERNAL: "retry", INTERNAL_ERROR: "retry", DEADLINE_EXCEEDED: "retry",
  UNKNOWN: "retry", ABORTED: "retry", CONVERSION_ACTION_TOO_RECENTLY_CREATED: "retry", [BATCH_REJECTED]: "retry",
};
export function classify(error: DeliveryError): ErrorClass {
  return (error.code && CODE_CLASS[error.code]) || classifyByStatus(error);
}

/** Archway choices (not documented): wait out a daily quota as long as the worker allows, and give a new conversion action some hours. */
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const THREE_HOURS_MS = 3 * 60 * 60 * 1000;

type Violation = { field?: string; reason?: string; description?: string };
type RpcError = { status?: string; message?: string; reason?: string; quotaLimit?: string; requestId?: string; violations: Violation[] };
type Obj = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** A google.rpc.Status, bare or wrapped in `error`: the status, the ErrorInfo reason, the quota limit, the request id and the field violations. */
function parseRpcError(body: Obj | undefined): RpcError {
  const e = ((body && typeof body.error === "object" ? body.error : body) ?? {}) as Obj;
  const out: RpcError = { status: str(e.status), message: str(e.message), violations: [] };
  for (const d of Array.isArray(e.details) ? (e.details as Obj[]) : []) {
    const type = str(d["@type"]) ?? "";
    if (type.endsWith("google.rpc.ErrorInfo")) {
      out.reason = str(d.reason);
      const metadata = (d.metadata ?? {}) as Obj;
      out.quotaLimit = str(metadata.quota_limit) ?? str(metadata.quotaLimit);
      out.requestId ??= str(metadata.requestId);
    } else if (type.endsWith("google.rpc.RequestInfo")) out.requestId = str(d.requestId) ?? out.requestId;
    else if (type.endsWith("google.rpc.BadRequest")) for (const v of Array.isArray(d.fieldViolations) ? (d.fieldViolations as Obj[]) : []) out.violations.push({ field: str(v.field), reason: str(v.reason), description: str(v.description) });
  }
  return out;
}

/** events.events[1].user_data... or events[1]... -> 1. */
const eventIndex = (field: string | undefined): number | undefined => {
  const m = field ? /\bevents\[(\d+)\]/.exec(field) : null;
  return m ? Number(m[1]) : undefined;
};

// ---- Send -------------------------------------------------------------------------------------------------------------------------------
async function send(
  items: MappedItem[],
  ctx: Parameters<DestinationAdapter<GoogleAdsDataManagerConfig>["send"]>[1],
  checkGrant?: () => Promise<DeliveryError | undefined>,
): Promise<SendResult> {
  const fail = (http: HttpRecord[], error: DeliveryError): SendResult => ({ http, outcomes: items.map(() => ({ ok: false as const, error })) });
  // Keep ctx.fetch stable for OAuth cache and in-flight coalescing. A token response never proves current authority.
  let blocked = checkGrant && await checkGrant();
  if (blocked) return fail([], blocked);
  const auth = await accessToken(ctx);
  if (!auth.token) return fail([auth.record], auth.error!);

  // One request, one destination: the worker groups by groupKey, so the first item speaks for all. Two events with one transactionId would be one
  // conversion and an adjustment of it, so they travel as one event (the first). UNVERIFIED how Google treats the same id twice inside one request.
  const dm = items.map((i) => i.item as DataManagerItem);
  const destination = dm[0]!.destination;
  const events: DataManagerEvent[] = [];
  const slot = new Map<string, number>();
  const itemSlot = dm.map((i) => {
    if (!slot.has(i.event.transactionId)) slot.set(i.event.transactionId, events.push(i.event) - 1);
    return slot.get(i.event.transactionId)!;
  });

  const postIngest = (token: string) => request({
    fetch: ctx.fetch, method: "POST", url: INGEST_URL, signal: ctx.signal,
    headers: { authorization: `Bearer ${token}` },
    json: { destinations: [destination], events, encoding: "HEX", ...(ctx.testMode ? { validateOnly: true } : {}) },
    summary: {
      customerId: destination.operatingAccount.accountId,
      conversionActionId: destination.productDestinationId,
      events: events.length,
      items: items.length,
      eventIds: items.length <= 20 ? items.map((i) => i.eventId) : items.slice(0, 20).map((i) => i.eventId),
      validateOnly: ctx.testMode,
    },
  });

  blocked = checkGrant && await checkGrant();
  if (blocked) return fail([auth.record], blocked);
  let r = await postIngest(auth.token);
  const http: HttpRecord[] = [auth.record, r.record];
  const tokensUsed: string[] = [auth.token];
  if (auth.cached && r.status === 401) {
    // Discard any un-scrubbed upstream 401 body before retrying with a fresh OAuth token.
    r.record.responseExcerpt = "";
    invalidateAccessToken(ctx, auth.token);
    blocked = checkGrant && await checkGrant();
    if (blocked) return fail(http, blocked);
    const refreshed = await accessToken({ ...ctx, forceRefresh: true, staleToken: auth.token });
    http.push(refreshed.record);
    if (!refreshed.token) return fail(http, refreshed.error!);
    tokensUsed.push(refreshed.token);
    blocked = checkGrant && await checkGrant();
    if (blocked) return fail(http, blocked);
    r = await postIngest(refreshed.token);
    http.push(r.record);
  }
  const scrubAuth = makeScrubber([...tokensUsed, ...Object.values(ctx.credentials)]);
  if (r.error) return fail(http, { ...r.error, message: scrubAuth(r.error.message) });

  const scrub = makeScrubber([...tokensUsed, ...Object.values(ctx.credentials), ...dm.flatMap((i) => [i.event.transactionId, ...Object.values(i.event.adIdentifiers ?? {}), ...(i.event.userData?.userIdentifiers ?? []).flatMap((u) => ("address" in u ? [u.address.givenName, u.address.familyName, u.address.postalCode] : Object.values(u)))])]);
  // A vendor can echo credentials even in structured fields. Scrub values before JSON escaping and truncation.
  const excerpt = (summary: Obj) => JSON.stringify(summary, (_key, value) => typeof value === "string" ? scrub(value) : value).slice(0, 500);
  const body = parseJson(r.text);
  const ok2xx = r.status !== undefined && r.status >= 200 && r.status < 300;

  if (ok2xx) {
    // The vendor's body holds only ids and field paths, but the log keeps a derived summary like the other adapters.
    const warnings = Array.isArray(body?.fieldWarnings) ? (body.fieldWarnings as Obj[]).map((w) => ({ field: str(w.field), reason: str(w.reason) })) : [];
    r.record.responseExcerpt = excerpt({ requestId: str(body?.requestId), fieldWarnings: warnings });
    return { http, outcomes: items.map(() => ({ ok: true as const })) };
  }

  const e = parseRpcError(body);
  r.record.responseExcerpt = excerpt({ status: e.status, reason: e.reason, requestId: e.requestId, violations: e.violations.map((v) => ({ field: v.field, reason: v.reason })) });
  const daily = e.quotaLimit?.includes("PerDay") ?? false;
  const make = (code: string, detail: string): DeliveryError => {
    const retry = code === "CONVERSION_ACTION_TOO_RECENTLY_CREATED" ? THREE_HOURS_MS : daily ? SIX_HOURS_MS : retryAfterMs(r.headers);
    return { message: scrub(`${code}${detail ? `: ${detail}` : ""}`).slice(0, 300), status: r.status, code: scrubAuth(code), ...(retry === undefined ? {} : { retryAfterMs: retry }) };
  };

  // Violations that name an event by index belong to that event (and every item merged into its slot); the rest of the request was not ingested.
  const bySlot = new Map<number, Violation>();
  for (const v of e.violations) {
    const index = eventIndex(v.field);
    if (index !== undefined && index < events.length && !bySlot.has(index)) bySlot.set(index, v);
  }
  if (bySlot.size > 0) {
    const outcomes: ItemOutcome[] = itemSlot.map((s) => {
      const v = bySlot.get(s);
      if (v) return { ok: false, error: make(v.reason ?? e.reason ?? e.status ?? `HTTP_${r.status}`, `${v.field ?? ""} ${v.description ?? ""}`.trim()) };
      return { ok: false, error: { message: "the request was rejected because of another event in it; this event was not ingested", status: r.status, code: BATCH_REJECTED } };
    });
    return { http, outcomes };
  }
  const first = e.violations[0];
  const code = first?.reason ?? e.reason ?? e.status ?? `HTTP_${r.status}`;
  return fail(http, make(code, first ? `${first.field ?? ""} ${first.description ?? ""}`.trim() : e.message ?? ""));
}

export const googleAdsDataManagerAdapter: DestinationAdapter<GoogleAdsDataManagerConfig> & { send: typeof send } = {
  type: "google_ads_data_manager",
  label: "Google Ads (Data Manager API)",
  category: "marketing",
  // 2,000 events per request [ingest]. The project quota is 300 requests per minute (5 a second) shared by every destination of one Cloud project [limits];
  // 2 a second per destination is an Archway choice well under it.
  limits: { maxBatchSize: 2000, requestsPerSecond: 2 },
  credentialKeys: ["client_id", "client_secret", "refresh_token"],
  configSchema: GoogleAdsDataManagerConfig,
  /** The destination is request-level: events for different conversion actions never share a request. */
  groupKey: (item) => sha256Hex(JSON.stringify((item.item as DataManagerItem).destination)),
  route: (event, ctx) => routeEvent(event, ctx.config),
  map: (event, ctx) => mapEvent(event, ctx.config),
  send,
  classify,
};

// Klaviyo destination: events (Create Event) and profiles (Create or Update Profile). Mapping lives in map.ts.
//
// Transport facts, read 2026-12-06:
//   Auth header `Authorization: Klaviyo-API-Key <private key>`  https://developers.klaviyo.com/en/reference/api_overview
//   `revision: YYYY-MM-DD` header required on every call; content type application/vnd.api+json  https://developers.klaviyo.com/en/reference/create_event
//   Create Event answers 202 with no body; profile-import answers 201 (created) or 200 (updated) with the profile, which echoes the email and phone.
//   Errors: {errors:[{id, code, title, detail, source:{pointer, parameter}}]}  https://developers.klaviyo.com/en/docs/rate_limits_and_error_handling
//   Rate limits are per account and per endpoint: Create Event burst 350/s, steady 3500/m; profile-import burst 75/s, steady 750/m.
//   A 429 carries `Retry-After` (seconds); immediate retries always get another 429.
//   Bulk Create Events (POST /api/event-bulk-create-jobs) exists: up to 1000 events and 5 MB, but burst 10/s and steady 150/m, and one repeated
//   unique_id fails the whole request. So this adapter sends ONE event per request (maxBatchSize 1): a duplicate stays a quiet 202 for that one event.
//   Klaviyo has no sandbox or validate-only flag on these endpoints. Its "test account" is a separate regular account in production
//   (https://developers.klaviyo.com/en/docs/create_a_test_account). So ctx.testMode is a DRY RUN: no request, dryRun true, every outcome ok.
//
// classify, for Klaviyo:
//   reauth: 401 (key missing or wrong), 403 (key lacks the events:write or profiles:write scope), or no private_api_key configured.
//   retry:  429 (rate limit; retryAfterMs from Retry-After), 408, 5xx (Klaviyo recommends retrying 503 with backoff), network errors.
//   drop:   400 (invalid field, e.g. a bad email or phone, or a phone-only profile on an account without SMS), 404, 405, 409, 410, 413, 415.
//           409 is only documented for Create Profile (a profile already exists); events never 409, a repeated unique_id is discarded with a 202.
import { classifyByStatus, failAll, httpError, okAll, request } from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, HttpRecord, MappedItem, SendResult } from "@archwayai/connections-sdk";
import { klaviyoConfig, mapKlaviyo } from "./map.ts";
import type { KlaviyoConfig, KlaviyoItem } from "./map.ts";

export { DEFAULT_METRIC_NAMES, KLAVIYO_REVISION, klaviyoConfig, klaviyoPhone } from "./map.ts";
export type { KlaviyoConfig, KlaviyoItem } from "./map.ts";

const API = "https://a.klaviyo.com/api/";
const JSON_API = "application/vnd.api+json";

// User-defined metric names, trait names and property keys can themselves contain personal data.
const visibleFields = new Set([
  "data", "type", "attributes", "properties", "metric", "profile", "time", "value", "value_currency", "unique_id", "name",
  "email", "phone_number", "external_id", "_kx", "first_name", "last_name", "location", "city", "region", "zip", "country",
  "ProductID", "SKU", "ProductName", "Quantity", "ItemPrice", "RowTotal", "Categories", "ProductCategories", "Brand",
  "OrderId", "ItemNames", "Brands", "DiscountCode", "Items", "CheckoutURL", "URL", "Price", "AddedItemProductName",
  "AddedItemProductID", "AddedItemSKU", "AddedItemCategories", "AddedItemPrice", "AddedItemQuantity",
]);

export function redactKlaviyoBody(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(redactKlaviyoBody);
  if (!body || typeof body !== "object") return "[redacted]";
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!visibleFields.has(key)) result["[custom fields]"] = "[redacted]";
    else result[key] = redactKlaviyoBody(value);
  }
  return result;
}

function klaviyoRequest(item: KlaviyoItem, revision: string) {
  return {
    method: "POST" as const,
    url: API + item.endpoint,
    headers: { revision, accept: JSON_API, "content-type": JSON_API },
    json: item.body,
  };
}

export function previewKlaviyoRequest(item: KlaviyoItem, config: KlaviyoConfig) {
  const req = klaviyoRequest(item, config.revision);
  return { method: req.method, url: req.url, revision: req.headers.revision, body: redactKlaviyoBody(req.json) };
}

export function klaviyoPreviewSkip(reason: string): string {
  if (reason.startsWith("no profile identifier")) return "Provide an email, phone number or external ID.";
  if (reason.startsWith("Money mapping requires")) return "Check the configured amount and currency fields.";
  if (reason.startsWith("eventMap skips")) return "The metric mapping excludes this event.";
  if (reason === "invalid destination config") return "Check the destination configuration.";
  return "No Klaviyo metric is configured for this event.";
}

type KlaviyoError = { id?: unknown; code?: unknown; title?: unknown; source?: { pointer?: unknown; parameter?: unknown } };
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Belt and braces for vendor text we pass on: anything shaped like an email or a phone number. */
const withoutPii = (text: string): string => text.replace(/[^\s"'<>@]+@[^\s"'<>@]+/g, "[email]").replace(/\+?\d[\d ().-]{6,}\d/g, "[number]");

function parseErrors(text: string): KlaviyoError[] {
  try {
    const errors = (JSON.parse(text) as { errors?: unknown }).errors;
    return Array.isArray(errors) ? (errors as KlaviyoError[]) : [];
  } catch {
    return [];
  }
}

/**
 * What the log keeps of Klaviyo's answer. Built from an allowlist, never sliced from the body: the profile-import answer echoes the email and
 * phone, and an error `detail` may quote the rejected value.
 */
function excerpt(status: number | undefined, text: string): string {
  if (!text) return "";
  if (status !== undefined && status >= 200 && status < 300) {
    try {
      const data = (JSON.parse(text) as { data?: { type?: unknown; id?: unknown } }).data;
      return JSON.stringify({ data: { type: str(data?.type), id: str(data?.id) } });
    } catch {
      return `non-JSON body (${text.length} bytes)`;
    }
  }
  const errors = parseErrors(text);
  if (errors.length === 0) return `non-JSON body (${text.length} bytes)`;
  const safe = errors.slice(0, 5).map((e) => ({ id: str(e.id), code: str(e.code), title: str(e.title) && withoutPii(str(e.title)!).slice(0, 120), pointer: str(e.source?.pointer), parameter: str(e.source?.parameter) }));
  return JSON.stringify({ errors: safe }).slice(0, 500);
}

function errorOf(status: number | undefined, text: string, headers: Headers | undefined, record: HttpRecord): DeliveryError {
  const first = parseErrors(text)[0];
  const code = str(first?.code);
  const title = str(first?.title);
  const pointer = str(first?.source?.pointer);
  const base = httpError({ record, status, text, headers }, code);
  const detail = [code, title && withoutPii(title).slice(0, 120), pointer && `at ${pointer}`].filter(Boolean).join(" ");
  return { ...base, message: detail ? `HTTP ${status} ${detail}` : `HTTP ${status}` };
}

async function send(items: MappedItem[], ctx: Parameters<DestinationAdapter<KlaviyoConfig>["send"]>[1]): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  if (items.length > 1) throw new Error(`klaviyo sends one event per request (maxBatchSize 1), got ${items.length}`);
  const mapped = items[0]!;
  const item = mapped.item as KlaviyoItem;
  const req = klaviyoRequest(item, ctx.config.revision);
  const summary = { endpoint: item.endpoint, metric: mapped.vendorEventName, eventId: mapped.eventId, revision: ctx.config.revision, matchInputs: mapped.matchInputs };
  if (ctx.testMode) return { dryRun: true, http: [{ method: req.method, url: req.url, durationMs: 0, request: summary }], outcomes: okAll(1) };
  const key = ctx.credentials.private_api_key;
  if (!key) return { http: [], outcomes: failAll(1, { message: "missing credential private_api_key", code: "missing_credentials" }) };
  const res = await request({
    fetch: ctx.fetch,
    ...req,
    headers: { ...req.headers, authorization: `Klaviyo-API-Key ${key}` },
    signal: ctx.signal,
    summary,
    excerptChars: 0,
  });
  res.record.responseExcerpt = excerpt(res.status, res.text);
  if (res.error) return { http: [res.record], outcomes: failAll(1, res.error) };
  if (res.status !== undefined && res.status >= 200 && res.status < 300) return { http: [res.record], outcomes: okAll(1) };
  return { http: [res.record], outcomes: failAll(1, errorOf(res.status, res.text, res.headers, res.record)) };
}

export const klaviyoAdapter: DestinationAdapter<KlaviyoConfig> = {
  type: "klaviyo",
  label: "Klaviyo",
  ordering: "person",
  category: "marketing",
  // One event per request (see above). requestsPerSecond sits under Create Event's steady window (3500/m, about 58/s). profile-import's steady
  // window is lower (750/m, 12.5/s); identify traffic is far smaller than event traffic, and a 429 there retries after Retry-After.
  limits: { maxBatchSize: 1, requestsPerSecond: 50 },
  credentialKeys: ["private_api_key"],
  configSchema: klaviyoConfig,
  map: mapKlaviyo,
  send,
  classify(error) {
    if (error.code === "missing_credentials") return "reauth";
    return classifyByStatus(error);
  },
};

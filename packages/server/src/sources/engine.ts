// The engine source. The commerce engine's outbox delivers Shopify-style webhooks (src/webhooks/outbox.ts in archway-commerce): the body is the topic's payload,
// headers x-shopify-topic, x-shopify-hmac-sha256 (base64 HMAC-SHA256 of the exact body bytes), x-shopify-shop-domain, x-shopify-webhook-id (stable across retries).
// This file turns the payloads of the topics destinations care about into Archway events. Shapes: archway-commerce src/events/catalogue.ts.
//   orders/paid          -> purchase            event_id purchase_<order id>            (shared with the browser's checkout_completed, which is how vendors dedupe)
//   refunds/create       -> refund              event_id refund_<order id>_<refund id>   (the refund id from the body; else the body's updated_at; else a hash of the body)
//   customers/create     -> customer_created    event_id customer_<customer id>
//   checkouts/abandoned  -> checkout_abandoned  event_id checkout_abandoned_<cart id>
// A paid order's cart attributes (`note_attributes`) never change its event. They come back beside it as `cart`, for the order_attribution table (see cart-attributes.ts).
// Only the body is signed. The topic and webhook-id headers are not, so the webhook id is never used, an event id is built from the body alone, and a body is accepted only while its own signed
// timestamp (processed_at, else updated_at, else created_at) is inside the replay window.
// Anything else is acknowledged and ignored. Money arrives as minor-unit strings (`totalMinor`, `amountMinor`) or Shopify's decimal strings (`total_price`).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { ConsentBlock, toMinor } from "@archwayai/connections-spec";
import type { ConsentScope } from "@archwayai/connections-spec";
import { idForms, idText, readableTime } from "../attribution-id.ts";
import { readCartAttributes } from "./cart-attributes.ts";
import type { CartAttributes } from "./cart-attributes.ts";
import { discountCodes } from "./discount-codes.ts";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" || typeof v === "bigint" ? String(v) : undefined);
const minorOf = (v: unknown): number | undefined => {
  const s = str(v);
  return s && /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : undefined;
};

/** Base64 HMAC-SHA256 over the exact body bytes, compared in constant time. */
export function verifyShopifyHmac(rawBody: string, header: string | undefined, secret: string): boolean {
  if (!header) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const given = Buffer.from(header, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export const signShopifyBody = (rawBody: string, secret: string): string => createHmac("sha256", secret).update(rawBody, "utf8").digest("base64");

export const ENGINE_TOPICS = ["orders/paid", "refunds/create", "customers/create", "checkouts/abandoned"] as const;
/** The topics of a signed Shopify-shaped body that attribution reads: the engine's own, and the ones that only the webhook route of the shop provider accepts. */
export const SIGNED_TOPICS = [...ENGINE_TOPICS, "orders/create", "customers/update", "checkouts/create", "checkouts/update"] as const;

/** The signed time of a body, as text: `processed_at`, else `updated_at`, else `created_at`. It decides the replay window and whether the body carries a signed time. */
const signedTimeText = (p: Obj): string | undefined => str(p.processed_at) ?? str(p.updated_at) ?? str(p.created_at);

/**
 * The time that a topic gives its event, as text: the signed time, else now, and for `checkouts/abandoned` the body's `lastActivityAt` before them. The mapper (`engineEventFrom`) and the reader of
 * what a body states (`engineBodyOf`) both take the time of the event from this one function, so a denial in a body takes effect at the time of its event. The signed time stays as it is (`signedTimeText`).
 */
export function eventTimeOf(topic: string, p: Obj, now: Date): string {
  const signed = signedTimeText(p) ?? now.toISOString();
  return topic === "checkouts/abandoned" ? str(p.lastActivityAt) ?? signed : signed;
}

/** The Archway block the engine may add to a payload so the router can attribute and gate the event. Absent today (see the report). */
function archwayBlock(p: Obj) {
  const a = obj(p.archway) ?? {};
  return {
    clientId: str(a.client_id), sessionId: str(a.session_id), consentScope: str(a.consent_scope ?? p.consent_scope), clickIds: obj(a.click_ids), ip: str(a.ip), userAgent: str(a.user_agent), landingSite: str(a.landing_site),
  };
}

/** What the buyer paid in their own currency, when the order was not priced in the shop's. Refunds arrive in it. */
function presentmentTotal(p: Obj, currency: string | undefined) {
  const money = obj(obj(p.total_price_set)?.presentment_money);
  const code = str(money?.currency_code)?.toUpperCase();
  if (!code || code === currency || !ISO_CURRENCY_RE.test(code)) return {};
  const minor = toMinor(str(money?.amount), code);
  return minor !== undefined && minor > 0 ? { presentment_currency: code, presentment_total_minor: minor } : {};
}

function lineItems(p: Obj, currency: string | undefined) {
  const lines = Array.isArray(p.line_items) ? p.line_items : [];
  return lines.flatMap((l) => {
    const o = obj(l);
    const id = str(o?.product_id) ?? str(o?.variant_id);
    if (!o || !id) return [];
    const price = currency ? toMinor(str(o.price), currency) : undefined;
    return [{ item_id: id, variant_id: str(o.variant_id), sku: str(o.sku), name: str(o.title) ?? str(o.name), quantity: Math.max(1, Number(o.quantity) || 1), ...(price !== undefined ? { price_minor: price } : {}) }];
  });
}

function traitsOf(p: Obj) {
  const customer = obj(p.customer);
  const addr = obj(p.billing_address) ?? obj(p.shipping_address) ?? obj(customer?.default_address);
  const out: Obj = {
    email: str(p.email) ?? str(customer?.email), phone: str(p.phone) ?? str(customer?.phone) ?? str(addr?.phone),
    first_name: str(customer?.first_name) ?? str(addr?.first_name), last_name: str(customer?.last_name) ?? str(addr?.last_name),
    city: str(addr?.city), region: str(addr?.province_code), postal_code: str(addr?.zip), country: str(addr?.country_code),
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

export type EngineMapped =
  | { event: unknown; ownConsent: boolean; orderId?: string; refundId?: string; cart?: CartAttributes }
  | { rejected: string; code: string; orderId?: string; refundId?: string }
  | null;

const SAFE_ENGINE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

/** Validates that an identifier extracted from an untrusted/malformed engine payload is an opaque ID (never an email, URL, or token) before persisting to audit logs. */
export function sanitizeEngineId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_ENGINE_ID_RE.test(trimmed) ? trimmed : undefined;
}

/** Extracts PII-safe order/refund identifiers from a raw engine payload for rejection logging. */
export function extractEngineIds(topic: string, payload: unknown): { orderId?: string; refundId?: string } {
  const p = obj(payload);
  if (!p) return {};
  if (topic === "orders/paid") return { orderId: sanitizeEngineId(str(p.id)) };
  if (topic === "refunds/create") {
    if (isShopifyRefundShape(p)) return { orderId: sanitizeEngineId(str(p.order_id)), refundId: sanitizeEngineId(str(p.id)) };
    return {
      orderId: sanitizeEngineId(str(p.order_id) ?? str(p.id)),
      refundId: sanitizeEngineId(str(p.refundId) ?? str(p.stripeRefundId) ?? str(p.refund_id)),
    };
  }
  return {};
}

function isShopifyRefundShape(p: Obj): boolean {
  if (str(p.order_id) && Array.isArray(p.transactions)) return true;
  const gid = str(p.admin_graphql_api_id);
  if (gid?.startsWith("gid://shopify/Refund/")) return true;
  if (str(p.order_id) && (Array.isArray(p.refund_line_items) || Array.isArray(p.order_adjustments))) return true;
  return false;
}

/** What the signed body of a post says about attribution, read from the body alone, whatever the mapper makes of it. */
export type EngineBody = {
  /** The order and the checkout that the event of the body carries. */
  orderId?: string;
  checkoutId?: string;
  /** Every order and checkout that the body names, under every field that either mapper or the browser uses to name them. */
  orderIds: string[];
  checkoutIds: string[];
  /** The consent the body states for itself, when it is one of the four scopes. */
  consent?: ConsentScope;
  /** The body states a consent for itself (`archway.consent_scope`, or `consent_scope`) that is not one of the four scopes, or its cart holds a consent or an Archway attribute that cannot be read: what the body names is refused, its visitor too. */
  unreadable?: boolean;
  /** The cart attributes of a body that state a consent, or hold something of the Archway that cannot be read (see cart-attributes.ts). */
  cart?: CartAttributes;
  /** Every identity value the body carries, wherever it sits (see identityValuesOf): the visitor of its Archway block, every customer id, email and phone. */
  identity: IdentityValues & { /** The visitor of the Archway block, in every form that a reader may know it by (see `idForms`). */ visitors: string[] };
  /** The time the mapper gives the event: the signed time, else now. */
  occurredAt: string;
  /** The body carries a signed time (processed_at, else updated_at, else created_at). */
  signed: boolean;
  /** The topic is one of an order (`orders/paid`, `orders/create`): the `id` of the body is its order. */
  orderTopic: boolean;
};

/** The old readings that the tests switch back on to show that the sets notice them (see `attributionVariant`). */
export type OldReading = "shapes" | "cartlimit" | undefined;

const idsOf = (...values: (string | undefined)[]): string[] => [...new Set(values.filter((v): v is string => v !== undefined))];

const ORDER_TOPICS: readonly string[] = ["orders/paid", "orders/create"];
/** The topics under which the `id` of a body may be an order: an order, and a refund (a refund of the older shape has the order as its `id`). */
const ID_IS_ORDER: readonly string[] = [...ORDER_TOPICS, "refunds/create"];
const CHECKOUT_TOPICS: readonly string[] = ["checkouts/abandoned", "checkouts/create", "checkouts/update"];
const forms = (...values: unknown[]): string[] => idsOf(...values.flatMap(idForms));

/**
 * The orders and checkouts that a body names, whatever its shape. Statements are read loosely: every field that names an order or a checkout under any shape counts on every topic (`order_id`, and the
 * checkout fields `checkout_token`, `checkout_id`, `checkoutId` and `token`), and the topic decides only which of `id` is an order (an order, a refund), a checkout (a checkout) or a customer (neither). The
 * order and the checkout that the event of the body carries are the ones that the mapper reads.
 */
function namesOf(topic: string, p: Obj): { orderId?: string; checkoutId?: string; orderIds: string[]; checkoutIds: string[]; orderTopic: boolean } {
  const orderTopic = ORDER_TOPICS.includes(topic);
  const orderIds = forms(p.order_id, ...(ID_IS_ORDER.includes(topic) ? [p.id] : []));
  const checkoutIds = forms(p.checkout_token, p.checkout_id, p.checkoutId, p.token, ...(CHECKOUT_TOPICS.includes(topic) ? [p.id] : []));
  const orderId = orderTopic ? idText(p.id) : topic === "refunds/create" ? idText(p.order_id) ?? idText(p.id) : undefined;
  const checkoutId = orderTopic ? idText(p.checkout_token) : CHECKOUT_TOPICS.includes(topic) ? idText(p.checkoutId) ?? idText(p.token) ?? checkoutIds[0] : undefined;
  return { orderId, checkoutId, orderIds: orderId && !orderIds.includes(orderId) ? [orderId, ...orderIds] : orderIds, checkoutIds, orderTopic };
}

/** The reading of the names before every shape was read: a body of the shape of a refund names the order of the refund only, and reads no cart. Tests only. */
function shapedNamesOf(topic: string, p: Obj): { orderId?: string; checkoutId?: string; orderIds: string[]; checkoutIds: string[]; orderTopic: boolean; refund: boolean } {
  const names = namesOf(topic, p);
  if ((topic === "orders/paid" || topic === "orders/create") && isShopifyRefundShape(p)) return { orderId: str(p.order_id), orderIds: idsOf(str(p.order_id)), checkoutIds: [], orderTopic: false, refund: true };
  return { ...names, refund: false };
}

/** More distinct values of one kind than this is not an honest body. The body is then not read in full, and the step refuses the order and checkout that it names. */
const MAX_IDENTITY_VALUES = 50;

const isEmailKey = (k: string): boolean => k === "email" || k.endsWith("_email") || k.endsWith("Email");
const isPhoneKey = (k: string): boolean => k === "phone" || k.endsWith("_phone") || k.endsWith("Phone");

export type IdentityValues = { userIds: string[]; emails: string[]; phones: string[]; /** A kind had more distinct values than the limit: the values are those found before it. */ overflow: boolean };

/**
 * Every identity value of a body, wherever it sits: a value under the key `email` or a key that ends in `_email` or `Email`, the same for `phone`, a value under `customer_id` or `customerId`, and the `id` of an
 * object under the key `customer`. The walk goes through every object and array of the body, however deep or long (the body is at most 512 KB), and it keeps no stack of calls, so no body can overflow it.
 * The one limit is on the values: more than 50 distinct values of one kind set `overflow`. The top-level `user_id` of a Shopify body is a staff account and is not read; the Archway block has its own `user_id`,
 * which is the shopper's. The `id` of a customer body (`customers/create`, `customers/update`) is the customer id.
 */
export function identityValuesOf(topic: string, p: Obj): IdentityValues {
  const users = new Set<string>();
  const emails = new Set<string>();
  const phones = new Set<string>();
  let overflow = false;
  const take = (into: Set<string>, v: unknown): void => {
    for (const s of idForms(v)) if (into.size < MAX_IDENTITY_VALUES || into.has(s)) into.add(s); else overflow = true;
  };
  const stack: unknown[] = [p];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) { for (const item of node) if (item && typeof item === "object") stack.push(item); continue; }
    const o = obj(node);
    if (!o) continue;
    for (const [k, v] of Object.entries(o)) {
      if (isEmailKey(k)) take(emails, v);
      else if (isPhoneKey(k)) take(phones, v);
      else if (k === "customer_id" || k === "customerId") take(users, v);
      else if (k === "customer") take(users, obj(v)?.id);
      if (v && typeof v === "object") stack.push(v);
    }
  }
  if (topic === "customers/create" || topic === "customers/update") take(users, p.id);
  take(users, obj(p.archway)?.user_id);
  return { userIds: [...users], emails: [...emails], phones: [...phones], overflow };
}

/** The identity values of several readings of one body (see `bodyReadings`), added together. */
export function identityValuesOfReadings(topic: string, readings: readonly unknown[]): IdentityValues {
  const all = readings.map((r) => identityValuesOf(topic, obj(r) ?? {}));
  const union = (pick: (v: IdentityValues) => string[]): string[] => [...new Set(all.flatMap(pick))];
  return { userIds: union((v) => v.userIds), emails: union((v) => v.emails), phones: union((v) => v.phones), overflow: all.some((v) => v.overflow) };
}

/**
 * The consent that a body states for itself: its scope when it is one of the four, and whether a consent is present and is not one (it cannot be read). The place is chosen by presence, not by value:
 * `archway.consent_scope` when the Archway block has that member, else `consent_scope`. A member that is present and holds `null` is a consent that cannot be read, as `consent: null` of a batch is; only a
 * member that is absent states nothing.
 */
function bodyConsent(p: Obj): { scope?: ConsentScope; unreadable: boolean } {
  const archway = obj(p.archway);
  const given = archway && Object.hasOwn(archway, "consent_scope") ? archway.consent_scope : p.consent_scope;
  if (given === undefined) return { unreadable: false };
  if (given === null) return { unreadable: true };
  // A scope that is present and that `str` reads as nothing (`false`, `true`, an empty or blank text, an object, a list) cannot be read: `{ scope: undefined }` would parse as the default `unknown` and take effect at the time of the event.
  const text = str(given);
  if (text === undefined) return { unreadable: true };
  const parsed = ConsentBlock.safeParse({ scope: text });
  return parsed.success ? { scope: parsed.data.scope, unreadable: false } : { unreadable: true };
}

/**
 * Reads a body that parses as JSON. It never throws and never looks at what the mapper rejects. `readings` are the readings of the body (see `bodyReadings`): the first is the primary one, and the names
 * and identity values of the others are added to it, so an id above 2^53 is known by the digits that the sender wrote and by the digits that every other reader of the body keeps.
 */
export function engineBody(topic: string, readings: readonly unknown[], now: Date, old?: OldReading, eventAt?: string): EngineBody | undefined {
  const bodies = readings.flatMap((payload) => { const one = engineBodyOf(topic, payload, now, old, eventAt); return one ? [one] : []; });
  if (bodies.length === 0) return undefined;
  const [first, ...rest] = bodies as [EngineBody, ...EngineBody[]];
  if (rest.length === 0) return first;
  const union = (pick: (b: EngineBody) => string[]): string[] => idsOf(...bodies.flatMap(pick));
  return {
    ...first, orderIds: union((b) => b.orderIds), checkoutIds: union((b) => b.checkoutIds),
    identity: { visitors: union((b) => b.identity.visitors), userIds: union((b) => b.identity.userIds), emails: union((b) => b.identity.emails), phones: union((b) => b.identity.phones), overflow: bodies.some((b) => b.identity.overflow) },
  };
}

/** `eventAt` is the time of the event for a post of the webhook route, which takes it from its own authentication (`updated_at`, then `processed_at`, then `created_at`, and fresh): the route's time, not the mapper's of the engine. */
function engineBodyOf(topic: string, payload: unknown, now: Date, old?: OldReading, givenAt?: string): EngineBody | undefined {
  const p = obj(payload);
  if (!p || !(SIGNED_TOPICS as readonly string[]).includes(topic)) return undefined;
  const given = bodyConsent(p);
  const shaped = old === "shapes" ? shapedNamesOf(topic, p) : undefined;
  const names = shaped ?? namesOf(topic, p);
  // The signed time (the replay window and the fact) and the time of the event (the mapper's, see `eventTimeOf`) are two things. A time of the event that cannot be read is the time of receipt.
  const signedAt = signedTimeText(p);
  const ms = signedAt ? Date.parse(signedAt) : NaN;
  const eventAt = givenAt ?? eventTimeOf(topic, p, now);
  const cart = shaped?.refund ? undefined : readCartAttributes(p, Number.isNaN(ms) ? now.getTime() : ms, old === "cartlimit" ? 100 : undefined);
  const identity = identityValuesOf(topic, p);
  return {
    orderId: names.orderId, checkoutId: names.checkoutId, orderIds: names.orderIds, checkoutIds: names.checkoutIds, ...(given.scope ? { consent: given.scope } : {}), ...(given.unreadable || cart?.unreadable ? { unreadable: true } : {}),
    ...(cart?.consentScope ? { cart } : {}),
    identity: { visitors: idForms(obj(p.archway)?.client_id), ...identity },
    occurredAt: readableTime(eventAt) ? eventAt : now.toISOString(), signed: !Number.isNaN(ms), orderTopic: names.orderTopic,
  };
}

/** The signed timestamp of a payload, if it carries one. */
export function signedTimestamp(payload: unknown): Date | undefined {
  const p = obj(payload);
  const text = p ? signedTimeText(p) : undefined;
  const ms = text ? Date.parse(text) : NaN;
  return Number.isNaN(ms) ? undefined : new Date(ms);
}

/** Why a payload is outside the replay window, or undefined when it is inside (or carries no timestamp: its event id is its content, so a replay is a duplicate). */
export function replayWindowProblem(payload: unknown, now: Date, windowMs: number): string | undefined {
  const at = signedTimestamp(payload);
  if (!at) return undefined;
  const age = now.getTime() - at.getTime();
  if (age > windowMs) return `the signed timestamp is older than the replay window (${Math.round(windowMs / 3600_000)} hours)`;
  if (age < -FUTURE_SKEW_MS) return "the signed timestamp is in the future";
  return undefined;
}
export const DEFAULT_REPLAY_WINDOW_MS = 7 * 24 * 3600_000;
const FUTURE_SKEW_MS = 3600_000;
const shortHash = (v: unknown): string => createHash("sha256").update(JSON.stringify(v), "utf8").digest("hex").slice(0, 16);

/** Maps the Shopify REST Refund shape rendered by archway-commerce `src/events/shopify/orders.ts` (`id` = refund id, `order_id` = order id, `transactions[]`). */
function mapShopifyRefund(p: Obj, common: Obj, ownConsent: boolean, at: string): EngineMapped {
  const orderId = str(p.order_id);
  const refundId = str(p.id);
  if (!orderId || !refundId) {
    return { rejected: "Shopify refund payload requires both order_id and refund id", code: "refund_missing_ids", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
  }
  const txs = Array.isArray(p.transactions) ? p.transactions.map(obj).filter((t): t is Obj => t !== undefined) : [];
  // Require explicit `kind === "refund"` so unspecified or non-refund payment transactions can never become refund revenue adjustments.
  const refundTxs = txs.filter((tx) => str(tx.kind)?.toLowerCase() === "refund");
  if (refundTxs.length === 0) {
    return { rejected: "refund payload has no refund transactions", code: "refund_no_successful_transactions", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
  }
  const currencies = new Set<string>();
  for (const tx of refundTxs) {
    const c = str(tx.currency)?.toUpperCase();
    if (c !== undefined) {
      if (!ISO_CURRENCY_RE.test(c)) {
        return { rejected: "refund transaction has an invalid currency", code: "refund_invalid_amount", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
      }
      currencies.add(c);
    }
  }
  if (currencies.size > 1) {
    return { rejected: "refund transactions have mixed currencies", code: "refund_mixed_currencies", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
  }
  let pendingCount = 0;
  let nonSucceededCount = 0;
  const succeeded: Obj[] = [];
  for (const tx of refundTxs) {
    const st = str(tx.status)?.toLowerCase();
    if (st === "pending") pendingCount++;
    else if (st === "success") succeeded.push(tx);
    else nonSucceededCount++;
  }
  // Fail closed while any leg of this refund is pending or non-successful so we never freeze a partial amount under refund_<orderId>_<refundId>.
  if (pendingCount > 0) {
    return { rejected: "refund has transactions pending settlement", code: "refund_pending_settlement", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
  }
  if (nonSucceededCount > 0) {
    return { rejected: "refund has non-successful refund transactions", code: "refund_unsettled_transactions", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
  }
  if (succeeded.length === 0) {
    return { rejected: "refund has no successful refund transactions", code: "refund_no_successful_transactions", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
  }
  const fallbackCurrency = str(p.currency)?.toUpperCase();
  if (currencies.size === 0 && fallbackCurrency !== undefined && !ISO_CURRENCY_RE.test(fallbackCurrency)) {
    return { rejected: "refund payload has an invalid currency", code: "refund_invalid_amount", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
  }
  const currency = [...currencies][0] ?? fallbackCurrency;
  if (!currency) {
    return { rejected: "refund transactions are missing currency", code: "refund_invalid_amount", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
  }
  let totalMinor = 0;
  for (const tx of succeeded) {
    const minor = minorOf(tx.amountMinor);
    const converted = toMinor(str(tx.amount), currency);
    const amt = minor ?? converted;
    if (amt === undefined || amt <= 0 || (minor !== undefined && converted !== undefined && minor !== converted)) {
      return { rejected: "refund transaction has an invalid amount", code: "refund_invalid_amount", orderId: sanitizeEngineId(orderId), refundId: sanitizeEngineId(refundId) };
    }
    totalMinor += amt;
  }
  return {
    ownConsent,
    orderId,
    refundId,
    event: {
      ...common,
      event_id: `refund_${orderId}_${refundId}`,
      event_name: "refund",
      occurred_at: at,
      identity: { ...(common.identity as Obj), user_id: str(obj(p.customer)?.id) },
      traits: traitsOf(p),
      properties: { order_id: orderId, refund_id: refundId, currency, value_minor: totalMinor, refund_minor: totalMinor },
    },
  };
}

/** The Archway event (still raw input: the caller parses it) for a topic's payload, or null when the topic is not one destinations use. */
export function engineEventFrom(topic: string, payload: unknown, now: Date): EngineMapped {
  const p = obj(payload);
  if (!p) return null;
  // The topic header is not signed. A body that names its own topic must agree with it.
  const named = str(p.topic);
  if (named && named.toLowerCase() !== topic) return { rejected: "the body names a different topic than the header", code: "topic_mismatch", ...extractEngineIds(topic, p) };
  const a = archwayBlock(p);
  const common = {
    source: "server" as const, build: "engine-outbox",
    identity: { instance_id: a.clientId, session_id: a.sessionId },
    context: { ip: a.ip, user_agent: a.userAgent, click_ids: a.clickIds ?? {}, page_url: a.landingSite ?? str(p.order_status_url) },
    consent: a.consentScope ? { scope: a.consentScope } : undefined,
  };
  const ownConsent = !!a.consentScope;
  const at = eventTimeOf(topic, p, now);
  if (topic === "orders/paid") {
    const id = str(p.id);
    if (!id) return null;
    const currency = str(p.currency)?.toUpperCase();
    const minor = minorOf(p.totalMinor);
    const converted = currency ? toMinor(str(p.total_price), currency) : undefined;
    if (minor !== undefined && converted !== undefined && minor !== converted) {
      return { rejected: "order totals disagree", code: "order_amount_conflict", orderId: sanitizeEngineId(id) };
    }
    const value = minor ?? converted;
    const cart = readCartAttributes(p, Date.parse(at) || now.getTime());
    return { ownConsent, orderId: id, ...(cart.consentScope ? { cart } : {}), event: { ...common, event_id: `purchase_${id}`, event_name: "purchase", occurred_at: at, identity: { ...common.identity, user_id: str(obj(p.customer)?.id) }, traits: traitsOf(p), properties: { order_id: id, order_number: str(p.order_number) ?? str(p.number), currency, value_minor: value, order_total_minor: value, ...presentmentTotal(p, currency), checkout_id: str(p.checkout_token), items: lineItems(p, currency), ...discountCodes(p) } } };
  }
  if (topic === "refunds/create") {
    if (isShopifyRefundShape(p)) return mapShopifyRefund(p, common, ownConsent, at);
    const orderId = str(p.order_id) ?? str(p.id);
    if (!orderId) return null;
    const signedRefundId = str(p.refundId) ?? str(p.stripeRefundId) ?? str(p.refund_id);
    // Prefer per-refund `amountMinor` over legacy/cumulative `refundedMinor` so two partial refunds ($5 + $7) sum to $12 instead of $17.
    const perRefundMinor = minorOf(p.amountMinor);
    const value = perRefundMinor ?? minorOf(p.refundedMinor);
    // An orders/paid body sent under this topic has no refund in it. Without this check its event id would be refund_<order>_<something an attacker picks>.
    if (!signedRefundId && value === undefined) return { rejected: "a refund needs a refund id or a refunded amount in the body", code: "refund_missing_fields", orderId: sanitizeEngineId(orderId) };
    const stamp = str(p.updated_at) ?? str(p.processed_at);
    const refundId = signedRefundId ?? (stamp ? `t${stamp.replace(/[^0-9A-Za-z]/g, "")}` : `h${shortHash(p)}`);
    const currency = str(p.currency)?.toUpperCase();
    return { ownConsent, orderId, refundId, event: { ...common, event_id: `refund_${orderId}_${refundId}`, event_name: "refund", occurred_at: at, identity: { ...common.identity, user_id: str(obj(p.customer)?.id) }, traits: traitsOf(p), properties: { order_id: orderId, refund_id: refundId, currency, value_minor: value, ...(perRefundMinor !== undefined ? { refund_minor: perRefundMinor } : { cumulative_refund_minor: value }) } } };
  }
  if (topic === "customers/create") {
    const id = str(p.id);
    if (!id) return null;
    return { ownConsent, event: { ...common, event_id: `customer_${id}`, event_name: "customer_created", occurred_at: at, identity: { ...common.identity, user_id: id }, traits: traitsOf({ customer: p, email: p.email }), properties: { customer_id: id, accepts_marketing: p.accepts_marketing === true } } };
  }
  if (topic === "checkouts/abandoned") {
    const cart = str(p.cartId) ?? str(p.cart_id) ?? str(p.token);
    if (!cart) return null;
    return { ownConsent, event: { ...common, event_id: `checkout_abandoned_${cart}`, event_name: "checkout_abandoned", occurred_at: at, traits: traitsOf(p), properties: { cart_id: cart, checkout_id: str(p.checkoutId) ?? str(p.token) } } };
  }
  return null;
}

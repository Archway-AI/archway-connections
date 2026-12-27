// What the Shopify app's two sources may store. Contact details (email, first and last name) need marketing consent, and
// phone and postal address are never stored, whatever a pixel or an order sends. Other sources are not touched.
import { AD_ID_QUERY_PARAMS, CLICK_ID_QUERY_PARAMS, SHOPIFY_EVENT_ALIASES, type ArchwayEvent, type ConsentScope } from "@archwayai/connections-spec";
import { SHOPIFY_PIXEL_SOURCE_NAME, SHOPIFY_SHELL_SOURCE_NAME } from "./shopify-source-names.ts";

const CONTACT_TRAITS = ["email", "first_name", "last_name"] as const;
/** What Shopify's customer events convert to. The pixel's key is public, so anything else it sends is dropped. */
const PIXEL_PROPERTIES = ["currency", "value_minor", "order_total_minor", "items", "order_id", "checkout_id", "step", "collection_id", "title", "query"] as const;
const ITEM_FIELDS = ["item_id", "variant_id", "sku", "name", "brand", "category", "variant", "price_minor", "quantity"] as const;
const EMAIL_OR_PHONE = /@|%40|(\d[\s().-]*){7}/i;

/** A run of characters that an email address can have. */
const WORD = /[^\s/?#<>()"',;:]+/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** After one of these, a segment with a digit is an order, checkout or account key. */
const KEY_ROUTES = new Set(["checkouts", "orders", "activate", "reset"]);

/** Undoes percent encoding, also when it was applied twice. A malformed sequence is left as it is. */
function decoded(segment: string): string {
  let text = segment;
  for (let i = 0; i < 3; i++) {
    const next = text.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
    if (next === text) break;
    text = next;
  }
  return text;
}

/** An email address, or a long random key. Product and collection handles are lower case words joined by hyphens. */
function isPrivateSegment(segment: string): boolean {
  const text = decoded(segment);
  if (text.includes("@") || UUID.test(text) || /^[0-9a-f]{24,}$/i.test(text)) return true;
  if (text.length < 20 || !/^[\w=.~+-]+$/.test(text) || !/\d/.test(text) || !/[a-z]/i.test(text)) return false;
  return !text.includes("-") || (/[A-Z]/.test(text) && /[a-z]/.test(text));
}

/** Replaces the parts of a page path that name a person or open something of theirs. */
export function maskPath(address: string): string {
  const [, origin = "", path = address] = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)(.*)$/i.exec(address) ?? [];
  let route = false;
  const segments = path.split("/").map((segment, i, all) => {
    const key = route && segment.length >= 8 && /\d/.test(segment);
    route ||= KEY_ROUTES.has(segment) || (segment === "c" && all[i - 1] === "cart");
    return key || isPrivateSegment(segment) ? "redacted" : segment;
  });
  return origin.replace(/\/\/[^/]*@/, "//") + segments.join("/");
}

/** Whether a word has an `@`, also as `%40`, with text before it and a dotted name after it. It reads the word a fixed number of times. */
function isEmailWord(word: string): boolean {
  const at = word.slice(1).search(/@|%40/i) + 1;
  if (at === 0) return false;
  const domain = at + (word[at] === "@" ? 1 : 3);
  return word.lastIndexOf(".", word.length - 2) > domain;
}
const maskEmails = (value: unknown): unknown =>
  (typeof value === "string" ? value.replace(WORD, (word) => (isEmailWord(word) ? "redacted" : word)) : value);
const maskFields = <T extends object>(value: T): T => Object.fromEntries(Object.entries(value).map(([key, field]) => [key, maskEmails(field)])) as T;

/** What the store's pixel sends. Its key is public, so any other name or type is refused. */
const PIXEL_EVENT_NAMES = new Set([...Object.keys(SHOPIFY_EVENT_ALIASES), "consent_updated"]);

/** Why the pixel's key may not send this event, or null. `raw` is the event as received, `event` as parsed. */
export function pixelRefusal(raw: unknown, event: ArchwayEvent): { path: string; message: string } | null {
  const sent = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const name = typeof sent.event_name === "string" ? sent.event_name : "";
  const consent = name === "consent_updated";
  if (!PIXEL_EVENT_NAMES.has(name) || sent.event !== undefined || (sent.type !== undefined && !(consent && sent.type === "consent"))
    || ["identify", "alias", "group"].includes(event.type)) {
    return { path: "event_name", message: "not_a_pixel_event" };
  }
  // An order's ID is for the checkout that completed it: another event under it would make the real one a duplicate.
  // A refund comes from the store alone.
  const reserved = event.event_id.startsWith("refund_") || (event.event_id.startsWith("purchase_") && name !== "checkout_completed");
  if (reserved) return { path: "event_id", message: "reserved_event_id" };
  return null;
}

/** Campaign, ad and ad click parameters, which the consent gate then removes by their own rules. Any other part of a page address may be an access key or contact details. */
function isAttribution(pair: string): boolean {
  const name = pair.split("=", 1)[0]!.toLowerCase();
  return (name.startsWith("utm_") || AD_ID_QUERY_PARAMS.has(name) || CLICK_ID_QUERY_PARAMS.has(name)) && !/@|%40/.test(pair);
}

const pick = <T extends object>(value: T, keys: readonly string[]): T =>
  Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key))) as T;

function pageUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const [address = "", query = ""] = raw.split("#", 1)[0]!.split(/\?(.*)/s);
  const kept = query.split("&").filter(isAttribution);
  return kept.length > 0 ? `${maskPath(address)}?${kept.join("&")}` : maskPath(address);
}

export const isShopifyAppSource = (name: string): boolean => name === SHOPIFY_PIXEL_SOURCE_NAME || name === SHOPIFY_SHELL_SOURCE_NAME;

/** `scope` is the consent the event is stored under. */
export function restrictShopifyAppEvent(sourceName: string, event: ArchwayEvent, scope: ConsentScope): ArchwayEvent {
  if (!isShopifyAppSource(sourceName)) return event;
  const properties = { ...event.properties };
  delete properties.phone;
  if (scope !== "marketing") delete properties.email;
  if (typeof properties.title === "string") properties.title = maskEmails(properties.title) as string;
  if (Array.isArray(properties.items)) properties.items = properties.items.map((item) => maskFields(item as object));
  const restricted: ArchwayEvent = {
    ...event,
    traits: scope === "marketing" ? pick(event.traits, CONTACT_TRAITS) : {},
    properties,
    context: { ...event.context, page_url: pageUrl(event.context.page_url), referrer: pageUrl(event.context.referrer) },
  };
  if (sourceName !== SHOPIFY_PIXEL_SOURCE_NAME) return restricted;
  const kept = pick(properties, PIXEL_PROPERTIES);
  if (Array.isArray(kept.items)) kept.items = kept.items.map((item) => pick(item as object, ITEM_FIELDS));
  if (typeof kept.query === "string" && EMAIL_OR_PHONE.test(kept.query)) delete kept.query;
  const { page_url, referrer, ip, user_agent, click_ids } = restricted.context;
  return {
    ...restricted,
    properties: kept,
    context: { page_url, referrer, ip, user_agent, click_ids },
    // The pixel never names a customer: the paid order does.
    identity: { ...restricted.identity, user_id: null },
    integrations: undefined,
    segment_event: undefined,
  };
}

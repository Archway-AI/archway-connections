// What the Shopify app's two sources may store. Contact details (email, first and last name) need marketing consent, and
// phone and postal address are never stored, whatever a pixel or an order sends. Other sources are not touched.
import { CLICK_ID_QUERY_PARAMS, type ArchwayEvent, type ConsentScope } from "@archwayai/connections-spec";
import { SHOPIFY_PIXEL_SOURCE_NAME, SHOPIFY_SHELL_SOURCE_NAME } from "./shopify-source-names.ts";

const CONTACT_TRAITS = ["email", "first_name", "last_name"] as const;
/** What Shopify's customer events convert to. The pixel's key is public, so anything else it sends is dropped. */
const PIXEL_PROPERTIES = ["currency", "value_minor", "order_total_minor", "items", "order_id", "checkout_id", "step", "collection_id", "title", "query"] as const;
const ITEM_FIELDS = ["item_id", "variant_id", "sku", "name", "brand", "category", "variant", "price_minor", "quantity"] as const;
const EMAIL_OR_PHONE = /@|%40|(\d[\s().-]*){7}/i;

/** Campaign and ad click parameters. Any other part of a page address may be an access key or contact details. */
function isAttribution(pair: string): boolean {
  const name = pair.split("=", 1)[0]!.toLowerCase();
  return (name.startsWith("utm_") || CLICK_ID_QUERY_PARAMS.has(name)) && !/@|%40/.test(pair);
}

const pick = <T extends object>(value: T, keys: readonly string[]): T =>
  Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key))) as T;

function pageUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const [address = "", query = ""] = raw.split("#", 1)[0]!.split(/\?(.*)/s);
  const kept = query.split("&").filter(isAttribution);
  return kept.length > 0 ? `${address}?${kept.join("&")}` : address;
}

export const isShopifyAppSource = (name: string): boolean => name === SHOPIFY_PIXEL_SOURCE_NAME || name === SHOPIFY_SHELL_SOURCE_NAME;

/** `scope` is the consent the event is stored under. */
export function restrictShopifyAppEvent(sourceName: string, event: ArchwayEvent, scope: ConsentScope): ArchwayEvent {
  if (!isShopifyAppSource(sourceName)) return event;
  const properties = { ...event.properties };
  delete properties.phone;
  if (scope !== "marketing") delete properties.email;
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

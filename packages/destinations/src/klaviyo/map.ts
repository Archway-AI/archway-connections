// Klaviyo mapping: one Archway event to one Klaviyo request body. Pure, no I/O.
//
// Facts used here, all read 2026-12-06 from developers.klaviyo.com:
//   Create Event  POST https://a.klaviyo.com/api/events          https://developers.klaviyo.com/en/reference/create_event
//     body {data:{type:"event", attributes:{properties (required), time, value, value_currency, unique_id, metric{data{type:"metric",attributes{name}}}, profile{data{type:"profile",attributes}}}}}
//     metric name must be under 128 characters; time is ISO 8601, truncated to the second, after 1990 and at most 1 year ahead.
//   Events overview  https://developers.klaviyo.com/en/reference/events
//     an event needs at least one profile identifier; unique_id (1-255 chars) is the idempotency key: a repeat for the same profile and metric is
//     silently discarded (the request still answers 202). No time window is documented (UNVERIFIED: assume forever).
//   Create or Update Profile  POST https://a.klaviyo.com/api/profile-import   https://developers.klaviyo.com/en/reference/create_or_update_profile
//     body {data:{type:"profile", attributes:{email, phone_number, external_id, _kx, first_name, last_name, location{city, region, zip, country}, properties}}};
//     "setting a field to null will clear out the field", so this file never sends null: absent stays absent.
//   Profile identifiers  https://developers.klaviyo.com/en/reference/profiles
//     email, phone_number (E.164, e.g. +15005550006), external_id (not used for merging). Raw values, not hashed.
//     A phone-only profile fails when the account has no SMS set up (400).
//   Ecommerce event shapes  https://developers.klaviyo.com/en/docs/guide_to_integrating_a_platform_without_a_pre_built_klaviyo_integration
//     Viewed Product {ProductName, ProductID, SKU, Categories, URL, Brand, Price}; Added to Cart {AddedItem*, ItemNames, Items[] with ProductCategories};
//     Started Checkout {ItemNames, CheckoutURL, Categories, Items[] with ProductCategories};
//     Placed Order / Refunded Order {OrderId, Categories, ItemNames, Brands, DiscountCode, Items[] with Categories, Brand}.
//     Revenue goes in the top-level `value` (major units, a number) and `value_currency`, not in a `$value` property.
//   Consent  https://developers.klaviyo.com/en/docs/collect_email_and_sms_consent_via_api
//     marketing consent changes only through the subscription endpoints. Neither body here has a subscriptions field, so nothing here
//     subscribes anyone (inferred from the two request schemas). `accepts_marketing` on customer_created is ignored on purpose.
//
// Archway name -> Klaviyo:
//   product_view -> "Viewed Product"; product_added -> "Added to Cart"; checkout_started -> "Started Checkout";
//   purchase, purchase_observed -> "Placed Order" (same unique_id, so a browser and a server copy of one order collapse to one event);
//   refund -> "Refunded Order"; checkout_abandoned -> "Checkout Abandoned" (a custom metric, not a Klaviyo built-in);
//   fulfillment_created -> skipped; identify (or type "identify") and customer_created -> profile-import; anything else only via config.eventMap.
// Every item needs email, phone_number or external_id (= identity.user_id); without one it is skipped. `_kx` (the kx click id) is sent
// alongside when present, but is not counted as enough on its own (UNVERIFIED whether Klaviyo accepts _kx as the only identifier).
import { z } from "zod";
import { MoneyMappingSchema, regionOf, selectDestinationMoney, toE164 } from "@archwayai/connections-sdk";
import type { MapContext, MapResult } from "@archwayai/connections-sdk";
import { toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent, Item } from "@archwayai/connections-spec";

/** The newest GA revision on 2026-12-06 (https://developers.klaviyo.com/en/docs/changelog_). Stable revisions last one year. */
export const KLAVIYO_REVISION = "2026-10-15";

export const klaviyoConfig = z.object({
  /** Sent as the `revision` header on every call (required by Klaviyo). */
  revision: z.string().regex(/^\d{4}-\d{2}-\d{2}(\.[a-z]+)?$/).default(KLAVIYO_REVISION),
  /** Country calling code for phones written without one ("1" for US). Without it such phones are left out, since E.164 cannot be guessed. */
  phoneCountryCode: z.string().regex(/^[1-9]\d{0,2}$/).optional(),
  /** The shop's country (ISO 3166-1 alpha-2). Preferred over phoneCountryCode: it also resolves trunk prefixes (UK 0, Italian 0) per country. */
  defaultCountry: z.string().regex(/^[A-Za-z]{2}$/).optional(),
  /** Archway event name -> Klaviyo metric name; null skips the event. Overrides the default table. */
  eventMap: z.record(z.string(), z.string().min(1).max(127).nullable()).default({}),
  money: MoneyMappingSchema.optional(),
});
export type KlaviyoConfig = z.infer<typeof klaviyoConfig>;

export const DEFAULT_METRIC_NAMES: Readonly<Record<string, string | null>> = {
  product_view: "Viewed Product",
  product_added: "Added to Cart",
  checkout_started: "Started Checkout",
  purchase: "Placed Order",
  purchase_observed: "Placed Order",
  refund: "Refunded Order",
  checkout_abandoned: "Checkout Abandoned",
  fulfillment_created: null,
};
const PROFILE_EVENTS = new Set(["identify", "customer_created"]);
export const PROFILE_IMPORT = "profile-import";

type Json = string | number | boolean | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };
export type KlaviyoItem = { endpoint: "events" | "profile-import"; body: { data: Obj } };

/** Drops undefined, empty arrays and empty objects, so the body never carries a key Klaviyo would read as "clear this". */
function compact(o: Record<string, Json | undefined>): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || (Array.isArray(v) && v.length === 0)) continue;
    if (typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Klaviyo wants E.164: "+", the country calling code, then the number ("For API requests, use E.164", Klaviyo's accepted phone number formats, read 6 Dec 2026). A national number is completed with
 * the event's country, else config.defaultCountry, else config.phoneCountryCode (a calling code, "1"); with none of them it is left out, because Klaviyo would SMS whoever the guess lands on.
 */
export function klaviyoPhone(raw: string | undefined, countryCode: string | undefined, region?: string): string | undefined {
  return toE164(raw, { region, callingCode: countryCode });
}

function profileAttributes(event: ArchwayEvent, config: KlaviyoConfig): { attributes: Obj; matchInputs: string[] } | undefined {
  const t = event.traits;
  const email = t.email?.trim() || undefined;
  const phone_number = klaviyoPhone(t.phone, config.phoneCountryCode, regionOf(t.country, config.defaultCountry));
  const external_id = event.identity.user_id ?? undefined;
  const _kx = event.context.click_ids.kx || undefined;
  if (!email && !phone_number && !external_id) return undefined;
  const extra = Object.fromEntries(Object.entries(t.extra ?? {}).filter((e): e is [string, string | number | boolean] => e[1] !== null));
  const attributes = compact({
    email, phone_number, external_id, _kx,
    first_name: t.first_name, last_name: t.last_name,
    location: compact({ city: t.city, region: t.region, zip: t.postal_code, country: t.country }),
    properties: extra,
  });
  const matchInputs = [email && "email", phone_number && "phone_number", external_id && "external_id", _kx && "kx"].filter((n): n is string => !!n);
  return { attributes, matchInputs };
}

// The envelope validates known events' properties but keeps the raw object (schema defaults such as item quantity 1 do not land), and a custom
// event's properties are not checked at all. So money is used only when it is well formed.
const major = (minor: unknown, currency: unknown) =>
  Number.isSafeInteger(minor) && typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? toMajor(minor as number, currency) : undefined;
const unique = (values: (string | undefined)[]) => [...new Set(values.filter((v): v is string => !!v))];

function klaviyoItem(i: Item, currency: string | undefined, categoriesKey: "Categories" | "ProductCategories"): Obj {
  const quantity = i.quantity ?? 1;
  return compact({
    ProductID: i.item_id, SKU: i.sku, ProductName: i.name, Quantity: quantity,
    ItemPrice: major(i.price_minor, currency),
    RowTotal: major(i.price_minor === undefined ? undefined : i.price_minor * quantity, currency),
    [categoriesKey]: unique([i.category]),
    Brand: i.brand,
  });
}

type Props = { items?: Item[]; currency?: string; order_id?: string; coupon?: string; recovery_url?: string };
const lineItems = (p: Props, key: "Categories" | "ProductCategories") => (p.items ?? []).map((i) => klaviyoItem(i, p.currency, key));
const names = (p: Props) => unique((p.items ?? []).map((i) => i.name));
const categories = (p: Props) => unique((p.items ?? []).map((i) => i.category));

const order = (p: Props): Obj => compact({
  OrderId: p.order_id, Categories: categories(p), ItemNames: names(p), Brands: unique((p.items ?? []).map((i) => i.brand)),
  DiscountCode: p.coupon, Items: lineItems(p, "Categories"),
});
const checkout = (p: Props): Obj => compact({ ItemNames: names(p), CheckoutURL: p.recovery_url, Categories: categories(p), Items: lineItems(p, "ProductCategories") });

/** Event properties in Klaviyo's documented ecommerce shape, keyed by the Archway name (so an eventMap rename keeps the shape). */
const PROPERTY_SHAPES: Record<string, (p: Props, e: ArchwayEvent) => Obj> = {
  product_view: (p, e) => {
    const i = p.items?.[0];
    return compact({ ProductName: i?.name, ProductID: i?.item_id, SKU: i?.sku, Categories: unique([i?.category]), URL: e.context.page_url ?? undefined, Brand: i?.brand, Price: major(i?.price_minor, p.currency) });
  },
  product_added: (p) => {
    const i = p.items?.[0];
    return compact({
      AddedItemProductName: i?.name, AddedItemProductID: i?.item_id, AddedItemSKU: i?.sku, AddedItemCategories: unique([i?.category]),
      AddedItemPrice: major(i?.price_minor, p.currency), AddedItemQuantity: i?.quantity, ItemNames: names(p), Items: lineItems(p, "ProductCategories"),
    });
  },
  checkout_started: checkout,
  checkout_abandoned: checkout,
  purchase: order,
  purchase_observed: order,
  refund: order,
};

/** Any other event (custom names via eventMap, lead): its own scalar properties, money left to `value`. */
function scalarProperties(properties: Record<string, unknown>): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(properties)) {
    if (k === "value_minor" || k === "currency") continue;
    if (typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  return out;
}

type Route = { kind: "profile" } | { kind: "event"; metric: string } | { kind: "skip"; reason: string };

function route(event: ArchwayEvent, config: KlaviyoConfig): Route {
  const name = event.event_name;
  const override = Object.hasOwn(config.eventMap, name) ? config.eventMap[name] : undefined;
  if (override === null) return { kind: "skip", reason: `eventMap skips ${name}` };
  if (override) return { kind: "event", metric: override };
  if (event.type === "identify" || PROFILE_EVENTS.has(name)) return { kind: "profile" };
  if (Object.hasOwn(DEFAULT_METRIC_NAMES, name)) {
    const metric = DEFAULT_METRIC_NAMES[name];
    return metric ? { kind: "event", metric } : { kind: "skip", reason: `${name} is not sent to Klaviyo` };
  }
  return { kind: "skip", reason: `no Klaviyo metric for ${name}; name it in eventMap` };
}

export function mapKlaviyo(event: ArchwayEvent, ctx: MapContext<KlaviyoConfig>): MapResult {
  const r = route(event, ctx.config);
  if (r.kind === "skip") return r;
  const profile = profileAttributes(event, ctx.config);
  if (!profile) return { kind: "skip", reason: "no profile identifier (email, phone_number or external_id)" };
  if (r.kind === "profile") {
    const item: KlaviyoItem = { endpoint: "profile-import", body: { data: { type: "profile", attributes: profile.attributes } } };
    return { kind: "item", item, matchInputs: profile.matchInputs, vendorEventName: PROFILE_IMPORT };
  }
  const money = selectDestinationMoney(event, ctx.config.money);
  if (money.kind === "skip") return money;
  const p = money.event.properties as Props & { value_minor?: number };
  const shape = Object.hasOwn(PROPERTY_SHAPES, event.event_name) ? PROPERTY_SHAPES[event.event_name] : undefined;
  const value = major(p.value_minor, p.currency);
  const attributes = compact({
    properties: shape ? shape(p, money.event) : scalarProperties(money.event.properties),
    time: event.occurred_at,
    value,
    value_currency: value === undefined ? undefined : p.currency,
    unique_id: event.event_id,
    metric: { data: { type: "metric", attributes: { name: r.metric } } },
    profile: { data: { type: "profile", attributes: profile.attributes } },
  });
  // `properties` is required by Create Event even when there is nothing to say.
  attributes.properties ??= {};
  const item: KlaviyoItem = { endpoint: "events", body: { data: { type: "event", attributes } } };
  return { kind: "item", item, matchInputs: profile.matchInputs, vendorEventName: r.metric };
}

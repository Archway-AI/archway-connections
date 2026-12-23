import { CLICK_ID_KEYS, type ArchwayEvent } from "./event.ts";
import { COMMERCE_AMOUNTS, PROVIDER_AMOUNTS, TRAIT_ALIASES } from "./field-definitions.ts";
import { formatMinor } from "./money.ts";
import { CANONICAL_EVENT_NAMES, EVENT_REGISTRY } from "./names.ts";

export type EventField = {
  path: string;
  name: string;
  aliases: readonly string[];
  aliasEvents?: readonly string[];
  description: string;
  type: string;
  privacy: "metadata" | "pseudonymous" | "personal" | "marketing" | "sensitive" | "unclassified";
  events?: readonly string[];
  unit?: string;
  currency?: string;
  majorAliases?: readonly string[];
  role?: string;
  sourceMappings?: readonly (typeof PROVIDER_AMOUNTS)[number][];
  webhookEvents?: readonly string[];
};

type Options = Partial<Omit<EventField, "path" | "description">>;
function field(path: string, description: string, options: Options = {}): EventField {
  return { path, name: path.split(".").at(-1)!, type: "string", aliases: [], privacy: "metadata", description, ...options };
}

const object = { type: "object" };
const personal = { privacy: "personal" } as const;
const identifier = { privacy: "pseudonymous", role: "identifier" } as const;
const nullable = { type: "string|null" };
const amount = { type: "integer", unit: "minor", currency: "properties.currency", role: "measure" };
const open = { type: "object", privacy: "unclassified" } as const;

const envelope = [
  field("protocol_version", "Wire contract revision."),
  field("event_id", "Unique event identifier used for deduplication within a tenant. Browser and server can share it.", { ...identifier, aliases: ["messageId", "id"] }),
  field("type", "Call kind, such as identify, group or track."),
  field("event_name", "Canonical action. Count verified purchase events once. Exclude purchase_observed browser observations from authoritative sales.", { aliases: ["event"], role: "dimension" }),
  field("segment_event", "Original Segment track label before event name normalization.", { privacy: "unclassified" }),
  field("occurred_at", "Producer event time with UTC offset, before collector clock correction.", { aliases: ["timestamp", "originalTimestamp"], role: "timestamp" }),
  field("sent_at", "Time the producer flushed the event.", { aliases: ["sentAt"], role: "timestamp" }),
  field("tenant_id", "Tenant assigned by the collector from the authenticated source. Producer values are ignored.", { ...identifier, role: "isolation" }),
  field("source", "Origin channel, such as server, web, ios or android. Authority also requires trusted ingestion."),
  field("environment", "Test, preview or production environment."),
  field("build", "Producer build identifier."),
  field("identity", "Identifiers supplied with this event. Resolved CDP profile IDs are separate.", { ...object, ...identifier }),
  field("identity.instance_id", "Anonymous visitor identifier for a browser or app installation. Can persist after login. Separate from the device, session and resolved profile.", {
    ...identifier, ...nullable, name: "anonymous_id", aliases: ["anonymous_id", "anonymousId", "identity.anonymous_id", "identity.anonymousId", "instance_id", "clientId", "client_id"],
  }),
  field("identity.user_id", "Logged-in user ID from the source application, distinct from the CDP profile ID.", { ...identifier, ...nullable, aliases: ["userId", "user_id"] }),
  field("identity.session_id", "A single visit or session. Multiple sessions may share an anonymous ID.", { ...identifier, ...nullable, aliases: ["sessionId", "session_id"] }),
  field("traits", "Profile attributes subject to consent.", { ...object, ...personal }),
  ...Object.entries({
    email: "Email address", phone: "Telephone number", first_name: "Given name", last_name: "Family name",
    city: "City", region: "State or province", postal_code: "Postal code", country: "Country", birthdate: "Date of birth", gender: "Gender",
  }).map(([key, label]) => field("traits." + key, label + " of the person.", {
    ...personal, aliases: Object.keys(TRAIT_ALIASES).filter((alias) => TRAIT_ALIASES[alias] === key),
  })),
  field("traits.extra", "Source-defined profile attributes. Classify each key before use.", { ...open, ...personal }),
  field("context", "Capture context, which can contain identifiers and personal data.", open),
  ...Object.entries({
    page_url: "Page URL at capture", page_path: "Page path", title: "Document title", referrer: "Referring URL",
    referrer_origin: "Origin of the referring page", user_agent: "Client user agent", ip: "Network address from the server",
    locale: "Language and locale", timezone: "Client time zone",
  }).map(([key, label]) => field("context." + key, label + ".", { ...nullable, ...personal })),
  field("context.campaign", "Campaign attribution parameters.", open),
  ...["source", "medium", "name", "term", "content"].map((key) => field("context.campaign." + key, "Attribution campaign " + key + ".", { privacy: "unclassified" })),
  ...Object.entries({
    utm_id: "Campaign ID from the utm_id parameter", ad_id: "Ad ID from the ad platform", adset_id: "Ad set ID from the ad platform",
    campaign_id: "Ad platform campaign ID", placement: "Ad placement",
  }).map(([key, label]) => field("context.campaign." + key, label + ". Kept only with analytics consent. A malformed value is dropped.", { privacy: "unclassified" })),
  field("context.touch", "The visit or campaign URL this event belongs to. Kept only with analytics consent. A malformed touch is dropped.", open),
  field("context.touch.id", "Touch ID, new for each visit or campaign URL.", identifier),
  field("context.touch.at", "Time the touch began, with UTC offset.", { role: "timestamp" }),
  field("context.touch.landing_path", "Landing path of the touch, without a query string.", personal),
  field("context.touch.referrer_origin", "Origin of the page that referred the touch.", personal),
  field("context.click_ids", "Attribution identifiers filtered by consent.", open),
  ...CLICK_ID_KEYS.map((key) => key === "ga" ? field("context.click_ids.ga", "Analytics client ID.", identifier)
    : field("context.click_ids." + key, "Marketing attribution identifier (" + key + ").", { privacy: "marketing" })),
  field("context.device", "Device metadata and push registration.", { ...object, ...personal }),
  field("context.device.id", "Device identifier. Keep distinct from the anonymous visitor ID.", identifier),
  field("context.device.platform", "Device platform."),
  field("context.device.os_version", "Device operating system version."),
  field("context.device.app_version", "Installed application version."),
  field("context.device.push_token", "Push routing token. Exclude from analytics.", { privacy: "sensitive" }),
  field("context.device.push_permission", "Operating system notification permission, separate from marketing consent.", personal),
  field("context.library", "Producing SDK.", object),
  field("context.library.name", "SDK name."),
  field("context.library.version", "SDK version."),
  field("integrations", "Per-event destination restrictions. Cannot grant consent.", object),
  field("consent", "Capture-time privacy choices.", { ...object, ...personal }),
  ...Object.entries({
    scope: "Captured consent scope before restrictions", policy_revision: "Consent policy version",
    analytics_storage: "Analytics storage permission", ad_storage: "Advertising storage permission",
    ad_user_data: "Permission to share advertising user data", ad_personalization: "Personalized ads permission",
    region: "Consent jurisdiction",
  }).map(([key, label]) => field("consent." + key, label + ".", personal)),
  field("consent.gpc", "Global Privacy Control signal.", { ...personal, type: "boolean" }),
  field("properties", "Event-specific attributes. Custom keys are open and require their own definitions.", open),
];

function property(key: string, description: string, options: Options = {}): EventField {
  const root = key.split("[]")[0]!;
  const events = CANONICAL_EVENT_NAMES.filter((name) => Object.hasOwn(EVENT_REGISTRY[name].properties.shape, root));
  const sourceMappings = PROVIDER_AMOUNTS.filter((mapping) => mapping.key === key);
  const webhookEvents = [];
  if (["order_id", "customer_id", "provider", "currency", "value_minor", "items", "subtotal_minor", "order_total_minor"].includes(root)) webhookEvents.push("order_completed");
  if (["order_id", "customer_id", "provider", "currency", "value_minor", "refund_id", "refund_minor"].includes(root)) webhookEvents.push("order_refunded");
  return field("properties." + key, description, {
    events, ...options,
    ...(sourceMappings.length ? { sourceMappings } : {}),
    ...(webhookEvents.length ? { webhookEvents } : {}),
  });
}

const commerce = [
  property("currency", "Three-letter currency code. Group all monetary sums by currency. Never add different currencies.", { role: "dimension" }),
  property("value_minor", "Legacy event value with source-dependent meaning. Never assume it is merchandise revenue, order total or refund. Do not sum it with named amounts.", { ...amount, name: "event_value", role: "legacy", aliases: ["value"], majorAliases: ["value"] }),
  ...COMMERCE_AMOUNTS.map(({ key, name, aliases, description }) => property(key, description, {
    ...amount, name, aliases: [...aliases], majorAliases: [...aliases], role: key === "cumulative_refund_minor" ? "snapshot" : "measure",
  })),
  property("items", "Products in the event.", { type: "array", aliases: ["products"] }),
  property("items[].price_minor", "Unit price of one item before multiplying by quantity. Segment products[].price is in major units.", {
    ...amount, name: "unit_price", aliases: ["unit_price_minor", "items[].unit_price_minor", "products[].price"], majorAliases: ["products[].price"],
  }),
  property("items[].quantity", "Count of units of this item. Defaults to one.", { type: "integer", unit: "count" }),
  property("items[].item_id", "Product identifier on a line item.", { aliases: ["products[].product_id"] }),
  property("items[].variant_id", "Product variant identifier on a line item."),
  property("items[].sku", "Stock keeping unit."),
  property("items[].name", "Product display name."),
  property("items[].brand", "Product brand."),
  property("items[].category", "Product category."),
  property("items[].variant", "Product variant label."),
];

const attributes = [
  property("coupon", "Applied or removed coupon code.", { privacy: "unclassified", aliases: ["coupon_id"], aliasEvents: ["coupon_applied", "coupon_removed"] }),
  property("order_id", "Order identifier used to reconcile sale and refund events.", { ...identifier, aliases: ["orderId"] }),
  property("group_id", "Account or organization ID associated with the person.", { ...identifier, aliases: ["groupId", "group_id"] }),
  property("previous_id", "Previous identifier in an identity alias call.", { ...identifier, aliases: ["previousId", "previous_id"] }),
  property("variant_id", "Assigned experiment variant.", { aliases: ["variation_id"] }),
  property("accepts_marketing", "Source-reported marketing preference, separate from event consent.", { ...personal, type: "boolean" }),
  property("duration_s", "Video duration.", { type: "number", unit: "seconds" }),
  property("percent", "Video playback progress from zero to 100.", { type: "number", unit: "percent" }),
  property("rating", "Product review rating from one to five.", { type: "integer", unit: "stars" }),
  property("score", "Customer support feedback score.", { type: "integer", ...personal }),
  property("verified_buyer", "Review author has a verified purchase.", { type: "boolean", ...personal }),
  property("is_holdout", "Assignment to the experiment holdout population.", { type: "boolean", ...personal }),
  property("recovery_url", "Link to resume an abandoned checkout. Exclude from analytics.", { privacy: "sensitive" }),
  property("eligible_at", "Time the review request becomes eligible.", { role: "timestamp" }),
  ...Object.entries({
    checkout_id: "Checkout", cart_id: "Shopping cart", wishlist_id: "Wishlist", refund_id: "Refund transaction",
    customer_id: "Customer in the source system", message_id: "Delivered message, distinct from the event", journey_run_id: "Journey execution",
    review_id: "Product review", question_id: "Product question", answer_id: "Product answer", ticket_id: "Support ticket",
    fulfillment_id: "Fulfillment or shipment", return_id: "Order return", subscription_id: "Subscription. Removed below the identity-linking consent scope",
  }).map(([key, label]) => property(key, label + " identifier.", identifier)),
  property("tracking_number", "Carrier tracking number for a shipment. Links to a delivery address, so treat it as personal.", { ...personal }),
  property("tracking_url", "Carrier tracking link for a shipment. Exclude from analytics.", { privacy: "sensitive" }),
  property("new_price_minor", "Price after a drop, per unit. Compare only with previous_price_minor in the same currency.", amount),
  property("previous_price_minor", "Price before a drop, per unit.", amount),
  property("next_charge_at", "Time of the next subscription charge, with UTC offset.", { role: "timestamp" }),
  property("interval_count", "Number of billing intervals between subscription charges.", { type: "integer", unit: "count" }),
  property("keyword", "Keyword in an inbound text message. The message body is never stored.", { privacy: "unclassified" }),
  ...Object.entries({
    name: "Page or screen name", category: "Page or screen category", title: "Displayed content title", query: "User search query",
    file_name: "Downloaded file name", url: "Clicked or downloaded URL", comment: "Customer support feedback", reason: "Reason supplied for this action",
  }).map(([key, label]) => property(key, label + ".", { privacy: "unclassified" })),
  ...Object.entries({
    collection_id: "Product collection ID", list_id: "Product or subscription list ID, depending on event", list_name: "Product list name",
    promotion_id: "Promotion ID", promotion_name: "Promotion label", creative: "Promotion creative", slot: "Promotion placement",
    step: "Checkout stage", form_id: "Form ID", form_name: "Form name", method: "Sign-up or login method",
    content_id: "Content ID", content_type: "Content format", video_id: "Video ID", provider: "Video or messaging service",
    file_extension: "Downloaded file extension", channel: "Messaging or support channel", campaign_id: "Messaging campaign ID",
    flow_id: "Messaging flow ID", journey_id: "Customer journey ID", step_id: "Journey step ID", template_id: "Message template ID",
    link_id: "Clicked message link ID", bounce_type: "Delivery failure category", platform: "Push registration platform",
    app_version: "Application version for push registration", experiment_id: "Experiment ID", flag_key: "Feature flag key",
    assignment_source: "Origin of the experiment assignment", product_id: "Product referenced by a review or question",
    status: "Support ticket status", priority: "Support ticket priority", carrier: "Shipping carrier",
    interval: "Subscription billing interval, such as month", error_code: "Provider error code for a failed delivery or payment",
  }).map(([key, label]) => property(key, label + ".")),
];

/** Privacy labels describe data sensitivity. The consent gate and configured taxonomy govern actual use. */
export const EVENT_FIELD_CATALOG: readonly EventField[] = [...envelope, ...commerce, ...attributes];

export function lookupEventFields({ field, event_name }: { field?: string; event_name?: string } = {}): EventField[] {
  const result: EventField[] = [];
  for (const entry of EVENT_FIELD_CATALOG) {
    const webhook = event_name && entry.webhookEvents?.includes(event_name);
    if (event_name && entry.events && !entry.events.includes(event_name) && !webhook) continue;
    const scoped = webhook || (event_name && entry.aliasEvents && !entry.aliasEvents.includes(event_name))
      ? { ...entry, aliases: [], ...(entry.majorAliases ? { majorAliases: [] } : {}) }
      : entry;
    if (field !== undefined) {
      const prefix = entry.path.split(".")[0] + ".";
      const alias = (prefix === "properties." || prefix === "traits.") && field.startsWith(prefix) ? field.slice(prefix.length) : field;
      const provider = entry.sourceMappings?.some((mapping) => mapping.path === field && (!event_name || mapping.event === event_name));
      if (!provider && entry.path !== field && entry.name !== field && entry.path.split(".").at(-1) !== field &&
          !scoped.aliases.includes(alias)) continue;
    }
    result.push(scoped);
  }
  return result;
}

/** Read-only decimal projections of named event amounts. No implicit currency, arithmetic or backfill. */
export function moneyView({ event_name, properties }: Pick<ArchwayEvent, "event_name" | "properties">) {
  const result: Partial<Record<(typeof COMMERCE_AMOUNTS)[number]["name"], string>> = {};
  const currency = properties.currency;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return result;
  for (const { key, name, events } of COMMERCE_AMOUNTS) {
    const value = properties[key];
    const applies = events.some((event) => event === event_name) ||
      PROVIDER_AMOUNTS.some((mapping) => mapping.event === event_name && mapping.key === key);
    if (applies && typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      result[name] = formatMinor(value, currency);
    }
  }
  return result;
}

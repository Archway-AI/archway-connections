// The event vocabulary. One table: each canonical name, its family, and the schema of its properties (checked at the boundary).
// Names outside the table are allowed as custom events (properties unchecked); destinations skip them unless a mapping override names them.
import { z } from "zod";
import { sanitizeIdentityId } from "./taxonomy.ts";

const currency = z.string().regex(/^[A-Z]{3}$/);
const minor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const id = z.string().min(1).max(128);
const sanitizedOptionalId = z.string().max(128).optional().transform((v) => (v === undefined ? undefined : (sanitizeIdentityId(v) ?? undefined)));

export const Item = z.object({
  item_id: id,
  variant_id: id.optional(),
  sku: z.string().max(128).optional(),
  name: z.string().max(512).optional(),
  brand: z.string().max(128).optional(),
  category: z.string().max(256).optional(),
  variant: z.string().max(256).optional(),
  price_minor: minor.optional(),
  quantity: z.number().int().min(1).max(100000).default(1),
});
export type Item = z.infer<typeof Item>;

const money = { currency: currency.optional(), value_minor: minor.optional() };
const base = z.object({}).passthrough();
const withItems = base.extend({ ...money, items: z.array(Item).max(200).optional() });
const checkout = withItems.extend({
  checkout_id: id.optional(), coupon: z.string().max(128).optional(), step: z.string().max(64).optional(),
  order_total_minor: minor.optional(), subtotal_minor: minor.optional(), shipping_minor: minor.optional(),
  tax_minor: minor.optional(), discount_minor: minor.optional(),
});
const order = checkout.extend({ order_id: id, currency, value_minor: minor, revenue_minor: minor.optional() });
const promotion = base.extend({ promotion_id: id.optional(), promotion_name: z.string().max(256).optional(), creative: z.string().max(256).optional(), slot: z.string().max(128).optional() });
const messagingChannel = z.enum(["email", "sms", "whatsapp", "push", "in_app", "feed"]);
const messaging = base.extend({
  channel: messagingChannel.optional(),
  message_id: id.optional(),
  campaign_id: id.optional(),
  flow_id: id.optional(),
  journey_id: id.optional(),
  journey_run_id: id.optional(),
  step_id: id.optional(),
  template_id: id.optional(),
  provider: z.string().max(64).optional(),
});
// Commerce and fulfillment events that archway-campaigns flows start from. Each belongs to one order, so the order id is required.
const orderEvent = withItems.extend({ order_id: id, customer_id: id.optional(), reason: z.string().max(256).optional() });
const shipment = orderEvent.extend({
  fulfillment_id: id.optional(), carrier: z.string().max(128).optional(), tracking_number: z.string().max(128).optional(), tracking_url: z.string().max(2048).optional(),
});
const orderReturn = orderEvent.extend({ return_id: id.optional() });
const stockWatch = withItems.extend({ product_id: id.optional(), channel: messagingChannel.optional() });
const priceDrop = withItems.extend({ product_id: id.optional(), new_price_minor: minor.optional(), previous_price_minor: minor.optional() });
const sms = messaging.extend({ keyword: z.string().max(64).optional(), reason: z.string().max(256).optional() });
// The consent gate removes `subscription_id` below the identity-linking scope, so it is optional.
const subscription = withItems.extend({
  subscription_id: id.optional(), customer_id: id.optional(), interval: z.string().max(32).optional(),
  interval_count: z.number().int().min(1).max(1000).optional(), next_charge_at: z.iso.datetime({ offset: true }).optional(),
  reason: z.string().max(256).optional(),
});
const review = base.extend({
  review_id: id.optional(),
  product_id: id.optional(),
  order_id: id.optional(),
  rating: z.number().int().min(1).max(5).optional(),
  verified_buyer: z.boolean().optional(),
});
const ticket = base.extend({
  ticket_id: id,
  channel: z.string().max(64).optional(),
  order_id: id.optional(),
  customer_id: id.optional(),
  status: z.string().max(64).optional(),
  priority: z.string().max(32).optional(),
});

export type Family = "page" | "commerce" | "lifecycle" | "content" | "system" | "messaging" | "experiment" | "reviews" | "support";
type Def = { family: Family; properties: z.ZodType };

export const EVENT_REGISTRY = {
  // Page & Screen (2)
  page_view: { family: "page", properties: base },
  screen_view: { family: "page", properties: base.extend({ name: z.string().max(256).optional(), category: z.string().max(256).optional() }) },
  // Commerce (19)
  product_view: { family: "commerce", properties: withItems },
  collection_view: { family: "commerce", properties: base.extend({ collection_id: id.optional(), title: z.string().optional() }) },
  product_list_item_selected: { family: "commerce", properties: withItems.extend({ list_id: id.optional(), list_name: z.string().max(256).optional() }) },
  promotion_viewed: { family: "commerce", properties: promotion },
  promotion_selected: { family: "commerce", properties: promotion },
  search: { family: "commerce", properties: base.extend({ query: z.string().max(512).optional() }) },
  product_added: { family: "commerce", properties: withItems },
  product_removed: { family: "commerce", properties: withItems },
  product_added_to_wishlist: { family: "commerce", properties: withItems.extend({ wishlist_id: id.optional() }) },
  cart_view: { family: "commerce", properties: withItems },
  coupon_applied: { family: "commerce", properties: base.extend({ coupon: z.string().max(128), cart_id: id.optional(), currency: currency.optional(), discount_minor: minor.optional() }) },
  coupon_removed: { family: "commerce", properties: base.extend({ coupon: z.string().max(128), cart_id: id.optional() }) },
  checkout_started: { family: "commerce", properties: checkout },
  checkout_step: { family: "commerce", properties: checkout },
  /** The browser's report that an order completed. Not authoritative for money. */
  purchase_observed: { family: "commerce", properties: order },
  /** The server's verified paid order. Authoritative. */
  purchase: { family: "commerce", properties: order },
  refund: { family: "commerce", properties: withItems.extend({ order_id: id, currency, value_minor: minor, refund_id: id.optional(), refund_minor: minor.optional(), cumulative_refund_minor: minor.optional() }) },
  checkout_abandoned: { family: "commerce", properties: checkout.extend({ cart_id: id.optional(), recovery_url: z.string().max(2048).optional() }) },
  fulfillment_created: { family: "commerce", properties: base.extend({ order_id: id }) },
  // Commerce, fulfillment and back in stock (14 — archway-campaigns flow triggers)
  ordered_product: { family: "commerce", properties: orderEvent },
  order_cancelled: { family: "commerce", properties: orderEvent },
  order_partially_fulfilled: { family: "commerce", properties: shipment },
  order_fulfilled: { family: "commerce", properties: shipment },
  shipment_in_transit: { family: "commerce", properties: shipment },
  out_for_delivery: { family: "commerce", properties: shipment },
  order_delivered: { family: "commerce", properties: shipment },
  delivery_exception: { family: "commerce", properties: shipment },
  return_requested: { family: "commerce", properties: orderReturn },
  return_completed: { family: "commerce", properties: orderReturn },
  subscribed_to_back_in_stock: { family: "commerce", properties: stockWatch },
  back_in_stock_notified: { family: "commerce", properties: stockWatch },
  back_in_stock_ready: { family: "commerce", properties: stockWatch },
  price_dropped: { family: "commerce", properties: priceDrop },
  // Lifecycle (5 + 9 subscription events)
  customer_created: { family: "lifecycle", properties: base.extend({ customer_id: id.optional(), accepts_marketing: z.boolean().optional() }) },
  lead: { family: "lifecycle", properties: base.extend({ form_id: z.string().max(128).optional(), ...money }) },
  sign_up: { family: "lifecycle", properties: base.extend({ method: z.string().max(64).optional() }) },
  user_logged_in: { family: "lifecycle", properties: base.extend({ method: z.string().max(64).optional() }) },
  form_submitted: { family: "lifecycle", properties: base.extend({ form_id: id, form_name: z.string().max(256).optional() }) },
  subscription_created: { family: "lifecycle", properties: subscription },
  subscription_renewed: { family: "lifecycle", properties: subscription },
  subscription_upcoming_charge: { family: "lifecycle", properties: subscription },
  subscription_paused: { family: "lifecycle", properties: subscription },
  subscription_resumed: { family: "lifecycle", properties: subscription },
  subscription_skipped: { family: "lifecycle", properties: subscription },
  subscription_swapped: { family: "lifecycle", properties: subscription },
  subscription_cancelled: { family: "lifecycle", properties: subscription },
  subscription_payment_failed: { family: "lifecycle", properties: subscription.extend({ error_code: z.string().max(64).optional() }) },
  // Content (5)
  content_view: { family: "content", properties: base.extend({ content_id: id.optional(), content_type: z.string().max(64).optional() }) },
  video_started: { family: "content", properties: base.extend({ video_id: id, title: z.string().max(512).optional(), provider: z.string().max(128).optional(), duration_s: z.number().min(0).optional() }) },
  video_progress: { family: "content", properties: base.extend({ video_id: id, percent: z.number().min(0).max(100), title: z.string().max(512).optional(), provider: z.string().max(128).optional() }) },
  video_completed: { family: "content", properties: base.extend({ video_id: id, title: z.string().max(512).optional(), provider: z.string().max(128).optional(), duration_s: z.number().min(0).optional() }) },
  file_downloaded: { family: "content", properties: base.extend({ file_name: z.string().max(512), file_extension: z.string().max(32).optional(), url: z.string().max(2048).optional() }) },
  // System (4)
  identify: { family: "system", properties: base },
  group: { family: "system", properties: base.extend({ group_id: id.optional() }) },
  alias: { family: "system", properties: base.extend({ previous_id: sanitizedOptionalId }) },
  consent_updated: { family: "system", properties: base },
  // Messaging (12 — archway-campaigns & JourneyEngine omnichannel email/SMS/push/in-app/feed)
  message_sent: { family: "messaging", properties: messaging },
  message_delivered: { family: "messaging", properties: messaging },
  message_impression: { family: "messaging", properties: messaging },
  message_opened: { family: "messaging", properties: messaging },
  message_clicked: { family: "messaging", properties: messaging.extend({ url: z.string().max(2048).optional(), link_id: id.optional() }) },
  message_dismissed: { family: "messaging", properties: messaging.extend({ reason: z.string().max(128).optional() }) },
  message_bounced: { family: "messaging", properties: messaging.extend({ bounce_type: z.enum(["hard", "soft", "block"]).optional(), reason: z.string().max(256).optional() }) },
  message_complained: { family: "messaging", properties: messaging },
  message_unsubscribed: { family: "messaging", properties: messaging.extend({ list_id: id.optional(), reason: z.string().max(256).optional() }) },
  message_retracted: { family: "messaging", properties: messaging.extend({ reason: z.string().max(128).optional() }) },
  // SMS and WhatsApp (7). The message body is never a property, so a reply carries only its keyword.
  sms_opt_in: { family: "messaging", properties: sms },
  sms_double_opt_in_sent: { family: "messaging", properties: sms },
  sms_double_opt_in_confirmed: { family: "messaging", properties: sms },
  sms_opt_out: { family: "messaging", properties: sms },
  sms_reply_received: { family: "messaging", properties: sms },
  sms_keyword_received: { family: "messaging", properties: sms.extend({ keyword: z.string().min(1).max(64) }) },
  sms_failed_delivery: { family: "messaging", properties: sms.extend({ error_code: z.string().max(64).optional() }) },
  push_token_registered: { family: "messaging", properties: base.extend({ platform: z.enum(["ios", "android", "web"]).optional(), app_version: z.string().max(64).optional() }) },
  push_token_revoked: { family: "messaging", properties: base.extend({ platform: z.enum(["ios", "android", "web"]).optional(), reason: z.string().max(128).optional() }) },
  // Experiment (1 — holdouts & feature/journey splits)
  experiment_exposed: { family: "experiment", properties: base.extend({ experiment_id: id, variant_id: id, flag_key: z.string().max(128).optional(), is_holdout: z.boolean().optional(), assignment_source: z.string().max(64).optional() }) },
  // Reviews (9 — P5-REV)
  review_submitted: { family: "reviews", properties: review },
  review_published: { family: "reviews", properties: review },
  review_rejected: { family: "reviews", properties: review.extend({ reason: z.string().max(256).optional() }) },
  review_replied: { family: "reviews", properties: review },
  review_flagged_1star: { family: "reviews", properties: review },
  question_submitted: { family: "reviews", properties: base.extend({ question_id: id.optional(), product_id: id.optional() }) },
  question_answered: { family: "reviews", properties: base.extend({ question_id: id.optional(), answer_id: id.optional(), product_id: id.optional() }) },
  review_request_eligible: { family: "reviews", properties: base.extend({ order_id: id, customer_id: id.optional(), eligible_at: z.iso.datetime({ offset: true }).optional() }) },
  review_request_ineligible: { family: "reviews", properties: base.extend({ order_id: id, customer_id: id.optional(), reason: z.string().max(128).optional() }) },
  // Support (4 — P3-CX / P6-INBOX)
  ticket_created: { family: "support", properties: ticket },
  ticket_replied: { family: "support", properties: ticket },
  ticket_resolved: { family: "support", properties: ticket },
  csat_submitted: { family: "support", properties: ticket.extend({ score: z.number().int().min(1).max(5), comment: z.string().max(2048).optional() }) },
} satisfies Record<string, Def>;

export type KnownEventName = keyof typeof EVENT_REGISTRY;
export const CANONICAL_EVENT_NAMES = Object.keys(EVENT_REGISTRY) as KnownEventName[];
export const PROPERTY_SCHEMAS: Record<string, z.ZodType | undefined> = Object.fromEntries(Object.entries(EVENT_REGISTRY).map(([k, v]) => [k, v.properties]));
export const familyOf = (name: string): Family | "custom" => (EVENT_REGISTRY as Record<string, Def | undefined>)[name]?.family ?? "custom";
export const isKnownEvent = (name: string): name is KnownEventName => Object.hasOwn(EVENT_REGISTRY, name);

/** Shopify customer-event names (and the engine's collector) to canonical names. The pixel's Shopify layer sends these. */
export const SHOPIFY_EVENT_ALIASES: Record<string, KnownEventName> = {
  page_viewed: "page_view",
  product_viewed: "product_view",
  collection_viewed: "collection_view",
  search_submitted: "search",
  product_added_to_cart: "product_added",
  product_removed_from_cart: "product_removed",
  cart_viewed: "cart_view",
  checkout_started: "checkout_started",
  checkout_contact_info_submitted: "checkout_step",
  checkout_address_info_submitted: "checkout_step",
  checkout_shipping_info_submitted: "checkout_step",
  payment_info_submitted: "checkout_step",
  checkout_completed: "purchase_observed",
};

/** Archway Pixel (`@archwayai/pixel`) event names to canonical Connections names. */
export const PIXEL_EVENT_ALIASES: Record<string, KnownEventName> = {
  product_viewed: "product_view",
  product_list_viewed: "collection_view",
  search_submitted: "search",
  cart_viewed: "cart_view",
  checkout_contact_info_submitted: "checkout_step",
  checkout_address_info_submitted: "checkout_step",
  checkout_shipping_info_submitted: "checkout_step",
  payment_info_submitted: "checkout_step",
  user_signed_up: "sign_up",
  lead_submitted: "lead",
  refund_issued: "refund",
  consent_changed: "consent_updated",
};

/** Segment spec display names (analytics-next / analytics-swift / analytics-kotlin / server SDKs) to canonical Connections names. */
export const SEGMENT_EVENT_ALIASES: Record<string, KnownEventName> = {
  "page viewed": "page_view",
  "screen viewed": "screen_view",
  "product viewed": "product_view",
  "product list viewed": "collection_view",
  "products searched": "search",
  "product added": "product_added",
  "product removed": "product_removed",
  "cart viewed": "cart_view",
  "checkout started": "checkout_started",
  "checkout step completed": "checkout_step",
  "order completed": "purchase_observed",
  "order refunded": "refund",
  "signed up": "sign_up",
  "lead captured": "lead",
  "product clicked": "product_list_item_selected",
  "promotion viewed": "promotion_viewed",
  "promotion clicked": "promotion_selected",
  "product added to wishlist": "product_added_to_wishlist",
  "coupon applied": "coupon_applied",
  "coupon removed": "coupon_removed",
  "experiment viewed": "experiment_exposed",
  "email delivered": "message_delivered",
  "email opened": "message_opened",
  "email link clicked": "message_clicked",
  "email bounced": "message_bounced",
  "email marked as spam": "message_complained",
  "unsubscribed": "message_unsubscribed",
};

/** Normalizes arbitrary display names (e.g. Segment "Button Clicked" or "my_app:thing") to canonical snake_case. */
export function toSnakeEventName(raw: string): string {
  const s = raw
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return s;
}

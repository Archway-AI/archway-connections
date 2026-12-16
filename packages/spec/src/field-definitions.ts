const orders = ["purchase", "purchase_observed"] as const;
const checkouts = [...orders, "checkout_started", "checkout_step", "checkout_abandoned"] as const;

/** Aliases are major-unit input spellings scoped by event. Storage keys always use minor units. */
export const COMMERCE_AMOUNTS = [
  { name: "revenue", key: "revenue_minor", aliases: ["revenue"], events: orders,
    description: "Merchandise revenue after discounts, excluding shipping and tax. Only a verified purchase counts as revenue. Never infer from value_minor, subtotal or order total." },
  { name: "order_total", key: "order_total_minor", aliases: ["total", "order_total", "orderTotal"], events: checkouts,
    description: "Full order amount including applicable shipping and tax. For checkout events this is a quote. Never infer merchandise revenue from this amount." },
  { name: "subtotal", key: "subtotal_minor", aliases: ["subtotal"], events: checkouts,
    description: "Source-reported subtotal after discounts and before shipping and tax. Keep separate from reported revenue." },
  { name: "shipping", key: "shipping_minor", aliases: ["shipping"], events: checkouts,
    description: "Shipping charge reported for this checkout or order." },
  { name: "tax", key: "tax_minor", aliases: ["tax"], events: checkouts,
    description: "Tax reported on the checkout or order." },
  { name: "discount", key: "discount_minor", aliases: ["discount"], events: [...checkouts, "coupon_applied"],
    description: "Positive amount discounted. Do not subtract it again from reported after-discount revenue." },
  { name: "cumulative_refund", key: "cumulative_refund_minor", aliases: [], events: ["refund"],
    description: "Refunds to date on this order when no individual amount is available. Never add snapshots together or to individual refunds." },
  { name: "refund", key: "refund_minor", aliases: ["refund", "refund_amount", "refundAmount", "total"], events: ["refund"],
    description: "Positive amount returned to the buyer on a refund. Account for it once, separately from purchase revenue." },
] as const;

/** These spellings belong to a particular source adapter, never to arbitrary track calls. */
export const PROVIDER_AMOUNTS = [
  { key: "order_total_minor", source: "engine", event: "purchase", path: "totalMinor", unit: "minor" },
  { key: "order_total_minor", source: "engine", event: "purchase", path: "total_price", unit: "major" },
  ...["purchase_observed", "checkout_started", "checkout_step"].map((event) => ({
    key: "order_total_minor", source: "shopify_pixel", event, path: "data.checkout.totalPrice.amount", unit: "major",
  } as const)),
  { key: "cumulative_refund_minor", source: "engine", event: "refund", path: "refundedMinor", unit: "minor" },
  { key: "revenue_minor", source: "node.trackOrder", event: "purchase", path: "revenue", unit: "major" },
  { key: "order_total_minor", source: "node.trackOrder", event: "purchase", path: "total", unit: "major" },
  { key: "value_minor", source: "node.trackOrder", event: "purchase", path: "valueMinor", unit: "minor" },
  { key: "shipping_minor", source: "node.trackOrder", event: "purchase", path: "shippingMinor", unit: "minor" },
  { key: "tax_minor", source: "node.trackOrder", event: "purchase", path: "taxMinor", unit: "minor" },
  { key: "refund_minor", source: "engine", event: "refund", path: "amountMinor", unit: "minor" },
  { key: "refund_minor", source: "shopify", event: "order_refunded", path: "transactions[].amount", unit: "major" },
  { key: "refund_minor", source: "stripe", event: "order_refunded", path: "amount", unit: "minor" },
  { key: "order_total_minor", source: "stripe", event: "order_completed", path: "amount_total", unit: "minor" },
  { key: "value_minor", source: "stripe", event: "order_completed", path: "amount_paid", unit: "minor" },
  ...["order_completed", "checkout_started"].flatMap((event) => [
    { key: "subtotal_minor", source: "shopify", event, path: "current_subtotal_price", unit: "major" },
    { key: "subtotal_minor", source: "shopify", event, path: "subtotal_price", unit: "major" },
    { key: "order_total_minor", source: "shopify", event, path: "current_total_price", unit: "major" },
    { key: "order_total_minor", source: "shopify", event, path: "total_price", unit: "major" },
  ] as const),
] as const;

export const TRAIT_ALIASES: Record<string, string> = {
  firstName: "first_name", lastName: "last_name", postalCode: "postal_code", state: "region", birthday: "birthdate",
};

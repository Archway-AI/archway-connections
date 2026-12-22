// The two sources the Shopify app bridge creates for a shop. The `__archway_` prefix keeps admin edits, key rotation and
// config-as-code away from them.

/** Paid orders and refunds, forwarded by the app's server. */
export const SHOPIFY_SHELL_SOURCE_NAME = "__archway_shopify_app";
/** Visits and checkouts, sent by the store's web pixel with a publishable key that works for this source only. */
export const SHOPIFY_PIXEL_SOURCE_NAME = "__archway_shopify_pixel";
/** Requests a minute for one store's pixel. The key is public, so this and the batch size bound what a copied one can write. */
export const SHOPIFY_PIXEL_RATE_LIMIT_PER_MINUTE = 6_000;
/** The pixel sends one event at a time. */
export const SHOPIFY_PIXEL_MAX_BATCH_EVENTS = 10;

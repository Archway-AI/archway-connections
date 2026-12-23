// Which consent ledger channels follow web cookie/tracking consent.
// Storefront consent events (`consent_updated`, `/v1/consent`) carry that consent. The bridge writes their ledger rows with source `v1_consent`.
// The SQL function cdp_sync_candidates (migration 0019) repeats these lists.

export const COOKIE_CONSENT_SOURCE = "v1_consent";

/**
 * Messaging channels. An explicit row on one of them stands on its own: only an explicit unsubscribe or suppression on that channel changes it.
 * A cookie/tracking withdrawal never writes a row here. It still ends a grant that cookie consent wrote (source `v1_consent`).
 */
export const MESSAGING_CHANNELS = ["email", "sms", "push", "whatsapp"] as const;

/** Marketing channels that a cookie/tracking withdrawal unsubscribes. The `analytics` channel follows the analytics scope. */
export const COOKIE_MARKETING_CHANNELS = ["in_app", "ads"] as const;

export const isMessagingChannel = (channel: string): boolean => (MESSAGING_CHANNELS as readonly string[]).includes(channel);

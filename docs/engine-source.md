# Connecting the commerce engine

The engine's outbox (`src/webhooks/outbox.ts` in `archway-commerce`) already delivers signed, Shopify-style webhooks. Point one subscription at `POST /v1/sources/engine`.

1. `POST /admin/v1/workspaces {slug, name, shop_domain}`; the `shop_domain` is what the engine sends as `x-shopify-shop-domain`.
2. `POST /admin/v1/workspaces/<slug>/sources {kind: "engine", name: "engine", default_consent_scope: "unknown"}`. The response holds `hmac_secret` once. Put it in the engine's outbox config as the webhook secret.
3. The engine signs the exact body bytes: `x-shopify-hmac-sha256` is the base64 HMAC-SHA256. A bad signature, a body changed in transit and an unknown shop all answer the same `401`.

Topics mapped: `orders/paid` to `purchase` (event id `purchase_<order id>`), `refunds/create` to `refund`, `customers/create` to `customer_created`, `checkouts/abandoned` to `checkout_abandoned`. Other topics answer `200 {status: "ignored"}`.
A payload that does not map answers `200 {status: "rejected"}` on purpose: the engine retries every non-2xx for days.

## What the signature covers

Only the body. The `x-shopify-topic` and `x-shopify-webhook-id` headers are not signed, so anyone who captured one signed delivery could resend the body with other headers. The source therefore:

- never uses the webhook id. A refund's event id is `refund_<order id>_<refund id>` with the refund id from the body (`stripeRefundId`, else `refund_id`); a refund with neither uses the body's `updated_at` (else `processed_at`), else a hash of the body. The same signed body is always the same event, and a duplicate is stored once;
- accepts a body only while its own signed timestamp (`processed_at`, else `updated_at`, else `created_at`) is within `ENGINE_REPLAY_WINDOW_HOURS` (default 168, which covers the engine's multi-day retries) and no more than an hour in the future. A body outside the window answers `200 {status: "rejected"}`. A body with no timestamp is accepted, and a replay of it is a duplicate for as long as the event is stored (events are pruned after 90 days);
- rejects a `refunds/create` body that has no refund id and no refunded amount (it is an `orders/paid` body under another topic), and a body that names a `topic` that differs from the header.

Ask the engine owner to add `topic` and a monotonic `sent_at` to the signed body: that would close the remaining gap, a captured body replayed inside the window under a different topic whose payload shape fits.

## Consent for server events (needs a decision from the engine owner)

The engine's payloads carry no consent, client id, click ids or user agent. Under the consent rule (`unknown` gets no identity linking and no marketing identifiers) a purchase would reach no marketing destination. The router resolves consent in this order:

1. the payload's own `archway` block: `{consent_scope, client_id, session_id, click_ids, ip, user_agent, landing_site}` (`landing_site` becomes the page URL; Meta needs it for website events) (the engine does not send it yet; adding it is the clean fix). `click_ids.ga`, the `_ga` cookie value, is what GA4 needs as its client id: a server order with no `click_ids.ga` (from this block or the browser's report of the same order) is skipped at GA4 with the reason `no ga client id`;
2. else the browser's report of the same fact: a stored event with the same `event_id` from another source (the pixel's `checkout_completed` has `purchase_<order id>`), whose consent, client id and click ids are inherited;
3. else the source's `default_consent_scope`, which starts as `unknown`. Never defaulted to `marketing` silently.

Gaps in the engine today: `orders/paid` is `reserved` in its catalogue (only `orders/create` is queued, and a paid check is needed); `checkouts/abandoned` carries no email or value, so Klaviyo skips it without an identity.

Without the `archway` block (the engine today), the router borrows what the browser reported for the same event id: consent, client id, click ids, user agent, ip, page URL and referrer. A server copy that a destination would skip (for example Meta without a page URL) never replaces a not-yet-sent browser copy. The server copy replaces it only when it is deliverable or consent-blocked. This is covered by the end-to-end test "the engine as it is today".

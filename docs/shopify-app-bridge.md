# Shopify app bridge

The public Shopify app (`archway-shopify-app`) sends each store's paid orders and refunds here. The routes are off until
`CONNECTIONS_SHOPIFY_SHELL_SECRET` is set (at least 32 bytes, no whitespace). Use a secret of its own. The app holds the
same value in `ARCHWAY_CONNECTIONS_PROVISIONING_SECRET`.

## Signature

Every call is a JSON `POST` under `/v1/host/shopify/shell/` with three headers:

- `x-archway-timestamp`: Unix seconds, within 300 seconds of the server.
- `x-archway-nonce`: 32 to 128 hex characters.
- `x-archway-signature`: `v2=` and the hex HMAC-SHA256 of
  `["connections-shopify-shell-v1", "POST", pathname, timestamp, nonce, rawBody].join("\n")`.

Freshness is judged on the signature's timestamp. The order's own date is never checked, so a late Shopify retry is accepted.

## Actions

Every body carries `shopId` (digits) and `shopDomain` (`*.myshopify.com`).

| Path | Other fields | Effect |
| --- | --- | --- |
| `provision` | none | One workspace (`shopify-<shopId>`) and one engine source per shop. Repeatable. Enables the source again. |
| `order-event` | `topic` (`orders/paid` or `refunds/create`), `body` (Shopify's exact body as a string) | Stores `purchase_<order id>` or `refund_<order id>_<refund id>`. |
| `uninstall` | none | Disables the source. |
| `redact-shop` | `confirmedNotLive` | Erases the workspace and everything in it. |
| `redact-customer` | `body` | Erases the person and the named orders. |

`provision` answers `409 workspace_conflict` when the shop domain or slug belongs to a workspace this bridge did not
create. An administrator must free that domain first.

`order-event` answers `404 shop_not_provisioned` or `409 source_disabled` so the app can provision and send again.
A `200` is final, including `duplicate` and a recorded mapping rejection (see `engine-rejections`). Limits apply per
shop, through the source's `rate_limit_per_minute`.

## Consent

The source's default consent scope is `unknown`. An order does not mean the buyer consented. Without a consented browser
event for the same order, the purchase is stored without the buyer's identity or order ID, and marketing destinations do
not receive it.

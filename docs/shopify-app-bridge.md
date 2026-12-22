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

Every body carries `shopId` (digits) and `shopDomain` (`*.myshopify.com`). All but `redact-customer` also carry
`installationGeneration`, a positive integer that the app raises when the store installs it again. A request with a lower
number than the highest one seen is about an earlier installation.

| Path | Other fields | Effect |
| --- | --- | --- |
| `provision` | `installationGeneration` | One workspace (`shopify-<shopId>`) and one engine source per shop. Repeatable. Enables the source again. |
| `order-event` | `installationGeneration`, `topic` (`orders/paid` or `order_transactions/create`), `body` (Shopify's exact body as a string) | Stores `purchase_<order id>` or `refund_<order id>_<transaction id>`. |
| `uninstall` | `installationGeneration` | Disables the source. |
| `redact-shop` | `installationGeneration` | Accepts the erasure of the workspace and everything in it. |
| `redact-customer` | `body` | Accepts the erasure of the person and the named orders. |

`provision` also answers `409 stale_installation` for an earlier installation, or for the one that was uninstalled.

`provision` answers `409 workspace_conflict` when the shop domain or slug belongs to a workspace this bridge did not
create. An administrator must free that domain first. `uninstall` and `redact-shop` answer `409 stale_installation`
for an earlier installation.

`order-event` answers `404 shop_not_provisioned` or `409 source_disabled` so the app can provision and send again.
A `200` is final, including `duplicate`, `ignored` and a recorded mapping rejection (see `engine-rejections`). Limits
apply per shop, through the source's `rate_limit_per_minute`.

## Refunds

Only a refund transaction with status `success` counts. Shopify creates a refund once, possibly while its money is
pending, and announces a transaction when it is created or settles. So the app forwards transactions and not refunds.
Other transactions are answered `ignored`.

## Which store an order belongs to

Shopify signs the order body but not the shop header. An order whose status URL names another shop id, and any body
already received for another shop, are answered `409 order_shop_mismatch`.

## Redaction

`redact-shop` and `redact-customer` store the request and answer before anything is deleted. The server process runs
stored requests, retries failures with a delay of up to one hour, and resumes them after a restart. A request left by a
stopped process is taken again after 15 minutes. A customer request is stored encrypted and removed when done.

While a store is being erased, `provision` and `order-event` answer `503 shop_erasing`. The store can be provisioned
again as a new workspace once the erasure completes. A copy outside Postgres that keeps failing keeps the store in this
state; look for `shopify_erasure_failed` in the logs.

## Consent

The source's default consent scope is `unknown`. An order does not mean the buyer consented. Without a consented browser
event for the same order, the purchase is stored without the buyer's identity or order ID, and marketing destinations do
not receive it.

## Refunds in the buyer's currency

A refund transaction carries the currency the buyer paid in, and no amount in the shop's currency. Scoring converts
it at the ratio of the order's own two totals, which the paid order carries, so a full refund nets to zero. It does
not follow a later exchange rate. A refund in any other currency is left out, and the score computation reports how
many as `unconvertedRefunds`.

## Operations

`/metrics` reports `connections_shopify_erasures_pending` and `connections_shopify_erasure_oldest_age_seconds`. An
erasure that fails is tried again until it succeeds, so alert on a growing age and read the `shopify_erasure_failed`
log lines.

With copies outside Postgres configured, each erasure runs a second time 30 minutes after it first succeeds, to remove
anything a worker was still writing. The row stays until then, holding the sealed list of what the first pass deleted.
The second pass of a customer redaction asks the copies about that list and the named orders. Its person keys match only
events received before the first pass, so what arrives later from the same buyer stays. The row does not count in the two
metrics unless the second pass fails. A `WORKER_LEASE_MS` of 30 minutes or more is refused at startup.

The retention pass (`pnpm prune`, the prune cron or `PRUNE_INTERVAL_MS`) deletes order body hashes older than 30 days.
Shopify stops retrying a webhook long before that.

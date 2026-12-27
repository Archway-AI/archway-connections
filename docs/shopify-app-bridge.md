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
| `provision` | `installationGeneration` | One workspace (`shopify-<shopId>`), one engine source and one web pixel source per shop. Repeatable. Enables both sources again. |
| `order-event` | `installationGeneration`, `topic` (`orders/paid` or `order_transactions/create`), `body` (Shopify's exact body as a string) | Stores `purchase_<order id>` or `refund_<order id>_<transaction id>`. |
| `uninstall` | `installationGeneration` | Disables both sources. |
| `disable-pixel` | `installationGeneration` | Disables the pixel source only, when the owner turns tracking off. `provision` enables it again. |
| `redact-shop` | `installationGeneration` | Accepts the erasure of the workspace and everything in it. |
| `redact-customer` | `body` | Accepts the erasure of the person and the named orders. |

`provision` also answers `409 stale_installation` for an earlier installation, or for the one that was uninstalled.

`provision` answers `409 workspace_conflict` when the shop domain or slug belongs to a workspace this bridge did not
create. An administrator must free that domain first. `uninstall` and `redact-shop` answer `409 stale_installation`
for an earlier installation.

`order-event` answers `404 shop_not_provisioned` or `409 source_disabled` so the app can provision and send again.
A `200` is final, including `duplicate`, `ignored` and a recorded mapping rejection (see `engine-rejections`). Limits
apply per shop, through the source's `rate_limit_per_minute`.

## Order attribution

A paid order also gets its attribution fact, by the same step as an order on the engine route (see `engine-source.md`).
The fact is read from the cart attributes `__archway_consent`, `__archway_cid`, `__archway_touches` and
`__archway_click_ids`. The touches and their ad ids need `analytics` consent. The click ids need `marketing` consent.

The attribution step runs before the purchase event is stored, under shared shop/source ownership checks so an order is
never visible in `events` ahead of its consent refusal or links. If persisting a refusal or link fails, the answer is
`503 {"error":"retry"}` and no purchase event is stored. If only inserting the `order_attribution` fact fails, a savepoint
still commits the refusals and links, stores the order event, and answers `503 {"error":"retry"}`; the app's retry answers
`duplicate` and records the fact. If the shop is uninstalled or begins erasing between the attribution commit and purchase
ingestion, the newly created unaccepted fact and eligible fallback links are reconciled and removed before answering
`409 {"error":"source_disabled"}` (when uninstalled/disabled) or `503 {"error":"shop_erasing"}` (while erasing), and any
interrupted cleanup (including fallback-only links) is reconciled on retry, prune, or reinstall. The same retry rules hold
for an invalid/rejected order: it answers `200` once the step succeeds and `503` while the step fails, and each rejected
attempt adds one row to `engine-rejections`. An order that is paid long after it was placed has its fact too, because the
bridge does not check the order's own date.

A paid order gets a row in `order_attribution`, unless the shopper refused. The row holds the order ID, the values that the
consent allows, and SHA-256 hashes, without a key, of the checkout token, the visitor, and the email, phone and customer ID
that the order names. The table `attribution_links` holds the same hashes, and for each phone also the hash of its number
behind `00`, and the hash of its national form for a US or Canadian one. They let a later refusal or erasure find the
order. The checkout token itself is not stored. An order whose cart has no `__archway_consent` has the scope `none`: it
holds no visitor id, touch, ad id or click id, it is not readable, and it refuses nothing.

What a refusal or a redaction leaves:

| What happened | What stays for attribution |
| --- | --- |
| The order or its cart refuses, or the pixel refuses at its checkout | The hashes of the order and the checkout, which refuse a copy that arrives later. No row and no link. |
| A customer redaction by customer ID, email, phone or order | The same two hashes for each order, and the hash of each redacted identity (a tombstone). A second pass 30 minutes later takes away what a request that overlapped the first pass wrote. |
| The visitor withdraws later | The hash of the visitor with the time, a closure of each earlier order, and the row of each order with its ID and times and nothing else. A link between an order, its checkout and the visitor can stay. |
| The visitor lowers the consent to `analytics` | The row without its click ids. A hash of the click ids stays, so that the same order sent again agrees with the row. |

A shop redaction deletes every row of the shop.

## Web pixel

`provision` answers `pixel.publishableKey` and `pixel.lastEventAt`. The key is the same on every call and writes only to
this shop's pixel source. It is public, since it reaches every visitor's browser. It is stored sealed and as a hash.

`lastEventAt` is when the newest event arrived, within the last 30 days and since the source was last enabled, or `null`.
A consent change alone does not count. The caller decides how recent counts as working.

The pixel posts `{"writeKey": ..., "events": [...]}` to `/v1/batch` as `text/plain`, with no other header. A Shopify pixel
runs in a sandbox on the store's own domain, so this needs no preflight and no list of origins. Responses to a pixel key
carry `Access-Control-Allow-Origin: *` without credentials. The key is refused on every other path, a batch holds at most
10 events, and the source takes 6,000 requests a minute. Each shop has its own window.

The key takes only what the pixel sends: the Shopify customer events `page_viewed`, `product_viewed`, `collection_viewed`,
`search_submitted`, `product_added_to_cart`, `product_removed_from_cart`, `cart_viewed`, `checkout_started`,
`checkout_contact_info_submitted`, `checkout_address_info_submitted`, `checkout_shipping_info_submitted`,
`payment_info_submitted`, `checkout_completed`, and the consent change `consent_updated`. Anything else is rejected. Only
`checkout_completed` may use an event ID that starts with `purchase_`.

## What the two sources store

Email, first name and last name are stored only under `marketing` consent. Phone and postal address, country included,
are never stored. This also holds for a purchase merged from an order and a checkout, and for its refunds. From the pixel
source only the fields that Shopify's customer events convert to are kept, without a customer ID. For both sources, page
addresses keep only campaign, ad and click parameters. Ad parameters (`ad_id`, `fbadid`, `tw_adid`, `adset_id`,
`campaign_id`, `placement`, `utm_id`) need `analytics` consent and click parameters need `marketing`. Email addresses and long keys in a page path, and email addresses in a
title, are replaced with `redacted`. A discount code that holds an email address, or a phone number that starts with `+`, is
left out. Customer and order IDs stay under `analytics`, so erasure can find the person.

An order without consent still holds its order number and ID (inside the event ID), amounts, currency and items. It also
holds the discount codes that the buyer entered, as `coupon` and `discount_codes`. Automatic discounts and discounts that
staff set are left out. The pixel source stores no discount codes.

An order without consent also holds two keyed hashes, in columns of the event row: one of the checkout token and one of
the customer ID. They are pseudonymous and are never sent to a destination or a copy. They are deleted with the row. Its
attribution row is described under "Order attribution".

A later withdrawal of marketing consent stops further sends to marketing destinations. It does not rewrite events that are
already stored: their contact details stay until pruning (events older than 90 days by default, where the deployment runs
it) or a redaction removes them.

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

A customer redaction also removes the anonymous visits of the browsers that the buyer's events name. Events that
identify someone else stay, also when they share a browser or an event ID with what is erased. A browser ID or an event
ID alone never takes a row that names another person, in Postgres or in the copies. It finds the buyer's orders from the request's list, from the customer ID on the store's own
orders, and from the customer hash that an order keeps when it has no customer ID, so it does not depend on the list.

### Profiles

By default, events from the app's stores do not build CDP profiles, even when `CONNECTIONS_CDP_ENABLED=1`. They are stored
and routed as usual, and other workspaces are not affected. Set `CONNECTIONS_SHOPIFY_APP_PROFILES=1` alongside
`CONNECTIONS_CDP_ENABLED=1` (or `shopifyAppProfiles: true` in the server's dependencies) to opt in to building CDP profiles
for the app's stores. The default rule covers the two sources that the bridge creates. A source that an admin adds to a
store's workspace still builds profiles, as does the admin API, so do not use either for these stores when profiles are off:
the pixel's opt-outs would not reach such a profile, though they still stop sends to destinations.

With profiles enabled, the same redaction clears the buyer's profiles, identities, channel endpoints, graph events, and
graph orders — including emails discovered from the buyer's orders, checkout-step events, or post-retention graph
projections when a redaction request omits the email. A browser belongs to one profile, so another buyer's order made on it
with no identity can sit on the redacted buyer's profile. That row (and its refunds) moves to a profile of its own before
the buyer's profile is deleted, including after retention has pruned the raw `events` table. A profile left with no known
identity, event, or order is deleted. The graph's rows outlast stored events, which retention deletes. For an order older
than that and stored with no identity, list it in the request: nothing else says it is the buyer's.

A server's order or refund is removed only by its order ID or by a key that names the buyer, not as part of a browser's
visits. An order stored with no customer ID and no customer hash therefore stays unless the request lists it.

A customer redaction deletes what is held. Afterwards it refuses only the buyer's own customer ID, email and phone,
never a browser ID, so the browser's later events are stored. A consent choice stated by a browser also stays. The second pass
(see below) also deletes the anonymous events that the buyer's browsers sent late: those that happened before the first
pass.

An order or refund from the shop is not refused because of an erased identity. It is stored without the erased
identifiers, so its money is still counted. This also holds for the redacted buyer's own orders, old ones sent again and
new ones: they are stored with the order number, amounts and items, and no customer ID, contact details, browser or
consent, so they are sent to no destination. Should an order be refused all the same, `order-event` answers
`503 order_not_stored`, so that Shopify sends it again.

A paid order or a refund is made to fit the event shape before it is checked. An event takes 200 items: the first 200 are
kept, with `items_truncated` and `items_total` on the event, and the order's totals stay as sent. Long names are shortened.
An email, phone, ID or SKU that is too long is left out, never cut. Characters the database refuses are removed or replaced.

An order or refund that is still not stored, such as one with no valid amount, writes a `shopify_order_rejected` log line
at level `error`, with the store, the topic and a code. Alert on it: it is not sent again. A body over 2.5 MiB writes the
same line with `payload_too_large`.

While a store is being erased, `provision` and `order-event` answer `503 shop_erasing`. The store can be provisioned
again as a new workspace once the erasure completes. A copy outside Postgres that keeps failing keeps the store in this
state; look for `shopify_erasure_failed` in the logs.

## Consent

Both sources default to the consent scope `unknown`. An order does not mean the buyer consented. Without a consented
browser event for the same order, the purchase is stored without the buyer's identity or order ID, and marketing
destinations do not receive it.

The pixel names its completed checkout `purchase_<order id>`, the ID of the paid order's event. The pixel's key cannot use
that ID for another event, or any `refund_` ID. Destinations receive one
purchase. It takes the consent of the newest matching checkout event, lowered by any later withdrawal. A purchase that
already has a consent scope is never raised. The browser's copy stays as `purchase_observed`, which is not sent to
destinations while the shop's engine source is active, except the observational ones.

The pixel's key is public and order IDs can be guessed. So a pixel event counts for an order only if it carries the order's
own checkout token (`checkout.token` in the event, `checkout_token` in the order), and the event and the order arrived
within 7 days of each other, by the server's clock. Without that match the event changes nothing on the order: not its
consent, identity or click IDs. An order whose payload has no `checkout_token` therefore stays `unknown`. Orders made
outside online checkout, such as point of sale and draft orders, are examples.

A browser event is otherwise matched to an order from 24 hours before to 5 minutes after the order's timestamp. A matching
`purchase_<order id>` event of the shop's own pixel is used whatever its own timestamp says, so a slow payment or a wrong
browser clock does not lose the choice.

If `CONNECTIONS_SECRET_KEY` is rotated, the hashes still match while the old key is listed as a previous key.

## Rolling back

A release from before the web pixel does not know the pixel sources. It would accept anything their public keys send. To
go back to such a release:

1. Stop the Shopify app, or roll it back first. Any provision turns the pixel back on.
2. Stop Connections.
3. Run [`rollback-shopify-pixel.sql`](rollback-shopify-pixel.sql) against the database. It disables every
   `__archway_shopify_pixel` source.
4. Start the older release.

## Refunds in the buyer's currency

A refund transaction carries the currency the buyer paid in, and no amount in the shop's currency. Scoring converts
it at the ratio of the order's own two totals, which the paid order carries, so a full refund nets to zero. It does
not follow a later exchange rate. A refund in any other currency is left out, and the score computation reports how
many as `unconvertedRefunds`.

## Operations

`/metrics` reports `connections_shopify_erasures_pending` and `connections_shopify_erasure_oldest_age_seconds`. An
erasure that fails is tried again until it succeeds, so alert on a growing age and read the `shopify_erasure_failed`
log lines.

Each customer redaction runs a second time 30 minutes after it first succeeds, to remove what arrived late. A store
erasure does so only with copies outside Postgres configured, to remove anything a worker was still writing. The row
stays until then, holding the sealed list of what the first pass deleted.
The second pass of a customer redaction asks the copies about that list and the named orders. Its person keys match only
events received before the first pass, so what arrives later from the same buyer stays. The row does not count in the two
metrics unless the second pass fails. A `WORKER_LEASE_MS` of 30 minutes or more is refused at startup.

The retention pass (`pnpm prune`, the prune cron or `PRUNE_INTERVAL_MS`) deletes order body hashes older than 30 days.
Shopify stops retrying a webhook long before that.

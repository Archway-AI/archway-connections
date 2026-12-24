# Signed webhook sources

Create one source per provider and signing key using the workspace admin API.
Send `POST /admin/v1/workspaces/{workspace}/sources` with a JSON object containing
`kind` (a provider in the table below), `name`, and `hmac_secret`. Supply a unique,
high-entropy key of at least 16 characters. Optional fields include
`default_consent_scope`, `environment`, and `rate_limit_per_minute`.
Keep the default scope at `unknown` unless you have independent evidence that a
higher scope applies to the stream.

Use the returned source `id` to configure an HTTPS JSON POST to
`/v1/sources/webhooks/{kind}/{id}`. This UUID selects the source and workspace.
The signature authenticates the request. The service seals the key against the
workspace, source and provider and never returns it. A unique fingerprint
prevents two receivers from sharing a signing key. An integration that signs
multiple tenants with one key needs a trusted tenant-specific relay. An
unsigned shop-domain header cannot establish that separation.

## Signing and freshness

All signatures use HMAC-SHA256 over the exact bytes shown. Preserve JSON encoding
and whitespace through any proxy. Clock skew is limited to 300 seconds in either
direction. Use an ISO 8601 timestamp with a timezone except for Stripe.

| Source kind | Signature header | Input and encoding | Replay clock |
| --- | --- | --- | --- |
| `shopify` | `X-Shopify-Hmac-Sha256` | Body, base64 | Body `updated_at`, then `processed_at`, then `created_at` |
| `stripe` | `Stripe-Signature` | Unix seconds, a dot and the body, hex in a `v1=` field | One signed `t=` field. Multiple `v1` values are supported |
| `zendesk` | `X-Zendesk-Webhook-Signature` | Exact `X-Zendesk-Webhook-Signature-Timestamp` followed by body, base64 | The signed timestamp header |
| `gorgias` | `X-Gorgias-Signature` | Body, lowercase hex | Body `timestamp` |
| `appsflyer`, `adjust`, `branch`, `airbridge` | `X-<provider>-Signature` | Body, lowercase hex | Body `timestamp` |

The helpdesk and attribution examples define configurable sender contracts.
Configure the webhook template or use a trusted signing relay if the provider
cannot emit that format. No collector follows URLs or fetches enrichment data.

## Event contracts

- Shopify uses `X-Shopify-Topic` and checks the signed resource shape. Orders
  need an order number, financial status or order GraphQL ID, a currency and
  a subtotal. `orders/create` and `orders/paid` share one `purchase` per
  order. The first accepted report supplies the net subtotal in `value_minor`
  and the normalized items. It also holds the discount codes that the buyer
  entered, from the `discount_applications` entries of type `discount_code`.
  `discount_codes` lists each code once, trimmed, at most 20 codes of at most 255
  characters. `coupon` is the first of them with at most 128 characters.
  A code that holds an email address, or a phone number that starts with `+`, is
  left out, as in the [engine source](engine-source.md).
  Automatic discounts and discounts that staff set are left out, and the order's
  own `discount_codes` list is not read. `refunds/create` requires an order ID
  and settled, single-currency refund transactions and emits `order_refunded`.
  `checkouts/create` and `checkouts/update` produce `checkout_started`.
  `customers/create` and `customers/update` produce `identify`. Customer and
  checkout keys include a canonical digest of the signed JSON so two edits within
  a second remain distinct. Changing the unsigned webhook UUID has no effect.
- Shopify customer events carry separate `email_marketing_consent` and
  `sms_marketing_consent` properties. Both must be subscribed for an already
  marketing-authorized stream to keep that scope on the event. Other combinations
  cap it at analytics. No channel raises the source scope. These fields describe
  the event and do not change global consent or enroll other channels.
- Stripe uses the signed event `id`, `created` and `data.object`.
  `checkout.session.completed` and `invoice.paid` emit `order_completed`.
  Subscription updates and deletions produce `subscription_updated` and
  `subscription_cancelled` respectively. These are ordinary input events.
- For Stripe refunds, subscribe to [`refund.created` and `refund.updated`](https://docs.stripe.com/api/events/types).
  The receiver also accepts `charge.refund.updated`. Each successful signed
  [Refund object](https://docs.stripe.com/api/refunds/object) emits one
  `order_refunded` with its own positive integer `amount` in minor units.
  The source and refund ID determine the event ID, so updates and retries of
  the same refund deduplicate even if their Stripe event IDs differ. Two
  partial refunds on one charge have distinct refund IDs. The order reference
  uses `metadata.order_id`, then the payment intent ID, then the charge ID.
  Pending, action-required, failed and canceled refunds return HTTP 202 with
  status `ignored`. They do not reserve a refund ID. A later successful update
  can still be ingested. Cumulative `charge.refunded` snapshots also return
  `ignored`. A subscription to that event alone will produce no refund events.
- For Zendesk and Gorgias send `event_id`, `event` (`ticket.created`,
  `ticket.updated` or `ticket.solved`), and `ticket` with `id`, `status` and
  optional `requester_id`. Solved and closed tickets map to
  `support_ticket_resolved`. Open snapshots map to `support_ticket_created`
  with the original action retained. Filter on `properties.action` when counting
  creations.
- For attribution send `event_id`, `timestamp`, and `event` (`install` or
  `re-engagement`). The outputs are `application_installed` and
  `campaign_attributed`. Optional fields include `campaign`, `media_source`,
  `medium`, `campaign_id`, `ad_group_id`, `device_id` and `customer_user_id`.
  Device identity follows the consent gate. No mobile attribution service or
  deferred-link resolver is required.

Shopify, Stripe and helpdesk customer IDs are provider-local. The collector uses
`{provider}:{source_id}:{customer_id}` as the user ID and keeps the original
`customer_id` when identity linking is allowed. Map attribution
`customer_user_id` only to a genuine workspace identity.

The same tracking plan, ingestion guard, consent gate, erasure checks and
transactional routing run with either CDP setting. Configure destination event
mappings for custom names. An HTTP 202 response includes the event status,
including `deduplicated` on replay or a guard or contract decision. Invalid
credentials, signatures and stale timestamps return 401. Unsupported payloads
return 400. The request limit is 512 KiB (413). Respect `Retry-After` on 429.
Replays outside the freshness window need a new signed delivery where supported.

Run `node --test packages/server/test/webhooks.test.ts` with the repository's
PostgreSQL 18 test configuration to exercise both CDP settings over loopback HTTP.

# Declarative source connectors

Stripe, HubSpot, Recharge, Klaviyo, Attentive and Gorgias webhooks become canonical `archway.event.v1` events through one declarative contract. The SDK part is pure: it uses only `node:crypto`, `zod` and `@archwayai/connections-spec`. The server part adds the sealed secret, the body cap, storage and four routes.

- SDK: `packages/sdk/src/source-connectors/`
- Server: `packages/server/src/sources/connector-runtime.ts` and `connector-routes.ts`

## The contract

A connector is a spec plus two pure functions.

| Piece | What it does |
| --- | --- |
| `SourceConnectorSpec` | Provider, signature scheme, signature headers, topic header, supported topics and the canonical event each one becomes, consent channels read. Validated by `SourceConnectorSpecSchema`. |
| `verify(input)` | Checks the signature over the raw bytes in constant time, and checks that the signed time is within 300 seconds. Returns `{ ok: true, signedAt }` or one fixed reason: `missing_secret`, `missing_signature`, `malformed_signature`, `missing_timestamp`, `stale_timestamp`, `signature_mismatch`, `invalid_payload`. |
| `map(input)` | Turns a parsed body into `ConnectorMappedEvent[]` plus the entries it ignored and why. An unreadable body is `{ ok: false, reason }`. |

The barrel exports `DECLARATIVE_SOURCE_CONNECTORS`, `getSourceConnectorSpec`, `verifyConnectorWebhook(provider, input)` and `mapConnectorWebhook(provider, input)`.

A mapped event keeps raw identity data (email, phone, names) in `traits` only. `properties` hold ids, statuses, consent states and money. Money is an integer in minor units with an upper-case ISO 4217 currency. Decimal amounts go through the spec's `toMinor`, never through floating point.

## Signatures

| Provider | Header | Signed bytes | Encoding | Signed time |
| --- | --- | --- | --- | --- |
| Stripe | `stripe-signature: t=…,v1=…` | `t + "." + body` | hex HMAC-SHA256 | `t`, in seconds |
| HubSpot | `x-hubspot-signature-v3` | `method + uri + body + timestamp` | base64 HMAC-SHA256 | `x-hubspot-request-timestamp`, in milliseconds |
| Recharge | `x-recharge-webhook-signature: t=…,v1=…` (preferred) or `x-recharge-hmac-sha256` (legacy) | `t + "." + body` (HMAC-SHA256) or `secret + body` (legacy SHA-256) | hex | `t` in seconds (preferred) or resource `updated_at`/`created_at` (legacy) |
| Klaviyo | `klaviyo-signature`, with `klaviyo-timestamp` | `body + timestamp` (no separator) | hex HMAC-SHA256 | `klaviyo-timestamp`, seconds or ISO |
| Attentive | `x-attentive-hmac-sha256` | `body` | hex HMAC-SHA256 | body `timestamp`, ms, seconds or ISO |
| Gorgias | `x-gorgias-hmac-sha256` | `body` | hex HMAC-SHA256 | ticket `updated_datetime`, else `created_datetime` |

Stripe accepts any one of several `v1` values, as during a secret roll. HubSpot's URI is decoded the way HubSpot decodes it before signing (`%3A` to `:` and so on). Recharge accepts both the modern timestamp-bound HMAC-SHA256 header (`X-Recharge-Webhook-Signature` with optional `X-Recharge-Webhook-Timestamp`) and the legacy `X-Recharge-Hmac-Sha256` hex SHA-256 of client secret + body. A missing or unreadable timestamp fails closed.

Klaviyo, Attentive and Gorgias use one hex HMAC-SHA256 each. The hex is read in either case and compared in lower case, in constant time. The signature is checked before any payload field is trusted.

- **Klaviyo.** The signed bytes are the raw body followed at once by the exact `klaviyo-timestamp` string, with no separator. The timestamp is unix seconds as digits, or ISO 8601. A missing header and an unreadable value are both `missing_timestamp`.
- **Attentive.** The signed bytes are the raw body. After the signature matches, the body's `timestamp` is the signed time. Digits at or above 1e11 are milliseconds and smaller digits are seconds (1e11 ms is 1973, and 1e11 s is year 5138). Text is ISO 8601. A body that is not a JSON object is `invalid_payload`.
- **Gorgias.** The signed bytes are the raw body. The signed time is the ticket's `updated_datetime`, else `created_datetime`. The ticket is the body, or the body's `ticket` object. Note: `X-Gorgias-Hmac-Sha256` applies to Gorgias developer apps (such as Messaging/Chat apps); user-configured Gorgias HTTP Integrations typically use custom authorization header tokens rather than HMAC signatures.

## Mapping

| Provider | Topic | Canonical event | Notes |
| --- | --- | --- | --- |
| Stripe | `payment_intent.succeeded` | `purchase` | Single canonical purchase revenue topic for captured payments. Deduplicated by `purchase:<payment_intent_id>`; `order_id` uses `metadata.order_id` when set, else `payment_intent_id` (preserving browser order-id matching). Reads `customer_email`, `receipt_email`, `customer_details.email`, and `customer.email`, and is enriched with guest `stripe_checkout_completed` email in either arrival order. |
| Stripe | `refund.updated`, `charge.refund.updated` | `refund` | `succeeded` only. Pending, failed and canceled are ignored. Keyed by refund id; on the server, copies `order_id` from the stored purchase for the same `payment_intent_id` so refunds without `metadata.order_id` match purchases with one. |
| Stripe | `invoice.paid` | `invoice_paid` | Billing lifecycle event carrying `invoice_id`, `invoice_amount_minor` (not `value_minor`), `payment_intent_id` (legacy), and `subscription_id` (both legacy `subscription` and Basil+ `parent.subscription_details.subscription`). Does not emit `purchase`, eliminating double-counting on `2025-03-31.basil+` minimal webhooks. Out-of-band or `$0` invoices without a PaymentIntent emit `invoice_paid` only. |
| Stripe | `customer.subscription.created`, `.updated`, `.deleted` | `subscription_created`, `subscription_updated`, `subscription_cancelled` | |
| Stripe | `checkout.session.completed` | `stripe_checkout_completed` | Paid and `no_payment_required` Checkout sessions (`mode: "setup"` ignored). Uses `stripe_checkout_completed` (outside `SHOPIFY_EVENT_ALIASES`, never aliased to `purchase_observed`) and `session_amount_minor` (not `value_minor`). Enriches matching guest `purchase` events with `customer_details.email` in both arrival orders without double-counting revenue. |
| HubSpot | `contact.creation` | `customer_created` | |
| HubSpot | `contact.propertyChange` | `identify` | `email`, `phone`, `mobilephone`, `firstname`, `lastname` become traits. `hs_email_optout` and `hs_email_optout_<id>` set `email_marketing_consent` (`true` -> `unsubscribed`, written to `cdp_consent_ledger` on every event when source scope allows identity linking; `false` stays `unknown`). Also reads optional enriched `properties.email` when attached. |
| HubSpot | `deal.creation` | `deal_created` | |
| HubSpot | `deal.propertyChange` | `purchase` or `deal_stage_changed` | `dealstage` = `closedwon` becomes one purchase per deal. HubSpot sends only the stage, so the sender must add `properties.amount` and `properties.deal_currency_code` to the event. Without both it is ignored. |
| Recharge | `subscription/created`, `/updated`, `/cancelled` | `subscription_created`, `subscription_updated`, `subscription_cancelled` | `price × quantity` in minor units. Updates are keyed by `updated_at`. |
| Recharge | `charge/paid` | `purchase` | `total_price`, with subtotal, tax and discount when present. |
| Recharge | `charge/refunded` | `refund` | `total_refunds` is cumulative. The event carries `cumulative_refund_minor` and is keyed by it, so each further partial refund is a new event. |
| Recharge | `customer/updated` | `identify` | Traits, plus email and SMS consent from `accepts_marketing` / `accepts_sms_marketing` or `{ state }` blocks. |
| Klaviyo | `email.unsubscribed`, `Unsubscribed` | `consent_updated` (email) | `email_marketing: "unsubscribed"` only. Topics match case-insensitively. |
| Klaviyo | `Marked Email as Spam` | `consent_updated` (email) | `email_marketing: "suppressed"` and `consent_status: "suppressed"`. A spam complaint suppresses the channel. |
| Klaviyo | `Bounced Email` | `message_bounced` (email) | No consent. `bounce_type: "soft"` only when `bounce_type` or `type` (on the entry or in `properties`) says soft (`soft`, `soft_bounce`, `Soft Bounce`, `softbounce`). Otherwise `bounce_type: "hard"`. |
| Klaviyo | `sms.unsubscribed`, `Unsubscribed from SMS` | `consent_updated` (sms) | `sms_marketing: "unsubscribed"` only. |
| Klaviyo | `email.opened`, `email.clicked`, `sms.clicked` | `message_opened`, `message_clicked` | Properties `channel`, `profile_id`, and `campaign_id`, `flow_id`, `message_id` when present. |
| Attentive | `sms.opt_out`, `sms.unsubscribed` | `consent_updated` (sms) | `sms_marketing: "unsubscribed"` only. |
| Attentive | `email.opt_out`, `email.unsubscribed` | `consent_updated` (email) | `email_marketing: "unsubscribed"` only. |
| Attentive | `sms.sent`, `sms.link_click`, `email.sent` | `message_sent`, `message_clicked` | Properties `channel`, `message_id`, `subscriber_id`, `company_id`. |
| Gorgias | `ticket-created`, `ticket-updated`, `ticket-closed` | `support_ticket_created`, `support_ticket_updated`, `support_ticket_closed` | Properties `ticket_id`, `status`, `channel`, `tag_count`, `order_id`. Customer email is a trait and `external_id` is the user id. Updates are keyed by `updated_datetime`, closes by `closed_datetime` (else `updated_datetime`). |

Fields read, per provider:

- **Klaviyo.** Topic from `topic`, `event`, `metric_name`, the `topic` argument, then `type`. Event id from `id` or `event_id`. Time from `occurred_at`, `timestamp`, `datetime` or `time` (ISO, seconds or ms). Profile from `profile` or `person`: `id`, `email`, `phone_number` (or `phone`). A JSON:API `attributes` block is merged over the entry. A body is one event, or `{ data: [...] }` for a batch of 1 to 1000. One bad entry is ignored by index.
- **Attentive.** Topic from `type`, else the `topic` argument. Time from `timestamp`. `subscriber.email`, `subscriber.phone` and `subscriber.external_id`, optional `message.id`, `company.id`, and an optional event `id`.
- **Gorgias.** Topic from the body's `event`, else `type`, else the `topic` argument. The body is signed and the argument is not, so the body wins. `ticket_created` reads as `ticket-created`. Ticket fields `id`, `status`, `channel`, `tags`, `meta.order_id` (or `order_id`), `customer.email`, `customer.external_id`, `customer.id`. Only the tag count is kept, because tag names are free text.

An unknown topic is ignored with a reason. It is not an error.

## Opt-out-only consent

Klaviyo and Attentive never emit `subscribed`. A consent event is `consent_updated` with `consent: { email_marketing: "unsubscribed" }` or `{ sms_marketing: "unsubscribed" }`, and the properties `provider`, `consent_channel`, `consent_status` and ids. A Klaviyo spam complaint says `suppressed` instead of `unsubscribed`. A body that says a person is subscribed changes nothing. Gorgias reads no consent.

A Klaviyo bounce is about the address, not consent, so it states no opt-out. On CDP projection a `hard` bounce marks the profile's active email endpoint `bounced` and rechecks cohort memberships. It writes nothing to `cdp_consent_ledger`. A `soft` bounce is transient and changes neither the endpoint nor consent.

An opt-out key holds the event's own id, or the profile or subscriber plus the event time. A retry of one delivery keeps its key. A later opt-out has another id or time, so it is a new event and is not deduplicated away. Two topics that report the same opt-out (same person, channel and time) share one key and emit once. Raw email and phone appear only in `traits`, never in `properties` or in a key.

HubSpot sends batches. One bad entry is ignored with its index. It does not fail the batch, because HubSpot would retry the whole batch.

## Cursor replay

`cursor-replay.ts` makes replays idempotent and deterministic.

- **Idempotency key.** `sha256(workspaceId:sourceId:provider:eventKey)`. It is also the canonical `event_id`, so ingest deduplicates redeliveries too.
- **Position.** `(time, idempotency key)`. Records are emitted in this order, whatever order they arrive in.
- **Checkpoint.** The highest position emitted (`cursorTimestamp`, `cursorId`), a `floorTimestamp`, the keys emitted since the floor (`recent`), and a SHA-256 `digest` over all of it. It holds times and hashes only: no provider id, no PII, no secret.
- **Late records.** The floor trails the cursor by `lateWindowSec` (default one day). A record behind the cursor but after the floor, and not in `recent`, is emitted once. A record before the floor is suppressed as `behind_checkpoint`. If `recent` passes 10,000 keys, the floor rises past the dropped ones.
- **Slices.** `since` (inclusive), `until` (exclusive) and `limit` (1 to 10,000, default 1,000) bound a slice. Records past `limit` are `deferred` and the next slice picks them up.
- **Suppression reasons.** `duplicate`, `behind_checkpoint`, `out_of_window`, `invalid_cursor`.

Functions: `createInitialCursor`, `planCursorReplay`, `advanceCursorCheckpoint`, `verifyCursorCheckpoint`, `connectorEventIdempotencyKey`. A plan from a checkpoint whose digest does not match returns `checkpoint_tampered`. Advancing one throws. The digest detects an edited checkpoint. It does not authenticate one: anyone who can recompute SHA-256 can forge it, so store checkpoints server-side.

The contract: emit exactly `plan.emit`, then store `plan.nextCheckpoint`. Re-running the same window with it emits nothing.

## Routes

`mountSourceConnectorRoutes(app, admin, deps, workspaceOf, store?)` is mounted in `packages/server/src/app.ts` and exposes four routes. `store` defaults to PostgreSQL (`dbConnectorStore`). Tests pass an in-memory one.

| Route | On | What it does |
| --- | --- | --- |
| `GET /sources/connectors` | admin | The six specs. No secrets. |
| `POST /workspaces/:ws/sources/connectors/:provider/preview` | admin | Body `{ payload?, topic?, signature?: { source_id, headers, raw_body, method?, uri? } }`. Maps the sample and, with `signature`, checks it against the source's sealed secret. Answers trait names, never trait values. Writes nothing. |
| `POST /workspaces/:ws/sources/connectors/:provider/replay-plan` | admin | Body `{ source_id, deliveries: [{ payload, topic? }], checkpoint?, window?, mode? }`. Maps, plans and returns the next checkpoint and its digest. `mode: "live"` also ingests the emitted events. The default is `dry_run`. |
| `POST /v1/sources/connectors/:provider/:sourceId/webhook` | app | Verifies, maps and ingests. Answers `202` with a receipt: each event's idempotency key, name and ingest status (`accepted`, `deduplicated`, `rejected`, `blocked`). |

The webhook fails closed. An unknown provider is `404`. A malformed source id, an unknown or disabled source, a secret that does not open and a bad or stale signature are all the same `401`, so the answer does not reveal which sources exist. The body is capped at 512 KiB (`413`) before the source is read. A per-IP limit runs before authentication and the source's `rate_limit_per_minute` after it, before anything is stored (`429`). Rejection reasons go to `deps.log` with the provider and source id only.

### Provisioning a connector source

Create a connector source via `POST /admin/v1/workspaces/:ws/sources` with `kind: "connector_stripe" | "connector_hubspot" | "connector_recharge" | "connector_klaviyo" | "connector_attentive" | "connector_gorgias"`, `hmac_secret`, and `default_consent_scope` (`"analytics"` or `"marketing"` if CDP profile projection and opt-out ledger persistence should run; sources left at the default `"unknown"` strip identity at the consent gate). Rotate secrets via `POST /admin/v1/workspaces/:ws/sources/:id/credentials`. The server seals `hmac_secret_sealed` as `v2` under the AAD `connector:<workspaceId>:<sourceId>:<provider>`. The provider in the AAD is what binds the secret to one connector: a secret sealed for Stripe does not open for HubSpot, and a `webhook:` secret does not open here.

HubSpot signs the public URL. Behind a TLS-terminating proxy, set `trustProxy` so the server signs over `x-forwarded-proto` and `x-forwarded-host`.

Each canonical event's `identity.user_id` is `<provider>:<sourceId>:<provider customer id>`, so two accounts' `cus_1` are two people. When a HubSpot, Recharge, Klaviyo, or Attentive connector source has `default_consent_scope` set to `"analytics"` or `"marketing"`, opt-outs (`unsubscribed`) both narrow that event's scope from `marketing` to `analytics` (preserving identity linking without firing storefront `v1_consent` cookie withdrawals) and write `unsubscribed` to `cdp_consent_ledger` for that channel (`onChange: false` for HubSpot, Klaviyo, and Attentive so repeat opt-outs persist after re-subscribing elsewhere; `onChange: true` for Recharge so repeated address updates with `accepts_marketing: false` do not overwrite a newer opt-in from another channel), rechecking cohort memberships and invalidating the Decision API cache. A Klaviyo or Attentive `consent_updated` with `consent_status: "suppressed"` writes `suppressed` to the ledger the same way. Only `unsubscribed` narrows the event's own scope today. Connector webhooks NEVER write `subscribed` to `cdp_consent_ledger`, so no connector can re-subscribe an opted-out or spam-suppressed person or bypass TCPA SMS opt-in requirements.

Raw HubSpot `contact.propertyChange` webhooks include only numeric `objectId` (no email), so prior HubSpot contact-email linking (or enriched `properties.email`) is required to match a profile subscribed via another source; unlinked opt-outs still persist under `hubspot:<sourceId>:<objectId>`.

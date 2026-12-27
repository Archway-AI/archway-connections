# Reconcile commerce revenue with what each destination was told

The reconciliation scorecard compares verified commerce with your destinations. It shows the money your shop verified and the money each ad or analytics tool received. It also shows how well each tool can match a purchase to a person. The answer holds counts, amounts and enum names only. It never holds an email, a phone number, an IP address, a click id, an order id or an event id.

## Read the scorecard

```
GET /admin/v1/workspaces/:ws/reconciliation?days=30&currency=USD
```

`days` is 1 to 90 and defaults to 30. The window ends now and includes events whose own time (`occurred_at`) falls in it. `currency` is an optional ISO 4217 code. Without it you get one ledger for each currency. A purchase with no valid currency is reported under `XXX`. The answer is sent with `Cache-Control: private, no-store`.

### Ledger, one for each currency

| Field | Meaning |
| --- | --- |
| `verified_orders_count` | Verified purchases (trust 2 or higher), one for each order. |
| `verified_gross_revenue_minor` | Sum of `revenue_minor`, else `value_minor`. |
| `verified_order_total_minor` | Sum of `order_total_minor`, else `value_minor`. |
| `verified_refunds_count`, `verified_refunds_minor` | Verified refunds, one for each order and refund id. The amount is `refund_minor`, else `value_minor`. A cumulative refund amount is never used. |
| `verified_net_revenue_minor` | Gross revenue minus refunds. |
| `browser_observed_orders_count`, `browser_observed_value_minor` | Browser purchases (trust below 2), one for each order. |
| `browser_vs_verified_drift_minor` | Browser value minus verified value, over orders seen both ways. Negative means the browser under-reported. |
| `duplicate_browser_purchases_prevented` | Browser purchase deliveries that the paired-shop rule held, so the tool did not count them on top of the verified order. |
| `over_reported_revenue_prevented_minor` | The browser value those held deliveries would have reported. |
| `consent_blocked_orders_count` | Verified orders that at least one destination refused for the order's consent scope. |
| `consent_withdrawn_orders_count` | Verified orders that a withdrawal blocked at a destination, or whose attribution a refusal, withdrawal or erasure hides. |

A paired shop that saw a $24 browser purchase, a $25 verified purchase, and refunds of $5 and $7 shows $25 gross, $12 refunded and $13 net. The drift is -$1. If Meta and GA4 both held the browser purchase, two duplicates were prevented, worth $48.

### Keep post-purchase messages specific to an order

On a shop paired with a signed commerce engine, browser purchases and refunds remain observations. They can reach the raw webhook and ClickHouse sinks. They cannot create CDP audience membership, change journeys or queue a conversion at an ad or analytics destination. The worker checks pairing again before dispatch. Standalone shops keep their existing browser tracking. Give public clients a `pixel` key and keep `http` credentials on the server.

For a purchase journey, use `correlationField: "order_id"` on the entry node. Choose how a refund should change the next message.

- To stop a pending upsell for the returned order, add `{ "eventName": "refund", "matchCorrelationKey": true, "reason": "refund" }` to `exitRules`. A separate refund journey can schedule the replacement message with the same order key.
- To choose a different reminder within a run, set `matchCorrelationKey: true` on its `hold_until` node and give `refund` a branch. Only a refund on the matching order can resume this hold. An exit rule for the same event takes precedence. Other orders continue toward their own deadlines.

New runs with a correlated hold or exit use the entry's `correlationField` for matching. If that field is set, the entry event needs a nonempty string in that field. For example, a matching `cart_id` cannot stand in for `order_id`. Runs without a named field and runs enrolled before this change retain the checkout, cart and order ID lookup. Use a nonempty `correlationKey` on the preview profile and each matching future event. By default holds listen across the profile.

A refund trigger also matches a partial refund. A return request without a settled refund requires its own event and must not reduce verified revenue.

### Destinations

There is one entry for each enabled destination.

- `eligible_verified_orders` counts verified orders that the destination routed. Orders its event filter dropped do not count.
- `orders_delivered`, `orders_pending`, `orders_failed_or_dead`, `orders_blocked_consent` and `orders_skipped` split those orders by delivery status. Pending includes in-flight deliveries and deliveries whose answer was lost.
- `order_match_rate` is `orders_delivered / eligible_verified_orders`. It is null when no order was eligible.
- `money_mode` is the amount the destination sends (see [destination money](destination-money.md)).
- `money` has one row for each currency:
  - `delivered_revenue_minor` is the amount the destination received.
  - `delivered_refunds_minor` is the refund amount it received.
  - `net_delivered_minor` is the difference of the two.
  - `verified_net_minor` is the verified net on the basis this destination sends.
  - `variance_vs_verified_minor` is `net_delivered_minor - verified_net_minor`. A positive variance means the tool holds more revenue than your shop verified. A destination with no refund mapping shows every refund here.

### Signal quality

`signal` scores the match inputs that verified purchases carried to the destination. It reads the input names stored with each delivery and never the values.

- `coverage` gives the share of those purchases, 0 to 1, that carried each input. The inputs are `em`, `ph`, `external_id`, `fbc`, `fbp`, `gclid`, `wbraid`, `gbraid`, `ga`, `client_ip_address` and `client_user_agent`. Adapter names map to them, for example `hashed_email` to `em` and `user_id` to `external_id`.
- `score` runs from 0 to 10. It is the sum of weight × coverage over the signals of the destination's profile. Each profile's weights sum to 10. A signal is present when any of its inputs is. The score is null when no purchase carried inputs.
- `components` lists each signal with its weight, coverage and points, so you can recompute the score.
- `recommendations` names each signal worth 1 or more that is present on less than 90% of purchases. Signals that lose the most points come first. Example: `_ga missing on 22% of verified purchases — check @archwayai/pixel cart-attribute bridging`.

| Profile | Signals and weights |
| --- | --- |
| `meta` | em 3, ph 2, external_id 1, fbc 2, fbp 1, client_ip_address 0.5, client_user_agent 0.5 |
| `google_ads`, `google_ads_data_manager` | Google click id (gclid, wbraid or gbraid) 5, em 3, ph 2 |
| `ga4` | ga 8, external_id 2 |
| `default` | em 4, ph 2, external_id 2, ad click id (gclid, wbraid, gbraid or fbc) 1, client_ip_address 0.5, client_user_agent 0.5 |

## Read Google Data Manager diagnostics

A 2xx answer from Data Manager ingestion means only that Google accepted the request. The delivery log keeps its `requestId`. Click-level failures appear later. To read them, post the request id for a `google_ads_data_manager` destination.

```
POST /admin/v1/workspaces/:ws/destinations/:id/diagnostics/data-manager
{"request_id": "..."}
```

The server calls `requestStatus:retrieve` with the destination's credentials. It answers with a summary.

```json
{"destination_id": "...", "summary": {"requestId": "...", "overallStatus": "PARTIAL", "recordsReceived": 5, "recordsMatched": 2, "recordsFailed": 3, "warnings": [],
 "clickDiagnostics": {"EXPIRED_CLICK": 2, "CLICK_NOT_FOUND": 1, "CONVERSION_BEFORE_CLICK": 0, "INVALID_AD_IDENTIFIER": 0, "OTHER": 0}}}
```

`overallStatus` is `PENDING` until Google reports a status, and `PROCESSING` while any destination is still processing. Otherwise it is `SUCCESS`, `FAILED`, or `PARTIAL` for a mix. `recordsMatched` is received minus failed, and stays 0 until processing ends. `INVALID_AD_IDENTIFIER` includes a gclid that belongs to another account.

If Google refuses the call, the answer is HTTP 502 with `class`. `reauth` means fix the connection (401, 403, a refused refresh token). `retry` means try again later (429, network errors), and `retry_after_ms` is set when Google gives a delay. `drop` means the request id is unknown. Other destination types get 400, and missing credentials get 424. No answer contains a token or a credential.

The reason names Google uses for click failures were not checked against the live API. The mapping matches on name patterns, and any reason it does not recognize counts as `OTHER`.

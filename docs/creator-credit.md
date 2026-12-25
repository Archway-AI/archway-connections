# Creator credit from discount codes

A shopper can type a creator's discount code at checkout without a click on any link. The creator credit report gives that sale to the creator.

Code: `packages/server/src/creators/routes.ts`, `packages/server/src/creators/credit-report.ts`, migration `0030_creator_codes`.

## Why codes work this way

- Shopify finds a discount code without regard to case. So `ANA10` and `ana10` are one code here. Source: [`codeDiscountNodeByCode`](https://shopify.dev/docs/api/admin-graphql/latest/queries/codeDiscountNodeByCode) (retrieved 2026-12-24).
- One Shopify order can hold more than one code. So the report needs a rule for which creator gets the order. Source: [Discounts FAQ](https://help.shopify.com/en/manual/discounts/discounts-faq) (retrieved 2026-12-24).
- UpPromote, an affiliate app, gives one order to one affiliate, and a coupon has priority over a link there. Source: [UpPromote tracking types and priority](https://docs.uppromote.com/management/referrals/tracking-types-priority) (retrieved 2026-12-24).

## Creators and codes

All routes are under `/admin/v1/workspaces/:ws` and need the admin key. Request bodies are strict: an unknown key is refused.

| Route | Body | Result |
| --- | --- | --- |
| `GET /creators` | | Every creator with its code history, by key |
| `POST /creators` | `{ key, name }` | 201. 409 `key_conflict` |
| `PATCH /creators/:id` | `{ name }` | 200 |
| `DELETE /creators/:id` | | Only a creator that never had a code. Else 409 `creator_has_codes` |
| `POST /creators/:id/codes` | `{ code, starts_at? }` | 201. 409 `code_in_use`, 409 `overlaps_earlier_assignment`, 400 `invalid_code`, 400 `starts_in_future` |
| `POST /creators/:id/codes/:codeId/end` | `{ ends_at? }` | 200. 409 `already_ended`, 400 `ends_in_future`, 400 `ends_before_start` |

- `key` matches `^[a-z0-9][a-z0-9_-]{0,63}$`. `name` has 1 to 120 characters. A name that holds an email address, or that is a phone number, is refused with `contact_detail`.
- A code can be registered only if ingest can store it: 1 to 255 characters after trimming, no contact detail, and no character that PostgreSQL cannot hold.
- Times are ISO 8601 with an offset, from the year 2000 on.

An assignment of a code to a creator is history.

- One code has one open owner. `code_in_use` names that creator's `id` and `key`.
- To move a code, end the old assignment and start a new one. No route deletes an assignment or changes anything of it except its end.
- `starts_at` is now unless you state it. A code is often older than its registration, so you can state an earlier time. It cannot be in the future. It cannot be before the end of another assignment of the same code.
- `ends_at` is now unless you state it. It cannot be in the future or before `starts_at`.
- To void a mistake, end the assignment at its `starts_at`. It never credits anything, and it blocks no later correction.

```sh
curl -X POST "$CONNECTIONS_URL/admin/v1/workspaces/demo/creators/$CREATOR_ID/codes" \
  -H "authorization: Bearer $CONNECTIONS_ADMIN_KEY" -H "content-type: application/json" \
  -d '{ "code": "ANA10", "starts_at": "2026-12-01T00:00:00Z" }'
```

## The report

`GET /workspaces/:ws/creator-credit?days=30&currency=USD` returns the report. `days` is 1 to 365 (default 30). The MCP tool is `connections_creator_credit_report`.

For each creator: `credited_orders`, `credited_gross_revenue_minor`, `credited_refunds_minor`, `credited_net_revenue_minor`, `other_currency_orders`, and the same orders and net revenue for each assignment in `codes`. Every creator is listed, also with zero, by net revenue, then orders, then key (at most 1000). `totals` counts every creator, and adds `refused_orders` and `unidentified_orders`.

### Never add it to the link report

The [link attribution report](growth-packs-and-governance.md#the-links--pixel--order-attribution-loop) credits an order to a short link. This report credits an order to a creator's code. Neither looks at the other, so **one order can be in both reports. Never add the two.**

### Which order credits whom

1. **Verified sales only.** A `purchase` event with trust 2 counts. A browser event never creates credit.
2. **One copy of an order.** Two sources can send one order. Of the verified copies that hold a code, one is used: the highest trust, then the first received. Its codes, its time and its money count.
3. **One creator for each order.** The codes are read in the order in which the event stores them (`discount_codes`, else `coupon`). The first code that a creator owned at the order's time gets the whole order.
4. **The order's time.** It is `occurred_at` of the used copy. An assignment owns a code from `starts_at` up to, but not at, `ends_at`. The `shopify` webhook source dates an order by its `updated_at` when it first arrives.
5. **The window.** An order is in the report when that time is inside the last `days` days.

The report is computed when you read it. A new assignment with an earlier `starts_at`, a refund, a refusal or an erasure changes the next report.

### Consent and erasure

A discount code is part of the sale, not of browsing. So an order with no stated consent is credited.

An order is left out, and counted only in `refused_orders`, when:

- a refusal of analytics consent covers it: the order's own, its checkout's or its visitor's. A cart whose `__archway_consent` is anything but `analytics` or `marketing`, also an empty or unknown value, is a refusal of the order. A cart without that attribute says nothing, or
- an erasure tombstone matches a key of the order, or
- copies of the order disagree about its visitor, checkout, cart, buyer or time. Attribution then closes the order for good, because it cannot tell which copy is true. So the same order posted again with, for example, another time or a new email address loses its credit. A retry of the same message changes nothing.

For an order whose attribution record holds a consent, `order_attribution_readable` decides, as it does for the link report. A record without a consent is no refusal by itself: then the refusals, closures and tombstones that the order reaches decide. So the retention job, which empties the records that this view hides, does not change the credit.

Credit ends with the retention of events (`RETENTION_EVENTS_DAYS`), when the job removes the event and the attribution record. The event can live longer: a delivery holds it while it is unfinished, or when `RETENTION_DELIVERIES_DAYS` is longer. An order that has lost its attribution record that way is left out and counts in `refused_orders`, also when nobody refused anything, because nothing says any more whether the shopper did.

The Shopify app bridge writes no attribution record, and the `shopify` webhook source does not always write one. Such an order keeps its credit as long as its event is stored, and the report checks every key that `attribution_reach` reaches from the order. A refusal of marketing consent does not leave an order out.

### Money

The amount rules are those of the link report. The purchase amount is `value_minor` of the used copy. The engine source and the Shopify app bridge store the order total there. The `shopify` webhook source stores the subtotal.

A refund counts once, known by its `refund_id`. Without one, the id inside an event id `refund_<order>_<refund>` is used, else the whole event id. When two sources describe one refund, its own amount and its running total can come from different copies. The refunded amount is the larger of the sum of the individual refunds and the largest cumulative refund, and never more than the purchase. A report has one currency: the one you ask for, else that of the most credited orders. Orders in another currency count in `other_currency_orders` and add no money.

### Privacy

The report holds creator keys and names, codes, counts and sums. It holds no order id, event id, visitor id or person key.

## Limits

- **An order the report cannot name.** Below analytics consent, the `shopify` webhook source stores an order without its id. It gets no credit and is counted in `unidentified_orders`. If another source also sent that order with its id, the order is credited from that copy and the webhook copy is still counted there.
- **The Shopify app bridge does not read the cart's consent attributes.** For its orders, a refusal must name the order, for example a purchase of the Pixel with consent denied. A refusal that names only the checkout does not reach them, because the bridge does not link an order to its checkout. A customer redaction from Shopify removes the order. An erasure request by email or user id does so only when another event links that person to the order.
- **A later withdrawal does not reach every order.** The engine source stores the cart's visitor with the order when the cart also states its consent, so a visitor who withdraws consent later takes the order out. The `shopify` webhook source and the app bridge do not store that visitor, so a later withdrawal reaches their orders only when a purchase of the Pixel links the visitor to the order. A cart that already says `denied` when the order arrives works with the engine source and the `shopify` webhook source.
- **A refund in another currency is not subtracted.** A store that sells in several currencies can send a refund in the buyer's currency. It does not reduce an order that is stored in the store's currency.
- **The app bridge names a refund by its transaction id.** The engine and webhook sources use Shopify's refund id. A store that sends one refund through the app bridge and through another source has it subtracted twice, never more than the purchase.
- **Server keys are trusted.** A holder of the write key of an `http` source can send a `purchase` as a server, with trust 2. Keep that key on your server, and give browsers a `pixel` source.
- **No lasting record.** Credit is computed from stored events, so it goes when the retention of events removes them. That is enough for a report and not enough for payouts.
- **Not included.** Creator ownership of short links, payouts, commission, approval and lifetime customers.
- **Not in the configuration export.** `archway.connections.config.v1` does not hold creators or codes, as it does not hold short links. A creator's name can be personal data.

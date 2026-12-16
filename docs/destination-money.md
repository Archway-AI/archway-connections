# Choose the amount each destination receives

A $29 purchase with $3 shipping and $2 tax has a $34 order total. A source might also send $31 as its original value. Choose **Revenue** for the $29 figure, **Order total** for $34, or **Legacy** to keep the original behavior. Configure each destination independently. The stored event retains its separate amounts.

This setting controls the primary amount in Meta, GA4, Google Ads, Google Ads Data Manager, Klaviyo and Slack. It leaves other destinations, item prices, event names, identity, consent, subscriptions and delivery ownership unchanged. It does not turn a browser observation into a verified sale. Count the verified purchase once.

| Choice | Applies to | Required field |
| --- | --- | --- |
| Legacy (default) | Purchases or refunds | Existing adapter behavior for `value_minor` |
| Revenue | `purchase`, `purchase_observed`, `order_completed` | `revenue_minor` for merchandise after discounts, excluding shipping and tax |
| Order total | Same three events | `order_total_minor` including applicable shipping and tax |
| Individual refund | `refund`, `order_refunded` | `refund_minor` for this refund only |

Explicit choices require currency and a nonnegative integer in minor units. Zero is valid. An absent or invalid required field skips that event at that destination with a reason in the delivery log. A subtotal cannot supply missing revenue. A cumulative refund cannot supply an individual refund. Check older records and webhook data before switching. Choosing an amount does not add a missing conversion action or override an opt-out.

## Preview and save

1. Open `/admin/money` on the Connections server over HTTPS or loopback. Enter the workspace slug or UUID and the admin key. The page keeps the key in memory for this tab. Disconnect when finished.
2. Choose the destination and both amounts. Preview impact. Review missing amounts, especially for sources that only send the old value. No preview sends events.
3. Save only after the queue settles. The API refuses a change while a delivery is pending, in flight or possibly delivered. Resolve uncertain deliveries before trying again. An active ingestion transaction can also block saving briefly. A changed configuration, proposed choice or preview count requires a fresh preview.
4. To restore the original behavior, preview and save Legacy for both settings. Saving never replays earlier events. A separately requested replay will use the then-current configuration.

Preview takes the latest 100 matching purchase and refund records within the destination's source scope. It applies current consent, withdrawals, event filters, integration preferences, purchase holds and adapter eligibility as if the destination were enabled. This allows previewing a disabled route. **Examined** counts otherwise eligible events. **Missing** counts those the proposed choice would skip, including a return to Legacy when an adapter requires a value. **Changed** counts different amounts and events that become mappable. **Unchanged** counts the remainder. Counts describe the sample and do not predict vendor acceptance.

## API and agents

Use the authenticated admin API. `GET /admin/v1/workspaces/:ws/destination-money` lists the supported destinations and their current choices. To preview, POST to `/admin/v1/workspaces/:ws/destinations/:id/money` with this body.

```json
{"money":{"purchase":"revenue","refund":"refund"}}
```

To apply, repeat the body with the exact returned `revision` alongside `money`. HTTP 409 requires review. A new destination may include initial `config.money` at creation. Ordinary configuration edits preserve existing choices. Changes on existing destinations go through preview.

Agents use [connections_update_destination_money](../packages/mcp/README.md) with the same choices. Inspect the decision card before confirming. Use `connections_describe_fields` to check source aliases and `connections_money` to convert one amount between decimal and minor units.

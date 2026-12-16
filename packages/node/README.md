# @archwayai/connections-node

Server-side TypeScript/ESM SDK for [Archway Connections](https://github.com/Archway-AI/archway-connections) with automatic batching, exponential backoff + `Retry-After` retries, consent-first helpers, Segment-compatible method ergonomics, and constant-time HMAC webhook signature verification.

## Install

```bash
pnpm add @archwayai/connections-node
```

## Quick Start

```ts
import { ConnectionsClient } from "@archwayai/connections-node";

const connections = new ConnectionsClient({
  host: process.env.CONNECTIONS_URL!,
  writeKey: process.env.CONNECTIONS_WRITE_KEY!,
  environment: "production",
});

connections.identify({
  userId: "user_123",
  traits: { email: "ada@example.com", first_name: "Ada" },
  consent: { scope: "marketing" },
});

connections.trackOrder({
  orderId: "ord_1001",
  currency: "USD",
  total: 49.99,
  userId: "user_123",
  consent: { scope: "marketing" },
  items: [{ item_id: "sku_1", quantity: 1, price_minor: 4999, name: "Ceramic Mug" }],
});

await connections.close();
```

## Restricting destinations

Every event method accepts an optional boolean `integrations` dictionary. For example, `integrations: { All: false, Klaviyo: true }` makes only Klaviyo eligible. The SDK snapshots normalized flags when queueing the event. Unknown exclusions and non-boolean settings suppress all destinations. Source restrictions and consent still apply. Use a collector that supports [per-message controls](https://github.com/Archway-AI/archway-connections/blob/main/docs/segment-integrations.md) before migrating traffic.

## Verifying Incoming Archway Webhooks

```ts
import { verifyWebhookSignature } from "@archwayai/connections-node";

const verified = verifyWebhookSignature(rawBody, req.headers["x-archway-signature"], process.env.WEBHOOK_SECRET!);
if (!verified.ok) throw new Error(verified.reason);
```

## License

Apache-2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).

### Visitor and order fields

`anonymous_id` and `anonymousId` identify the same visitor as `instance_id`. The SDK sends one `identity.instance_id`. Use `userId` for the logged-in account and `sessionId` for the visit.

```ts
client.trackOrder({
  orderId: "ord_1001",
  anonymous_id: "visitor_5",
  currency: "USD",
  revenue: "29.00",
  total: "34.00",
  taxMinor: 200,
  shippingMinor: 300,
});
```

`revenue` is the merchandise amount after discounts, excluding shipping and tax. `total` includes both. These decimal inputs become separate integer amounts. Supply only the amounts you know. The compatibility field `value_minor` takes an explicit `valueMinor` first, then the order total, then reported revenue.

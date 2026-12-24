# Growth packs

Three portable `archway.connections.config.v1` documents. Each one sets up a business model in one apply: sources, a tracking plan, destinations, audiences and journeys.

| Pack | For | Tracking plan | Destinations | Audiences | Journeys |
| --- | --- | --- | --- | --- | --- |
| `dtc-commerce.json` | Storefronts | `page_view`, `product_view`, `product_added`, `checkout_started`, `purchase`, `refund` | Meta Conversions API, GA4, Google Ads Data Manager, Klaviyo | VIP Customers, At-Risk Customers, Abandoned Cart | Abandoned Cart Recovery |
| `subscriptions-retention.json` | Subscription brands | `subscription_started`, `subscription_renewed`, `subscription_paused`, `subscription_cancelled`, `purchase`, `refund` | Klaviyo, signed webhook, ClickHouse | Churn Risk, Active Subscribers | Pre-Renewal Reminder, Winback |
| `b2b-plg.json` | SaaS, product-led growth | `sign_up`, `identify`, `group`, `feature_used`, `trial_started`, `subscription_started` | PostHog, HubSpot, Slack high-value alert, ClickHouse | Power Accounts, Trial Expiring | none |

## What every pack guarantees

- It passes `validateConnectionsConfigV1` with no issue and no warning. It also passes the server's validation with the real adapters, the audience compiler and the journey checks. `packages/server/test/governance-and-attribution-loop.test.ts` checks both.
- `content_sha256` is the canonical digest of the pack. It does not depend on key order. The test fails if a pack changes and its digest does not.
- It holds no secret. Every destination names a `{ "$secretRef": "env:<slot>" }` slot. Provision the slot first, then enable the destination.
- It holds no personal data: no email, phone number or customer id.
- Every destination ships with `enabled: false`, so nothing sends before its secret exists. Ad and messaging destinations also ship with `testMode: true`.
- Money is explicit wherever an adapter supports it: `money: { "purchase": "revenue", "refund": "refund" }`. Purchases send merchandise revenue after discounts. Refunds send the individual refund amount.
- Tracking plans start in `observe` mode. They report violations and drop nothing.

## Before you apply

1. Copy the pack. In an overlay, replace the placeholder ids: Meta `pixelId`, GA4 `measurementId`, Google Ads `customerId` and `conversionActions`, Slack `channel`, and the webhook `url`. See `agent-pack/overlays/` for the overlay format.
2. Provision each `$secretRef` slot in your secret store.
3. ClickHouse destinations name no `url`. They use the server's `CLICKHOUSE_URL`. A URL in the pack would need an entry in `CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS`.
4. Journeys send through template slots such as `template:abandoned-cart-reminder`. Bind each slot to a template version before go-live. Applied journeys start as drafts.
5. Plan the apply, then apply it. When the Action Ledger runs in enforced mode, `connections.config.apply` and `connections.journey.go_live` are governed actions. Each needs a warrant (see `docs/growth-packs-and-governance.md`).

A workspace has one active tracking plan. Applying a second pack with its own active plan fails validation. Set one plan to `draft` in your overlay.

## Changing a pack

Edit the JSON, then write the new digest into `content_sha256`:

```sh
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { validateConnectionsConfigV1 } from "./packages/sdk/src/index.ts";
const r = validateConnectionsConfigV1(JSON.parse(readFileSync(process.argv[1], "utf8")));
console.log(r.valid, r.content_sha256, JSON.stringify(r.issues));
' agent-pack/growth-packs/dtc-commerce.json
```

Run `node --test packages/server/test/governance-and-attribution-loop.test.ts` before you commit. `agent-pack/archway.manifest.json` lists checksums of the pack's files. Wave 3B integration adds these files there.

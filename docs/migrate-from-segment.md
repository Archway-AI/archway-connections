# Migrating from Segment to Archway Connections

Archway Connections is designed so existing **Segment** teams can migrate incrementally — starting with a **zero-rewrite `apiHost` switch** for browser, iOS, and Android clients — without rewriting instrumentation across your apps.

## 1. Zero-Rewrite Client Switch (`apiHost`)

Archway Connections implements the Segment HTTP Tracking API endpoints alongside canonical routes:

| Canonical Route | Segment Shorthand | Event Type |
| --- | --- | --- |
| `POST /v1/track` | `POST /v1/t` | `track` |
| `POST /v1/batch` | `POST /v1/b` | batch (`{ events }` or `{ batch }`) |
| `POST /v1/identify` | `POST /v1/i` | `identify` |
| `POST /v1/page` | `POST /v1/p` | `page` (`page_view`) |
| `POST /v1/screen` | `POST /v1/s` | `screen` (`screen_view`) |
| `POST /v1/group` | `POST /v1/g` | `group` |
| `POST /v1/alias` | `POST /v1/a` | `alias` |
| `POST /v1/consent` | — | `consent` (`consent_updated`) |

Authentication accepts `Authorization: Bearer <writeKey>`, HTTP Basic (`Authorization: Basic base64(writeKey:)`), `X-Write-Key: <writeKey>`, or Segment's browser `body.writeKey`.

### Browser (`@segment/analytics-next`)

Point `apiHost` at your Archway Connections host (no changes to `analytics.track()`, `identify()`, `page()`, or `group()` calls):

```ts
import { AnalyticsBrowser } from "@segment/analytics-next";

export const analytics = AnalyticsBrowser.load({
  writeKey: process.env.NEXT_PUBLIC_ARCHWAY_WRITE_KEY!,
  cdnSettings: {
    integrations: {
      "Segment.io": {
        apiHost: "collect.example.com/v1",
      },
    },
  },
});
```

### iOS (`analytics-swift`) & Android (`analytics-kotlin`)

Set `apiHost` in the SDK configuration (`Configuration(writeKey: ...)`):
- `analytics-swift`: `configuration.apiHost("collect.example.com/v1")`
- `analytics-kotlin`: `apiHost = "collect.example.com/v1"`

Archway automatically infers `source: "ios"` or `source: "android"` from `context.os.name` / `context.library.name` and normalizes `screen` calls to `screen_view`.

### Server-Side Node.js (`@segment/analytics-node` -> `@archwayai/connections-node`)

Swap the import when ready for native Archway batching, `Retry-After` backoff, consent helpers, and deterministic `purchase_<orderId>` deduplication:

```ts
import { ConnectionsClient } from "@archwayai/connections-node";

const connections = new ConnectionsClient({
  host: process.env.CONNECTIONS_URL!,
  writeKey: process.env.CONNECTIONS_WRITE_KEY!,
});

connections.identify({ userId: "u_42", traits: { email: "ada@example.com" }, consent: { scope: "marketing" } });
connections.trackOrder({ orderId: "ord_1001", currency: "USD", total: 49.99, userId: "u_42", consent: { scope: "marketing" } });
await connections.close();
```

## 2. Automatic Wire Normalization

At the ingest boundary (`@archwayai/connections-spec`), Segment payloads normalize automatically:

- **Event display names:** `"Product Viewed"` -> `product_view`, `"Product Added"` -> `product_added`, `"Checkout Started"` -> `checkout_started`, `"Order Completed"` -> `purchase_observed` (for browser/mobile sources) or `purchase` (for `server` sources), `"Signed Up"` -> `sign_up`, and arbitrary Title Case names -> `snake_case`.
- **Money safety:** Decimal `revenue` / `total` / `value` converts cleanly to integer `value_minor` (respecting 0-decimal currencies like JPY and 3-decimal currencies like KWD).
- **Traits & Context:** camelCase traits (`firstName`, `lastName`, `postalCode`) normalize to canonical snake_case; `context.page.{url,path,title,referrer}` and `context.campaign` map directly into Archway `context`.
- **Flat eCommerce v2 Product events:** Top-level `product_id`, `sku`, `name`, `price`, `quantity` on Product Viewed/Added/Removed events normalize into `properties.items[]`.
- **Fail-closed consent:** Segment `context.consent.categoryPreferences` maps fail-closed into Archway `consent.scope` (`Advertising` + `Analytics` -> `marketing`; `Analytics` only -> `analytics`; explicit `Analytics: false` -> `denied`, even if `Advertising: true`).

## 3. Recommended Zero-Risk Shadow Rollout

1. Create a workspace and `http` source in Connections with `default_consent_scope: "unknown"` (fail-closed) or `"analytics"` if your upstream banner already gates traffic.
2. Create destinations with `test_mode: true` first and verify mappings via `POST /admin/v1/workspaces/:ws/destinations/:id/test-send`. Note the difference between adapter test modes: adapters without a vendor sandbox (`webhook`, `slack`, `posthog`, `hubspot`, `klaviyo`, `clickhouse`) perform a **zero-network dry run** (`dryRun: true`), whereas adapters with vendor validation endpoints still transmit requests (`ga4` posts to `/debug/mp/collect`, `google_ads` / `google_ads_data_manager` send `validate_only` requests, and `meta` sends with `test_event_code`). Use synthetic test payloads when validating vendor-sandbox destinations.
3. Enable live delivery one destination at a time, using subscription `when` filters (e.g., `properties.value_minor >= 5000`) and inspecting `/admin/v1/workspaces/:ws/destinations/:id/health` before turning off Segment.

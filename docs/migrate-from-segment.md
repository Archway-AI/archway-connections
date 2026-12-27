# Collecting Segment SDK events with Archway

Point the application at Archway once. Keep existing instrumentation where the calls below match. Choose the delivery path independently for each destination.

- **B · Temporary forwarding.** Archway collects and stores consent-gated events. Its worker forwards eligible events to a dedicated Segment source for the selected cloud destinations. Switch each destination to its direct Archway adapter when ready.
- **C · Independent collection.** Archway serves settings, collects events and dispatches directly. Start here if all required adapters are ready. The tested client settings work without a Segment account, credential, CDN or forwarding destination.

Use one collector per app. Sending the same event from both the app and the worker can double count it. Inventory device plugins, cached settings, external loaders and other client-side network calls separately.

## Configure the collector

Create a separate public `pixel` source for each browser or mobile app and a private `http` source for a server. Issue new Archway write keys. Keep the source default at `unknown` unless consent is enforced before capture. Never put a server credential or the outbound Segment key in an app.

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

By default the collector accepts JSON and gzip batches up to 100 events and 512 KiB before and after decompression. HTTP 202 can include individual rejections. Inspect each result and reconcile stored IDs. Preserve a unique, stable `messageId` on retries. Use 8–100 characters from the accepted Archway ID alphabet when forwarding.

### Larger server SDK batches

For a dedicated HTTP source, pass a map of source IDs to `createApp` or `startConnectionsServer`. The host selects the profile at startup. To roll back, resize the producer's batches first, remove that entry and restart the host.

```ts
const app = createApp({
  ...deps,
  httpBatchProfiles: new Map([
    [segmentSourceId, "segment"],
    [rudderSourceId, "rudderstack"],
  ]),
});
```

Only header-authenticated `POST /v1/batch` and `POST /v1/b` requests carrying a `batch` array use the selected profile. Server callers should omit Origin. When present, it must match a configured collector origin exactly. Body-key clients, public pixels, the native `events` array and every other route retain the native limits. Keep the proxy's upload and timeout settings consistent with the selected profile.

| Profile | Encoded and decoded request bytes | Bytes per event | Events |
| --- | ---: | ---: | ---: |
| [Segment HTTP](https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/server/http-api) | 500,000 | 32,000 | 2,500 |
| [RudderStack HTTP](https://www.rudderstack.com/docs/sources/event-streams/http/) | 4,000,000 | 32,000 | 2,500 |

Archway uses decimal byte limits and caps both profiles at 2,500 items to bound server work. The per-event count uses the original UTF-8 JSON value, including escapes and internal whitespace. HTTP 413 applies to the whole request when any byte limit fails. Invalid envelopes, conflicting `event_id` and `messageId`, or excess items return 400. Avoid duplicate keys. For every retry, preserve each message ID and payload.

An authenticated, size-valid batch still records order attribution refusals before a 400 or 429. This protects a linked order when a denial arrives in a malformed envelope. The reader handles the first 2,500 items of a profiled batch, or the first 100 native items when both `events` and `batch` are present. Send remaining items in a corrected request.

The request consumes a single source rate-limit slot. Archway checks all sizes before ingest and processes up to 100 events per transaction in input order. Earlier chunks may commit if a later chunk encounters a database outage. Retry with the original IDs and reconcile each result. The response uses Archway's ordered receipts. HTTP 202 can contain duplicates, consent restrictions, guard drops and individual rejections. These profiles do not emulate vendor success codes, ingestion policies, hosted throughput or destination delivery.

### Browser

Bundle the SDK with the app. Configure `CONNECTIONS_COLLECTOR_ORIGINS` with exact website origins separated by commas, including scheme and nonstandard port. Serve the collector over HTTPS. For Analytics.js 1.84.4 use the collector origin for settings and the host with the API path for events.

```ts
import { AnalyticsBrowser } from "@segment/analytics-next";

const [analytics] = await AnalyticsBrowser.load(
  { writeKey: publicArchwayKey, cdnURL: "https://collect.example.com" },
  { integrations: { "Segment.io": { apiHost: "collect.example.com/v1" } } },
);
```

The [Chromium probe](../scripts/segment-compat/web/README.md) also shows inline settings with the public key and metrics disabled. The collector answers `GET /v1/projects/:writeKey/settings` for active pixel sources only. Redact that URL in proxy and access logs. Browser preflight and retry headers apply to collection endpoints only.

### iOS and Android

Set both `apiHost` and `cdnHost` to `collect.example.com/v1`. Supply a local fallback, turn off telemetry, and test a fresh install and an upgrade with existing settings. Follow the [Swift and Kotlin configuration examples](../scripts/segment-compat/mobile/README.md). On Kotlin 1.27.0 pause capture during logout until the SDK reports a cleared user ID and a new anonymous ID.

The probes exercise Analytics-Swift 1.10.4 on macOS and Analytics-Kotlin core 1.27.0 on the JVM, with settings online and unavailable. Check app lifecycle, offline queues, TLS and installed plugins on a device before migration.

### Server

For Analytics Node 3.1.0 the host is the origin. The client adds the batch path.

```ts
import { Analytics } from "@segment/analytics-node";

const analytics = new Analytics({
  writeKey: process.env.CONNECTIONS_WRITE_KEY!,
  host: "https://collect.example.com",
});
```

The [server probe](../scripts/segment-compat/web/probe.mjs) exercises six event types. Other server SDKs need a transport check for their host option, authentication, batching and retry behavior.

### Native Archway clients

Swap the import when ready for native Archway batching, `Retry-After` backoff, consent helpers, and deterministic `purchase_<orderId>` deduplication.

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

## What changes in transit

At the ingest boundary (`@archwayai/connections-spec`), Segment payloads become canonical Archway events.

- **Event display names:** `"Product Viewed"` -> `product_view`, `"Product Added"` -> `product_added`, `"Checkout Started"` -> `checkout_started`, `"Order Completed"` -> `purchase_observed` (for browser/mobile sources) or `purchase` (for `server` sources), `"Signed Up"` -> `sign_up`, and arbitrary Title Case names -> `snake_case`.
- **Money safety:** Decimal `revenue` / `total` / `value` converts cleanly to integer `value_minor` (respecting 0-decimal currencies like JPY and 3-decimal currencies like KWD).
- **Traits & Context:** camelCase traits (`firstName`, `lastName`, `postalCode`) normalize to canonical snake_case; `context.page.{url,path,title,referrer}` and `context.campaign` map directly into Archway `context`.
- **Flat eCommerce v2 Product events:** Top-level `product_id`, `sku`, `name`, `price`, `quantity` on Product Viewed/Added/Removed events normalize into `properties.items[]`.
- **Fail-closed consent:** Segment `context.consent.categoryPreferences` maps fail-closed into Archway `consent.scope` (`Advertising` + `Analytics` -> `marketing`; `Analytics` only -> `analytics`; explicit `Analytics: false` -> `denied`, even if `Advertising: true`).

For conflicting consent aliases, a refusal takes precedence. A purpose veto can also lower the effective scope and stop earlier queued deliveries. Use [per-message integration flags](segment-integrations.md) for routing preferences. They do not grant consent. Track calls carrying a message ID keep the original event label for forwarding. Forwarded properties use the normalized event. Compare the result with each destination's expected field names, currency units and identity rules.

## Set up temporary forwarding

Use the authenticated admin API in a test workspace with synthetic events. This example shows the body for `POST /admin/v1/workspaces/:ws/destinations`. Substitute the UUID of the Archway collection source.

```json
{
  "type": "segment",
  "name": "Web migration",
  "enabled": false,
  "test_mode": true,
  "credential_ref": "migration",
  "event_filter": { "source_ids": ["00000000-0000-4000-8000-000000000001"] },
  "config": { "region": "us", "targets": ["Klaviyo", "HubSpot"] }
}
```

Use a separate Segment source in the correct region. Disable unrelated integrations, warehouses and other exports on that source. Verify the exact [supported target names, consent categories and payload limits](../packages/destinations/README.md#temporary-segment-forwarding). With the standard credential provider the example resolves `CONNECTIONS_WS_<WORKSPACE_ID>_MIGRATION_SEGMENT_WRITE_KEY` in the worker. A synthetic value suffices for the Segment dry run. Some direct adapters transmit to vendor validation endpoints even in test mode.

Forwarding requires effective marketing consent and no explicit unresolved or denied purpose. It sends one allowlist per message. With `All: false`, explicitly allow both `Segment.io` and each intended target. A more restrictive inbound flag wins. The worker retries with the same message ID. Segment HTTP 200 records a transport acknowledgment. Check actual downstream receipts and counts separately.

One relay can be activated for each collection source. Correct the draft before enabling it. Activation fixes the source and target list. Pausing retains ownership and stops new routing to that destination. Prepare a disabled direct destination with its own reference, the same single source and the same test mode. Configure the actual metric mapping, for example `{"eventMap":{"trial_started":"Trial Started"}}` for Klaviyo.

### Config-as-Code

In an `archway.connections.config/1` manifest, use the **source name** so each workspace resolves its own ID. This example assumes an HTTP or pixel source named `App` in the workspace or the same manifest.

```json
{
  "type": "segment",
  "name": "Temporary forwarding",
  "enabled": false,
  "testMode": true,
  "eventFilter": { "sourceNames": ["App"] },
  "config": { "region": "eu", "targets": ["Klaviyo"] },
  "credentialRef": "migration"
}
```

The region determines the endpoint. Keep the write key in the credential provider. Exports omit local IDs, activation timestamps and handoff history. Existing source restrictions and money choices survive edits that omit them. Set `config.money` on a new supported direct destination, for example `{"purchase":"revenue","refund":"refund"}`. To change an existing amount selection, use the destination-money preview and its revision. Use the handoff below to move a live target.

## Preview, switch and roll back

1. Preview with `POST /admin/v1/workspaces/:ws/destinations/:relayId/segment-handoff` and the body below. Omit `revision` for a read-only comparison.
2. Inspect `comparison` for the latest 100 retained events on that source. The counters `both`, `segment_only`, `direct_only` and `neither` measure local eligibility for the selected target. Correct unexpected differences. Compare actual IDs and totals downstream as well. The `segment` and `direct` status counts cover each entire retained queue, including other relay targets.
3. Drain pending retries, in-flight work and ambiguous sends. Inspect dead and dropped events separately. Repeat the preview, then submit the same body with the returned `revision` added. A stale configuration or unsettled queue returns HTTP 409. A successful response has `applied: true`. Archway changes both routes in one transaction, disabling the relay when the last target leaves.
4. Verify new event IDs in the direct destination. For rollback preview with `"to":"segment"`, check receipts and queue status again, then submit the new revision. Rollback changes future delivery only. Resume a paused multi-target relay before rolling a target back into it.

```json
{
  "direct_id": "00000000-0000-4000-8000-000000000002",
  "target": "Klaviyo",
  "to": "direct"
}
```

Replay leaves events received at or before the latest switch alone on both affected routes, even in `all` mode. This conservative boundary covers the whole relay, including other targets. A newly activated relay also excludes history through activation. Keep the migration source until the observation and rollback window closes. For independent operation check the client network trace and confirm that no Segment relay is enabled.

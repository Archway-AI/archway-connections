# @archwayai/connections-web

Zero-dependency Apache-2.0 browser SDK for Archway Connections. The core browser code is under 8 KB gzipped, and a test enforces that.

- First-party storage: a `SameSite=Lax` cookie mirrored to `localStorage`, so each copy restores the other after Safari ITP expiry.
- Click-ID and UTM capture, with first touch and last touch kept for 90 days.
- Fail-closed consent. Nothing reaches the network until a CMP or your code grants `analytics` or `marketing`.
- Adapters for OneTrust, Cookiebot, Google Consent Mode v2 and the Shopify Customer Privacy API.
- Batched delivery with retries, and `fetch` with `keepalive` on page hide.
- `createFirstPartyCollectHandler`, a Web Fetch handler that serves the collector from your own domain.

```ts
import { createConnectionsWebClient, createOneTrustAdapter } from "@archwayai/connections-web";

const connections = createConnectionsWebClient({
  writeKey: "wk_live_…",
  endpoint: "/collect",              // the edge proxy on your domain, or https://collect.example.com
  consent: createOneTrustAdapter(),
  autoPageViews: true,
});

connections.identify("user-42", { email: "ada@example.com" });
connections.track("add_to_cart", { item_id: "SKU-1" });
connections.order({ orderId: "1001", currency: "USD", valueMinor: 12_500 });
```

```ts
// Cloudflare Worker, Vercel Edge, Deno or Bun
import { createFirstPartyCollectHandler } from "@archwayai/connections-web";

const collect = createFirstPartyCollectHandler({ upstreamOrigin: "https://collect.archway.example", pathPrefix: "/collect" });
export default { fetch: collect };
```

See [docs/web-sdk.md](../../docs/web-sdk.md) for the wire format, the consent rules, delivery and the proxy's security model.

## Use an existing Archway Pixel

Point the Pixel at the first-party handler above. Give it the Website source's public write key through the encoder. Run only one browser collector for these events.

```ts
import { createPixel, manualConsent } from "@archwayai/pixel";
import { createPixelCollector } from "@archwayai/connections-web";

const consent = manualConsent();
const { collector, encode, withdraw } = createPixelCollector({ writeKey: websiteWriteKey });
const pixel = createPixel({ collector, encode, consent });

async function onConsentChanged(snapshot: Parameters<typeof consent.set>[0]) {
  consent.set(snapshot);
  if (!snapshot.decided || !snapshot.categories.analytics) {
    await withdraw(snapshot.decided ? "denied" : "unknown");
  }
  await pixel.flush();
}
```

Call `onConsentChanged` with each CMP snapshot. The encoder skips undecided captures even after a later grant. It also drops unsent marketing events on a downgrade. Pixel itself clears the queue on full denial. The explicit withdrawal sends only a consent record with the last encoded instance and user IDs so Connections can stop pending deliveries. Retry a failed withdrawal before resuming collection. Its event ID and time stay stable during retries on the same page. Cross-page consent enforcement requires your CMP's durable record.

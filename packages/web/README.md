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
import { capGpc, consentScope, createPixel, manualConsent } from "@archwayai/pixel";
import { createPixelCollector } from "@archwayai/connections-web";

const consent = manualConsent();
function withdrawalStorage() {
  try { return { withdrawalStore: window.sessionStorage }; }
  catch { return {}; }
}
const { collector, encode, withdraw, retryWithdrawal } = createPixelCollector({
  writeKey: websiteWriteKey,
  // Opt in only when your consent manager permits this storage.
  ...withdrawalStorage(),
});
const pixel = createPixel({ collector, encode, consent });

async function onConsentChanged(snapshot: Parameters<typeof consent.set>[0]) {
  const decision = capGpc(snapshot, window);
  const scope = consentScope(decision);
  if (scope === "marketing") await retryWithdrawal();
  consent.set(decision);
  if (scope !== "marketing") await withdraw(scope);
  await pixel.flush();
}
```

Apply the consent manager’s current decision on each page and process changes in order. Keep collection paused while the manager loads. Reserve an explicit `unknown` update for a reset of consent. The Pixel drops its queue on full denial. The bridge also tells Connections to stop earlier queued work when the shopper removes marketing permission, including when Global Privacy Control limits consent to analytics.

By default the bridge keeps the withdrawal subject in memory for the current page. The optional `withdrawalStore` implements `getItem`, `setItem` and `removeItem`. The example uses same-tab session storage when available. Browser storage is scoped by the first-party collector path and public write key. Use opaque IDs. The record contains the instance and user IDs for withdrawal plus the pending decision’s scope, time and event ID when needed. It never grants permission or identifies anonymous tracking events. Keep it available until the withdrawal has been acknowledged.

Await withdrawal before resuming collection. On a failed response, call `retryWithdrawal()` when connectivity returns. The retry uses the original ID and timestamp. A confirmed opt-out clears that subject. An analytics-only decision retains it in case the shopper later opts out completely. Unavailable storage limits recovery to the current page. Closing the tab ends session storage. Your consent manager owns the durable decision across visits.

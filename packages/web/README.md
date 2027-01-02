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

### Optional offline restart

The standard client keeps the event queue in memory. For a site that permits first-party event storage, use the offline client and supply the authenticated session on every page. Wait until the session is known. Pass `null` only for a logged-out visitor.

```ts
import { createOfflineWebClient, createOneTrustAdapter } from "@archwayai/connections-web";

const connections = await createOfflineWebClient({
  endpoint: "/collect",
  writeKey: "wk_live_…",
  currentUserId: session?.userId ?? null,
  consent: createOneTrustAdapter(),
});
```

This opt-in writes permitted events and identifiers to `localStorage` in plain text. Never include secrets or sensitive data in properties, URLs or page titles. Calls containing traits stay in memory. The offline client waits for fresh permission after each restart. Call `reset()` at logout. Use a single active client per collector and storage key. See [offline delivery limits](https://github.com/Archway-AI/archway-connections/blob/main/docs/web-sdk.md#offline-restart) before enabling it.

See [docs/web-sdk.md](https://github.com/Archway-AI/archway-connections/blob/main/docs/web-sdk.md) for the wire format, the consent rules, delivery and the proxy's security model.

## Run a browser action alongside the collector

`DeviceWebClient` adds opt-in marketing actions for selected `track` events. The standard client sends only to the collector. Use one client on the page. Keep vendor imports and cookie writes inside the lazy loader, including any initialization that happens at module import.

```ts
import { DeviceWebClient, createOneTrustAdapter } from "@archwayai/connections-web";

const connections = new DeviceWebClient({
  endpoint: "/collect",
  writeKey: websiteWriteKey,
  consent: createOneTrustAdapter(),
  devicePlugins: [{
    name: "purchase",
    enabled: true,
    events: ["purchase"],
    properties: ["currency", "value_minor"],
    async load(signal) {
      const { sendPurchase, clearDeviceState } = await import("./purchase-action.js");
      signal.throwIfAborted();
      signal.addEventListener("abort", clearDeviceState, { once: true });
      return event => sendPurchase(event.event_id, event.properties, signal);
    },
  }],
});

connections.order({ orderId: "1001", currency: "USD", valueMinor: 12500 });
```

The site supplies `purchase-action.js`. The SDK loads an enabled plugin on the first matching event captured under marketing consent. Unknown permission, a conflicting purpose, analytics alone and Global Privacy Control block the action. This rule also applies with `requireConsent: false`. Events held before consent and cloud retries never invoke it. Each action receives the event name, ID, timestamp and explicitly selected scalar properties. Identity, traits, URLs and nested properties stay out of the action.

Use the same `event_id` for device and server delivery. This example produces `purchase_1001`. A receiving system must deduplicate the two receipts by that ID. Confirm vendor support before enabling a mixed route.

The SDK aborts the plugin signal when permission falls below marketing, when a known user changes, or on `reset()` or `destroy()`. Load trusted code only. Pass the signal to requests, check it after every asynchronous load, and clear cookies and listeners on abort. The SDK cannot retract a completed send or stop third-party code that ignores cancellation. Call `reset()` on logout. After denial, the client discards stored identity and ignores further identification until consent changes.

Device sends are best effort. The SDK allows up to 100 pending actions per plugin. Use `onDeviceError(name, stage)` for load, send or overflow failures. A new matching event can retry a failed load. `flush()` and `stats()` cover cloud delivery only. The cloud queue can retry offline events on the same page. It lives in memory and does not survive reload. First-party identity can survive reload with permission.

After building the packages, run `PLAYWRIGHT_DIR=/path/to/playwright-project node --test scripts/device-studio.mjs` from the repository root. The script uses `playwright-core` and a loopback collector and device. It defaults to Chromium and also accepts `STUDIO_BROWSER=firefox`.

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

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

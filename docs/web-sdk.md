# Connections Web SDK

`@archwayai/connections-web` (`packages/web`) is the first-party browser collection SDK for Connections. It has no runtime dependencies. It compiles without the DOM lib: every browser object it touches has a small structural type (`BrowserLikeWindow`, `DocumentLike`, `StorageLike`, `NavigatorLike`), so tests drive it with plain objects in Node.

The core browser payload (`client`, `storage`, `attribution`, `consent`) must stay under 8,192 bytes gzipped. `web-sdk.test.ts` transpiles those four modules to ESM (matching the shipped `type: "module"` package) with comments and leading indentation removed (still unmangled), gzips them at level 9, and fails above the budget. Real app bundlers that minify and mangle identifiers produce a smaller payload. The edge proxy is not part of the browser payload.

## Setup

```ts
import { createConnectionsWebClient, createGoogleConsentModeAdapter } from "@archwayai/connections-web";

const connections = createConnectionsWebClient({
  writeKey: "wk_live_…",
  endpoint: "https://collect.example.com", // or a same-origin proxy path such as "/collect"
  consent: createGoogleConsentModeAdapter(),
  emitConsentEvent: true,
  autoPageViews: true,
});
```

| Option | Default | Meaning |
| --- | --- | --- |
| `endpoint` | required | Collector base URL or same-origin path. Must be https, or http on loopback. No credentials and no query string. |
| `batchPath` | `/v1/batch` | Appended to `endpoint`. |
| `requireConsent` | `true` | Fail closed while consent is `unknown`. |
| `consent` | none | A CMP adapter. |
| `emitConsentEvent` | `false` | Send `consent_updated` when consent resolves to `analytics` or `marketing`. |
| `cookieDomain` | host only | `Domain` attribute for the first-party cookie. |
| `cookieMaxAgeDays` | `365` | Cookie lifetime. |
| `attributionWindowDays` | `90` | How long first touch and last touch live. |
| `maxBatchSize` | `20` | Events per request (1 to 100). A full batch flushes at once. |
| `flushIntervalMs` | `5000` | Flush delay for a partial batch. |
| `maxQueueSize` | `200` | Queue cap. The oldest event is dropped on overflow. |
| `maxPendingConsent` | `100` | Cap on events waiting for consent. The oldest is dropped on overflow. |
| `maxRetries` | `3` | Retries per batch on 408, 429, 5xx and network errors. |
| `retryBaseMs` / `retryMaxMs` | `500` / `30000` | Exponential backoff with jitter. `Retry-After` is honored up to `retryMaxMs`. |
| `allowBeaconFallback` / `beaconUrl` | off | See [Unload delivery](#unload-delivery). |

## Methods

| Method | Wire event |
| --- | --- |
| `page({ name?, category?, properties? })` | `type: "page"`, `event_name: "page_view"` |
| `track(eventName, properties?, { eventId?, occurredAt? })` | `type: "track"` |
| `identify(userId, traits?)` | `type: "identify"`. Sets `identity.user_id` on this and later events. |
| `order({ orderId, currency, valueMinor, items?, coupon?, shippingMinor?, taxMinor? })` | `event_name: "purchase"`, `event_id: "purchase_<orderId>"` |
| `setConsent(scope, source?)` | none, or `consent_updated` |

Capture methods return the `event_id`, or `undefined` when the call is invalid or consent is `denied`. Invalid calls also reach `onError` with `code: "invalid"`. `order` requires a 3-letter currency, and integer, non-negative minor units for `valueMinor`, `shippingMinor`, `taxMinor` and item `price_minor`. It never throws, so a bad call cannot break a checkout page. `purchase_<orderId>` is the id the server SDK derives, so a browser purchase and a server purchase deduplicate.

`getAnonymousId()`, `getAttribution()` and `stats()` read state. `enableAutoPageViews()` tracks the current page, then one `page_view` per `pushState`, `replaceState` or `popstate` that changes the URL. It returns an uninstall function. `reset()` rotates the anonymous id and clears the user id and traits. It keeps consent, so a denial survives a logout. `destroy()` removes every listener, the history wrappers, the CMP adapter and the flush timer. It does not send the queue; call `flush()` first.

## Wire format

Each request is `POST <endpoint>/v1/batch` with `Content-Type: application/json` and `X-Write-Key: <writeKey>`. The write key is never put in a URL. Requests use `credentials: "omit"`, so site cookies never reach the collector.

```json
{
  "batch": [{
    "event_id": "8b0c…",
    "type": "page",
    "event_name": "page_view",
    "occurred_at": "2026-12-24T10:00:00.000Z",
    "source": "web",
    "identity": { "instance_id": "…", "user_id": "user-42" },
    "context": {
      "page_url": "https://shop.example.com/spring?gclid=…",
      "page_path": "/spring",
      "title": "Spring sale",
      "referrer": "https://www.google.com/",
      "click_ids": { "gclid": "…", "fbp": "fb.1.…" },
      "campaign": { "source": "google", "medium": "cpc", "name": "spring", "term": "shoes", "content": "hero" },
      "library": { "name": "@archwayai/connections-web", "version": "0.1.0" }
    },
    "consent": { "scope": "marketing", "source": "onetrust" },
    "properties": {}
  }],
  "sent_at": "2026-12-24T10:00:05.000Z"
}
```

The field names follow the collector's `archway.event.v1` schema in `@archwayai/connections-spec`. The tests parse every emitted event with that schema's `parseEvent`. Four names differ from an earlier draft, because the draft names would be refused or dropped:

- `source` is `"web"`. The schema has no `"browser"` value.
- UTM values go in `context.campaign`, with `utm_campaign` as `name`. The schema has no `context.utm`, so it would be dropped.
- The page title goes in `context.title`.
- `li_fat_id` goes in `properties.li_fat_id`. `context.click_ids` is a closed list without it, and an unknown key rejects the event.

`traits` are sent only on `identify`. Known spec traits (`email`, `phone`, `first_name` and so on) stay at the top level. Other primitive traits go in `traits.extra`. Traits are kept in memory and never written to storage. Switching known users runs `reset()`. This discards pending consent events and saved attribution, clears traits and rotates the anonymous ID. On the default client, previously consented events already queued for delivery retain their original identity. On the offline client a reset discards them.

## Storage and attribution

The SDK stores one JSON value under `_awc`: the anonymous id, the user id, and the first and last touch. It writes the value to `localStorage` and to a cookie (`Path=/; SameSite=Lax`, `Secure` on https, optional `Domain`). It reads `localStorage` first, then the cookie, then memory. Safari ITP caps script-set cookies at 7 days, and clearing site data can remove either copy. Each successful write restores both. If both throw (private mode, sandboxed frames), the SDK keeps working from memory for the page's lifetime. If the value is too large for a cookie, the cookie keeps only the ids.

The anonymous id is `crypto.randomUUID()`, or a v4 UUID from `crypto.getRandomValues` where `randomUUID` is missing.

A touch is a page view that carries a click id (`gclid`, `gbraid`, `wbraid`, `fbclid`, `ttclid`, `msclkid`, `li_fat_id`, `rdt_cid`, `twclid`), a UTM parameter, or an external referrer. Direct and internal visits are not touches. A touch keeps the landing path and the referrer's origin, never the referrer's path. First touch holds until it is older than the window. Last touch is the newest touch in the window. Values have control characters and lone surrogates removed and are capped at 256 characters (512 for click ids). `_fbp`, `_fbc` and `_ga` are read on each event and never written.

Storage is consent-gated too. Nothing is written before consent is `analytics` or `marketing` (or `unknown` with `requireConsent: false`). A `denied` decision deletes the stored value.

## Consent

The client holds one consent state: `unknown`, `denied`, `analytics` or `marketing`, plus the CMP name and any Google Consent Mode purposes.

| State | Events |
| --- | --- |
| `unknown` (with `requireConsent: true`) | Wait in a buffer of at most `maxPendingConsent`. Never sent. If consent transitions from granted back to `unknown`, queued events move back into the pending buffer. |
| `denied` | Both the pending buffer and queued batches are purged, active flush timers are cleared, in-flight retries abort (even if consent is later re-granted before backoff finishes), and `_awc` storage is deleted. New events are dropped. All purged and dropped events count in `stats().droppedByConsent`. Nothing is sent to the collector on `denied`; if a site requires a server-side withdrawal record, the site's backend should call Connections' consent withdrawal API. |
| `analytics` | Buffered and already-queued events are stamped and trimmed. Only `_ga` stays in `click_ids`, `li_fat_id` is removed, and marketing click-ID query parameters are stripped from `page_url` and `referrer`. |
| `marketing` | Buffered events are stamped and queued. All click ids are sent. |

Events are stamped with the active consent state before queueing and re-checked before every send, retry, requeue and unload. Downgrading from `marketing` to `analytics` re-trims queued events (including stripping click-ID query parameters from `page_url` and `referrer`). With Global Privacy Control on (`navigator.globalPrivacyControl`), `marketing` is capped at `analytics` and the event carries `gpc: true`. The collector applies the same rules again; the client trims identifiers first so they never leave the browser.

Each adapter emits a state only when its CMP has one, so a CMP that has not loaded leaves the client at `unknown`. An adapter that throws also leaves it at `unknown`.

| Adapter | Reads | Follows |
| --- | --- | --- |
| `createOneTrustAdapter({ analyticsCategory = "C0002", marketingCategory = "C0004" })` | `OnetrustActiveGroups`. Emits per-purpose consent and derives scope via `scopeFromPurposes` (refusing analytics resolves to `denied` even if marketing is granted). No granted category means `denied` only after `IsAlertBoxClosed()` or the `OptanonAlertBoxClosed` cookie; before that it is `unknown`. | `OptanonWrapper` (chained), `OneTrust.OnConsentChanged`, `OneTrustGroupsUpdated` |
| `createCookiebotAdapter()` | `Cookiebot.consent.marketing` and `.statistics`. Emits per-purpose consent and derives scope via `scopeFromPurposes` (refusing statistics resolves to `denied`). No grant means `denied` only once `Cookiebot.hasResponse` is true. | `CookiebotOnAccept`, `CookiebotOnDecline`, `CookiebotOnConsentReady` |
| `createGoogleConsentModeAdapter({ region? })` | Every `gtag("consent", "default" \| "update", …)` entry in `dataLayer`, in order. The scope follows the spec's `scopeFromPurposes`. A denial stated only by `default` is the pre-banner state, so it is `unknown`. With a valid `opts.region` (`XX` or `XX-YY`), malformed region strings inside `dataLayer` commands are ignored and more specific valid regional `default` matches (subregion > country > global) win regardless of order; a country-only code (such as `US`) still fails closed on `<country>-*` denials (such as `US-CA`) while ignoring `<country>-*` grants. Without a valid `opts.region`, regional denials fail closed over global grants while regional grants are ignored, and `update` resolves only the purposes it names. The purposes are sent on the wire. | `dataLayer.push` (chained) |
| `createShopifyPrivacyAdapter()` | `Shopify.customerPrivacy.marketingAllowed()` and `.analyticsProcessingAllowed()`. Emits per-purpose consent and derives scope via `scopeFromPurposes` (refusing analytics resolves to `denied`). | `visitorConsentCollected` |
| `createStaticConsentAdapter(scope)` | A fixed scope. | nothing |

Every adapter takes `{ source }` to override the `consent.source` label. Stopping an adapter removes its listeners and restores a wrapped function, unless another script wrapped it after the adapter did.

## Delivery

By default, events queue in memory. A full batch (`maxBatchSize`) flushes at once; a partial batch flushes after `flushIntervalMs`. Concurrent `flush()` calls share one drain. A batch is retried with backoff on 408, 429, 5xx and network errors, with the same event ids, so the collector deduplicates. Other 4xx answers (400, 401, 403, 413) drop the batch and count in `stats().rejected`. After `maxRetries`, the batch goes back to the front of the queue for the next flush, and `stats().failedBatches` counts it.

### Offline restart

`await createOfflineWebClient({ endpoint, writeKey, currentUserId, consent })` enables restart recovery for the Web SDK on a secure origin. Resolve the application session first. Use the authenticated user ID or `null` for a logged-out visitor. Call `identify()` at login and `reset()` at logout. Changing users rotates the anonymous ID and discards old queued work. This option requires consent checks and HTTP acknowledgements. It rejects `requireConsent: false`, `allowBeaconFallback: true` and custom beacon URLs.

Only opt in where local event storage is permitted. The offline client uses a separate first-party identity namespace derived from the storage key, collector URL, batch path and public write key. Changing any of these starts a separate identity and queue. The namespace uses a SHA-256 digest. The delivery journal contains no authentication header or client configuration. Other scripts on this origin can read saved event IDs, user IDs, properties, URLs and context in plain text. Exclude secrets, personal details and sensitive query strings at capture. The journal never goes into the cookie.

- Each page needs a fresh consent decision. Unknown consent keeps new events in memory. Only unexpired entries matching the current user, anonymous ID, scope and purpose decisions resume. Global Privacy Control applies before recovery and each send, including retries. A changed decision discards queued work and stops later retries. Denial also clears identity. A request already sent cannot be recalled.
- The version 1 journal keeps the newest entries up to the smaller of `maxQueueSize` and 200, and at most 262,144 UTF-16 code units per snapshot. Each entry is eligible for recovery for 24 hours from first queueing. Expired and incompatible entries are discarded on the next restore. This is a replay cutoff, not a browser guarantee of physical deletion at 24 hours.
- A call carrying nonempty traits or a single record larger than 261,120 code units stays in memory. Storage failures leave the live queue working. If removal fails, the SDK tries to overwrite the stored identity and queue with empty values. If the browser blocks both operations, earlier records may survive and resume after access returns and the same user grants permission again. Never depend on browser storage as a source of record.
- Restored entries go ahead of new page events with their original event IDs and occurrence times. The journal retires a batch after acceptance or permanent rejection. An interrupted request may be repeated with the same IDs. Keep collector deduplication enabled. HTTP acceptance establishes collector receipt only.
- Use one active client for each namespace. A storage event announcing a changed journal, logout or replacement stops the older tab. Recreate the client when returning to a stopped tab. Simultaneous tab writes have no transactional guarantee.

The local `scripts/offline-studio.mjs` exercise uses a persistent Playwright profile, loopback collector and simulated prior library label with the same storage schema. Set `PREVIOUS_WEB_DIST` to a trusted, separately built SDK directory with a compatible journal to exercise an actual build change. The runner verifies that the two offline modules differ and both load. It covers restart, upgrade, logout, replacement, consent withdrawal and sibling-tab reset. It does not test an earlier published library or native mobile storage.

### Unload delivery

On `visibilitychange` to `hidden` and on `pagehide`, the SDK calls `flush({ useBeacon: true })`. That sends each batch with `fetch(..., { keepalive: true })` and the `X-Write-Key` header, within the browser's 64 KiB keepalive budget.

`navigator.sendBeacon` cannot set headers. The SDK therefore never uses it by default. With `allowBeaconFallback: true` (or `beaconUrl`), a batch that does not fit the keepalive budget, or a browser without `fetch`, falls back to a beacon. The beacon is a `text/plain` blob whose JSON body carries `writeKey`, which the collector accepts in place of the header. The key is never put in the beacon URL. Batches that cannot be sent stay queued and go out if the page becomes visible again.

## Edge proxy

`createFirstPartyCollectHandler(opts)` returns `(request: Request) => Promise<Response>`. It uses only Web Fetch APIs, so it runs on Cloudflare Workers, Vercel Edge, Deno, Bun and Node.

```ts
const collect = createFirstPartyCollectHandler({
  upstreamOrigin: "https://collect.archway.example", // https, or http on loopback
  pathPrefix: "/collect",                            // optional
  allowedOrigins: ["https://app.example.com"],       // optional cross-origin callers
  maxBodyBytes: 512 * 1024,                          // default, the collector's own limit
});
```

| Rule | Behavior |
| --- | --- |
| Routes | After `pathPrefix` is removed: `POST` `/v1/batch`, `/v1/b`, `/v1/track`, `/v1/t`, `/v1/page`, `/v1/p`, `/v1/identify`, `/v1/i`, `/v1/consent`, and `GET` `/v1/projects/:writeKey/settings`. Anything else is 404. A wrong method is 405. The query string is not forwarded. |
| Traversal | The raw request target is checked before URL normalization. `..`, `%2e`, `%2f`, `%5c`, `\` and `//` are 404. |
| Upstream | `upstreamOrigin` must be a bare https origin, or http on `localhost`, `127.0.0.1` or `[::1]`. Anything else throws at setup. |
| CORS | Same-origin requests and requests without `Origin` pass. A cross-origin caller must be in `allowedOrigins`, or it gets 403. Allowed callers get their own origin echoed, never `*`. Every response has `Vary: Origin`. `OPTIONS` answers preflight. |
| Request headers | Built from an allowlist: `Content-Type`, `Content-Encoding`, `X-Write-Key`, `User-Agent`. `Cookie` is never forwarded. `Authorization` is omitted by default so site session Bearer tokens never leak upstream (opt in with `forwardAuthorization: true`). The client IP goes upstream as one `X-Forwarded-For` value, taken from `X-Real-IP`, then the last `X-Forwarded-For` hop (`CF-Connecting-IP` is honored only when `trustCloudflareHeaders: true`). Pass `clientIp(request)` on Node. |
| Body | Over `maxBodyBytes` is 413. Streamed bodies are counted as they are read. |
| Response | `redirect: "manual"`. An upstream 3xx is 502 and the redirect is never followed. A network failure is 502. Only `Content-Type` and `Retry-After` come back, so collector `Set-Cookie` headers never reach the site's domain. |

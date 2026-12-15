# Archway Connections for React Native

`@archwayai/connections-react-native` captures native app events, talks to the signed Bell Inbox and In-App APIs, and resolves Archway Links. It ships as ESM and CommonJS with TypeScript declarations.

```ts
import { AppState, Platform } from "react-native";
import { ConnectionsClient } from "@archwayai/connections-react-native";

const client = new ConnectionsClient({
  host: "https://collect.example.com",
  writeKey: mobileSourceWriteKey,
  platform: Platform.OS === "ios" ? "ios" : "android",
  appState: AppState,
  navigation: navigationAdapter,
  storage: sqliteStorageAdapter,
  crypto: nativeCryptoAdapter,
  fetch: nativeFetchAdapter,
  customerToken: loadSignedCustomerTokenFromAppBackend,
  linksHost: "https://go.example.com",
});

await client.setConsent({ scope: "analytics" });
await client.start();
await client.identify("profile-123");
await client.track("checkout_started", { item_count: 2 }, "checkout:7dd94f");
await client.registerPushToken(pushToken, "granted");
await client.flush();
```

Supply adapters from your app. `AppState` feeds foreground events and the navigation adapter subscribes to screen names and returns a removable subscription. You can call `screen(name)` directly when your navigation integration uses a callback. `start()` records installation once per persisted state, records app version changes when `appVersion` is supplied, and records an open for each foreground transition. When a restored queue is full, startup events wait in memory for space. They retain the original consent and identity. A restrictive consent change discards them and preserves the installation marker. `dispose()` removes listeners and cancels the timer and any active flush. Await `resetIdentity()` on sign-out to clear the user association and persist a new anonymous instance ID. Queued and deferred events keep their capture-time identity. The installation marker and device ID survive sign-out. Wire consent provider changes through `setConsent` and sync APNs/FCM registration or removal through `registerPushToken` and `unregisterPushToken`.

Use a `StorageAdapter` with async `load(key)` and atomic `save(key, snapshot)` methods. For SQLite, use a row keyed by the supplied string and replace its snapshot in a transaction. Use one active SDK client per collector source and storage namespace. The snapshot can contain event properties, push tokens, and identity data, so use storage appropriate for that data. The default `MemoryStorage` lasts for the life of its adapter instance.

The default queue holds up to 1,000 events or 8 MiB of serialized event payloads. The SDK rejects new events at capacity and batches up to 100 events and 480 KiB per request. Queued event ID, timestamp, and bytes stay fixed through retries and restarts. A supplied idempotency key is hashed as exact UTF-8 SHA-256, encoded as lowercase hexadecimal. Use a unique key for each logical event. The SDK uses a secure nonce when omitted. A restrictive consent change stops the current flush and its retry wait. It atomically clears unsent records and persists the consent event before another flush starts. This includes removing a previously granted consent purpose. A request the collector already received can still finish there.

On transient failure the SDK uses bounded exponential jitter and honors `Retry-After` up to the configured delay limit. A longer server delay leaves the queue pending for a future flush. When automatic retries finish unsuccessfully, pending data stays in storage. Call `flush()` on connectivity restoration or let a later capture schedule it. Use `onError` for background delivery reporting and await `flush()` when delivery results matter.

Configure an HTTPS origin for authenticated requests. HTTP is available for local loopback tests. Standard Web Crypto and redirect-aware Fetch work in compatible runtimes. In React Native, use a fetch adapter that refuses redirects before following them and honors abort, and supply a `CryptoAdapter` if your runtime lacks Web Crypto. The crypto adapter must generate secure UUIDs and hash UTF-8 strings as lowercase SHA-256 hex. Keep the write key scoped to the app's collector source. Mint short-lived customer tokens on your application backend and return the current user's token through `customerToken`. Inbox requests use that token. Anonymous In-App eligibility uses the workspace and installation ID.

Use `fetchEligibleInApp`, `fetchInbox`, `inboxAction`, and `markAllRead` for Bell Inbox.

For Archway Links, `linksHost` selects the public origin trusted by `resolveUniversalLink`.
The client accepts `/l/<code>` or `/<code>` and resolves the code through the collector.
Both resolvers send the source write key only to `host`. Neither sends a shopper token.
The result includes `link_id`, `app_route` and `target_url`. The `route` convenience
field uses the app route when present and the web target otherwise. Your app
decides whether to navigate.

Pass just the decoded `archway_dl` token from Play Install Referrer or the value
explicitly pasted on iOS to `resolveDeferredLink(token)`. The mechanism defaults
to `play_install_referrer` on Android and `ios_paste_control` on iOS. For App Clip
handoffs use `resolveDeferredLink(token, "app_clip")`. The POST to
`/v1/links/deferred/resolve` includes the current consent scope. The server
consumes each token once and returns 404 on replay.

From the repository root, run `node sdks/react-native/scripts/build.mjs` after installing the repository dependencies and `node --test sdks/react-native/test/*.test.ts` with the local Connections test PostgreSQL instance available. The tests exercise both a fixture HTTP receiver and the real collector and Bell Inbox APIs. Native app adapters and Links service deployment have their own integration requirements.

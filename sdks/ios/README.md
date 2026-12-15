# Archway Connections for iOS

Add this Swift package to the app, then import `ArchwayConnections`.
Use one client per app-private file under Application Support. Pass the
consent scope from your app's current settings. It defaults to `.unknown`.

```swift
let client = try ConnectionsClient(
    host: "https://collector.example", writeKey: mobileWriteKey, queueURL: fileURL
)
try await client.identify(userId: userId, consentScope: .analytics)
try await client.screen("Home", consentScope: .analytics)
try await client.registerPushToken(apnsToken, userId: userId, consentScope: .analytics)
try await client.flush()
```

The actor atomically replaces a JSON queue bound to the collector and write key.
Treat the file as private data and use a new file when changing sources.
Capacity is 1,000 events and 8 MiB. A flush sends at most 100 events or
480 KiB per request. A supplied idempotency key becomes lowercase SHA-256
over its UTF-8 bytes. Omitting it uses a new UUID per event. A failed, partial
or malformed acknowledgment retains the batch for retry with the same IDs.
Flush when connectivity returns and investigate permanent rejections before
retry. Wait for a flush to finish before starting another.

`fetchInbox(token:)` uses a signed shopper token issued by your backend.
`resolveDeferredLink(token:)` posts an explicit token supplied by the app to
`/v1/links/resolve-deferred`. `resolveLink(code:)` requests
`/v1/links/resolve?code=...`. Both require a Links service.
Use HTTPS. Plain HTTP is restricted to loopback and redirects are refused.

Run `swift test` with Xcode selected. The XCTest suite uses local HTTP sockets.

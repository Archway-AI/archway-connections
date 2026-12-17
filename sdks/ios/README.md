# Archway Connections for iOS

Install via Swift Package Manager from [Archway-AI/archway-connections-swift](https://github.com/Archway-AI/archway-connections-swift):

```swift
dependencies: [
    .package(url: "https://github.com/Archway-AI/archway-connections-swift.git", from: "0.1.0")
]
```

Then import `ArchwayConnections`.
Use one client per app-private file under Application Support. Pass the
consent scope from your app's current settings. It defaults to `.unknown`.

```swift
let client = try ConnectionsClient(
    host: "https://collector.example", writeKey: mobileWriteKey, queueURL: fileURL
)
try await client.identify(userId: userId, consentScope: .analytics)
try await client.screen("Home", consentScope: .analytics)
try await client.group(groupId: "account-1", traits: ["seats": .int(3)], consentScope: .analytics)
try await client.track("purchase", properties: [
    "order_id": .string("order-1"),
    "currency": .string("USD"),
    "value_minor": .int(1599),
    "items": .array([.object(["item_id": .string("p-1"), "quantity": .int(2)])]),
], consentScope: .analytics)
try await client.registerPushToken(apnsToken, consentScope: .analytics)
try await client.flush()
```

Event properties and traits support JSON strings, integers, doubles, booleans,
arrays, objects, and null. Existing string dictionaries still work with
`track`, `screen`, and `identify`.

The actor stores the current anonymous instance ID and identified user in the
same app-private file as the queue. Each event keeps its capture-time identity
through retries and restarts. Use `try await client.resetIdentity()` at sign-out
to clear the identified user and persist a fresh anonymous instance ID.
An explicit user ID on `track` or `registerPushToken` applies to that event.
Use a new queue file when changing collector or write key.
Capacity is 1,000 events and 8 MiB. A flush sends at most 100 events or
480 KiB per request. A supplied idempotency key becomes lowercase SHA-256
over its UTF-8 bytes. Omitting it uses a new UUID per event. A complete
collector receipt clears its batch, including terminal rejections, guardrail
drops, and contract drops or quarantines. Receipts can arrive in any order
and must match the count of every submitted event ID. A successful legacy
receipt may omit all IDs if every result is accepted or duplicate.
Transport errors, incomplete or malformed receipts, and other unexpected responses retain the
batch for retry with the same IDs. Wait for a flush to finish before starting
another.

`fetchInbox(token:)` uses a signed shopper token issued by your backend.
`resolveLink(code:)` requests `GET /v1/links/resolve?code=...`.
For a user-initiated paste, pass the handoff to `resolveDeferredLink(token:)`.
For an App Clip, pass `mechanism: .appClip`. Both handoffs use a single-use
token at `POST /v1/links/deferred/resolve`. Pass the current `consentScope`
when available. It defaults to unknown. Both Links endpoints use the source
write key on the collector host. The app handles the returned JSON fields
`app_route` and `target_url` and decides whether to navigate.
Use HTTPS. Plain HTTP is restricted to loopback and redirects are refused.

Run `swift test` with Xcode selected. The XCTest suite uses local HTTP sockets.

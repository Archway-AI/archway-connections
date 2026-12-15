# Archway Connections for Android

The Kotlin/JVM library targets Android API 26 and newer. It uses Android's
`org.json`, file APIs and HTTP stack. Use a single client per app-private file.
Call the synchronous API from an IO dispatcher.

```kotlin
val client = ArchwayConnectionsClient(
    "https://collector.example", mobileWriteKey,
    FileEventQueue(File(context.noBackupFilesDir, "connections.json"))
)
client.identify(userId, consentScope = "analytics")
client.screen("Home", consentScope = "analytics")
client.track("purchase", mapOf(
    "order_id" to JsonValue.String("order-1"),
    "currency" to JsonValue.String("USD"),
    "value_minor" to JsonValue.Int(1599)
), consentScope = "analytics")
client.registerFcmToken(fcmToken, consentScope = "analytics", userId = userId)
client.flush()
```

Choose consent from the user's current settings. The default is `unknown`.
Push tokens are sent in device context. Provide the signed customer token
issued by your backend to `fetchInbox`. The `PlayInstallReferrer` adapter
accepts the raw query returned by Play Install Referrer and sends only a
single explicit `archway_dl` token as `deferred_token` to
`POST /v1/links/deferred/resolve` with mechanism `play_install_referrer`.
The server consumes the token once. Supply the current `consentScope` to
`resolveDeferredLink` when available. It defaults to unknown.
`resolveLink` uses `GET /v1/links/resolve?code=...`. Both Links endpoints
use the source write key on the collector host. The app handles the returned
`app_route` and `target_url` JSON fields and decides whether to navigate.

The client binds the queue to its origin and write key. Protect the queue as
personal data. Use a new queue file when changing sources. You can implement
`EventQueue` using a single SQLite row with atomic replacement.
The limits are 1,000 events and 8 MiB, with up to 100 events or 480 KiB per
request. A supplied idempotency key becomes lowercase SHA-256 over its UTF-8
bytes. Omit it for a fresh UUID-based ID. Persisted events keep their IDs
and capture-time identities on retry. Anonymous identity and the identified
user persist across restarts. `resetIdentity()` clears the user and rotates
the anonymous identity. Properties and traits use `JsonValue` for strings,
integers, doubles, booleans, arrays, objects and null. `group` writes the
group ID to canonical properties.

Flush on connectivity restoration. Each flush processes only the events
present when it began. The client refuses overlapping flushes. A failed,
partial or malformed acknowledgment keeps the whole batch. Valid terminal
receipts, including rejections and guardrail or contract decisions, remove
the acknowledged batch. Receipt IDs can arrive in any order and must match
the submitted counts. Legacy successes can omit all IDs if each result is
accepted or duplicate.

Requests have an absolute deadline of 10 seconds by default. The caller
stops waiting and requests cancellation on timeout. The platform may finish
disconnecting later. Up to four requests per client can occupy transport
threads. Captures can proceed while a flush is in flight. Only loopback can
use plaintext HTTP. Redirects are refused.

Run `gradle --offline test` with a cached Kotlin plugin and test dependencies.
The Gradle publication includes source and documentation archives and Maven
metadata. Publishing and signing require separate release configuration.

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
client.registerFcmToken(fcmToken, consentScope = "analytics", userId = userId)
client.flush()
```

Choose consent from the user's current settings. The default is `unknown`.
Push tokens are sent in device context. Provide the signed customer token
issued by your backend to `fetchInbox`. The `PlayInstallReferrer` adapter
accepts the raw query returned by Play Install Referrer and sends only a
single explicit `archway_dl` token to `POST /v1/links/resolve-deferred`.
`resolveLink` uses `GET /v1/links/resolve?code=...`. Both need a Links service.

The client binds the queue to its origin and write key. Protect the queue as
personal data. Use a new queue file when changing sources. You can implement
`EventQueue` using a single SQLite row with atomic replacement.
The limits are 1,000 events and 8 MiB, with up to 100 events or 480 KiB per
request. A supplied idempotency key becomes lowercase SHA-256 over its UTF-8
bytes. Omit it for a fresh UUID-based ID. Persisted events keep their IDs on
retry. Flush on connectivity restoration. A failed, partial or malformed
acknowledgment keeps the whole batch, so permanent rejections require review
before retry. Only loopback can use plaintext HTTP. Redirects are refused.

Run `gradle --offline test` with a cached Kotlin plugin and test dependencies.
The Gradle publication includes source and documentation archives and Maven
metadata. Publishing and signing require separate release configuration.

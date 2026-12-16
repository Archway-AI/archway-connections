# Direct collection with Segment mobile clients

The probes use released [Analytics-Swift 1.10.4](https://github.com/segmentio/analytics-swift/tree/1.10.4) on macOS and [Analytics-Kotlin core 1.27.0](https://github.com/segmentio/analytics-kotlin/tree/1.27.0) via its Java API on the JVM. Android uses this [same upload transport](https://github.com/segmentio/analytics-kotlin/blob/1.27.0/core/src/main/java/com/segment/analytics/kotlin/core/HTTPClient.kt). These checks cover the clients and Archway collector together. Device lifecycle, production TLS, offline disk queues, third-party plugins and app-specific instrumentation still require a test build on each platform.

## Run locally

Use a built checkout (`pnpm install --frozen-lockfile`, `pnpm build`) and Node 24 or 26. Set `TEST_DATABASE_ADMIN_URL` to a disposable PostgreSQL 18 cluster on `127.0.0.1` with no query parameters and permission to create and drop test databases. The Swift probe uses macOS and SwiftPM. The Kotlin probe uses JDK 21 and Maven. Dependency resolution requires access to GitHub and Maven Central. The SDKs need no Segment account or external event service.

From the repository root, choose both clients or just one.

```sh
export MOBILE_PROBE_DIR="$(mktemp -d)"
scripts/segment-compat/mobile/run.sh
# Or select a single client
scripts/segment-compat/mobile/run.sh swift
scripts/segment-compat/mobile/run.sh kotlin
```

Each client runs once against the Archway settings endpoint and once with a simulated HTTP 503 for settings. Each run uses a fresh public test source, an isolated database, synthetic analytics consent, no destinations and a new loopback port. The probes disable telemetry, reject redirects and restrict SDK requests to the expected local settings and batch URLs. The transport hooks change only the scheme on those URLs to reach the plaintext test listener. Keep HTTPS in apps.

The verifier compares the six SDK-generated events with their PostgreSQL rows, including message IDs, timestamps, identity, traits, screen, typed properties, group, alias and sign-out. It requires the Kotlin client's gzip transport and Swift's plain JSON. It fails on a missing event even if the batch returns HTTP 202.

## Configure an app for independent collection

Give each app a fresh Archway `pixel` source and its own public write key. These clients place the key in the settings URL, so omit it from access logs. Keep default consent unknown until the app supplies an allowed decision or gates collection upstream. Changing only the event host can leave the app fetching settings from Segment. Cached settings can also override the event host. Check any device-mode integrations separately.

For [Swift](https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/mobile/apple), configure both hosts and give the client a local fallback before creating the instance.

```swift
import Segment

Telemetry.shared.enable = false
let host = "collect.example.com/v1"
let config = Configuration(writeKey: publicKey)
    .apiHost(host)
    .cdnHost(host)
    .defaultSettings(Settings(writeKey: publicKey, apiHost: host))
let analytics = Analytics(configuration: config)
```

For [Android](https://www.twilio.com/docs/segment/connections/sources/catalog/libraries/mobile/kotlin-android), initialize the Kotlin SDK with equivalent settings.

```kotlin
import com.segment.analytics.kotlin.android.Analytics
import com.segment.analytics.kotlin.core.Settings
import com.segment.analytics.kotlin.core.Telemetry
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

Telemetry.enable = false
val host = "collect.example.com/v1"
val analytics = Analytics(publicKey, applicationContext) {
    apiHost = host
    cdnHost = host
    defaultSettings = Settings(integrations = buildJsonObject {
        put("Segment.io", buildJsonObject { put("apiKey", publicKey) })
    })
}
```

Kotlin 1.27.0 [dispatches reset asynchronously](https://github.com/segmentio/analytics-kotlin/blob/1.27.0/core/src/main/java/com/segment/analytics/kotlin/core/Analytics.kt). In a local run, a track call immediately after reset still carried the signed-in identity. Pause new capture during logout. Subscribe to user information before reset and resume only after the callback shows a cleared user ID and a new anonymous ID. The Kotlin probe exercises this ordering.

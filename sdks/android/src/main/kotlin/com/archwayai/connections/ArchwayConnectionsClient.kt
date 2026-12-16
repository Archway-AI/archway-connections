package com.archwayai.connections

import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ExecutionException
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

const val LIBRARY_NAME = "archway-connections-android"
const val LIBRARY_VERSION = "0.1.0"

private const val MAX_BATCH_BYTES = 480 * 1024
private const val MAX_FILE_BYTES = 8 * 1024 * 1024
private const val MAX_EVENTS = 1000
private val EVENT_ID_REGEX = Regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$")
private val SHORT_CODE_REGEX = Regex("^[A-Za-z0-9_-]{4,64}$")
private val VALID_ENVIRONMENTS = setOf("test", "preview", "production")
private val VALID_CONSENT_SCOPES = mapOf("denied" to 0, "unknown" to 1, "analytics" to 2, "marketing" to 3)
private val VALID_PURPOSE_STATES = setOf("granted", "denied", "unknown")

sealed class JsonValue {
    data class String(val value: kotlin.String) : JsonValue()
    data class Int(val value: Long) : JsonValue()
    data class Double(val value: kotlin.Double) : JsonValue()
    data class Bool(val value: Boolean) : JsonValue()
    data class Array(val value: List<JsonValue>) : JsonValue()
    data class Object(val value: Map<kotlin.String, JsonValue>) : JsonValue()
    data object Null : JsonValue()
}

private fun JsonValue.json(): Any = when (this) {
    is JsonValue.String -> value
    is JsonValue.Int -> value
    is JsonValue.Double -> value.also { require(it.isFinite()) }
    is JsonValue.Bool -> value
    is JsonValue.Array -> JSONArray(value.map { it.json() })
    is JsonValue.Object -> jsonObject(value)
    JsonValue.Null -> JSONObject.NULL
}
private fun jsonObject(values: Map<String, JsonValue>): JSONObject =
    JSONObject().also { result -> values.forEach { (key, value) -> result.put(key, value.json()) } }

data class ConsentBlock(
    val scope: String = "unknown",
    val policyRevision: String? = null,
    val analyticsStorage: String? = null,
    val adStorage: String? = null,
    val adUserData: String? = null,
    val adPersonalization: String? = null,
    val gpc: Boolean? = null,
    val region: String? = null,
) {
    fun validate() {
        require(scope in VALID_CONSENT_SCOPES) { "Invalid consent scope" }
        require(policyRevision == null || policyRevision.length <= 128) { "Invalid policy_revision" }
        require(region == null || region.length <= 16) { "Invalid region" }
        for (state in listOf(analyticsStorage, adStorage, adUserData, adPersonalization)) {
            require(state == null || state in VALID_PURPOSE_STATES) { "Invalid consent purpose state" }
        }
    }

    fun restricts(previous: ConsentBlock): Boolean {
        val beforeRank = VALID_CONSENT_SCOPES[previous.scope] ?: 1
        val afterRank = VALID_CONSENT_SCOPES[scope] ?: 1
        if (afterRank < beforeRank) return true
        if (gpc == true && previous.gpc != true) return true
        val pairs = listOf(
            previous.analyticsStorage to analyticsStorage,
            previous.adStorage to adStorage,
            previous.adUserData to adUserData,
            previous.adPersonalization to adPersonalization,
        )
        return pairs.any { (before, after) ->
            after != before && after != "granted" && (after != null || before == "granted")
        }
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("scope", scope)
        if (policyRevision != null) put("policy_revision", policyRevision)
        if (analyticsStorage != null) put("analytics_storage", analyticsStorage)
        if (adStorage != null) put("ad_storage", adStorage)
        if (adUserData != null) put("ad_user_data", adUserData)
        if (adPersonalization != null) put("ad_personalization", adPersonalization)
        if (gpc != null) put("gpc", gpc)
        if (region != null) put("region", region)
    }

    companion object {
        fun fromJson(obj: JSONObject): ConsentBlock = ConsentBlock(
            scope = if (obj.has("scope") && !obj.isNull("scope")) obj.getString("scope") else "unknown",
            policyRevision = if (obj.has("policy_revision") && !obj.isNull("policy_revision")) obj.getString("policy_revision") else null,
            analyticsStorage = if (obj.has("analytics_storage") && !obj.isNull("analytics_storage")) obj.getString("analytics_storage") else null,
            adStorage = if (obj.has("ad_storage") && !obj.isNull("ad_storage")) obj.getString("ad_storage") else null,
            adUserData = if (obj.has("ad_user_data") && !obj.isNull("ad_user_data")) obj.getString("ad_user_data") else null,
            adPersonalization = if (obj.has("ad_personalization") && !obj.isNull("ad_personalization")) obj.getString("ad_personalization") else null,
            gpc = if (obj.has("gpc") && !obj.isNull("gpc")) obj.getBoolean("gpc") else null,
            region = if (obj.has("region") && !obj.isNull("region")) obj.getString("region") else null,
        ).also { it.validate() }
    }
}

data class OrderItem(
    val itemId: String,
    val name: String? = null,
    val quantity: Int? = null,
    val priceMinor: Long? = null,
    val category: String? = null,
    val brand: String? = null,
    val variant: String? = null,
) {
    fun validate() {
        require(itemId.trim().isNotEmpty() && itemId.length <= 128) { "Invalid order itemId" }
        require(quantity == null || quantity in 1..100_000) { "Invalid order item quantity" }
        require(priceMinor == null || priceMinor in 0L..MAX_SAFE_MINOR_UNITS) { "Invalid order item priceMinor" }
    }

    fun toJsonValue(): JsonValue {
        val map = linkedMapOf<String, JsonValue>("item_id" to JsonValue.String(itemId))
        if (name != null) map["name"] = JsonValue.String(name)
        if (quantity != null) map["quantity"] = JsonValue.Int(quantity.toLong())
        if (priceMinor != null) map["price_minor"] = JsonValue.Int(priceMinor)
        if (category != null) map["category"] = JsonValue.String(category)
        if (brand != null) map["brand"] = JsonValue.String(brand)
        if (variant != null) map["variant"] = JsonValue.String(variant)
        return JsonValue.Object(map)
    }
}

data class OrderEvent(
    val orderId: String,
    val currency: String,
    val valueMinor: Long? = null,
    val total: String? = null,
    val items: List<OrderItem> = emptyList(),
    val coupon: String? = null,
    val shippingMinor: Long? = null,
    val taxMinor: Long? = null,
    val properties: Map<String, JsonValue> = emptyMap(),
)

data class LinkResolution(
    val linkId: String,
    val code: String?,
    val targetUrl: String,
    val appRoute: String?,
    val campaignId: String?,
    val utmParams: Map<String, String>,
    val mechanism: String?,
) {
    val route: String get() = appRoute ?: targetUrl

    companion object {
        fun fromJson(raw: String): LinkResolution {
            try {
                val obj = JSONObject(raw)
                val linkId = if (obj.has("link_id") && !obj.isNull("link_id")) obj.getString("link_id") else throw IllegalStateException("Missing link_id")
                val targetUrl = if (obj.has("target_url") && !obj.isNull("target_url")) obj.getString("target_url") else throw IllegalStateException("Missing target_url")
                val appRoute = if (obj.has("app_route") && !obj.isNull("app_route")) obj.getString("app_route") else null
                val code = if (obj.has("code") && !obj.isNull("code")) obj.getString("code") else null
                val campaignId = if (obj.has("campaign_id") && !obj.isNull("campaign_id")) obj.getString("campaign_id") else null
                val mechanism = if (obj.has("mechanism") && !obj.isNull("mechanism")) obj.getString("mechanism") else null
                val utm = linkedMapOf<String, String>()
                if (obj.has("utm_params") && !obj.isNull("utm_params")) {
                    val utmObj = obj.optJSONObject("utm_params")
                    if (utmObj != null) {
                        val keys = utmObj.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            if (!utmObj.isNull(k)) utm[k] = utmObj.getString(k)
                        }
                    }
                }
                return LinkResolution(linkId, code, targetUrl, appRoute, campaignId, utm, mechanism)
            } catch (_: JSONException) {
                throw IllegalStateException("Invalid link response")
            }
        }
    }
}

/** One app-private file or SQLite row per client. A failed save must leave the previous value intact. */
interface EventQueue {
    fun load(): String?
    fun save(snapshot: String)
}

class FileEventQueue(private val file: File) : EventQueue {
    override fun load(): String? {
        if (!file.exists()) return null
        check(file.length() <= MAX_FILE_BYTES) { "Queue file is too large" }
        return file.readText()
    }

    override fun save(snapshot: String) {
        val parent = checkNotNull(file.absoluteFile.parentFile)
        check(parent.isDirectory || parent.mkdirs()) { "Queue directory is unavailable" }
        val temp = File.createTempFile("connections-", ".tmp", parent)
        try {
            FileOutputStream(temp).use { stream ->
                stream.write(snapshot.toByteArray())
                stream.fd.sync()
            }
            Files.move(temp.toPath(), file.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        } finally {
            temp.delete()
        }
    }
}

class MemoryQueue : EventQueue {
    private var value: String? = null
    override fun load(): String? = value
    override fun save(snapshot: String) {
        value = snapshot
    }
}

object Sha256 {
    fun hex(value: String): String = MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray()).joinToString("") { "%02x".format(it) }
}

/** Return the installReferrer query string from Play Install Referrer, or null if unavailable. */
fun interface PlayInstallReferrer {
    fun read(): String?
}

private fun validateOriginUri(raw: String): URI = URI(raw).also {
    require(it.host != null && it.userInfo == null && it.query == null && it.fragment == null)
    require(it.path.isEmpty() || it.path == "/")
    val loopback = it.host.lowercase() in setOf("localhost", "127.0.0.1", "[::1]")
    require(it.scheme == "https" || (it.scheme == "http" && loopback))
}

private fun normalizedOriginKey(uri: URI): String {
    val scheme = uri.scheme.lowercase()
    val host = uri.host.lowercase()
    val port = uri.port
    val isDefault = port == -1 || (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
    return if (isDefault) "$scheme://$host" else "$scheme://$host:$port"
}

private fun decodePercentSegment(raw: String): String {
    val out = java.io.ByteArrayOutputStream(raw.length)
    var i = 0
    while (i < raw.length) {
        val c = raw[i]
        if (c == '%') {
            require(i + 2 < raw.length) { "Invalid percent encoding" }
            val hi = Character.digit(raw[i + 1], 16)
            val lo = Character.digit(raw[i + 2], 16)
            require(hi >= 0 && lo >= 0) { "Invalid percent encoding" }
            out.write((hi shl 4) or lo)
            i += 3
        } else {
            val bytes = c.toString().toByteArray(Charsets.UTF_8)
            out.write(bytes)
            i++
        }
    }
    return out.toString(Charsets.UTF_8.name())
}

/** Synchronous client. Call from an IO dispatcher, with a single writer per queue. */
class ArchwayConnectionsClient(
    host: String,
    private val writeKey: String,
    private val queue: EventQueue,
    private val requestTimeoutMillis: Long = 10_000,
    private val environment: String = "production",
    private val build: String? = null,
    linksHost: String? = null,
) {
    private val base = validateOriginUri(host).also {
        require(validToken(writeKey))
        require(environment in VALID_ENVIRONMENTS) { "Invalid environment" }
        require(build == null || build.length <= 128) { "Invalid build" }
    }
    private val trustedLinksOrigin = normalizedOriginKey(if (linksHost != null) validateOriginUri(linksHost) else base)
    private val owner = Sha256.hex("$base\n$writeKey")
    private var instanceId = UUID.randomUUID().toString()
    private var currentUserId: String? = null
    private var currentConsent = ConsentBlock(scope = "unknown")
    private var consentEpoch = 0
    private var restrictionPending = false
    private val flushing = AtomicBoolean(false)
    private val requests = ThreadPoolExecutor(
        0, 4, 30, TimeUnit.SECONDS, SynchronousQueue<Runnable>(),
        ThreadFactory { task -> Thread(task, "connections-request").apply { isDaemon = true } }
    )
    private var events: List<JSONObject> = restore()

    init { require(requestTimeoutMillis > 0) }

    private fun restore(): List<JSONObject> {
        val saved = queue.load() ?: return emptyList()
        check(saved.toByteArray().size <= MAX_FILE_BYTES)
        try {
            val snapshot = JSONObject(saved)
            check(snapshot.getString("owner") == owner) { "Queue belongs to another source" }
            if (snapshot.has("instance_id")) instanceId = snapshot.getString("instance_id")
            if (snapshot.has("user_id") && !snapshot.isNull("user_id")) currentUserId = snapshot.getString("user_id")
            if (snapshot.has("consent") && !snapshot.isNull("consent")) {
                currentConsent = ConsentBlock.fromJson(snapshot.getJSONObject("consent"))
            }
            val rows = snapshot.getJSONArray("events")
            check(rows.length() <= MAX_EVENTS)
            return List(rows.length()) { i ->
                rows.getJSONObject(i).also { check(EVENT_ID_REGEX.matches(it.getString("event_id"))) }
            }
        } catch (_: JSONException) {
            throw IllegalStateException("Invalid queue snapshot")
        } catch (_: IllegalArgumentException) {
            throw IllegalStateException("Invalid queue snapshot")
        }
    }

    private fun commit(
        next: List<JSONObject>,
        nextInstanceId: String = instanceId,
        nextUserId: String? = currentUserId,
        nextConsent: ConsentBlock = currentConsent,
        bumpConsentEpoch: Boolean = false,
    ) {
        val snapshot = JSONObject()
            .put("owner", owner)
            .put("events", JSONArray(next))
            .put("instance_id", nextInstanceId)
            .put("user_id", nextUserId ?: JSONObject.NULL)
            .put("consent", nextConsent.toJson())
            .toString()
        check(snapshot.toByteArray().size <= MAX_FILE_BYTES) { "Queue file is full" }
        queue.save(snapshot)
        events = next
        instanceId = nextInstanceId
        currentUserId = nextUserId
        currentConsent = nextConsent
        if (bumpConsentEpoch) {
            consentEpoch++
            restrictionPending = false
        }
    }

    @Synchronized
    fun getConsent(): ConsentBlock = currentConsent

    @Synchronized
    fun setConsent(consent: ConsentBlock, idempotencyKey: String? = null): String {
        consent.validate()
        require(idempotencyKey != "") { "Idempotency key cannot be empty" }
        val restrictive = restrictionPending || consent.restricts(currentConsent)
        val baseEvents = if (restrictive) emptyList() else events
        if (restrictive) restrictionPending = true
        return enqueue(
            type = "consent",
            name = "consent_updated",
            consentOverride = consent,
            key = idempotencyKey,
            replaceEvents = baseEvents,
            updateConsent = consent,
            bumpConsentEpoch = restrictive,
            allowWhileRestrictionPending = true,
        )
    }

    @Synchronized
    private fun enqueue(
        type: String,
        name: String,
        consentOverride: ConsentBlock? = null,
        key: String?,
        properties: Map<String, JsonValue> = emptyMap(),
        userId: String? = null,
        traits: Map<String, JsonValue> = emptyMap(),
        device: Map<String, String> = emptyMap(),
        updateUser: Boolean = false,
        explicitEventId: String? = null,
        replaceEvents: List<JSONObject>? = null,
        updateConsent: ConsentBlock? = null,
        bumpConsentEpoch: Boolean = false,
        allowWhileRestrictionPending: Boolean = false,
    ): String {
        check(!restrictionPending || allowWhileRestrictionPending) { "Restrictive consent change is pending persistence" }
        val baseEvents = replaceEvents ?: events
        check(baseEvents.size < MAX_EVENTS) { "Queue is full" }
        require(name.matches(Regex("[a-z][a-z0-9_]{0,127}")) && key != "")
        require(userId == null || (userId.isNotBlank() && userId.length <= 128))
        val resolvedConsent = consentOverride ?: currentConsent
        resolvedConsent.validate()
        val eventId = if (explicitEventId != null) {
            require(EVENT_ID_REGEX.matches(explicitEventId)) { "Invalid event ID" }
            explicitEventId
        } else {
            Sha256.hex(key ?: UUID.randomUUID().toString())
        }
        val identity = JSONObject().put("instance_id", instanceId)
        val eventUserId = userId ?: currentUserId
        if (eventUserId != null) identity.put("user_id", eventUserId)
        val context = JSONObject()
            .put("device", JSONObject(device))
            .put("library", JSONObject().put("name", LIBRARY_NAME).put("version", LIBRARY_VERSION))
        val event = JSONObject()
            .put("protocol_version", "archway.event.v1")
            .put("source", "android")
            .put("environment", environment)
            .put("event_name", name)
            .put("event_id", eventId)
            .put("occurred_at", Instant.now().toString())
            .put("type", type)
            .put("identity", identity)
            .put("consent", resolvedConsent.toJson())
            .put("properties", jsonObject(properties))
            .put("traits", jsonObject(traits))
            .put("context", context)
        if (build != null) event.put("build", build)
        require(batch(listOf(event)).size <= MAX_BATCH_BYTES) { "Event is too large" }
        commit(
            next = baseEvents + event,
            nextUserId = if (updateUser) userId else currentUserId,
            nextConsent = updateConsent ?: currentConsent,
            bumpConsentEpoch = bumpConsentEpoch,
        )
        return eventId
    }

    private fun consentOverrideFor(consentScope: String?): ConsentBlock? =
        consentScope?.let { ConsentBlock(scope = it) }

    fun track(
        name: String, properties: Map<String, JsonValue> = emptyMap(), userId: String? = null,
        consentScope: String? = null, idempotencyKey: String? = null
    ) {
        enqueue("track", name, consentOverrideFor(consentScope), idempotencyKey, properties, userId)
    }

    fun trackOrder(
        order: OrderEvent,
        userId: String? = null,
        consent: ConsentBlock? = null,
        eventId: String? = null,
        idempotencyKey: String? = null,
    ): String {
        val orderId = order.orderId.trim()
        require(orderId.isNotEmpty() && orderId.length <= 128) { "orderId is required" }
        val currency = order.currency.trim().uppercase()
        require(currency.length == 3 && currency.all { it in 'A'..'Z' }) { "3-letter ISO currency required" }
        val valueMinor = when {
            order.valueMinor != null -> {
                require(order.valueMinor in 0L..MAX_SAFE_MINOR_UNITS) { "valueMinor out of range" }
                order.valueMinor
            }
            order.total != null -> {
                val parsed = Money.toMinor(order.total, currency)
                require(parsed != null && parsed >= 0L) { "total must be a valid non-negative decimal" }
                parsed
            }
            else -> throw IllegalArgumentException("OrderEvent requires valueMinor or total")
        }
        val props = linkedMapOf<String, JsonValue>()
        props.putAll(order.properties)
        props["order_id"] = JsonValue.String(orderId)
        props["currency"] = JsonValue.String(currency)
        props["value_minor"] = JsonValue.Int(valueMinor)
        if (order.items.isNotEmpty()) {
            require(order.items.size <= 200) { "Too many order items" }
            order.items.forEach { it.validate() }
            props["items"] = JsonValue.Array(order.items.map { it.toJsonValue() })
        }
        if (order.coupon != null) props["coupon"] = JsonValue.String(order.coupon)
        if (order.shippingMinor != null) {
            require(order.shippingMinor in 0L..MAX_SAFE_MINOR_UNITS) { "shippingMinor out of range" }
            props["shipping_minor"] = JsonValue.Int(order.shippingMinor)
        }
        if (order.taxMinor != null) {
            require(order.taxMinor in 0L..MAX_SAFE_MINOR_UNITS) { "taxMinor out of range" }
            props["tax_minor"] = JsonValue.Int(order.taxMinor)
        }
        val explicit = when {
            eventId != null -> {
                require(EVENT_ID_REGEX.matches(eventId)) { "Invalid eventId" }
                eventId
            }
            idempotencyKey == null -> {
                val derived = "purchase_$orderId"
                require(EVENT_ID_REGEX.matches(derived)) { "orderId produces invalid eventId" }
                derived
            }
            else -> null
        }
        return enqueue(
            type = "track",
            name = "purchase",
            consentOverride = consent,
            key = idempotencyKey,
            properties = props,
            userId = userId,
            explicitEventId = explicit,
        )
    }

    fun identify(
        userId: String, traits: Map<String, JsonValue> = emptyMap(),
        consentScope: String? = null, idempotencyKey: String? = null
    ) {
        enqueue("identify", "identify", consentOverrideFor(consentScope), idempotencyKey, userId = userId, traits = traits, updateUser = true)
    }

    fun screen(
        name: String, properties: Map<String, JsonValue> = emptyMap(),
        consentScope: String? = null, idempotencyKey: String? = null
    ) {
        require(name.isNotBlank() && name.length <= 256) { "Invalid screen name" }
        enqueue("screen", "screen_view", consentOverrideFor(consentScope), idempotencyKey, properties + ("name" to JsonValue.String(name)))
    }

    fun group(
        groupId: String, traits: Map<String, JsonValue> = emptyMap(),
        consentScope: String? = null, idempotencyKey: String? = null
    ) {
        require(groupId.isNotBlank() && groupId.length <= 128)
        enqueue("group", "group", consentOverrideFor(consentScope), idempotencyKey,
            properties = mapOf("group_id" to JsonValue.String(groupId)), traits = traits)
    }

    fun alias(
        previousId: String, userId: String? = null,
        consentScope: String? = null, idempotencyKey: String? = null
    ): String {
        val trimmed = previousId.trim()
        require(trimmed.isNotEmpty() && trimmed.length <= 128)
        return enqueue("alias", "alias", consentOverrideFor(consentScope), idempotencyKey,
            properties = mapOf("previous_id" to JsonValue.String(trimmed)), userId = userId)
    }

    @Synchronized
    fun resetIdentity() {
        check(!restrictionPending) { "Restrictive consent change is pending persistence" }
        commit(events, UUID.randomUUID().toString(), null, currentConsent)
    }

    fun registerFcmToken(
        token: String, consentScope: String? = null, idempotencyKey: String? = null, userId: String? = null
    ) {
        require(token.isNotBlank() && token.length <= 512)
        enqueue("track", "device_token_registered", consentOverrideFor(consentScope), idempotencyKey, userId = userId,
            device = mapOf("push_token" to token, "platform" to "android"))
    }

    fun unregisterFcmToken(
        token: String, consentScope: String? = null, idempotencyKey: String? = null, userId: String? = null
    ): String {
        require(token.isNotBlank() && token.length <= 512)
        return enqueue("track", "device_token_unregistered", consentOverrideFor(consentScope), idempotencyKey, userId = userId,
            device = mapOf("push_token" to token, "platform" to "android"))
    }

    fun trackDeepLinkOpened(
        resolution: LinkResolution,
        deferred: Boolean = false,
        mechanism: String? = null,
        idempotencyKey: String? = null,
    ): String {
        val props = linkedMapOf<String, JsonValue>(
            "link_id" to JsonValue.String(resolution.linkId),
            "target_url" to JsonValue.String(resolution.targetUrl),
            "route" to JsonValue.String(resolution.route),
            "deferred" to JsonValue.Bool(deferred),
        )
        if (resolution.appRoute != null) props["app_route"] = JsonValue.String(resolution.appRoute)
        if (resolution.code != null) props["link_code"] = JsonValue.String(resolution.code)
        if (resolution.campaignId != null) props["campaign_id"] = JsonValue.String(resolution.campaignId)
        val mech = mechanism ?: resolution.mechanism
        if (mech != null) props["mechanism"] = JsonValue.String(mech)
        if (resolution.utmParams.isNotEmpty()) {
            props["utm_params"] = JsonValue.Object(resolution.utmParams.mapValues { JsonValue.String(it.value) })
        }
        return enqueue("track", "deep_link_opened", null, idempotencyKey, properties = props)
    }

    @Synchronized
    fun queuedEventIds(): List<String> = events.map { it.getString("event_id") }

    private fun batch(items: List<JSONObject>) =
        JSONObject().put("events", JSONArray(items)).toString().toByteArray()

    fun flush() {
        check(flushing.compareAndSet(false, true)) { "Flush already in progress" }
        try {
            val (initialRemaining, startEpoch) = synchronized(this) {
                check(!restrictionPending) { "Restrictive consent change is pending persistence" }
                events.size to consentEpoch
            }
            var remaining = initialRemaining
            while (remaining > 0) {
                val selection = synchronized(this) {
                    if (restrictionPending || consentEpoch != startEpoch || events.isEmpty()) {
                        null
                    } else {
                        var count = minOf(remaining, events.size, 100)
                        var bytes = batch(events.take(count))
                        while (bytes.size > MAX_BATCH_BYTES && count > 1) {
                            count /= 2
                            bytes = batch(events.take(count))
                        }
                        check(bytes.size <= MAX_BATCH_BYTES)
                        events.take(count) to bytes
                    }
                } ?: return
                val (submitted, payload) = selection
                val (status, reply) = requestResult("/v1/batch", writeKey, payload, allow400 = true)
                validateReceipt(status, reply, submitted)
                val abortedByConsent = synchronized(this) {
                    if (restrictionPending || consentEpoch != startEpoch) {
                        true
                    } else {
                        commit(events.drop(submitted.size))
                        false
                    }
                }
                if (abortedByConsent) return
                remaining -= submitted.size
            }
        } finally {
            flushing.set(false)
        }
    }

    private fun validateReceipt(status: Int, reply: String, submitted: List<JSONObject>) {
        try {
            val results = JSONObject(reply).getJSONArray("results")
            check(results.length() == submitted.size)
            val ids = mutableListOf<String>()
            val statuses = mutableListOf<String>()
            repeat(results.length()) { i ->
                val result = results.getJSONObject(i)
                statuses.add(result.getString("status"))
                if (result.has("event_id")) ids.add(result.get("event_id") as? String
                    ?: throw IllegalStateException("Invalid receipt ID"))
            }
            if (status == 400) {
                check("rejected" in statuses && statuses.all { it == "rejected" || it == "dropped_guardrail" })
            }
            if (ids.isEmpty()) {
                check(statuses.all { it == "accepted" || it == "duplicate" })
                return
            }
            val terminal = setOf("accepted", "duplicate", "rejected", "dropped_guardrail", "dropped_contract", "quarantined_contract")
            check(statuses.all { it in terminal })
            val expected = submitted.groupingBy { it.getString("event_id") }.eachCount()
            check(ids.groupingBy { it }.eachCount() == expected)
        } catch (_: JSONException) {
            throw IllegalStateException("Invalid batch acknowledgment")
        }
    }

    fun fetchInbox(token: String): String = request("/v1/inbox", token)

    fun resolveLink(code: String): String =
        request("/v1/links/resolve?code=" + URLEncoder.encode(code, "UTF-8"), writeKey)

    fun resolveUniversalLink(rawUrl: String): LinkResolution {
        val uri = try { URI(rawUrl) } catch (_: Exception) {
            throw IllegalArgumentException("Invalid link URL")
        }
        require(uri.scheme != null && uri.host != null && uri.userInfo == null && normalizedOriginKey(uri) == trustedLinksOrigin) {
            "Untrusted link host"
        }
        val rawPath = uri.rawPath ?: ""
        val rawSegment = when {
            rawPath.startsWith("/l/") -> rawPath.substring(3)
            rawPath.startsWith("/") -> rawPath.substring(1)
            else -> ""
        }
        require(rawSegment.isNotEmpty() && !rawSegment.contains('/')) { "Invalid short link code" }
        val code = decodePercentSegment(rawSegment)
        require(SHORT_CODE_REGEX.matches(code)) { "Invalid short link code" }
        return LinkResolution.fromJson(resolveLink(code))
    }

    fun openUniversalLink(rawUrl: String, trackEvent: Boolean = true, idempotencyKey: String? = null): LinkResolution {
        val resolution = resolveUniversalLink(rawUrl)
        if (trackEvent) trackDeepLinkOpened(resolution, deferred = false, idempotencyKey = idempotencyKey)
        return resolution
    }

    fun resolveDeferredLink(token: String, consentScope: String = "unknown"): String {
        synchronized(this) {
            check(!restrictionPending) { "Restrictive consent change is pending persistence" }
        }
        require(consentScope in VALID_CONSENT_SCOPES)
        val body = JSONObject()
            .put("mechanism", "play_install_referrer")
            .put("deferred_token", token)
            .put("consent_scope", consentScope)
        return request("/v1/links/deferred/resolve", writeKey, body.toString().toByteArray())
    }

    fun resolveDeferredLink(provider: PlayInstallReferrer, consentScope: String = "unknown"): String? {
        val pair = provider.read()?.split('&')?.singleOrNull { it.startsWith("archway_dl=") } ?: return null
        val token = URLDecoder.decode(pair.substringAfter('='), "UTF-8")
        return if (token.isBlank()) null else resolveDeferredLink(token, consentScope)
    }

    fun resolveDeferredLinkTyped(
        token: String? = null,
        mechanism: String = "play_install_referrer",
        customerToken: String? = null,
        consentScope: String? = null,
    ): LinkResolution {
        require(mechanism in setOf("play_install_referrer", "cdp_identity_stitch")) { "Invalid mechanism" }
        val (scope, iid, uid) = synchronized(this) {
            check(!restrictionPending) { "Restrictive consent change is pending persistence" }
            Triple(consentScope ?: currentConsent.scope, instanceId, currentUserId)
        }
        require(scope in VALID_CONSENT_SCOPES) { "Invalid consent scope" }
        val body = JSONObject()
            .put("mechanism", mechanism)
            .put("consent_scope", scope)
            .put("instance_id", iid)
        if (uid != null) body.put("user_id", uid)
        if (mechanism == "cdp_identity_stitch") {
            require(customerToken != null && customerToken.length in 16..2048 && validToken(customerToken)) {
                "Invalid customer token"
            }
            body.put("customer_token", customerToken)
        } else {
            require(token != null && token.trim().length >= 8 && token.length <= 256) { "Invalid deferred token" }
            body.put("deferred_token", token)
        }
        return LinkResolution.fromJson(request("/v1/links/deferred/resolve", writeKey, body.toString().toByteArray()))
    }

    private fun validToken(value: String) = value.isNotEmpty() && value.all { it.code in 33..126 }

    private fun request(path: String, bearer: String? = null, body: ByteArray? = null): String =
        requestResult(path, bearer, body).second

    private fun requestResult(
        path: String, bearer: String?, body: ByteArray?, allow400: Boolean = false
    ): Pair<Int, String> {
        val started = System.nanoTime()
        val active = AtomicReference<HttpURLConnection?>()
        val cancelled = AtomicBoolean(false)
        val future = requests.submit<Pair<Int, String>> {
            performRequest(path, bearer, body, allow400, active, cancelled)
        }
        try {
            val remaining = TimeUnit.MILLISECONDS.toNanos(requestTimeoutMillis) - (System.nanoTime() - started)
            return future.get(remaining, TimeUnit.NANOSECONDS)
        } catch (e: TimeoutException) {
            throw IllegalStateException("Connections request timed out", e)
        } catch (e: ExecutionException) {
            throw (e.cause ?: e)
        } finally {
            if (!future.isDone) {
                cancelled.set(true)
                future.cancel(true)
                active.get()?.let { connection ->
                    Thread({ connection.disconnect() }, "connections-cancel").apply { isDaemon = true; start() }
                }
            }
        }
    }

    private fun performRequest(
        path: String, bearer: String?, body: ByteArray?, allow400: Boolean,
        active: AtomicReference<HttpURLConnection?>, cancelled: AtomicBoolean
    ): Pair<Int, String> {
        val connection = base.resolve(path).toURL().openConnection() as HttpURLConnection
        active.set(connection)
        try {
            check(!cancelled.get()) { "Connections request timed out" }
            connection.instanceFollowRedirects = false
            connection.connectTimeout = 5_000
            connection.readTimeout = 10_000
            connection.useCaches = false
            connection.setRequestProperty("User-Agent", "$LIBRARY_NAME/$LIBRARY_VERSION")
            if (bearer != null) {
                require(validToken(bearer))
                connection.setRequestProperty("Authorization", "Bearer $bearer")
            }
            if (body != null) {
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.setFixedLengthStreamingMode(body.size)
                check(!cancelled.get())
                connection.outputStream.use {
                    check(!cancelled.get())
                    it.write(body)
                }
            }
            check(!cancelled.get())
            val status = connection.responseCode
            check(status in 200..299 || (allow400 && status == 400)) { "Connections returned HTTP $status" }
            val input = if (status == 400) checkNotNull(connection.errorStream) else connection.inputStream
            return status to input.bufferedReader(Charsets.UTF_8).use { reader ->
                val result = StringBuilder()
                val block = CharArray(4096)
                while (true) {
                    check(!cancelled.get())
                    val n = reader.read(block)
                    if (n == -1) break
                    check(result.length + n <= 1024 * 1024) { "Response too large" }
                    result.append(block, 0, n)
                }
                result.toString()
            }
        } finally {
            connection.disconnect()
        }
    }
}

typealias ConnectionsClient = ArchwayConnectionsClient

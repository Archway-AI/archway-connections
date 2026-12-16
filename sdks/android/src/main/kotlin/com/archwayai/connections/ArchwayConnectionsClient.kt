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

private const val MAX_BATCH_BYTES = 480 * 1024
private const val MAX_FILE_BYTES = 8 * 1024 * 1024
private const val MAX_EVENTS = 1000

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

/** Synchronous client. Call from an IO dispatcher, with a single writer per queue. */
class ArchwayConnectionsClient(
    host: String,
    private val writeKey: String,
    private val queue: EventQueue,
    private val requestTimeoutMillis: Long = 10_000
) {
    private val base = URI(host).also {
        require(it.host != null && it.userInfo == null && it.query == null && it.fragment == null)
        require(it.path.isEmpty() || it.path == "/")
        val loopback = it.host.lowercase() in setOf("localhost", "127.0.0.1", "[::1]")
        require(it.scheme == "https" || (it.scheme == "http" && loopback))
        require(validToken(writeKey))
    }
    private val owner = Sha256.hex("$base\n$writeKey")
    private var instanceId = UUID.randomUUID().toString()
    private var currentUserId: String? = null
    private val flushing = AtomicBoolean(false)
    // Backpressure if platform I/O outlives disconnect. Never queue a timed-out request for later execution.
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
            val rows = snapshot.getJSONArray("events")
            check(rows.length() <= MAX_EVENTS)
            return List(rows.length()) { i ->
                rows.getJSONObject(i).also { check(it.getString("event_id").matches(Regex("[0-9a-f]{64}"))) }
            }
        } catch (_: JSONException) {
            throw IllegalStateException("Invalid queue snapshot")
        }
    }

    private fun commit(next: List<JSONObject>, nextInstanceId: String = instanceId, nextUserId: String? = currentUserId) {
        val snapshot = JSONObject()
            .put("owner", owner)
            .put("events", JSONArray(next))
            .put("instance_id", nextInstanceId)
            .put("user_id", nextUserId ?: JSONObject.NULL)
            .toString()
        check(snapshot.toByteArray().size <= MAX_FILE_BYTES) { "Queue file is full" }
        queue.save(snapshot)
        events = next
        instanceId = nextInstanceId
        currentUserId = nextUserId
    }

    @Synchronized
    private fun enqueue(
        type: String, name: String, consent: String, key: String?,
        properties: Map<String, JsonValue> = emptyMap(), userId: String? = null,
        traits: Map<String, JsonValue> = emptyMap(), device: Map<String, String> = emptyMap(), updateUser: Boolean = false
    ) {
        check(events.size < MAX_EVENTS) { "Queue is full" }
        require(name.matches(Regex("[a-z][a-z0-9_]{0,127}")) && key != "")
        require(userId == null || (userId.isNotBlank() && userId.length <= 128))
        require(consent in setOf("unknown", "denied", "analytics", "marketing"))
        val identity = JSONObject().put("instance_id", instanceId)
        val eventUserId = userId ?: currentUserId
        if (eventUserId != null) identity.put("user_id", eventUserId)
        val event = JSONObject()
            .put("protocol_version", "archway.event.v1")
            .put("source", "android")
            .put("event_name", name)
            .put("event_id", Sha256.hex(key ?: UUID.randomUUID().toString()))
            .put("occurred_at", Instant.now().toString())
            .put("type", type)
            .put("identity", identity)
            .put("consent", JSONObject().put("scope", consent))
            .put("properties", jsonObject(properties))
            .put("traits", jsonObject(traits))
            .put("context", JSONObject().put("device", JSONObject(device)))
        require(batch(listOf(event)).size <= MAX_BATCH_BYTES) { "Event is too large" }
        commit(events + event, nextUserId = if (updateUser) userId else currentUserId)
    }

    fun track(
        name: String, properties: Map<String, JsonValue> = emptyMap(), userId: String? = null,
        consentScope: String = "unknown", idempotencyKey: String? = null
    ) = enqueue("track", name, consentScope, idempotencyKey, properties, userId)

    fun identify(
        userId: String, traits: Map<String, JsonValue> = emptyMap(),
        consentScope: String = "unknown", idempotencyKey: String? = null
    ) = enqueue("identify", "identify", consentScope, idempotencyKey, userId = userId, traits = traits, updateUser = true)

    fun screen(
        name: String, properties: Map<String, JsonValue> = emptyMap(),
        consentScope: String = "unknown", idempotencyKey: String? = null
    ) = enqueue("screen", "screen_view", consentScope, idempotencyKey, properties + ("name" to JsonValue.String(name)))

    fun group(
        groupId: String, traits: Map<String, JsonValue> = emptyMap(),
        consentScope: String = "unknown", idempotencyKey: String? = null
    ) {
        require(groupId.isNotBlank() && groupId.length <= 128)
        enqueue("group", "group", consentScope, idempotencyKey,
            properties = mapOf("group_id" to JsonValue.String(groupId)), traits = traits)
    }

    @Synchronized
    fun resetIdentity() = commit(events, UUID.randomUUID().toString(), null)

    fun registerFcmToken(
        token: String, consentScope: String = "unknown", idempotencyKey: String? = null, userId: String? = null
    ) {
        require(token.length in 1..512)
        enqueue("track", "device_token_registered", consentScope, idempotencyKey, userId = userId,
            device = mapOf("push_token" to token, "platform" to "android"))
    }

    @Synchronized
    fun queuedEventIds(): List<String> = events.map { it.getString("event_id") }

    private fun batch(items: List<JSONObject>) =
        JSONObject().put("events", JSONArray(items)).toString().toByteArray()

    fun flush() {
        check(flushing.compareAndSet(false, true)) { "Flush already in progress" }
        try {
            var remaining = synchronized(this) { events.size }
            while (remaining > 0) {
                val (submitted, payload) = synchronized(this) {
                    var count = minOf(remaining, 100)
                    var bytes = batch(events.take(count))
                    while (bytes.size > MAX_BATCH_BYTES && count > 1) {
                        count /= 2
                        bytes = batch(events.take(count))
                    }
                    check(bytes.size <= MAX_BATCH_BYTES)
                    events.take(count) to bytes
                }
                val (status, reply) = requestResult("/v1/batch", writeKey, payload, allow400 = true)
                validateReceipt(status, reply, submitted)
                // Only this flush removes rows. Capture and reset can change the tail and identity during I/O.
                synchronized(this) { commit(events.drop(submitted.size)) }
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
                // Legacy success receipts may omit every ID. Never discard a rejection without its ID.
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

    fun resolveDeferredLink(token: String, consentScope: String = "unknown"): String {
        require(consentScope in setOf("unknown", "denied", "analytics", "marketing"))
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
                // disconnect itself can wait for a platform stream lock. Do not block the caller past its deadline.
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

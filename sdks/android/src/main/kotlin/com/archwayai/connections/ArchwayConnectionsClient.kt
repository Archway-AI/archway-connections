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
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

private const val MAX_BATCH_BYTES = 480 * 1024
private const val MAX_FILE_BYTES = 8 * 1024 * 1024
private const val MAX_EVENTS = 1000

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
class ArchwayConnectionsClient(host: String, private val writeKey: String, private val queue: EventQueue) {
    private val base = URI(host).also {
        require(it.host != null && it.userInfo == null && it.query == null && it.fragment == null)
        require(it.path.isEmpty() || it.path == "/")
        val loopback = it.host.lowercase() in setOf("localhost", "127.0.0.1", "[::1]")
        require(it.scheme == "https" || (it.scheme == "http" && loopback))
        require(validToken(writeKey))
    }
    private val owner = Sha256.hex("$base\n$writeKey")
    private var events: List<JSONObject> = restore()

    private fun restore(): List<JSONObject> {
        val saved = queue.load() ?: return emptyList()
        check(saved.toByteArray().size <= MAX_FILE_BYTES)
        try {
            val snapshot = JSONObject(saved)
            check(snapshot.getString("owner") == owner) { "Queue belongs to another source" }
            val rows = snapshot.getJSONArray("events")
            check(rows.length() <= MAX_EVENTS)
            return List(rows.length()) { i ->
                rows.getJSONObject(i).also { check(it.getString("event_id").matches(Regex("[0-9a-f]{64}"))) }
            }
        } catch (_: JSONException) {
            throw IllegalStateException("Invalid queue snapshot")
        }
    }

    private fun commit(next: List<JSONObject>) {
        val snapshot = JSONObject().put("owner", owner).put("events", JSONArray(next)).toString()
        check(snapshot.toByteArray().size <= MAX_FILE_BYTES) { "Queue file is full" }
        queue.save(snapshot)
        events = next
    }

    @Synchronized
    private fun enqueue(
        type: String, name: String, consent: String, key: String?,
        properties: Map<String, String> = emptyMap(), userId: String? = null,
        traits: Map<String, String> = emptyMap(), device: Map<String, String> = emptyMap()
    ) {
        check(events.size < MAX_EVENTS) { "Queue is full" }
        require(name.matches(Regex("[a-z][a-z0-9_]{0,127}")) && key != "")
        require(userId == null || userId.length in 1..128)
        require(consent in setOf("unknown", "denied", "analytics", "marketing"))
        val identity = JSONObject()
        if (userId != null) identity.put("user_id", userId)
        val event = JSONObject()
            .put("protocol_version", "archway.event.v1")
            .put("source", "android")
            .put("event_name", name)
            .put("event_id", Sha256.hex(key ?: UUID.randomUUID().toString()))
            .put("occurred_at", Instant.now().toString())
            .put("type", type)
            .put("identity", identity)
            .put("consent", JSONObject().put("scope", consent))
            .put("properties", JSONObject(properties))
            .put("traits", JSONObject(traits))
            .put("context", JSONObject().put("device", JSONObject(device)))
        require(batch(listOf(event)).size <= MAX_BATCH_BYTES) { "Event is too large" }
        commit(events + event)
    }

    fun track(
        name: String, properties: Map<String, String> = emptyMap(), userId: String? = null,
        consentScope: String = "unknown", idempotencyKey: String? = null
    ) = enqueue("track", name, consentScope, idempotencyKey, properties, userId)

    fun identify(
        userId: String, traits: Map<String, String> = emptyMap(),
        consentScope: String = "unknown", idempotencyKey: String? = null
    ) = enqueue("identify", "identify", consentScope, idempotencyKey, userId = userId, traits = traits)

    fun screen(
        name: String, properties: Map<String, String> = emptyMap(),
        consentScope: String = "unknown", idempotencyKey: String? = null
    ) = enqueue("screen", "screen_view", consentScope, idempotencyKey, properties + ("name" to name))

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

    @Synchronized
    fun flush() {
        while (events.isNotEmpty()) {
            var size = minOf(events.size, 100)
            var payload = batch(events.take(size))
            while (payload.size > MAX_BATCH_BYTES && size > 1) {
                size /= 2
                payload = batch(events.take(size))
            }
            check(payload.size <= MAX_BATCH_BYTES)
            val reply = request("/v1/batch", writeKey, payload)
            try {
                val results = JSONObject(reply).getJSONArray("results")
                check(results.length() == size)
                repeat(size) { i ->
                    val result = results.getJSONObject(i)
                    check(result.getString("status") in setOf("accepted", "duplicate"))
                    if (result.has("event_id")) check(result.getString("event_id") == events[i].getString("event_id"))
                }
            } catch (_: JSONException) {
                throw IllegalStateException("Invalid batch acknowledgment")
            }
            commit(events.drop(size))
        }
    }

    fun fetchInbox(token: String): String = request("/v1/inbox", token)

    fun resolveLink(code: String): String =
        request("/v1/links/resolve?code=" + URLEncoder.encode(code, "UTF-8"))

    fun resolveDeferredLink(token: String): String =
        request("/v1/links/resolve-deferred", body = JSONObject().put("token", token).toString().toByteArray())

    fun resolveDeferredLink(provider: PlayInstallReferrer): String? {
        val pair = provider.read()?.split('&')?.singleOrNull { it.startsWith("archway_dl=") } ?: return null
        val token = URLDecoder.decode(pair.substringAfter('='), "UTF-8")
        return if (token.isBlank()) null else resolveDeferredLink(token)
    }

    private fun validToken(value: String) = value.isNotEmpty() && value.all { it.code in 33..126 }

    private fun request(path: String, bearer: String? = null, body: ByteArray? = null): String {
        val connection = base.resolve(path).toURL().openConnection() as HttpURLConnection
        try {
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
                connection.outputStream.use { it.write(body) }
            }
            val status = connection.responseCode
            check(status in 200..299) { "Connections returned HTTP $status" }
            return connection.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                val result = StringBuilder()
                val block = CharArray(4096)
                while (true) {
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

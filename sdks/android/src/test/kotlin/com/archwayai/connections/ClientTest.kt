package com.archwayai.connections

import com.sun.net.httpserver.HttpServer
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONArray
import org.json.JSONObject
import java.net.InetSocketAddress
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

class ClientTest {
    @Test fun trackFlushesCanonicalEnvelopeToLoopbackAndPassesWriteKey() {
        var body = ""
        var authorization = ""
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/batch") { exchange ->
            body = exchange.requestBody.readBytes().decodeToString()
            authorization = exchange.requestHeaders.getFirst("Authorization") ?: ""
            val result = """{"results":[{"status":"accepted"}]}""".toByteArray()
            exchange.sendResponseHeaders(202, result.size.toLong())
            exchange.responseBody.use { it.write(result) }
        }
        server.start()
        try {
            val client = ConnectionsClient("http://127.0.0.1:${server.address.port}", "fixture-key", MemoryQueue())
            client.track("page_view", idempotencyKey = "caller-key", consentScope = "analytics")
            client.flush()
            assertEquals("Bearer fixture-key", authorization)
            assertTrue(body.contains("\"protocol_version\":\"archway.event.v1\""))
            assertTrue(body.contains("\"source\":\"android\""))
            assertTrue(body.contains("\"scope\":\"analytics\""))
            assertTrue(body.contains(Sha256.hex("caller-key")))
        } finally { server.stop(0) }
    }

    @Test fun bellInboxUsesSuppliedSignedShopperTokenAsBearer() {
        var authorization = ""
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/inbox") { exchange ->
            authorization = exchange.requestHeaders.getFirst("Authorization") ?: ""
            exchange.sendResponseHeaders(200, 2)
            exchange.responseBody.use { it.write("{}".toByteArray()) }
        }
        server.start()
        try {
            val client = ConnectionsClient("http://127.0.0.1:${server.address.port}", "unused", MemoryQueue())
            client.fetchInbox("signed-fixture-token")
            assertEquals("Bearer signed-fixture-token", authorization)
        } finally { server.stop(0) }
    }

    @Test fun pushTokenIsStoredInDeviceContextOnly() {
        val queue = MemoryQueue()
        val client = ConnectionsClient("http://127.0.0.1:1", "fixture", queue)
        client.registerFcmToken("private-token", consentScope = "analytics")
        val event = JSONObject(queue.load()!!).getJSONArray("events").getJSONObject(0)
        assertEquals("device_token_registered", event.getString("event_name"))
        val device = event.getJSONObject("context").getJSONObject("device")
        assertEquals("android", device.getString("platform"))
        assertEquals("private-token", device.getString("push_token"))
        assertEquals(false, event.getJSONObject("properties").has("token"))
        assertEquals("analytics", event.getJSONObject("consent").getString("scope"))
    }

    @Test fun queuePersistsAndDefaultEventsHaveUniqueIds() {
        val file = File.createTempFile("connections", ".queue")
        try {
            file.delete()
            val queue = FileEventQueue(file)
            val client = ConnectionsClient("https://collector.example", "fixture", queue)
            client.track("screen_view")
            client.track("screen_view")
            val restarted = ConnectionsClient("https://collector.example", "fixture", FileEventQueue(file))
            val ids = restarted.queuedEventIds()
            assertEquals(2, ids.size)
            assertNotEquals(ids[0], ids[1])
            assertFailsWith<IllegalStateException> {
                ConnectionsClient("https://different.example", "fixture", FileEventQueue(file))
            }
        } finally { file.delete() }
    }

    @Test fun refusesNonLoopbackPlainHttpAndCorruptQueues() {
        assertFailsWith<IllegalArgumentException> { ConnectionsClient("http://collector.example", "fixture", MemoryQueue()) }
        val file = File.createTempFile("connections-corrupt", ".queue")
        try {
            file.writeText("not a queue")
            assertFailsWith<IllegalStateException> { ConnectionsClient("https://collector.example", "fixture", FileEventQueue(file)) }
        } finally { file.delete() }
    }

    @Test fun retainsBatchWhenOneItemHasUnknownStatus() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/batch") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            val reply = """{"results":[{"status":"accepted"},{"status":"unknown_status"}]}""".toByteArray()
            exchange.sendResponseHeaders(202, reply.size.toLong())
            exchange.responseBody.use { it.write(reply) }
        }
        server.start()
        try {
            val host = "http://127.0.0.1:${server.address.port}"
            val queue = MemoryQueue()
            val client = ConnectionsClient(host, "fixture", queue)
            client.identify("example", consentScope = "analytics")
            client.screen("Home")
            assertFailsWith<IllegalStateException> { client.flush() }
            assertEquals(client.queuedEventIds(), ConnectionsClient(host, "fixture", queue).queuedEventIds())
            assertEquals(2, client.queuedEventIds().size)
        } finally {
            server.stop(0)
        }
    }

    @Test fun linksUseCollectorAuthenticationAndOnlyTheExplicitReferrerToken() {
        val requests = java.util.concurrent.LinkedBlockingQueue<Triple<String, String?, String>>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/links/") { exchange ->
            val body = exchange.requestBody.use { it.readBytes().decodeToString() }
            requests.add(Triple(exchange.requestURI.toString(), exchange.requestHeaders.getFirst("Authorization"), body))
            exchange.sendResponseHeaders(200, 2)
            exchange.responseBody.use { it.write("{}".toByteArray()) }
        }
        server.start()
        try {
            val client = ConnectionsClient("http://127.0.0.1:${server.address.port}", "fixture", MemoryQueue())
            client.resolveLink("abc_123")
            val direct = requests.remove()
            assertEquals("/v1/links/resolve?code=abc_123", direct.first)
            assertEquals("Bearer fixture", direct.second)
            assertEquals(null, client.resolveDeferredLink(PlayInstallReferrer { "campaign=other" }))
            assertEquals(null, client.resolveDeferredLink(PlayInstallReferrer { "archway_dl=token_001&archway_dl=token_002" }))
            val referrer = PlayInstallReferrer { "campaign=other&archway_dl=token%5F001" }
            assertEquals("{}", client.resolveDeferredLink(referrer))
            val deferred = requests.remove()
            assertEquals("/v1/links/deferred/resolve", deferred.first)
            assertEquals("Bearer fixture", deferred.second)
            val payload = JSONObject(deferred.third)
            assertEquals(3, payload.length())
            assertEquals("token_001", payload.getString("deferred_token"))
            assertEquals("play_install_referrer", payload.getString("mechanism"))
            assertEquals("unknown", payload.getString("consent_scope"))
        } finally { server.stop(0) }
    }

    @Test fun jsonAndIdentityPersistThroughSignOut() {
        val queue = MemoryQueue()
        val client = ConnectionsClient("http://127.0.0.1:1", "fixture", queue)
        client.identify("alice", mapOf("active" to JsonValue.Bool(true)))
        val item = JsonValue.Object(mapOf("item_id" to JsonValue.String("sku"), "quantity" to JsonValue.Int(2)))
        client.track("purchase", mapOf(
            "order_id" to JsonValue.String("order"),
            "currency" to JsonValue.String("USD"),
            "value_minor" to JsonValue.Int(123),
            "items" to JsonValue.Array(listOf(item)),
            "ratio" to JsonValue.Double(1.25),
            "nothing" to JsonValue.Null
        ))
        val restarted = ConnectionsClient("http://127.0.0.1:1", "fixture", queue)
        restarted.screen("Home", mapOf("rank" to JsonValue.Int(3)))
        restarted.group("org", mapOf("seats" to JsonValue.Int(2)))
        restarted.resetIdentity()
        restarted.track("page_view")
        ConnectionsClient("http://127.0.0.1:1", "fixture", queue).track("after_restart")
        val rows = JSONObject(queue.load()!!).getJSONArray("events")
        val first = rows.getJSONObject(0).getJSONObject("identity")
        val last = rows.getJSONObject(4).getJSONObject("identity")
        assertEquals("alice", rows.getJSONObject(2).getJSONObject("identity").getString("user_id"))
        assertEquals(first.getString("instance_id"), rows.getJSONObject(3).getJSONObject("identity").getString("instance_id"))
        assertNotEquals(first.getString("instance_id"), last.getString("instance_id"))
        assertTrue(!last.has("user_id"))
        assertEquals(last.getString("instance_id"), rows.getJSONObject(5).getJSONObject("identity").getString("instance_id"))
        assertTrue(!rows.getJSONObject(5).getJSONObject("identity").has("user_id"))
        assertEquals(true, rows.getJSONObject(0).getJSONObject("traits").get("active"))
        val purchase = rows.getJSONObject(1).getJSONObject("properties")
        assertTrue(purchase.get("value_minor") is Number)
        assertEquals(123, purchase.getInt("value_minor"))
        assertTrue(purchase.get("ratio") is Number)
        assertEquals(1.25, purchase.getDouble("ratio"))
        assertTrue(purchase.has("nothing") && purchase.isNull("nothing"))
        assertEquals(2, purchase.getJSONArray("items").getJSONObject(0).getInt("quantity"))
        assertEquals(3, rows.getJSONObject(2).getJSONObject("properties").getInt("rank"))
        assertEquals(2, rows.getJSONObject(3).getJSONObject("traits").getInt("seats"))
        assertEquals("org", rows.getJSONObject(3).getJSONObject("properties").getString("group_id"))
    }

    @Test fun receiptIdsMustMatchEvenWhenGuardrailsMoveToTheEnd() {
        val replies = java.util.concurrent.LinkedBlockingQueue<Pair<Int, String>>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/batch") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            val (code, json) = replies.remove()
            val reply = json.toByteArray()
            exchange.sendResponseHeaders(code, reply.size.toLong())
            exchange.responseBody.use { it.write(reply) }
        }
        server.start()
        try {
            val client = ConnectionsClient("http://127.0.0.1:${server.address.port}", "fixture", MemoryQueue())
            val a = Sha256.hex("first")
            val b = Sha256.hex("second")
            fun reply(code: Int, vararg decisions: Pair<String?, String>) {
                val results = JSONArray()
                for ((id, status) in decisions) results.put(JSONObject().put("event_id", id).put("status", status))
                replies.add(code to JSONObject().put("results", results).toString())
            }
            client.track("one", idempotencyKey = "first")
            client.track("two", idempotencyKey = "second")
            val pending = client.queuedEventIds()
            reply(400, null to "rejected", null to "rejected")
            reply(202, a to "accepted", null to "duplicate")
            reply(202, a to "accepted", a to "duplicate")
            reply(400, b to "accepted", a to "rejected")
            reply(202, null to "dropped_contract", null to "quarantined_contract")
            repeat(5) {
                assertFailsWith<IllegalStateException> { client.flush() }
                assertEquals(pending, client.queuedEventIds())
            }
            reply(400, b to "rejected", a to "dropped_guardrail")
            client.flush()
            assertTrue(client.queuedEventIds().isEmpty())

            for (key in listOf("first", "second", "first", "third")) client.track("next", idempotencyKey = key)
            reply(202, b to "accepted", a to "dropped_contract", Sha256.hex("third") to "quarantined_contract", a to "duplicate")
            client.flush()
            assertTrue(client.queuedEventIds().isEmpty())
        } finally { server.stop(0) }
    }

    @Test fun deadlineCoversTrickledResponseWithoutBlockingCapture() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/batch") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            exchange.sendResponseHeaders(202, 0)
            exchange.responseBody.use { out ->
                entered.countDown()
                while (!release.await(30, TimeUnit.MILLISECONDS)) {
                    out.write(32)
                    out.flush()
                }
            }
        }
        server.start()
        try {
            val client = ConnectionsClient("http://127.0.0.1:${server.address.port}", "fixture", MemoryQueue(), 1000)
            client.track("one")
            val failure = AtomicReference<Throwable?>()
            val worker = Thread { failure.set(runCatching { client.flush() }.exceptionOrNull()) }
            worker.start()
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            val capture = Thread { client.track("two") }
            capture.start()
            capture.join(500)
            assertTrue(!capture.isAlive)
            assertEquals(2, client.queuedEventIds().size)
            worker.join(2000)
            assertTrue(!worker.isAlive)
            assertEquals("Connections request timed out", failure.get()?.message)
            assertEquals(2, client.queuedEventIds().size)
        } finally {
            release.countDown()
            server.stop(0)
        }
    }

    @Test fun legacyQueueMigratesAndKeepsEvents() {
        val queue = MemoryQueue()
        val host = "http://127.0.0.1:1"
        val original = ConnectionsClient(host, "fixture", queue)
        original.track("before")
        val snapshot = JSONObject(queue.load()!!)
        snapshot.remove("instance_id")
        snapshot.remove("user_id")
        queue.save(snapshot.toString())
        val migrated = ConnectionsClient(host, "fixture", queue)
        val oldId = migrated.queuedEventIds().single()
        migrated.track("after")
        assertEquals(oldId, migrated.queuedEventIds().first())
        assertTrue(JSONObject(queue.load()!!).has("instance_id"))
    }

    @Test fun successfulAcknowledgmentKeepsConcurrentAppend() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/batch") { exchange ->
            val events = JSONObject(exchange.requestBody.readBytes().decodeToString()).getJSONArray("events")
            entered.countDown()
            release.await(3, TimeUnit.SECONDS)
            val results = JSONArray()
            for (i in 0 until events.length()) {
                results.put(JSONObject().put("event_id", events.getJSONObject(i).getString("event_id")).put("status", "accepted"))
            }
            val reply = JSONObject().put("results", results).toString().toByteArray()
            exchange.sendResponseHeaders(202, reply.size.toLong())
            exchange.responseBody.use { it.write(reply) }
        }
        server.start()
        try {
            val client = ConnectionsClient("http://127.0.0.1:${server.address.port}", "fixture", MemoryQueue())
            client.track("first")
            val worker = Thread { client.flush() }
            worker.start()
            assertTrue(entered.await(2, TimeUnit.SECONDS))
            client.resetIdentity()
            client.track("second", idempotencyKey = "second")
            assertFailsWith<IllegalStateException> { client.flush() }
            release.countDown()
            worker.join(3000)
            assertTrue(!worker.isAlive)
            assertEquals(listOf(Sha256.hex("second")), client.queuedEventIds())
            client.flush()
            assertTrue(client.queuedEventIds().isEmpty())
        } finally {
            release.countDown()
            server.stop(0)
        }
    }
}

package com.archwayai.connections

import com.sun.net.httpserver.HttpServer
import java.io.File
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

    @Test fun retainsBatchWhenOneItemIsRejected() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/batch") { exchange ->
            exchange.requestBody.use { it.readBytes() }
            val reply = """{"results":[{"status":"accepted"},{"status":"rejected"}]}""".toByteArray()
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

    @Test fun playReferrerPostsOnlyTheExplicitToken() {
        var request = ""
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/v1/links/resolve-deferred") { exchange ->
            request = exchange.requestBody.use { it.readBytes().decodeToString() }
            exchange.sendResponseHeaders(200, 2)
            exchange.responseBody.use { it.write("{}".toByteArray()) }
        }
        server.start()
        try {
            val client = ConnectionsClient("http://127.0.0.1:${server.address.port}", "fixture", MemoryQueue())
            assertEquals(null, client.resolveDeferredLink(PlayInstallReferrer { "campaign=other" }))
            assertEquals("{}", client.resolveDeferredLink(PlayInstallReferrer { "campaign=other&archway_dl=a%2Bb" }))
            assertEquals("a+b", JSONObject(request).getString("token"))
        } finally {
            server.stop(0)
        }
    }
}

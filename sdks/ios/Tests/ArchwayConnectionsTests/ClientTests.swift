import Foundation
import XCTest

@testable import ArchwayConnections

@MainActor
final class ClientTests: XCTestCase {
  func testTrackFlushesToLoopbackWithDeterministicIdempotency() async throws {
    let received = ReceivedRequest()
    let server = try LoopbackServer { request in received.store(request) }
    defer { server.stop() }
    let queueURL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: queueURL) }
    let client = try ConnectionsClient(
      host: server.url, writeKey: "fixture-key", queueURL: queueURL)
    try await client.track(
      "screen_view", properties: ["name": "Home"], idempotencyKey: "caller-key")
    try await client.flush()
    let request = try XCTUnwrap(received.load())
    XCTAssertEqual(request.path, "/v1/batch")
    XCTAssertEqual(request.authorization, "Bearer fixture-key")
    XCTAssertEqual(request.eventId, sha256("caller-key"))
  }

  func testQueuePersistsAcrossClientRestart() async throws {
    let queueURL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: queueURL) }
    let first = try ConnectionsClient(
      host: "http://127.0.0.1:1", writeKey: "fixture", queueURL: queueURL)
    try await first.track("screen_view", properties: [:], idempotencyKey: "persist-me")
    let second = try ConnectionsClient(
      host: "http://127.0.0.1:1", writeKey: "fixture", queueURL: queueURL)
    let count = await second.queuedEventCount
    XCTAssertEqual(count, 1)
  }

  func testPushTokenIsDeviceContextAndConsentIsExplicit() async throws {
    let queueURL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let client = try ConnectionsClient(
      host: "http://127.0.0.1:1", writeKey: "fixture", queueURL: queueURL)
    try await client.registerPushToken("private-token", consentScope: .analytics)
    let saved = try String(contentsOf: queueURL, encoding: .utf8)
    XCTAssertTrue(saved.contains("\"protocol_version\":\"archway.event.v1\""))
    XCTAssertTrue(saved.contains("\"source\":\"ios\""))
    XCTAssertTrue(saved.contains("\"scope\":\"analytics\""))
    XCTAssertTrue(saved.contains("\"push_token\":\"private-token\""))
    XCTAssertFalse(saved.contains("\"properties\":{\"token\":"))
    try? FileManager.default.removeItem(at: queueURL)
    let ids = await client.queuedEventIds
    XCTAssertEqual(ids.count, 1)
  }

  func testDefaultEventsGetDistinctIds() async throws {
    let queueURL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: queueURL) }
    let client = try ConnectionsClient(
      host: "http://127.0.0.1:1", writeKey: "fixture", queueURL: queueURL)
    try await client.track("screen_view", properties: [:])
    try await client.track("screen_view", properties: [:])
    let ids = await client.queuedEventIds
    XCTAssertEqual(ids.count, 2)
    XCTAssertNotEqual(ids[0], ids[1])
  }
  func testLegacyAcceptedAndDuplicateReceiptsWithoutIDsDrainQueue() async throws {
    let response = #"{"results":[{"status":"accepted"},{"status":"duplicate"}]}"#
    let server = try LoopbackServer(body: response) { _ in }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    try await client.track("first")
    try await client.track("second")
    try await client.flush()
    let count = await client.queuedEventCount
    XCTAssertEqual(count, 0)
  }

  func testPartialOrMalformedAcknowledgmentPreservesQueue() async throws {
    let queue = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: queue) }
    let first = sha256("first")
    let second = sha256("second")
    for (status, response) in [
      ("202 Accepted", #"{"results":[{"status":"accepted"},{"status":"rejected"}]}"#),
      ("202 Accepted", #"{"results":[{"event_id":null,"status":"accepted"},{"status":"duplicate"}]}"#),
      ("202 Accepted", """
        {"results":[{"event_id":"\(first)","status":"accepted"},{"status":"duplicate"}]}
        """),
      ("400 Bad Request", #"{"results":[{"status":"rejected"},{"status":"rejected"}]}"#),
      ("202 Accepted", """
        {"results":[{"event_id":"\(first)","status":"accepted"},
          {"event_id":"\(first)","status":"duplicate"}]}
        """),
      ("202 Accepted", """
        {"results":[{"event_id":"\(first)","status":"accepted"},
          {"event_id":"\(second)","status":"pending"}]}
        """),
      ("202 Accepted", """
        {"results":[{"event_id":"\(first)","status":"accepted"}]}
        """),
      ("400 Bad Request", #"{"error":"invalid_batch"}"#),
      ("400 Bad Request", """
        {"results":[{"event_id":"\(first)","status":"accepted"},
          {"event_id":"\(second)","status":"rejected"}]}
        """),
      ("503 Service Unavailable", """
        {"results":[{"event_id":"\(first)","status":"rejected"},
          {"event_id":"\(second)","status":"rejected"}]}
        """),
      ("202 Accepted", "{}"),
      ("202 Accepted", "non-json"),
    ] {
      let server = try LoopbackServer(status: status, body: response) { _ in }
      defer { server.stop() }
      let url = queue.appendingPathComponent(UUID().uuidString)
      let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
      try await client.identify(
        userId: "person", traits: ["email": "fixture@example.test"], idempotencyKey: "first")
      try await client.screen("Home", idempotencyKey: "second")
      let before = await client.queuedEventIds
      do {
        try await client.flush()
        XCTFail("missing batch acknowledgment")
      } catch is ConnectionsError {}
      let restarted = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
      let after = await restarted.queuedEventIds
      XCTAssertEqual(before, after)
    }
  }

  func testCapturedIdentityPersistsAcrossRestart() async throws {
    let received = ReceivedRequest()
    let server = try LoopbackServer { received.store($0) }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    try await client.track("anonymous_capture")
    try await client.identify(userId: "user-a")

    let restarted = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    try await restarted.screen("Home")
    try await restarted.flush()
    let identities = try XCTUnwrap(received.load()).events.compactMap {
      $0["identity"] as? [String: String]
    }
    XCTAssertEqual(identities.count, 3)
    let instance = try XCTUnwrap(identities.first?["instance_id"])
    XCTAssertNil(identities.first?["user_id"])
    XCTAssertEqual(identities.map { $0["instance_id"] }, [instance, instance, instance])
    XCTAssertEqual(identities.map { $0["user_id"] }, [nil, "user-a", "user-a"])
  }

  func testTypedCommerceSnapshotRoundTripsWithoutRewritingCapturedFields() async throws {
    let received = ReceivedRequest()
    let server = try LoopbackServer { received.store($0) }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let owner = sha256(server.url + "\nfixture")
    let snapshot = """
      {"owner":"\(owner)","events":[{
        "protocol_version":"archway.event.v1","event_id":"old-purchase","type":"track",
        "event_name":"purchase","occurred_at":"2026-12-15T12:00:00Z","source":"ios",
        "identity":{"user_id":"captured"},"context":{},"consent":{"scope":"analytics"},
        "properties":{"order_id":"legacy","currency":"USD","value_minor":1599,
          "items":[{"item_id":"p-1","quantity":2}],"metadata":{"enabled":true,"ratio":1.5,"tag":null}}
      }]}
      """
    try Data(snapshot.utf8).write(to: url)
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    try await client.flush()
    let event = try XCTUnwrap(received.load()?.events.first)
    let properties = try XCTUnwrap(event["properties"] as? [String: Any])
    let metadata = properties["metadata"] as? [String: Any]
    XCTAssertEqual(event["identity"] as? [String: String], ["user_id": "captured"])
    XCTAssertEqual(properties["order_id"] as? String, "legacy")
    XCTAssertEqual(properties["value_minor"] as? Int, 1599)
    let items = properties["items"] as? [[String: Any]]
    XCTAssertEqual(items?.first?["quantity"] as? Int, 2)
    XCTAssertEqual(metadata?["enabled"] as? Bool, true)
    XCTAssertEqual(metadata?["ratio"] as? Double, 1.5)
    XCTAssertTrue(metadata?["tag"] is NSNull)
  }

  func testLegacyStringOnlyQueueRemainsReadable() async throws {
    let received = ReceivedRequest()
    let server = try LoopbackServer { received.store($0) }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let owner = sha256(server.url + "\nfixture")
    let snapshot = """
      {"owner":"\(owner)","events":[{
        "protocol_version":"archway.event.v1","event_id":"old-screen","type":"screen",
        "event_name":"screen_view","occurred_at":"2026-12-15T12:00:00Z","source":"ios",
        "identity":{},"context":{},"consent":{"scope":"analytics"},"properties":{"name":"Legacy"}
      }]}
      """
    try Data(snapshot.utf8).write(to: url)
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    try await client.screen("Current")
    try await client.flush()
    let events = try XCTUnwrap(received.load()).events
    XCTAssertEqual(events.first?["event_id"] as? String, "old-screen")
    XCTAssertEqual(events.first?["identity"] as? [String: String], [:])
    XCTAssertEqual(events.first?["properties"] as? [String: String], ["name": "Legacy"])
    XCTAssertNotNil((events.last?["identity"] as? [String: String])?["instance_id"])
  }

  func testResetRotatesPersistedIdentityAndKeepsQueuedCommerceAndGroupEvents() async throws {
    let received = ReceivedRequest()
    let server = try LoopbackServer { received.store($0) }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    try await client.identify(userId: "user-a", traits: ["verified": .bool(true)])
    try await client.track("purchase", properties: [
      "order_id": .string("order-1"), "currency": .string("USD"), "value_minor": .int(1599),
      "items": .array([.object(["item_id": .string("p-1"), "quantity": .int(2)])]),
      "details": .object(["ratio": .double(1.5), "tag": .null]),
    ])
    try await client.group(groupId: "account-1", traits: ["seats": .int(3)])
    try await client.resetIdentity()

    let restarted = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    try await restarted.screen("Signed out", properties: ["public": .bool(true)])
    try await restarted.track("another_screen", userId: "single-event")
    try await restarted.registerPushToken("fixture-token")
    try await restarted.flush()

    let events = try XCTUnwrap(received.load()).events
    XCTAssertEqual(events.count, 6)
    let identities = events.compactMap { $0["identity"] as? [String: String] }
    let before = try XCTUnwrap(identities.first?["instance_id"])
    let after = try XCTUnwrap(identities.last?["instance_id"])
    XCTAssertNotEqual(before, after)
    XCTAssertEqual(identities.map { $0["instance_id"] }, [before, before, before, after, after, after])
    XCTAssertEqual(identities.map { $0["user_id"] }, ["user-a", "user-a", "user-a", nil, "single-event", nil])

    let identify = try XCTUnwrap(events.first)
    XCTAssertEqual((identify["traits"] as? [String: Any])?["verified"] as? Bool, true)
    let purchase = try XCTUnwrap(events.dropFirst().first?["properties"] as? [String: Any])
    XCTAssertEqual(purchase["value_minor"] as? Int, 1599)
    XCTAssertEqual((purchase["items"] as? [[String: Any]])?.first?["quantity"] as? Int, 2)
    let details = purchase["details"] as? [String: Any]
    XCTAssertEqual(details?["ratio"] as? Double, 1.5)
    XCTAssertTrue(details?["tag"] is NSNull)
    let group = try XCTUnwrap(events.dropFirst(2).first)
    XCTAssertEqual(group["type"] as? String, "group")
    XCTAssertEqual(group["event_name"] as? String, "group")
    XCTAssertEqual(group["properties"] as? [String: String], ["group_id": "account-1"])
    XCTAssertEqual((group["traits"] as? [String: Any])?["seats"] as? Int, 3)
    let screen = events.dropFirst(3).first?["properties"] as? [String: Any]
    XCTAssertEqual(screen?["name"] as? String, "Signed out")
    XCTAssertEqual(screen?["public"] as? Bool, true)
  }

  func testReorderedTerminalReceiptsWithDuplicateIDsDrainQueue() async throws {
    let a = sha256("repeat")
    let b = sha256("guardrail")
    let c = sha256("contract")
    let d = sha256("quarantine")
    let e = sha256("reject")
    let response = """
      {"results":[{"event_id":"\(a)","status":"accepted"},{"event_id":"\(a)","status":"duplicate"},
        {"event_id":"\(c)","status":"dropped_contract"},{"event_id":"\(d)","status":"quarantined_contract"},
        {"event_id":"\(e)","status":"rejected"},{"event_id":"\(b)","status":"dropped_guardrail"}]}
      """
    let server = try LoopbackServer(body: response) { _ in }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    for key in ["repeat", "guardrail", "repeat", "contract", "quarantine", "reject"] {
      try await client.track("viewed", idempotencyKey: key)
    }
    try await client.flush()
    let restarted = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    let count = await restarted.queuedEventCount
    XCTAssertEqual(count, 0)
  }

  func testCollector400WithRejectedAndGuardrailReceiptsDrainsQueue() async throws {
    let reject = sha256("reject")
    let drop = sha256("drop")
    let response = """
      {"accepted":0,"rejected":1,"dropped":1,"results":[
        {"event_id":"\(reject)","status":"rejected","issues":[{"path":"properties","message":"invalid"}]},
        {"event_id":"\(drop)","status":"dropped_guardrail","reason":"fixture"}]}
      """
    let server = try LoopbackServer(status: "400 Bad Request", body: response) { _ in }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    try await client.track("viewed", idempotencyKey: "drop")
    try await client.track("viewed", idempotencyKey: "reject")
    try await client.flush()
    let count = await client.queuedEventCount
    XCTAssertEqual(count, 0)
  }

  func testRedirectDoesNotReachSecondServer() async throws {
    let received = ReceivedRequest()
    let target = try LoopbackServer { request in received.store(request) }
    defer { target.stop() }
    let original = ReceivedRequest()
    let server = try LoopbackServer(status: "307 Redirect", location: target.url) { request in
      original.store(request)
    }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    do {
      _ = try await client.fetchInbox(token: "signed-customer")
      XCTFail("redirect was followed")
    } catch ConnectionsError.httpStatus(307) {}
    XCTAssertEqual(original.load()?.path, "/v1/inbox")
    XCTAssertEqual(original.load()?.authorization, "Bearer signed-customer")
    XCTAssertNil(received.load())
  }

  func testOnlyAcknowledgedPrefixIsRemovedDuringConcurrentCapture() async throws {
    let (requests, signal) = AsyncStream<Void>.makeStream()
    let release = DispatchSemaphore(value: 0)
    let server = try LoopbackServer { _ in
      signal.yield(())
      signal.finish()
      _ = release.wait(timeout: .now() + 5)
    }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    try await client.track("first", idempotencyKey: "repeat")
    let sending = Task { try await client.flush() }
    for await _ in requests {
      try await client.track("later", idempotencyKey: "repeat")
      do {
        try await client.flush()
        XCTFail("overlapping flush")
      } catch ConnectionsError.flushInProgress {}
      release.signal()
    }
    try await sending.value
    let remaining = await client.queuedEventCount
    XCTAssertEqual(remaining, 1)
  }

  func testQueueAndOriginValidation() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    for host in [
      "HTTP://example.test", "https://example.test?query=1", "https://user@example.test",
    ] {
      XCTAssertThrowsError(try ConnectionsClient(host: host, writeKey: "fixture", queueURL: url))
    }
    let first = try ConnectionsClient(
      host: "https://one.example.test", writeKey: "fixture", queueURL: url)
    try await first.track("private")
    XCTAssertThrowsError(
      try ConnectionsClient(host: "https://two.example.test", writeKey: "fixture", queueURL: url))
    XCTAssertThrowsError(
      try ConnectionsClient(host: "https://one.example.test", writeKey: "different", queueURL: url))
    try Data("broken".utf8).write(to: url)
    XCTAssertThrowsError(
      try ConnectionsClient(host: "https://one.example.test", writeKey: "fixture", queueURL: url))
  }

  func testOversizeAndInvalidEventsDoNotPoisonQueue() async throws {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let client = try ConnectionsClient(
      host: "http://127.0.0.1:1", writeKey: "fixture", queueURL: url)
    do {
      try await client.track("huge", properties: ["blob": String(repeating: "z", count: 530000)])
      XCTFail()
    } catch is ConnectionsError {}
    do {
      try await client.track("event", idempotencyKey: "")
      XCTFail()
    } catch is ConnectionsError {}
    let remaining = await client.queuedEventCount
    XCTAssertEqual(remaining, 0)
  }
  func testLinksEncodePlusAndAuthenticateWithTheSourceKey() async throws {
    let received = ReceivedRequest()
    let server = try LoopbackServer(body: #"{"app_route":"/product/42"}"#) { received.store($0) }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    _ = try await client.resolveLink(code: "abc+123")
    XCTAssertEqual(received.load()?.path, "/v1/links/resolve?code=abc%2B123")
    XCTAssertEqual(received.load()?.authorization, "Bearer fixture")
  }

  func testExplicitPasteHandoffUsesAuthenticatedDeferredResolver() async throws {
    let received = ReceivedRequest()
    let server = try LoopbackServer(body: #"{"ok":true,"app_route":"/product/42"}"#) { received.store($0) }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    _ = try await client.resolveDeferredLink(token: "archway_dl:opaque_token")
    let request = try XCTUnwrap(received.load())
    XCTAssertEqual(request.path, "/v1/links/deferred/resolve")
    XCTAssertEqual(request.authorization, "Bearer fixture")
    XCTAssertEqual(request.json as? [String: String], [
      "mechanism": "ios_paste_control", "deferred_token": "archway_dl:opaque_token", "consent_scope": "unknown",
    ])
  }
}

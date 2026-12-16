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

  func testISO4217MoneyHelpersAvoidFloatingPointDrift() {
    XCTAssertEqual(currencyExponent("usd"), 2)
    XCTAssertEqual(currencyExponent("JPY"), 0)
    XCTAssertEqual(currencyExponent("kwd"), 3)

    XCTAssertEqual(toMinor("12.34", currency: "USD"), 1234)
    XCTAssertEqual(toMinor("12.345", currency: "USD"), 1235)
    XCTAssertEqual(toMinor("-12.345", currency: "USD"), -1235)
    XCTAssertEqual(toMinor("-0.00", currency: "USD"), 0)
    XCTAssertEqual(toMinor("000000000000000012.34", currency: "USD"), 1234)
    XCTAssertEqual(toMinor("1000", currency: "JPY"), 1000)
    XCTAssertEqual(toMinor("1.2345", currency: "KWD"), 1235)
    XCTAssertEqual(toMinor("9007199254740991", currency: "JPY"), maxSafeMinorUnits)
    XCTAssertNil(toMinor("9007199254740992", currency: "JPY"))
    XCTAssertNil(toMinor(String(repeating: "9", count: 500), currency: "USD"))
    XCTAssertNil(toMinor("invalid", currency: "USD"))

    XCTAssertEqual(toMajor(1234, currency: "USD"), "12.34")
    XCTAssertEqual(toMajor(-505, currency: "USD"), "-5.05")
    XCTAssertEqual(toMajor(1000, currency: "JPY"), "1000")
    XCTAssertEqual(toMajor(1235, currency: "KWD"), "1.235")
  }

  func testTrackOrderConsentRestrictionPurgeAliasAndUniversalLinks() async throws {
    let received = ReceivedRequest()
    let server = try LoopbackServer { received.store($0) }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }

    let client = try ConnectionsClient(
      host: server.url, writeKey: "fixture", queueURL: url,
      environment: .preview, build: "sha-ios123")
    _ = try await client.setConsent(ConsentBlock(
      scope: .marketing, policyRevision: "2026-12", analyticsStorage: .granted,
      adStorage: .granted, adUserData: .granted, gpc: false, region: "US"))
    try await client.track("must_be_purged_on_downgrade")
    _ = try await client.setConsent(ConsentBlock(scope: .analytics, analyticsStorage: .granted))

    let restarted = try ConnectionsClient(
      host: server.url, writeKey: "fixture", queueURL: url,
      environment: .preview, build: "sha-ios123")
    let persistedConsent = await restarted.getConsent()
    XCTAssertEqual(persistedConsent.scope, .analytics)

    let orderId = try await restarted.trackOrder(OrderEvent(
      orderId: "ord_ios_1001", currency: "usd", total: "49.95",
      items: [OrderItem(itemId: "sku_1", quantity: 2, priceMinor: 2498)],
      coupon: "VIP10", shippingMinor: 500, taxMinor: 400))
    XCTAssertEqual(orderId, "purchase_ord_ios_1001")
    _ = try await restarted.alias(previousId: "anon_ios_prev")
    _ = try await restarted.unregisterPushToken("ios-push-token")
    try await restarted.flush()

    let events = try XCTUnwrap(received.load()).events
    XCTAssertEqual(events.count, 4)
    XCTAssertEqual(events[0]["event_name"] as? String, "consent_updated")
    XCTAssertEqual(events[1]["event_id"] as? String, "purchase_ord_ios_1001")
    XCTAssertEqual(events[1]["build"] as? String, "sha-ios123")
    XCTAssertEqual(events[1]["environment"] as? String, "preview")
    let lib = (events[1]["context"] as? [String: Any])?["library"] as? [String: String]
    XCTAssertEqual(lib?["name"], ConnectionsClient.libraryName)
    XCTAssertEqual((events[1]["properties"] as? [String: Any])?["value_minor"] as? Int, 4995)
    XCTAssertEqual(events[2]["type"] as? String, "alias")
    XCTAssertEqual((events[2]["properties"] as? [String: Any])?["previous_id"] as? String, "anon_ios_prev")
    XCTAssertEqual(events[3]["event_name"] as? String, "device_token_unregistered")

    do {
      _ = try await restarted.trackOrder(OrderEvent(orderId: "bad", currency: "USD", total: "-1.00"))
      XCTFail("expected negative total rejection")
    } catch ConnectionsError.invalidEvent {}
    do {
      _ = try await restarted.trackOrder(OrderEvent(
        orderId: "ord_bad_item", currency: "USD", valueMinor: 100,
        items: [OrderItem(itemId: "   ", quantity: 1)]))
      XCTFail("expected blank itemId rejection")
    } catch ConnectionsError.invalidEvent {}
    do {
      _ = try await restarted.trackOrder(OrderEvent(
        orderId: "ord_bad_qty", currency: "USD", valueMinor: 100,
        items: [OrderItem(itemId: "sku_1", quantity: 0)]))
      XCTFail("expected zero quantity rejection")
    } catch ConnectionsError.invalidEvent {}
    do {
      _ = try await restarted.trackOrder(OrderEvent(
        orderId: "ord_bad_price", currency: "USD", valueMinor: 100,
        items: [OrderItem(itemId: "sku_1", priceMinor: -5)]))
      XCTFail("expected negative priceMinor rejection")
    } catch ConnectionsError.invalidEvent {}
  }

  func testTypedUniversalAndDeferredLinkAttribution() async throws {
    let receivedLink = ReceivedRequest()
    let linkReply = #"{"link_id":"lnk_ios_1","code":"vip_ios","target_url":"https://shop.example/vip","app_route":"/offers/vip","campaign_id":"cmp_ios","utm_params":{"utm_source":"push"}}"#
    let linkServer = try LoopbackServer(body: linkReply) { receivedLink.store($0) }
    defer { linkServer.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }

    let client = try ConnectionsClient(
      host: linkServer.url, writeKey: "fixture", queueURL: url, linksHost: "https://go.example")
    let opened = try await client.openUniversalLink("https://go.example/l/vip_ios")
    XCTAssertEqual(opened.linkId, "lnk_ios_1")
    XCTAssertEqual(opened.route, "/offers/vip")
    XCTAssertEqual(opened.campaignId, "cmp_ios")
    let queuedCount = await client.queuedEventCount
    XCTAssertEqual(queuedCount, 1)

    for badURL in [
      "https://evil.example/l/vip_ios",
      "https://go.example/l%2Fvip_ios",
      "https://go.example/l/vip_ios/",
      "//go.example/l/vip_ios",
    ] {
      do {
        _ = try await client.resolveUniversalLink(badURL)
        XCTFail("bad universal link accepted: \(badURL)")
      } catch ConnectionsError.invalidLink {}
    }

    do {
      _ = try await client.resolveDeferredLink(token: "opaque_token_123", mechanism: .cdpIdentityStitch)
      XCTFail("legacy resolveDeferredLink accepted cdpIdentityStitch")
    } catch ConnectionsError.invalidLink {}

    let receivedDeferred = ReceivedRequest()
    let deferredServer = try LoopbackServer(body: linkReply) { receivedDeferred.store($0) }
    defer { deferredServer.stop() }
    let deferredURL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: deferredURL) }
    let deferredClient = try ConnectionsClient(
      host: deferredServer.url, writeKey: "fixture", queueURL: deferredURL)
    let stitched = try await deferredClient.resolveDeferredLinkTyped(
      mechanism: .cdpIdentityStitch, customerToken: "signed_customer_token_ios_1")
    XCTAssertEqual(stitched.route, "/offers/vip")
    let req = try XCTUnwrap(receivedDeferred.load())
    XCTAssertEqual(req.path, "/v1/links/deferred/resolve")
    let body = try XCTUnwrap(req.json as? [String: String])
    XCTAssertEqual(body["mechanism"], "cdp_identity_stitch")
    XCTAssertEqual(body["customer_token"], "signed_customer_token_ios_1")
    XCTAssertNotNil(body["instance_id"])
  }

  func testRealConnectionsLoopbackWhenConfigured() async throws {
    guard let host = ProcessInfo.processInfo.environment["CONNECTIONS_SDK_TEST_HOST"],
      let key = ProcessInfo.processInfo.environment["CONNECTIONS_SDK_TEST_WRITE_KEY"]
    else { throw XCTSkip("requires live Connections loopback harness") }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: url) }
    let client = try ConnectionsClient(host: host, writeKey: key, queueURL: url, build: "sha-live-ios")
    _ = try await client.setConsent(ConsentBlock(
      scope: .marketing, analyticsStorage: .granted, adStorage: .granted, adUserData: .granted))
    let e1 = try await client.trackOrder(OrderEvent(orderId: "ord_ios_live_1", currency: "usd", total: "29.95"))
    let e2 = try await client.trackOrder(OrderEvent(orderId: "ord_ios_live_1", currency: "usd", total: "29.95"))
    XCTAssertEqual(e1, "purchase_ord_ios_live_1")
    XCTAssertEqual(e1, e2)
    _ = try await client.alias(previousId: "anon_ios_live_prev")
    try await client.screen("Cart")
    if let linkCode = ProcessInfo.processInfo.environment["CONNECTIONS_SDK_TEST_LINK_CODE"] {
      let opened = try await client.openUniversalLink("\(host)/l/\(linkCode)")
      XCTAssertFalse(opened.linkId.isEmpty)
    }
    try await client.flush()
    let remaining = await client.queuedEventCount
    XCTAssertEqual(remaining, 0)
  }
}

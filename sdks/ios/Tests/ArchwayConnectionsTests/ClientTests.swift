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
  func testPartialOrMalformedAcknowledgmentPreservesQueue() async throws {
    let queue = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: queue) }
    for response in [
      #"{"results":[{"status":"accepted"},{"status":"rejected"}]}"#, "{}", "non-json",
    ] {
      let server = try LoopbackServer(body: response) { _ in }
      defer { server.stop() }
      let url = queue.appendingPathComponent(UUID().uuidString)
      let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
      try await client.identify(userId: "person", traits: ["email": "fixture@example.test"])
      try await client.screen("Home")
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
  func testLinksEncodePlusAndKeepCustomerCredentialsOutOfRequests() async throws {
    let received = ReceivedRequest()
    let server = try LoopbackServer { received.store($0) }
    defer { server.stop() }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let client = try ConnectionsClient(host: server.url, writeKey: "fixture", queueURL: url)
    _ = try await client.resolveLink(code: "abc+123")
    XCTAssertEqual(received.load()?.path, "/v1/links/resolve?code=abc%2B123")
    XCTAssertNil(received.load()?.authorization)
    let deferred = try LoopbackServer { received.store($0) }
    defer { deferred.stop() }
    let app = try ConnectionsClient(host: deferred.url, writeKey: "fixture", queueURL: url)
    _ = try await app.resolveDeferredLink(token: "opaque")
    XCTAssertEqual(received.load()?.path, "/v1/links/resolve-deferred")
    XCTAssertNil(received.load()?.authorization)
  }
}

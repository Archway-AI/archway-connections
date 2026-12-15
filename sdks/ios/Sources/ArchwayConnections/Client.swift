import CryptoKit
import Foundation

public enum ConnectionsError: Error {
  case invalidHost, invalidEvent, invalidResponse
  case httpStatus(Int)
  case queueFull, flushInProgress, corruptQueue
}

public enum ConsentScope: String, Codable, Sendable {
  case unknown, denied, analytics, marketing
}

func sha256(_ value: String) -> String {
  SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
}

private struct Event: Codable, Sendable {
  let protocol_version: String
  let event_id: String
  let type: String
  let event_name: String
  let occurred_at: String
  let source: String
  let identity: [String: String]
  let traits: [String: String]?
  let context: [String: [String: String]]
  let consent: [String: ConsentScope]
  let properties: [String: String]?
}

private struct Snapshot: Codable {
  let owner: String
  let events: [Event]
}

private struct Receipt: Decodable {
  struct Result: Decodable {
    let status: String
    let event_id: String?
  }
  let results: [Result]
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}

/// Use a single actor per app-private queue file. Capture persists before returning.
public actor ConnectionsClient {
  private static let maxBatchBytes = 480 * 1024
  private static let maxFileBytes = 8 * 1024 * 1024
  private let host: URL
  private let writeKey: String
  private let queueURL: URL
  private let owner: String
  private let session: URLSession
  private var queue: [Event]
  private var isFlushing = false

  public init(host: String, writeKey: String, queueURL: URL) throws {
    guard let url = URL(string: host), let name = url.host?.lowercased(), !name.isEmpty,
      let scheme = url.scheme?.lowercased(), url.user == nil, url.password == nil,
      url.query == nil, url.fragment == nil, url.path.isEmpty || url.path == "/",
      scheme == "https" || (scheme == "http" && ["localhost", "127.0.0.1", "::1"].contains(name)),
      queueURL.isFileURL, !writeKey.isEmpty, writeKey.utf8.allSatisfy({ (33...126).contains($0) })
    else { throw ConnectionsError.invalidHost }
    self.host = url
    self.writeKey = writeKey
    self.queueURL = queueURL
    self.owner = sha256(url.absoluteString + "\n" + writeKey)
    if FileManager.default.fileExists(atPath: queueURL.path) {
      let data = try Data(contentsOf: queueURL, options: .mappedIfSafe)
      guard data.count <= Self.maxFileBytes,
        let saved = try? JSONDecoder().decode(Snapshot.self, from: data),
        saved.owner == owner, saved.events.count <= 1000
      else { throw ConnectionsError.corruptQueue }
      queue = saved.events
    } else {
      queue = []
    }
    let config = URLSessionConfiguration.ephemeral
    config.httpShouldSetCookies = false
    config.urlCredentialStorage = nil
    config.timeoutIntervalForResource = 30
    session = URLSession(configuration: config, delegate: NoRedirectDelegate(), delegateQueue: nil)
  }

  deinit { session.invalidateAndCancel() }

  public var queuedEventCount: Int { queue.count }
  public var queuedEventIds: [String] { queue.map(\.event_id) }

  public func track(
    _ name: String, properties: [String: String] = [:], userId: String? = nil,
    consentScope: ConsentScope = .unknown, idempotencyKey: String? = nil
  ) throws {
    try enqueue(
      "track", name, properties: properties, userId: userId, scope: consentScope,
      key: idempotencyKey)
  }

  public func identify(
    userId: String, traits: [String: String] = [:], consentScope: ConsentScope = .unknown,
    idempotencyKey: String? = nil
  ) throws {
    try enqueue(
      "identify", "identify", userId: userId, traits: traits, scope: consentScope,
      key: idempotencyKey)
  }

  public func screen(
    _ name: String, properties: [String: String] = [:], consentScope: ConsentScope = .unknown,
    idempotencyKey: String? = nil
  ) throws {
    var fields = properties
    fields["name"] = name
    try enqueue(
      "screen", "screen_view", properties: fields, scope: consentScope, key: idempotencyKey)
  }

  public func registerPushToken(
    _ token: String, userId: String? = nil, consentScope: ConsentScope = .unknown,
    idempotencyKey: String? = nil
  ) throws {
    guard !token.isEmpty, token.utf8.count <= 512 else { throw ConnectionsError.invalidEvent }
    try enqueue(
      "track", "device_token_registered", userId: userId, scope: consentScope,
      key: idempotencyKey, device: ["push_token": token, "platform": "ios"])
  }

  private func enqueue(
    _ type: String, _ name: String, properties: [String: String]? = nil, userId: String? = nil,
    traits: [String: String]? = nil, scope: ConsentScope, key: String?,
    device: [String: String]? = nil
  ) throws {
    guard queue.count < 1000 else { throw ConnectionsError.queueFull }
    guard key != "", userId != "", (userId?.count ?? 0) <= 128,
      name.range(of: #"^[a-z][a-z0-9_]{0,127}\z"#, options: .regularExpression) != nil
    else { throw ConnectionsError.invalidEvent }
    let event = Event(
      protocol_version: "archway.event.v1", event_id: sha256(key ?? UUID().uuidString),
      type: type, event_name: name, occurred_at: ISO8601DateFormatter().string(from: Date()),
      source: "ios",
      identity: userId.map { ["user_id": $0] } ?? [:], traits: traits,
      context: device.map { ["device": $0] } ?? [:], consent: ["scope": scope],
      properties: properties
    )
    guard try JSONEncoder().encode(["events": [event]]).count <= Self.maxBatchBytes
    else { throw ConnectionsError.invalidEvent }
    try commit(queue + [event])
  }

  /// Retain the entire batch on ambiguous delivery. Retries use the original event IDs.
  public func flush() async throws {
    guard !isFlushing else { throw ConnectionsError.flushInProgress }
    isFlushing = true
    defer { isFlushing = false }
    var remaining = queue.count
    while remaining > 0 {
      var count = min(remaining, 100)
      var body = try JSONEncoder().encode(["events": Array(queue.prefix(count))])
      while body.count > Self.maxBatchBytes && count > 1 {
        count /= 2
        body = try JSONEncoder().encode(["events": Array(queue.prefix(count))])
      }
      guard body.count <= Self.maxBatchBytes else { throw ConnectionsError.invalidEvent }
      var request = URLRequest(url: host.appendingPathComponent("v1/batch"))
      request.httpMethod = "POST"
      request.setValue("Bearer \(writeKey)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = body
      let data = try await perform(request)
      guard let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
        receipt.results.count == count
      else { throw ConnectionsError.invalidResponse }
      for (result, item) in zip(receipt.results, queue.prefix(count)) {
        guard result.status == "accepted" || result.status == "duplicate",
          result.event_id == nil || result.event_id == item.event_id
        else { throw ConnectionsError.invalidResponse }
      }
      // Capture can append while we await HTTP, even with the same idempotency key.
      try commit(Array(queue.dropFirst(count)))
      remaining -= count
    }
  }

  public func fetchInbox(token: String) async throws -> Data {
    guard !token.isEmpty, token.utf8.allSatisfy({ (33...126).contains($0) }) else {
      throw ConnectionsError.invalidEvent
    }
    var request = URLRequest(url: host.appendingPathComponent("v1/inbox"))
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    return try await perform(request)
  }

  public func resolveDeferredLink(token: String) async throws -> Data {
    var request = URLRequest(url: host.appendingPathComponent("v1/links/resolve-deferred"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(["token": token])
    return try await perform(request)
  }

  public func resolveLink(code: String) async throws -> Data {
    var parts = URLComponents(
      url: host.appendingPathComponent("v1/links/resolve"), resolvingAgainstBaseURL: false)
    parts?.queryItems = [URLQueryItem(name: "code", value: code)]
    // A form-style query decoder interprets a literal plus as a space.
    let encoded = parts?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    parts?.percentEncodedQuery = encoded
    guard let url = parts?.url else { throw ConnectionsError.invalidHost }
    return try await perform(URLRequest(url: url))
  }

  private func perform(_ request: URLRequest) async throws -> Data {
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw ConnectionsError.invalidResponse }
    guard (200..<300).contains(http.statusCode) else {
      throw ConnectionsError.httpStatus(http.statusCode)
    }
    return data
  }

  private func commit(_ events: [Event]) throws {
    let data = try JSONEncoder().encode(Snapshot(owner: owner, events: events))
    guard data.count <= Self.maxFileBytes else { throw ConnectionsError.queueFull }
    try FileManager.default.createDirectory(
      at: queueURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    try data.write(
      to: queueURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    queue = events
  }
}

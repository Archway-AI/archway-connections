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

public enum DeferredLinkMechanism: String, Sendable {
  case pasteControl = "ios_paste_control"
  case appClip = "app_clip"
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
  let traits: [String: JSONValue]?
  let context: [String: [String: String]]
  let consent: [String: ConsentScope]
  let properties: [String: JSONValue]?
}

private struct Identity: Codable, Sendable {
  let instanceId: String
  let userId: String?

  init(instanceId: String = UUID().uuidString.lowercased(), userId: String? = nil) {
    self.instanceId = instanceId
    self.userId = userId
  }
}

private struct Snapshot: Codable {
  let owner: String
  let events: [Event]
  let identity: Identity?
}

private struct Receipt: Decodable {
  enum Status: String, Decodable {
    case accepted, duplicate, rejected
    case droppedGuardrail = "dropped_guardrail"
    case droppedContract = "dropped_contract"
    case quarantinedContract = "quarantined_contract"
  }

  struct Result: Decodable {
    let status: Status
    let eventID: String?

    private enum CodingKeys: String, CodingKey {
      case status
      case eventID = "event_id"
    }

    init(from decoder: Decoder) throws {
      let fields = try decoder.container(keyedBy: CodingKeys.self)
      status = try fields.decode(Status.self, forKey: .status)
      eventID = fields.contains(.eventID) ? try fields.decode(String.self, forKey: .eventID) : nil
    }
  }

  let results: [Result]

  func acknowledges(_ batch: ArraySlice<Event>, status: Int) -> Bool {
    guard results.count == batch.count else { return false }
    if status == 400 {
      // The collector selects 400 when every event left after ingress guardrails is rejected.
      guard results.contains(where: { $0.status == .rejected }),
        results.allSatisfy({ $0.status == .rejected || $0.status == .droppedGuardrail })
      else { return false }
    }

    let receiptIDs = results.compactMap(\.eventID)
    if receiptIDs.isEmpty {
      return results.allSatisfy { $0.status == .accepted || $0.status == .duplicate }
    }
    guard receiptIDs.count == batch.count else { return false }
    var idCounts: [String: Int] = [:]
    for item in batch {
      idCounts[item.event_id, default: 0] += 1
    }
    for id in receiptIDs {
      guard let occurrences = idCounts[id], occurrences > 0 else { return false }
      idCounts[id] = occurrences - 1
    }
    return true
  }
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
  private var identity: Identity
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
      identity = saved.identity ?? Identity()
    } else {
      queue = []
      identity = Identity()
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
    _ name: String, properties: [String: JSONValue] = [:], userId: String? = nil,
    consentScope: ConsentScope = .unknown, idempotencyKey: String? = nil
  ) throws {
    try enqueue(
      "track", name, properties: properties, userId: userId, scope: consentScope,
      key: idempotencyKey)
  }

  public func track(
    _ name: String, properties: [String: some StringProtocol], userId: String? = nil,
    consentScope: ConsentScope = .unknown, idempotencyKey: String? = nil
  ) throws {
    try track(
      name, properties: properties.mapValues { .string(String($0)) }, userId: userId,
      consentScope: consentScope, idempotencyKey: idempotencyKey)
  }

  public func identify(
    userId: String, traits: [String: JSONValue] = [:], consentScope: ConsentScope = .unknown,
    idempotencyKey: String? = nil
  ) throws {
    try enqueue(
      "identify", "identify", userId: userId, traits: traits, scope: consentScope,
      key: idempotencyKey, updateIdentity: true)
  }

  public func identify(
    userId: String, traits: [String: some StringProtocol], consentScope: ConsentScope = .unknown,
    idempotencyKey: String? = nil
  ) throws {
    try identify(
      userId: userId, traits: traits.mapValues { .string(String($0)) },
      consentScope: consentScope, idempotencyKey: idempotencyKey)
  }

  public func screen(
    _ name: String, properties: [String: JSONValue] = [:], consentScope: ConsentScope = .unknown,
    idempotencyKey: String? = nil
  ) throws {
    var fields = properties
    fields["name"] = .string(name)
    try enqueue(
      "screen", "screen_view", properties: fields, scope: consentScope, key: idempotencyKey)
  }

  public func screen(
    _ name: String, properties: [String: some StringProtocol], consentScope: ConsentScope = .unknown,
    idempotencyKey: String? = nil
  ) throws {
    try screen(
      name, properties: properties.mapValues { .string(String($0)) },
      consentScope: consentScope, idempotencyKey: idempotencyKey)
  }

  public func group(
    groupId: String, traits: [String: JSONValue] = [:], consentScope: ConsentScope = .unknown,
    idempotencyKey: String? = nil
  ) throws {
    guard !groupId.isEmpty, groupId.count <= 128 else { throw ConnectionsError.invalidEvent }
    try enqueue(
      "group", "group", properties: ["group_id": .string(groupId)], traits: traits,
      scope: consentScope, key: idempotencyKey)
  }

  public func resetIdentity() throws {
    try commit(queue, identity: Identity())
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
    _ type: String, _ name: String, properties: [String: JSONValue]? = nil, userId: String? = nil,
    traits: [String: JSONValue]? = nil, scope: ConsentScope, key: String?,
    device: [String: String]? = nil, updateIdentity: Bool = false
  ) throws {
    guard queue.count < 1000 else { throw ConnectionsError.queueFull }
    guard key != "", userId != "", (userId?.count ?? 0) <= 128,
      name.range(of: #"^[a-z][a-z0-9_]{0,127}\z"#, options: .regularExpression) != nil
    else { throw ConnectionsError.invalidEvent }
    var capturedIdentity = ["instance_id": identity.instanceId]
    capturedIdentity["user_id"] = userId ?? identity.userId
    let event = Event(
      protocol_version: "archway.event.v1", event_id: sha256(key ?? UUID().uuidString),
      type: type, event_name: name, occurred_at: ISO8601DateFormatter().string(from: Date()),
      source: "ios",
      identity: capturedIdentity, traits: traits,
      context: device.map { ["device": $0] } ?? [:], consent: ["scope": scope],
      properties: properties
    )
    guard try JSONEncoder().encode(["events": [event]]).count <= Self.maxBatchBytes
    else { throw ConnectionsError.invalidEvent }
    let nextIdentity = updateIdentity
      ? Identity(instanceId: identity.instanceId, userId: userId)
      : identity
    try commit(queue + [event], identity: nextIdentity)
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
      let (data, status) = try await send(request)
      guard (200..<300).contains(status) || status == 400 else {
        throw ConnectionsError.httpStatus(status)
      }
      guard let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
        receipt.acknowledges(queue.prefix(count), status: status)
      else {
        if status == 400 { throw ConnectionsError.httpStatus(status) }
        throw ConnectionsError.invalidResponse
      }
      // Capture can append while we await HTTP, even with the same idempotency key.
      try commit(Array(queue.dropFirst(count)), identity: identity)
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

  public func resolveDeferredLink(
    token: String, mechanism: DeferredLinkMechanism = .pasteControl,
    consentScope: ConsentScope = .unknown
  ) async throws -> Data {
    var request = URLRequest(url: host.appendingPathComponent("v1/links/deferred/resolve"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode([
      "mechanism": mechanism.rawValue, "deferred_token": token, "consent_scope": consentScope.rawValue,
    ])
    return try await performLinkRequest(request)
  }

  public func resolveLink(code: String) async throws -> Data {
    var parts = URLComponents(
      url: host.appendingPathComponent("v1/links/resolve"), resolvingAgainstBaseURL: false)
    parts?.queryItems = [URLQueryItem(name: "code", value: code)]
    // A form-style query decoder interprets a literal plus as a space.
    let encoded = parts?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    parts?.percentEncodedQuery = encoded
    guard let url = parts?.url else { throw ConnectionsError.invalidHost }
    return try await performLinkRequest(URLRequest(url: url))
  }

  private func performLinkRequest(_ original: URLRequest) async throws -> Data {
    var request = original
    request.setValue("Bearer \(writeKey)", forHTTPHeaderField: "Authorization")
    return try await perform(request)
  }

  private func perform(_ request: URLRequest) async throws -> Data {
    let (data, status) = try await send(request)
    guard (200..<300).contains(status) else { throw ConnectionsError.httpStatus(status) }
    return data
  }

  private func send(_ request: URLRequest) async throws -> (Data, Int) {
    let (data, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else { throw ConnectionsError.invalidResponse }
    return (data, http.statusCode)
  }

  private func commit(_ events: [Event], identity: Identity) throws {
    let data = try JSONEncoder().encode(Snapshot(owner: owner, events: events, identity: identity))
    guard data.count <= Self.maxFileBytes else { throw ConnectionsError.queueFull }
    try FileManager.default.createDirectory(
      at: queueURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    try data.write(
      to: queueURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    queue = events
    self.identity = identity
  }
}

import CryptoKit
import Foundation

public enum ConnectionsError: Error, Equatable {
  case invalidHost, invalidEvent, invalidLink, invalidResponse, storageError
  case httpStatus(Int)
  case queueFull, flushInProgress, corruptQueue
}

public enum Environment: String, Codable, Equatable, Sendable {
  case test, preview, production
}

public enum ConsentScope: String, Codable, Equatable, Sendable {
  case unknown, denied, analytics, marketing

  fileprivate var rank: Int {
    switch self {
    case .denied: return 0
    case .unknown: return 1
    case .analytics: return 2
    case .marketing: return 3
    }
  }
}

public enum PurposeState: String, Codable, Equatable, Sendable {
  case granted, denied, unknown
}

public struct ConsentBlock: Codable, Equatable, Sendable {
  public var scope: ConsentScope
  public var policyRevision: String?
  public var analyticsStorage: PurposeState?
  public var adStorage: PurposeState?
  public var adUserData: PurposeState?
  public var adPersonalization: PurposeState?
  public var gpc: Bool?
  public var region: String?

  public init(
    scope: ConsentScope = .unknown,
    policyRevision: String? = nil,
    analyticsStorage: PurposeState? = nil,
    adStorage: PurposeState? = nil,
    adUserData: PurposeState? = nil,
    adPersonalization: PurposeState? = nil,
    gpc: Bool? = nil,
    region: String? = nil
  ) {
    self.scope = scope
    self.policyRevision = policyRevision
    self.analyticsStorage = analyticsStorage
    self.adStorage = adStorage
    self.adUserData = adUserData
    self.adPersonalization = adPersonalization
    self.gpc = gpc
    self.region = region
  }

  private enum CodingKeys: String, CodingKey {
    case scope
    case policyRevision = "policy_revision"
    case analyticsStorage = "analytics_storage"
    case adStorage = "ad_storage"
    case adUserData = "ad_user_data"
    case adPersonalization = "ad_personalization"
    case gpc
    case region
  }

  func validate() throws {
    if let rev = policyRevision, rev.utf16.count > 128 {
      throw ConnectionsError.invalidEvent
    }
    if let reg = region, reg.utf16.count > 16 {
      throw ConnectionsError.invalidEvent
    }
  }

  func restricts(from previous: ConsentBlock) -> Bool {
    if scope.rank < previous.scope.rank { return true }
    if gpc == true && previous.gpc != true { return true }
    let pairs: [(PurposeState?, PurposeState?)] = [
      (previous.analyticsStorage, analyticsStorage),
      (previous.adStorage, adStorage),
      (previous.adUserData, adUserData),
      (previous.adPersonalization, adPersonalization),
    ]
    return pairs.contains { before, after in
      after != before && after != .granted && (after != nil || before == .granted)
    }
  }
}

public struct OrderItem: Codable, Equatable, Sendable {
  public var itemId: String
  public var name: String?
  public var quantity: Int?
  public var priceMinor: Int64?
  public var category: String?
  public var brand: String?
  public var variant: String?

  public init(
    itemId: String,
    name: String? = nil,
    quantity: Int? = nil,
    priceMinor: Int64? = nil,
    category: String? = nil,
    brand: String? = nil,
    variant: String? = nil
  ) {
    self.itemId = itemId
    self.name = name
    self.quantity = quantity
    self.priceMinor = priceMinor
    self.category = category
    self.brand = brand
    self.variant = variant
  }

  func validate() throws {
    let trimmed = itemId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, itemId.utf16.count <= 128 else { throw ConnectionsError.invalidEvent }
    if let quantity, !(1...100_000).contains(quantity) { throw ConnectionsError.invalidEvent }
    if let priceMinor, !(0...maxSafeMinorUnits).contains(priceMinor) { throw ConnectionsError.invalidEvent }
  }

  func toJSONValue() -> JSONValue {
    var obj: [String: JSONValue] = ["item_id": .string(itemId)]
    if let name { obj["name"] = .string(name) }
    if let quantity { obj["quantity"] = .int(quantity) }
    if let priceMinor { obj["price_minor"] = .fromInt64(priceMinor) }
    if let category { obj["category"] = .string(category) }
    if let brand { obj["brand"] = .string(brand) }
    if let variant { obj["variant"] = .string(variant) }
    return .object(obj)
  }
}

public struct OrderEvent: Sendable {
  public var orderId: String
  public var currency: String
  public var valueMinor: Int64?
  public var total: String?
  public var items: [OrderItem]
  public var coupon: String?
  public var shippingMinor: Int64?
  public var taxMinor: Int64?
  public var properties: [String: JSONValue]

  public init(
    orderId: String,
    currency: String,
    valueMinor: Int64? = nil,
    total: String? = nil,
    items: [OrderItem] = [],
    coupon: String? = nil,
    shippingMinor: Int64? = nil,
    taxMinor: Int64? = nil,
    properties: [String: JSONValue] = [:]
  ) {
    self.orderId = orderId
    self.currency = currency
    self.valueMinor = valueMinor
    self.total = total
    self.items = items
    self.coupon = coupon
    self.shippingMinor = shippingMinor
    self.taxMinor = taxMinor
    self.properties = properties
  }
}

public enum DeferredLinkMechanism: String, Codable, Sendable {
  case pasteControl = "ios_paste_control"
  case appClip = "app_clip"
  case cdpIdentityStitch = "cdp_identity_stitch"
}

public struct LinkResolution: Codable, Equatable, Sendable {
  public let linkId: String
  public let code: String?
  public let targetUrl: String
  public let appRoute: String?
  public let campaignId: String?
  public let utmParams: [String: String]?
  public let mechanism: String?

  public var route: String { appRoute ?? targetUrl }

  private enum CodingKeys: String, CodingKey {
    case linkId = "link_id"
    case code
    case targetUrl = "target_url"
    case appRoute = "app_route"
    case campaignId = "campaign_id"
    case utmParams = "utm_params"
    case mechanism
  }
}

func sha256(_ value: String) -> String {
  SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined()
}

func isValidEventID(_ id: String) -> Bool {
  let bytes = Array(id.utf8)
  guard (8...128).contains(bytes.count) else { return false }
  let first = bytes[0]
  let firstAlnum =
    (first >= 48 && first <= 57) || (first >= 65 && first <= 90) || (first >= 97 && first <= 122)
  guard firstAlnum else { return false }
  return bytes.allSatisfy { b in
    (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122)
      || b == 95 || b == 46 || b == 58 || b == 45
  }
}

private func validateOrigin(_ raw: String) throws -> URL {
  guard let url = URL(string: raw), let name = url.host?.lowercased(), !name.isEmpty,
    let scheme = url.scheme?.lowercased(), url.user == nil, url.password == nil,
    url.query == nil, url.fragment == nil, url.path.isEmpty || url.path == "/",
    scheme == "https" || (scheme == "http" && ["localhost", "127.0.0.1", "::1"].contains(name))
  else { throw ConnectionsError.invalidHost }
  return url
}

private func normalizedOriginKey(scheme rawScheme: String?, host rawHost: String?, port: Int?) -> String? {
  guard let scheme = rawScheme?.lowercased(), let host = rawHost?.lowercased(), !scheme.isEmpty, !host.isEmpty else {
    return nil
  }
  if let port {
    let isDefault = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
    return isDefault ? "\(scheme)://\(host)" : "\(scheme)://\(host):\(port)"
  }
  return "\(scheme)://\(host)"
}

private func normalizedOriginKey(_ url: URL) -> String {
  normalizedOriginKey(scheme: url.scheme, host: url.host, port: url.port) ?? ""
}

private struct Event: Codable, Sendable {
  let protocol_version: String
  let event_id: String
  let type: String
  let event_name: String
  let occurred_at: String
  let source: String
  let environment: Environment?
  let build: String?
  let identity: [String: String]
  let traits: [String: JSONValue]?
  let context: [String: JSONValue]
  let consent: ConsentBlock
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
  let consent: ConsentBlock?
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
  public static let libraryName = "archway-connections-ios"
  public static let libraryVersion = "0.1.0"
  private static let maxBatchBytes = 480 * 1024
  private static let maxFileBytes = 8 * 1024 * 1024
  private let host: URL
  private let linksHost: URL
  private let writeKey: String
  private let environment: Environment
  private let build: String?
  private let queueURL: URL
  private let owner: String
  private let session: URLSession
  private var queue: [Event]
  private var identity: Identity
  private var consent: ConsentBlock
  private var consentEpoch = 0
  private var restrictionPending = false
  private var isFlushing = false

  public init(
    host: String,
    writeKey: String,
    queueURL: URL,
    environment: Environment = .production,
    build: String? = nil,
    linksHost: String? = nil
  ) throws {
    let url = try validateOrigin(host)
    let resolvedLinksHost = try linksHost.map(validateOrigin) ?? url
    guard queueURL.isFileURL, !writeKey.isEmpty,
      writeKey.utf8.allSatisfy({ (33...126).contains($0) }),
      (build?.utf16.count ?? 0) <= 128
    else { throw ConnectionsError.invalidHost }
    self.host = url
    self.linksHost = resolvedLinksHost
    self.writeKey = writeKey
    self.environment = environment
    self.build = build
    self.queueURL = queueURL
    self.owner = sha256(url.absoluteString + "\n" + writeKey)
    if FileManager.default.fileExists(atPath: queueURL.path) {
      let data = try Data(contentsOf: queueURL, options: .mappedIfSafe)
      guard data.count <= Self.maxFileBytes,
        let saved = try? JSONDecoder().decode(Snapshot.self, from: data),
        saved.owner == owner, saved.events.count <= 1000
      else { throw ConnectionsError.corruptQueue }
      let restoredConsent = saved.consent ?? ConsentBlock(scope: .unknown)
      guard (try? restoredConsent.validate()) != nil else { throw ConnectionsError.corruptQueue }
      queue = saved.events
      identity = saved.identity ?? Identity()
      consent = restoredConsent
    } else {
      queue = []
      identity = Identity()
      consent = ConsentBlock(scope: .unknown)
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

  public func getConsent() -> ConsentBlock { consent }

  @discardableResult
  public func setConsent(_ next: ConsentBlock, idempotencyKey: String? = nil) throws -> String {
    try next.validate()
    guard idempotencyKey != "" else { throw ConnectionsError.invalidEvent }
    let restrictive = restrictionPending || next.restricts(from: consent)
    let baseQueue = restrictive ? [] : queue
    if restrictive {
      restrictionPending = true
    }
    return try enqueue(
      "consent", "consent_updated", consentBlock: next, key: idempotencyKey,
      replaceQueue: baseQueue, updateConsent: next, bumpConsentEpoch: restrictive,
      allowWhileRestrictionPending: true)
  }

  public func track(
    _ name: String, properties: [String: JSONValue] = [:], userId: String? = nil,
    consentScope: ConsentScope? = nil, idempotencyKey: String? = nil
  ) throws {
    _ = try enqueue(
      "track", name, properties: properties, userId: userId,
      consentBlock: consentScope.map { ConsentBlock(scope: $0) } ?? consent,
      key: idempotencyKey)
  }

  public func track(
    _ name: String, properties: [String: some StringProtocol], userId: String? = nil,
    consentScope: ConsentScope? = nil, idempotencyKey: String? = nil
  ) throws {
    try track(
      name, properties: properties.mapValues { .string(String($0)) }, userId: userId,
      consentScope: consentScope, idempotencyKey: idempotencyKey)
  }

  @discardableResult
  public func trackOrder(
    _ order: OrderEvent,
    userId: String? = nil,
    consent: ConsentBlock? = nil,
    eventId: String? = nil,
    idempotencyKey: String? = nil
  ) throws -> String {
    let orderId = order.orderId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !orderId.isEmpty, orderId.utf16.count <= 128 else { throw ConnectionsError.invalidEvent }
    let currency = order.currency.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
    guard currency.utf8.count == 3, currency.utf8.allSatisfy({ (65...90).contains($0) }) else {
      throw ConnectionsError.invalidEvent
    }
    let valueMinor: Int64
    if let minor = order.valueMinor {
      guard minor >= 0 && minor <= maxSafeMinorUnits else { throw ConnectionsError.invalidEvent }
      valueMinor = minor
    } else if let total = order.total {
      guard let parsed = toMinor(total, currency: currency), parsed >= 0 else {
        throw ConnectionsError.invalidEvent
      }
      valueMinor = parsed
    } else {
      throw ConnectionsError.invalidEvent
    }

    var props = order.properties
    props["order_id"] = .string(orderId)
    props["currency"] = .string(currency)
    props["value_minor"] = .fromInt64(valueMinor)
    if !order.items.isEmpty {
      guard order.items.count <= 200 else { throw ConnectionsError.invalidEvent }
      for item in order.items { try item.validate() }
      props["items"] = .array(order.items.map { $0.toJSONValue() })
    }
    if let coupon = order.coupon {
      props["coupon"] = .string(coupon)
    }
    if let shipping = order.shippingMinor {
      guard shipping >= 0 && shipping <= maxSafeMinorUnits else { throw ConnectionsError.invalidEvent }
      props["shipping_minor"] = .fromInt64(shipping)
    }
    if let tax = order.taxMinor {
      guard tax >= 0 && tax <= maxSafeMinorUnits else { throw ConnectionsError.invalidEvent }
      props["tax_minor"] = .fromInt64(tax)
    }

    let resolvedExplicitId: String?
    if let explicit = eventId {
      guard isValidEventID(explicit) else { throw ConnectionsError.invalidEvent }
      resolvedExplicitId = explicit
    } else if idempotencyKey == nil {
      let derived = "purchase_\(orderId)"
      guard isValidEventID(derived) else { throw ConnectionsError.invalidEvent }
      resolvedExplicitId = derived
    } else {
      resolvedExplicitId = nil
    }

    let effectiveConsent = consent ?? self.consent
    try effectiveConsent.validate()
    return try enqueue(
      "track", "purchase", properties: props, userId: userId,
      consentBlock: effectiveConsent, explicitEventId: resolvedExplicitId, key: idempotencyKey)
  }

  public func identify(
    userId: String, traits: [String: JSONValue] = [:], consentScope: ConsentScope? = nil,
    idempotencyKey: String? = nil
  ) throws {
    _ = try enqueue(
      "identify", "identify", userId: userId, traits: traits,
      consentBlock: consentScope.map { ConsentBlock(scope: $0) } ?? consent,
      key: idempotencyKey, updateIdentity: true)
  }

  public func identify(
    userId: String, traits: [String: some StringProtocol], consentScope: ConsentScope? = nil,
    idempotencyKey: String? = nil
  ) throws {
    try identify(
      userId: userId, traits: traits.mapValues { .string(String($0)) },
      consentScope: consentScope, idempotencyKey: idempotencyKey)
  }

  public func screen(
    _ name: String, properties: [String: JSONValue] = [:], consentScope: ConsentScope? = nil,
    idempotencyKey: String? = nil
  ) throws {
    guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, name.utf16.count <= 256 else {
      throw ConnectionsError.invalidEvent
    }
    var fields = properties
    fields["name"] = .string(name)
    _ = try enqueue(
      "screen", "screen_view", properties: fields,
      consentBlock: consentScope.map { ConsentBlock(scope: $0) } ?? consent,
      key: idempotencyKey)
  }

  public func screen(
    _ name: String, properties: [String: some StringProtocol], consentScope: ConsentScope? = nil,
    idempotencyKey: String? = nil
  ) throws {
    try screen(
      name, properties: properties.mapValues { .string(String($0)) },
      consentScope: consentScope, idempotencyKey: idempotencyKey)
  }

  public func group(
    groupId: String, traits: [String: JSONValue] = [:], consentScope: ConsentScope? = nil,
    idempotencyKey: String? = nil
  ) throws {
    guard !groupId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, groupId.utf16.count <= 128 else {
      throw ConnectionsError.invalidEvent
    }
    _ = try enqueue(
      "group", "group", properties: ["group_id": .string(groupId)], traits: traits,
      consentBlock: consentScope.map { ConsentBlock(scope: $0) } ?? consent,
      key: idempotencyKey)
  }

  @discardableResult
  public func alias(
    previousId: String, userId: String? = nil, consentScope: ConsentScope? = nil,
    idempotencyKey: String? = nil
  ) throws -> String {
    let trimmed = previousId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed.utf16.count <= 128 else { throw ConnectionsError.invalidEvent }
    return try enqueue(
      "alias", "alias", properties: ["previous_id": .string(trimmed)], userId: userId,
      consentBlock: consentScope.map { ConsentBlock(scope: $0) } ?? consent,
      key: idempotencyKey)
  }

  public func resetIdentity() throws {
    guard !restrictionPending else { throw ConnectionsError.storageError }
    try commit(queue, identity: Identity(), consent: consent)
  }

  public func registerPushToken(
    _ token: String, userId: String? = nil, consentScope: ConsentScope? = nil,
    idempotencyKey: String? = nil
  ) throws {
    guard !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, token.utf8.count <= 512 else {
      throw ConnectionsError.invalidEvent
    }
    _ = try enqueue(
      "track", "device_token_registered", userId: userId,
      consentBlock: consentScope.map { ConsentBlock(scope: $0) } ?? consent,
      key: idempotencyKey, device: ["push_token": token, "platform": "ios"])
  }

  @discardableResult
  public func unregisterPushToken(
    _ token: String, userId: String? = nil, consentScope: ConsentScope? = nil,
    idempotencyKey: String? = nil
  ) throws -> String {
    guard !token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, token.utf8.count <= 512 else {
      throw ConnectionsError.invalidEvent
    }
    return try enqueue(
      "track", "device_token_unregistered", userId: userId,
      consentBlock: consentScope.map { ConsentBlock(scope: $0) } ?? consent,
      key: idempotencyKey, device: ["push_token": token, "platform": "ios"])
  }

  @discardableResult
  public func trackDeepLinkOpened(
    _ resolution: LinkResolution,
    deferred: Bool = false,
    mechanism: String? = nil,
    idempotencyKey: String? = nil
  ) throws -> String {
    var props: [String: JSONValue] = [
      "link_id": .string(resolution.linkId),
      "target_url": .string(resolution.targetUrl),
      "route": .string(resolution.route),
      "deferred": .bool(deferred),
    ]
    if let appRoute = resolution.appRoute { props["app_route"] = .string(appRoute) }
    if let code = resolution.code { props["link_code"] = .string(code) }
    if let campaignId = resolution.campaignId { props["campaign_id"] = .string(campaignId) }
    if let mech = mechanism ?? resolution.mechanism { props["mechanism"] = .string(mech) }
    if let utm = resolution.utmParams, !utm.isEmpty {
      props["utm_params"] = .object(utm.mapValues { .string($0) })
    }
    return try enqueue(
      "track", "deep_link_opened", properties: props, consentBlock: consent, key: idempotencyKey)
  }

  private func enqueue(
    _ type: String, _ name: String, properties: [String: JSONValue]? = nil, userId: String? = nil,
    traits: [String: JSONValue]? = nil, consentBlock: ConsentBlock,
    explicitEventId: String? = nil, key: String?,
    device: [String: String]? = nil, updateIdentity: Bool = false,
    replaceQueue: [Event]? = nil, updateConsent: ConsentBlock? = nil,
    bumpConsentEpoch: Bool = false, allowWhileRestrictionPending: Bool = false
  ) throws -> String {
    guard !restrictionPending || allowWhileRestrictionPending else {
      throw ConnectionsError.storageError
    }
    let baseQueue = replaceQueue ?? queue
    guard baseQueue.count < 1000 else { throw ConnectionsError.queueFull }
    guard key != "",
      userId == nil || (!userId!.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && userId!.utf16.count <= 128),
      name.range(of: #"^[a-z][a-z0-9_]{0,127}\z"#, options: .regularExpression) != nil
    else { throw ConnectionsError.invalidEvent }
    try consentBlock.validate()
    let eventId: String
    if let explicit = explicitEventId {
      guard isValidEventID(explicit) else { throw ConnectionsError.invalidEvent }
      eventId = explicit
    } else {
      eventId = sha256(key ?? UUID().uuidString)
    }
    var capturedIdentity = ["instance_id": identity.instanceId]
    capturedIdentity["user_id"] = userId ?? identity.userId
    var context: [String: JSONValue] = [
      "library": .object([
        "name": .string(Self.libraryName),
        "version": .string(Self.libraryVersion),
      ])
    ]
    if let device {
      context["device"] = .object(device.mapValues { .string($0) })
    }
    let event = Event(
      protocol_version: "archway.event.v1", event_id: eventId,
      type: type, event_name: name, occurred_at: ISO8601DateFormatter().string(from: Date()),
      source: "ios", environment: environment, build: build,
      identity: capturedIdentity, traits: traits,
      context: context, consent: consentBlock,
      properties: properties
    )
    guard try JSONEncoder().encode(["events": [event]]).count <= Self.maxBatchBytes
    else { throw ConnectionsError.invalidEvent }
    let nextIdentity = updateIdentity
      ? Identity(instanceId: identity.instanceId, userId: userId)
      : identity
    let nextConsent = updateConsent ?? consent
    try commit(
      baseQueue + [event], identity: nextIdentity, consent: nextConsent,
      bumpConsentEpoch: bumpConsentEpoch)
    return eventId
  }

  /// Retain the entire batch on ambiguous delivery. Retries use the original event IDs.
  public func flush() async throws {
    guard !restrictionPending else { throw ConnectionsError.storageError }
    guard !isFlushing else { throw ConnectionsError.flushInProgress }
    isFlushing = true
    defer { isFlushing = false }
    let startEpoch = consentEpoch
    var remaining = queue.count
    while remaining > 0 {
      if restrictionPending || consentEpoch != startEpoch || queue.isEmpty {
        return
      }
      var count = min(remaining, queue.count, 100)
      let batchSlice = Array(queue.prefix(count))
      var body = try JSONEncoder().encode(["events": batchSlice])
      while body.count > Self.maxBatchBytes && count > 1 {
        count /= 2
        body = try JSONEncoder().encode(["events": Array(queue.prefix(count))])
      }
      guard body.count <= Self.maxBatchBytes else { throw ConnectionsError.invalidEvent }
      let submitted = queue.prefix(count)
      var request = URLRequest(url: host.appendingPathComponent("v1/batch"))
      request.httpMethod = "POST"
      request.setValue("Bearer \(writeKey)", forHTTPHeaderField: "Authorization")
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.setValue("\(Self.libraryName)/\(Self.libraryVersion)", forHTTPHeaderField: "User-Agent")
      request.httpBody = body
      let (data, status) = try await send(request)
      if restrictionPending || consentEpoch != startEpoch {
        return
      }
      guard (200..<300).contains(status) || status == 400 else {
        throw ConnectionsError.httpStatus(status)
      }
      guard let receipt = try? JSONDecoder().decode(Receipt.self, from: data),
        receipt.acknowledges(submitted, status: status)
      else {
        if status == 400 { throw ConnectionsError.httpStatus(status) }
        throw ConnectionsError.invalidResponse
      }
      try commit(Array(queue.dropFirst(count)), identity: identity, consent: consent)
      remaining -= count
    }
  }

  public func fetchInbox(token: String) async throws -> Data {
    guard !token.isEmpty, token.utf8.allSatisfy({ (33...126).contains($0) }) else {
      throw ConnectionsError.invalidEvent
    }
    var request = URLRequest(url: host.appendingPathComponent("v1/inbox"))
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("\(Self.libraryName)/\(Self.libraryVersion)", forHTTPHeaderField: "User-Agent")
    return try await perform(request)
  }

  public func resolveDeferredLink(
    token: String, mechanism: DeferredLinkMechanism = .pasteControl,
    consentScope: ConsentScope = .unknown
  ) async throws -> Data {
    guard !restrictionPending else { throw ConnectionsError.storageError }
    guard mechanism != .cdpIdentityStitch else { throw ConnectionsError.invalidLink }
    var request = URLRequest(url: host.appendingPathComponent("v1/links/deferred/resolve"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode([
      "mechanism": mechanism.rawValue, "deferred_token": token, "consent_scope": consentScope.rawValue,
    ])
    return try await performLinkRequest(request)
  }

  public func resolveDeferredLinkTyped(
    token: String? = nil,
    mechanism: DeferredLinkMechanism = .pasteControl,
    customerToken: String? = nil,
    consentScope: ConsentScope? = nil
  ) async throws -> LinkResolution {
    guard !restrictionPending else { throw ConnectionsError.storageError }
    var payload: [String: String] = [
      "mechanism": mechanism.rawValue,
      "consent_scope": (consentScope ?? consent.scope).rawValue,
      "instance_id": identity.instanceId,
    ]
    if let userId = identity.userId {
      payload["user_id"] = userId
    }
    if mechanism == .cdpIdentityStitch {
      guard let ct = customerToken, ct.count >= 16, ct.count <= 2048,
        ct.utf8.allSatisfy({ (33...126).contains($0) })
      else { throw ConnectionsError.invalidLink }
      payload["customer_token"] = ct
    } else {
      guard let tok = token, tok.trimmingCharacters(in: .whitespacesAndNewlines).count >= 8,
        tok.count <= 256
      else { throw ConnectionsError.invalidLink }
      payload["deferred_token"] = tok
    }
    var request = URLRequest(url: host.appendingPathComponent("v1/links/deferred/resolve"))
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONEncoder().encode(payload)
    let data = try await performLinkRequest(request)
    guard let decoded = try? JSONDecoder().decode(LinkResolution.self, from: data) else {
      throw ConnectionsError.invalidResponse
    }
    return decoded
  }

  public func resolveLink(code: String) async throws -> Data {
    var parts = URLComponents(
      url: host.appendingPathComponent("v1/links/resolve"), resolvingAgainstBaseURL: false)
    parts?.queryItems = [URLQueryItem(name: "code", value: code)]
    let encoded = parts?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    parts?.percentEncodedQuery = encoded
    guard let url = parts?.url else { throw ConnectionsError.invalidHost }
    return try await performLinkRequest(URLRequest(url: url))
  }

  public func resolveUniversalLink(_ urlString: String) async throws -> LinkResolution {
    guard let components = URLComponents(string: urlString),
      components.user == nil, components.password == nil,
      let incomingOrigin = normalizedOriginKey(
        scheme: components.scheme, host: components.host, port: components.port),
      incomingOrigin == normalizedOriginKey(linksHost)
    else { throw ConnectionsError.invalidLink }
    let encodedPath = components.percentEncodedPath
    let rawSegment: String
    if encodedPath.hasPrefix("/l/") {
      rawSegment = String(encodedPath.dropFirst(3))
    } else if encodedPath.hasPrefix("/") {
      rawSegment = String(encodedPath.dropFirst(1))
    } else {
      throw ConnectionsError.invalidLink
    }
    guard !rawSegment.isEmpty, !rawSegment.contains("/"),
      let code = rawSegment.removingPercentEncoding,
      code.range(of: #"^[A-Za-z0-9_-]{4,64}\z"#, options: .regularExpression) != nil
    else { throw ConnectionsError.invalidLink }
    let data = try await resolveLink(code: code)
    guard let decoded = try? JSONDecoder().decode(LinkResolution.self, from: data) else {
      throw ConnectionsError.invalidResponse
    }
    return decoded
  }

  public func openUniversalLink(
    _ urlString: String, trackEvent: Bool = true, idempotencyKey: String? = nil
  ) async throws -> LinkResolution {
    let resolution = try await resolveUniversalLink(urlString)
    if trackEvent {
      try trackDeepLinkOpened(resolution, deferred: false, idempotencyKey: idempotencyKey)
    }
    return resolution
  }

  private func performLinkRequest(_ original: URLRequest) async throws -> Data {
    var request = original
    request.setValue("Bearer \(writeKey)", forHTTPHeaderField: "Authorization")
    request.setValue("\(Self.libraryName)/\(Self.libraryVersion)", forHTTPHeaderField: "User-Agent")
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

  private func commit(
    _ events: [Event], identity: Identity, consent: ConsentBlock, bumpConsentEpoch: Bool = false
  ) throws {
    let data = try JSONEncoder().encode(
      Snapshot(owner: owner, events: events, identity: identity, consent: consent))
    guard data.count <= Self.maxFileBytes else { throw ConnectionsError.queueFull }
    try FileManager.default.createDirectory(
      at: queueURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    try data.write(
      to: queueURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    queue = events
    self.identity = identity
    self.consent = consent
    if bumpConsentEpoch {
      consentEpoch += 1
      restrictionPending = false
    }
  }
}

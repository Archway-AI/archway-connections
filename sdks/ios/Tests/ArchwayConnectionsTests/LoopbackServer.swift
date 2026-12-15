import Darwin
import Foundation

final class ReceivedRequest: @unchecked Sendable {
  private let lock = NSLock()
  private var raw: String?
  func store(_ request: String) {
    lock.lock()
    raw = request
    lock.unlock()
  }
  func load() -> ParsedRequest? {
    lock.lock()
    defer { lock.unlock() }
    guard let raw else { return nil }
    let parts = raw.components(separatedBy: "\r\n\r\n")
    let first = parts[0].components(separatedBy: "\r\n")
    let path = first.first?.components(separatedBy: " ").dropFirst().first ?? ""
    let auth = first.dropFirst().first(where: { $0.lowercased().hasPrefix("authorization:") })?
      .split(separator: ":", maxSplits: 1).last.map { $0.trimmingCharacters(in: .whitespaces) }
    let body = parts.count > 1 ? parts[1] : ""
    let json = (try? JSONSerialization.jsonObject(with: Data(body.utf8))) as? [String: Any]
    return ParsedRequest(path: path, authorization: auth, events: requestEvents(body), json: json)
  }
}

struct ParsedRequest {
  let path: String
  let authorization: String?
  let events: [[String: Any]]
  let json: [String: Any]?
  var eventId: String? { events.first?["event_id"] as? String }
}

private func requestEvents(_ body: String) -> [[String: Any]] {
  let payload = (try? JSONSerialization.jsonObject(with: Data(body.utf8))) as? [String: Any]
  return payload?["events"] as? [[String: Any]] ?? []
}

final class LoopbackServer: @unchecked Sendable {
  let url: String
  private let fd: Int32
  private let queue = DispatchQueue(label: "connections.loopback")

  init(
    status: String = "202 Accepted", body: String? = nil,
    location: String? = nil, handler: @escaping @Sendable (String) -> Void
  ) throws {
    let socketFD = socket(AF_INET, SOCK_STREAM, 0)
    fd = socketFD
    guard socketFD >= 0 else { throw NSError(domain: "socket", code: Int(errno)) }
    var reuse: Int32 = 1
    setsockopt(socketFD, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))
    let bound = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        bind(socketFD, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bound == 0, listen(socketFD, 5) == 0 else {
      throw NSError(domain: "bind/listen", code: Int(errno))
    }
    var actual = sockaddr_in()
    var length = socklen_t(MemoryLayout<sockaddr_in>.size)
    withUnsafeMutablePointer(to: &actual) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        _ = getsockname(socketFD, $0, &length)
      }
    }
    url = "http://127.0.0.1:\(UInt16(bigEndian: actual.sin_port))"
    queue.async {
      let client = accept(socketFD, nil, nil)
      guard client >= 0 else { return }
      var bytes = [UInt8]()
      var chunk = [UInt8](repeating: 0, count: 8192)
      var expected = Int.max
      while bytes.count < expected {
        let count = read(client, &chunk, chunk.count)
        if count <= 0 { break }
        bytes.append(contentsOf: chunk.prefix(count))
        if expected == Int.max, let text = String(bytes: bytes, encoding: .utf8),
          let range = text.range(of: "\r\n\r\n")
        {
          let headers = text[..<range.lowerBound]
          let contentLength =
            headers.split(separator: "\r\n").first(where: {
              $0.lowercased().hasPrefix("content-length:")
            })?.split(separator: ":").last.map { Int($0.trimmingCharacters(in: .whitespaces)) ?? 0 }
            ?? 0
          expected = text[..<range.upperBound].utf8.count + contentLength
        }
      }
      let request = String(decoding: bytes, as: UTF8.self)
      handler(request)
      let payload = request.components(separatedBy: "\r\n\r\n").dropFirst().first ?? ""
      let results = requestEvents(payload).compactMap { $0["event_id"] as? String }.map {
        ["event_id": $0, "status": "accepted"]
      }
      let responseBody = body ?? String(
        decoding: (try? JSONEncoder().encode(["results": results])) ?? Data(), as: UTF8.self)
      let redirect = location.map { "Location: \($0)\r\n" } ?? ""
      let response =
        "HTTP/1.1 \(status)\r\n\(redirect)Content-Length: \(responseBody.utf8.count)\r\nConnection: close\r\n\r\n\(responseBody)"
      _ = response.withCString { write(client, $0, response.utf8.count) }
      close(client)
    }
  }

  func stop() {
    shutdown(fd, SHUT_RDWR)
    close(fd)
  }
}

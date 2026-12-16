import Foundation
import Segment

final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

guard let writeKey = readLine(), !writeKey.isEmpty,
      let port = UInt16(CommandLine.arguments[1]) else { exit(1) }
let host = "127.0.0.1:\(port)/v1"
let sessionConfig = URLSessionConfiguration.ephemeral
sessionConfig.connectionProxyDictionary = [:]
Telemetry.shared.enable = false
let config = Configuration(writeKey: writeKey)
    .apiHost(host)
    .cdnHost(host)
    .defaultSettings(Settings(writeKey: writeKey, apiHost: host))
    .setTrackedApplicationLifecycleEvents([])
    .operatingMode(.synchronous)
    .storageMode(.memory(100))
    .flushAt(100)
    .flushInterval(600)
    .httpSession(URLSession(configuration: sessionConfig, delegate: NoRedirects(), delegateQueue: nil))
    .requestFactory { request in
        // Use plaintext only on this fixture's ephemeral loopback listener.
        guard let url = request.url,
              url.absoluteString == "https://\(host)/projects/\(writeKey)/settings" ||
              url.absoluteString == "https://\(host)/b",
              var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { exit(2) }
        parts.scheme = "http"
        var local = request
        local.url = parts.url
        return local
    }

let analytics = Analytics(configuration: config)
analytics.waitUntilStarted()
analytics.identify(userId: "swift-user", traits: ["plan": "trial"])
analytics.screen(title: "Catalog", category: "Shop")
analytics.track(name: "Button Clicked", properties: ["quantity": 2, "saved": true])
analytics.group(groupId: "swift-group", traits: ["tier": "gold"])
analytics.alias(newId: "swift-upgraded")
analytics.reset()
analytics.track(name: "Logged Out")
analytics.flush()

// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "ArchwayConnections",
    platforms: [.iOS(.v15), .macOS(.v13)],
    products: [.library(name: "ArchwayConnections", targets: ["ArchwayConnections"])],
    targets: [
        .target(name: "ArchwayConnections"),
        .testTarget(name: "ArchwayConnectionsTests", dependencies: ["ArchwayConnections"])
    ]
)

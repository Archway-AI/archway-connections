// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "SwiftCollectorProbe",
    platforms: [.macOS(.v12)],
    dependencies: [
        .package(url: "https://github.com/segmentio/analytics-swift.git", exact: "1.10.4")
    ],
    targets: [
        .executableTarget(
            name: "SwiftCollectorProbe",
            dependencies: [.product(name: "Segment", package: "analytics-swift")]
        )
    ]
)

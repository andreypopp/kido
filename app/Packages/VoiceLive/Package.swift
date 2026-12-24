// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "VoiceLive",
    platforms: [.macOS("27.0"), .iOS("26.0")],
    products: [.library(name: "VoiceLive", targets: ["VoiceLive"])],
    targets: [
        .target(name: "VoiceLive"),
        .testTarget(name: "VoiceLiveTests", dependencies: ["VoiceLive"]),
    ]
)

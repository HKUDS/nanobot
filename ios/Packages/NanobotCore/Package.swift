// swift-tools-version: 6.2
import PackageDescription

/// Everything below the UI, platform-neutral so `swift test` runs on macOS.
/// Dependencies point inward: Gateway → Model → Protocol.
let package = Package(
    name: "NanobotCore",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [
        .library(name: "NanobotProtocol", targets: ["NanobotProtocol"]),
        .library(name: "NanobotModel", targets: ["NanobotModel"]),
        .library(name: "NanobotGateway", targets: ["NanobotGateway"]),
    ],
    targets: [
        // Wire format only: the frames the gateway sends and accepts.
        .target(name: "NanobotProtocol"),
        // Domain: sessions, transcript projection, and the ports that adapters implement.
        .target(name: "NanobotModel", dependencies: ["NanobotProtocol"]),
        // Adapters: bootstrap, REST, WebSocket, and Keychain behind the model's ports.
        .target(name: "NanobotGateway", dependencies: ["NanobotModel", "NanobotProtocol"]),
        .testTarget(name: "NanobotProtocolTests", dependencies: ["NanobotProtocol"]),
        .testTarget(name: "NanobotModelTests", dependencies: ["NanobotModel"]),
        .testTarget(name: "NanobotGatewayTests", dependencies: ["NanobotGateway"]),
    ]
)

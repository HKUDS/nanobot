// swift-tools-version: 6.2
import PackageDescription

/// The iOS presentation layers. Design knows nothing about nanobot's domain; Features maps
/// the domain onto it and talks to gateways only through `NanobotModel`'s ports.
let package = Package(
    name: "NanobotUI",
    platforms: [.iOS(.v26)],
    products: [
        .library(name: "NanobotDesign", targets: ["NanobotDesign"]),
        .library(name: "NanobotFeatures", targets: ["NanobotFeatures"]),
    ],
    dependencies: [
        .package(path: "../NanobotCore"),
    ],
    targets: [
        // Palette, typography, Markdown, and reusable components.
        .target(name: "NanobotDesign", resources: [.process("Resources")]),
        // Screens and their stores. They read gateway events as NanobotProtocol decodes them, the
        // frames the WebUI reads too, but never encode, send, or connect: that goes through the port.
        .target(
            name: "NanobotFeatures",
            dependencies: [
                "NanobotDesign",
                .product(name: "NanobotModel", package: "NanobotCore"),
                .product(name: "NanobotProtocol", package: "NanobotCore"),
            ]
        ),
        .testTarget(name: "NanobotFeaturesTests", dependencies: ["NanobotDesign", "NanobotFeatures"]),
    ]
)

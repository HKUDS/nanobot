// swift-tools-version: 5.9

import PackageDescription

let package = Package(
    name: "NanobotDesktop",
    platforms: [.macOS(.v13)],
    products: [
        .executable(name: "NanobotDesktop", targets: ["NanobotMenuBar"]),
    ],
    targets: [
        .executableTarget(
            name: "NanobotMenuBar",
            path: "macos"
        ),
        .testTarget(
            name: "NanobotMenuBarTests",
            dependencies: ["NanobotMenuBar"],
            path: "tests/NanobotMenuBarTests"
        ),
    ]
)

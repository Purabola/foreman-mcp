// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "rollup",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(name: "rollup", path: "Sources/rollup"),
        .testTarget(name: "rollupTests", dependencies: ["rollup"], path: "Tests/rollupTests"),
    ]
)

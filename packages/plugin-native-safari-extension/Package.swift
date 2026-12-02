// swift-tools-version: 5.10
import Foundation
import PackageDescription

let osPackage = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
    .deletingLastPathComponent().deletingLastPathComponent()
    .appendingPathComponent("os").appendingPathComponent("ios").resolvingSymlinksInPath()

let package = Package(
    name: "ElizaosCapacitorSafariExtension",
    platforms: [.iOS(.v17)],
    products: [.library(name: "ElizaosCapacitorSafariExtension", targets: ["SafariExtensionPlugin"])],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", exact: "8.4.0"),
        .package(name: "ElizaOSiOSKit", path: osPackage.path)
    ],
    targets: [
        .target(
            name: "SafariExtensionPlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "ElizaMemoryGraphCore", package: "ElizaOSiOSKit"),
                .product(name: "ElizaSafariExtensionCore", package: "ElizaOSiOSKit")
            ],
            path: "ios/Sources/SafariExtensionPlugin"
        )
    ]
)

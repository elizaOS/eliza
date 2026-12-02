// swift-tools-version: 5.10
import Foundation
import PackageDescription

let osPackage = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
    .deletingLastPathComponent().deletingLastPathComponent()
    .appendingPathComponent("os").appendingPathComponent("ios").resolvingSymlinksInPath()

let package = Package(
    name: "ElizaosCapacitorPhotoGraph",
    platforms: [.iOS(.v17)],
    products: [.library(name: "ElizaosCapacitorPhotoGraph", targets: ["PhotoGraphPlugin"])],
    dependencies: [
        .package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", exact: "8.4.0"),
        .package(name: "ElizaOSiOSKit", path: osPackage.path)
    ],
    targets: [
        .target(
            name: "PhotoGraphPlugin",
            dependencies: [
                .product(name: "Capacitor", package: "capacitor-swift-pm"),
                .product(name: "ElizaMemoryGraphCore", package: "ElizaOSiOSKit"),
                .product(name: "ElizaPhotoGraphCore", package: "ElizaOSiOSKit")
            ],
            path: "ios/Sources/PhotoGraphPlugin"
        )
    ]
)

// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "ElizaOSiOSKit",
    platforms: [
        .iOS(.v17)
    ],
    products: [
        .library(name: "ElizaMemoryGraphCore", targets: ["ElizaMemoryGraphCore"]),
        .library(name: "ElizaPhotoGraphCore", targets: ["ElizaPhotoGraphCore"]),
        .library(name: "ElizaSafariExtensionCore", targets: ["ElizaSafariExtensionCore"]),
        .library(name: "ElizaOSBridges", targets: ["ElizaOSBridges"])
    ],
    targets: [
        .target(
            name: "ElizaMemoryGraphCore",
            dependencies: [],
            path: "Sources/ElizaMemoryGraphCore",
            linkerSettings: [
                .linkedLibrary("sqlite3")
            ]
        ),
        .target(
            name: "ElizaPhotoGraphCore",
            dependencies: ["ElizaMemoryGraphCore"],
            path: "Sources/ElizaPhotoGraphCore"
        ),
        .target(
            name: "ElizaSafariExtensionCore",
            dependencies: ["ElizaMemoryGraphCore"],
            path: "Sources/ElizaSafariExtensionCore"
        ),
        .target(
            name: "ElizaOSBridges",
            dependencies: [
                "ElizaMemoryGraphCore",
                "ElizaPhotoGraphCore",
                "ElizaSafariExtensionCore"
            ],
            path: "Sources/ElizaOSBridges"
        ),
        .testTarget(
            name: "ElizaOSiOSKitTests",
            dependencies: [
                "ElizaMemoryGraphCore",
                "ElizaPhotoGraphCore",
                "ElizaSafariExtensionCore",
                "ElizaOSBridges"
            ],
            path: "Tests/ElizaOSiOSKitTests"
        )
    ]
)

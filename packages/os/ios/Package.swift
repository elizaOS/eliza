// swift-tools-version: 5.10
import Foundation
import PackageDescription

let packageDirectory = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let elizaLlamaXCFrameworkPath = packageDirectory
    .appendingPathComponent("Artifacts/ElizaLlama.xcframework")
    .path
let hasElizaLlamaBinary = FileManager.default.fileExists(atPath: elizaLlamaXCFrameworkPath)
let elizaVoiceXCFrameworkPath = packageDirectory
    .appendingPathComponent("Artifacts/ElizaVoice.xcframework")
    .path
let hasElizaVoiceBinary = FileManager.default.fileExists(atPath: elizaVoiceXCFrameworkPath)
let canLinkElizaVoice = hasElizaVoiceBinary && hasElizaLlamaBinary

var localInferenceDependencies: [Target.Dependency] = []
var localInferenceSwiftSettings: [SwiftSetting] = []
var localInferenceLinkerSettings: [LinkerSetting] = []
var localVoiceDependencies: [Target.Dependency] = ["CElizaVoice", "ElizaOSBridges"]
var localVoiceSwiftSettings: [SwiftSetting] = []
var localVoiceLinkerSettings: [LinkerSetting] = []
var packageTargets: [Target] = [
    .target(
        name: "CElizaVoice",
        dependencies: [],
        path: "Sources/CElizaVoice",
        exclude: ["bridge"],
        publicHeadersPath: "include"
    ),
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
]

if hasElizaLlamaBinary {
    packageTargets.append(
        .binaryTarget(
            name: "ElizaLlama",
            path: "Artifacts/ElizaLlama.xcframework"
        )
    )
    localInferenceDependencies.append("ElizaLlama")
    localInferenceSwiftSettings.append(.define("ELIZA_LLAMA_LINKED"))
    localInferenceLinkerSettings.append(contentsOf: [
        .linkedLibrary("c++"),
        .linkedFramework("Accelerate"),
        .linkedFramework("Foundation"),
        .linkedFramework("Metal"),
        .linkedFramework("MetalKit"),
    ])
}

if canLinkElizaVoice {
    packageTargets.append(
        .binaryTarget(
            name: "ElizaVoice",
            path: "Artifacts/ElizaVoice.xcframework"
        )
    )
    localVoiceDependencies.append(contentsOf: ["ElizaVoice", "ElizaLlama"])
    localVoiceSwiftSettings.append(.define("ELIZA_VOICE_LINKED"))
    localVoiceLinkerSettings.append(contentsOf: [
        .linkedLibrary("c++"),
        .linkedFramework("Accelerate"),
        .linkedFramework("Foundation"),
        .linkedFramework("Metal"),
        .linkedFramework("MetalKit"),
    ])
}

packageTargets.append(contentsOf: [
    .target(
        name: "ElizaLocalInference",
        dependencies: localInferenceDependencies,
        path: "Sources/ElizaLocalInference",
        swiftSettings: localInferenceSwiftSettings,
        linkerSettings: localInferenceLinkerSettings
    ),
    .target(
        name: "ElizaLocalVoice",
        dependencies: localVoiceDependencies,
        path: "Sources/ElizaLocalVoice",
        swiftSettings: localVoiceSwiftSettings,
        linkerSettings: localVoiceLinkerSettings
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
    ),
    .testTarget(
        name: "ElizaLocalInferenceTests",
        dependencies: [
            "ElizaLocalInference"
        ],
        path: "Tests/ElizaLocalInferenceTests",
        swiftSettings: localInferenceSwiftSettings
    ),
    .testTarget(
        name: "ElizaLocalVoiceTests",
        dependencies: [
            "ElizaLocalVoice",
            "ElizaLocalInference",
            "ElizaOSBridges"
        ],
        path: "Tests/ElizaLocalVoiceTests",
        swiftSettings: localVoiceSwiftSettings
    )
])

let package = Package(
    name: "ElizaOSiOSKit",
    platforms: [
        .iOS(.v17),
        .macOS(.v14)
    ],
    products: [
        .library(name: "ElizaMemoryGraphCore", targets: ["ElizaMemoryGraphCore"]),
        .library(name: "ElizaPhotoGraphCore", targets: ["ElizaPhotoGraphCore"]),
        .library(name: "ElizaSafariExtensionCore", targets: ["ElizaSafariExtensionCore"]),
        .library(name: "ElizaOSBridges", targets: ["ElizaOSBridges"]),
        .library(name: "ElizaLocalInference", targets: ["ElizaLocalInference"]),
        .library(name: "ElizaLocalVoice", targets: ["ElizaLocalVoice"])
    ],
    targets: packageTargets
)

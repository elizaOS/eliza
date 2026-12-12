import Foundation

/// Supported on-device GGUF model families for chat formatting and tool-call parsing.
public enum LocalModelFamily: String, Codable, Sendable, CaseIterable {
    case gemma4
    case qwen35
    case embedding
    case modernBert
    case bert
}

/// Primary capability role of a catalog entry.
public enum LocalModelRole: String, Codable, Sendable, CaseIterable {
    case chat
    case embedding
    case piiRouter
    case piiDetector
}

/// Device memory classification matching AOSP `AlphaLocalLlmCatalog`.
public enum LocalRamTier: String, Codable, Sendable, CaseIterable {
    case constrained
    case standard
    case high
}

/// Optional companion GGUF artifact (such as an MTP drafter or multimodal vision projector).
public struct LocalLlmCompanionArtifact: Codable, Sendable, Equatable, Hashable {
    public let role: String
    public let relativePath: String
    public let fileName: String
    public let url: URL
    public let sizeBytes: Int64
    public let sha256: String

    public init(
        role: String,
        relativePath: String,
        fileName: String,
        url: URL,
        sizeBytes: Int64,
        sha256: String
    ) {
        self.role = role
        self.relativePath = relativePath
        self.fileName = fileName
        self.url = url
        self.sizeBytes = sizeBytes
        self.sha256 = sha256
    }
}

/// Curated SHA-256 pinned on-device GGUF catalog entry shared across iOS, macOS, and AOSP.
public struct LocalLlmCatalogEntry: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let displayName: String
    public let family: LocalModelFamily
    public let role: LocalModelRole
    public let license: String
    public let repo: String
    public let fileName: String
    public let url: URL
    public let sizeBytes: Int64
    public let sha256: String
    public let minRamMb: Int
    public let contextLength: Int
    public let recommended: Bool
    public let optionalArtifacts: [LocalLlmCompanionArtifact]
    public let description: String

    public init(
        id: String,
        displayName: String,
        family: LocalModelFamily,
        role: LocalModelRole,
        license: String,
        repo: String,
        fileName: String,
        url: URL,
        sizeBytes: Int64,
        sha256: String,
        minRamMb: Int,
        contextLength: Int,
        recommended: Bool,
        optionalArtifacts: [LocalLlmCompanionArtifact],
        description: String
    ) {
        self.id = id
        self.displayName = displayName
        self.family = family
        self.role = role
        self.license = license
        self.repo = repo
        self.fileName = fileName
        self.url = url
        self.sizeBytes = sizeBytes
        self.sha256 = sha256
        self.minRamMb = minRamMb
        self.contextLength = contextLength
        self.recommended = recommended
        self.optionalArtifacts = optionalArtifacts
        self.description = description
    }

    /// Relative storage path inside the model's bundle directory for cross-platform compatibility.
    public var relativePath: String {
        "text/\(fileName)"
    }

    /// Minimum free storage (MiB) required to stage and verify this model safely.
    public var requiredDiskMb: Int64 {
        let mib: Int64 = 1024 * 1024
        let modelMb = (sizeBytes + mib - 1) / mib
        return max(256, modelMb + LocalLlmCatalog.diskHeadroomMb)
    }
}

/// Device hardware eligibility verdict for one catalog entry.
public struct LocalModelDeviceFit: Codable, Sendable, Equatable {
    public let fits: Bool
    public let fitsRam: Bool
    public let fitsDisk: Bool
    public let ramTier: LocalRamTier
    public let reason: String
    public let recommendedContextTokens: Int

    public init(
        fits: Bool,
        fitsRam: Bool,
        fitsDisk: Bool,
        ramTier: LocalRamTier,
        reason: String,
        recommendedContextTokens: Int
    ) {
        self.fits = fits
        self.fitsRam = fitsRam
        self.fitsDisk = fitsDisk
        self.ramTier = ramTier
        self.reason = reason
        self.recommendedContextTokens = recommendedContextTokens
    }
}

/// Catalog entry paired with its live hardware-fit verdict and local installation status.
public struct LocalCatalogModelInfo: Codable, Sendable, Equatable, Identifiable {
    public var id: String { entry.id }
    public let entry: LocalLlmCatalogEntry
    public let fit: LocalModelDeviceFit
    public let installed: Bool
    public let partialBytes: Int64

    public init(
        entry: LocalLlmCatalogEntry,
        fit: LocalModelDeviceFit,
        installed: Bool,
        partialBytes: Int64
    ) {
        self.entry = entry
        self.fit = fit
        self.installed = installed
        self.partialBytes = partialBytes
    }
}

/// Snapshot of the full catalog annotated with current host RAM, disk headroom, and installed files.
public struct LocalCatalogSnapshot: Codable, Sendable, Equatable {
    public let defaultModelId: String
    public let defaultEmbeddingId: String
    public let deviceRamMb: Int64
    public let freeDiskMb: Int64
    public let ramTier: LocalRamTier
    public let models: [LocalCatalogModelInfo]

    public init(
        defaultModelId: String,
        defaultEmbeddingId: String,
        deviceRamMb: Int64,
        freeDiskMb: Int64,
        ramTier: LocalRamTier,
        models: [LocalCatalogModelInfo]
    ) {
        self.defaultModelId = defaultModelId
        self.defaultEmbeddingId = defaultEmbeddingId
        self.deviceRamMb = deviceRamMb
        self.freeDiskMb = freeDiskMb
        self.ramTier = ramTier
        self.models = models
    }
}

/// Pinned SHA-256 GGUF catalog matching `alpha/apps/agent/src/plugins/local-llm.ts`
/// and AOSP `AlphaLocalLlmCatalog`.
public enum LocalLlmCatalog {
    /// Default recommended on-device chat model identifier.
    public static let defaultModelId = "gemma-4-e2b-it-q4"

    /// Default on-device embedding model identifier.
    public static let defaultEmbeddingId = "bge-small-en-v1.5"

    /// Default on-device multilingual PII detector model identifier.
    public static let defaultPiiDetectorId = "nym-pii-multilingual-small"

    /// Optional on-device PII router model identifier (disabled by default until clean-negative trained).
    public static let defaultPiiRouterId = "bert-tiny-pii-router"

    /// Minimum usable RAM (MiB) separating constrained 6 GB devices from 8 GB standard devices.
    public static let standardRamThresholdMb: Int64 = 7_168

    /// Minimum usable RAM (MiB) for high-memory 12 GB+ devices.
    public static let highRamThresholdMb: Int64 = 11_264

    /// Extra disk headroom (MiB) required beyond raw GGUF bytes for safe staging and runtime files.
    public static let diskHeadroomMb: Int64 = 512

    /// Subdirectory under Application Support storing verified local GGUF models.
    public static let storageFolderName = "ElizaLocalModels"

    /// Curated Apache-2.0 and MIT GGUF models pinned by exact SHA-256 digest.
    public static let entries: [LocalLlmCatalogEntry] = [
        LocalLlmCatalogEntry(
            id: defaultModelId,
            displayName: "Gemma 4 E2B IT (Q4_0)",
            family: .gemma4,
            role: .chat,
            license: "Apache-2.0",
            repo: "ggml-org/gemma-4-E2B-it-GGUF",
            fileName: "gemma-4-E2B-it-Q4_0.gguf",
            url: URL(string: "https://huggingface.co/ggml-org/gemma-4-E2B-it-GGUF/resolve/main/gemma-4-E2B-it-Q4_0.gguf")!,
            sizeBytes: 2_841_481_184,
            sha256: "8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52",
            minRamMb: 6_144,
            contextLength: 131_072,
            recommended: true,
            optionalArtifacts: [
                LocalLlmCompanionArtifact(
                    role: "mtp",
                    relativePath: "mtp/mtp-gemma-4-E2B-it-Q4_0.gguf",
                    fileName: "mtp-gemma-4-E2B-it-Q4_0.gguf",
                    url: URL(string: "https://huggingface.co/ggml-org/gemma-4-E2B-it-GGUF/resolve/main/mtp-gemma-4-E2B-it-Q4_0.gguf")!,
                    sizeBytes: 59_235_872,
                    sha256: "718d3a44057924d5840c65a0aeedf7929366adeeda92a2006955ccabaf645ef4"
                ),
                LocalLlmCompanionArtifact(
                    role: "vision",
                    relativePath: "vision/mmproj-gemma-4-E2B-it-Q8_0.gguf",
                    fileName: "mmproj-gemma-4-E2B-it-Q8_0.gguf",
                    url: URL(string: "https://huggingface.co/ggml-org/gemma-4-E2B-it-GGUF/resolve/main/mmproj-gemma-4-E2B-it-Q8_0.gguf")!,
                    sizeBytes: 557_368_096,
                    sha256: "042cc2561806cd3b5cb5efb25cab76911e3100c43cc09d854904f921924b1429"
                ),
            ],
            description: "Recommended default for 8 GB phones: 2.3B effective parameters with compact KV cache, native tool calling, optional MTP drafter, and vision."
        ),
        LocalLlmCatalogEntry(
            id: "qwen3.5-4b-q4",
            displayName: "Qwen 3.5 4B (Q4_K_M)",
            family: .qwen35,
            role: .chat,
            license: "Apache-2.0",
            repo: "unsloth/Qwen3.5-4B-GGUF",
            fileName: "Qwen3.5-4B-Q4_K_M.gguf",
            url: URL(string: "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf")!,
            sizeBytes: 2_740_937_888,
            sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
            minRamMb: 6_144,
            contextLength: 262_144,
            recommended: false,
            optionalArtifacts: [],
            description: "High-precision structured JSON and multi-step tool-calling alternative in a compact 2.74 GB footprint."
        ),
        LocalLlmCatalogEntry(
            id: "gemma-4-e4b-it-q2xl",
            displayName: "Gemma 4 E4B IT (UD-Q2_K_XL)",
            family: .gemma4,
            role: .chat,
            license: "Apache-2.0",
            repo: "unsloth/gemma-4-E4B-it-GGUF",
            fileName: "gemma-4-E4B-it-UD-Q2_K_XL.gguf",
            url: URL(string: "https://huggingface.co/unsloth/gemma-4-E4B-it-GGUF/resolve/main/gemma-4-E4B-it-UD-Q2_K_XL.gguf")!,
            sizeBytes: 3_757_419_648,
            sha256: "cc92186419be169e992a1df01978828a0d4cf3a5962379ff403c8d55f6faff78",
            minRamMb: 7_168,
            contextLength: 131_072,
            recommended: false,
            optionalArtifacts: [],
            description: "High-capacity opt-in Gemma 4 E4B tier (4.5B effective parameters) for devices with at least 8 GB RAM."
        ),
        LocalLlmCatalogEntry(
            id: defaultEmbeddingId,
            displayName: "BGE Small EN v1.5 (F16)",
            family: .embedding,
            role: .embedding,
            license: "MIT",
            repo: "CompendiumLabs/bge-small-en-v1.5-gguf",
            fileName: "bge-small-en-v1.5-f16.gguf",
            url: URL(string: "https://huggingface.co/CompendiumLabs/bge-small-en-v1.5-gguf/resolve/d32f8c040ea3b516330eeb75b72bcc2d3a780ab7/bge-small-en-v1.5-f16.gguf")!,
            sizeBytes: 67_308_128,
            sha256: "f0b2fef971e8366438bfd2d9aefea1b0115919389448806d290237f638bae999",
            minRamMb: 2_048,
            contextLength: 512,
            recommended: true,
            optionalArtifacts: [],
            description: "Compact 384-dimensional CLS embedding model matching Alpha Cloud vector space for offline memory search."
        ),
        LocalLlmCatalogEntry(
            id: defaultPiiRouterId,
            displayName: "BERT Tiny PII Router (Q8_0)",
            family: .bert,
            role: .piiRouter,
            license: "Apache-2.0",
            repo: "pinialt/bert-tiny-pii-router",
            fileName: "bert-tiny-pii-router-q8_0.gguf",
            url: URL(string: "https://huggingface.co/elizaos/pii-models-gguf/resolve/main/bert-tiny-pii-router-q8_0.gguf")!,
            sizeBytes: 12_933_824,
            sha256: "906d9bc01a8928f158e0ef8779365e759723368aaa867580e6291f1af22fa294",
            minRamMb: 2_048,
            contextLength: 512,
            recommended: false,
            optionalArtifacts: [],
            description: "Optional 4-layer BERT-Mini PII classifier (Q8_0, 12 MiB) for gated routing when configured."
        ),
        LocalLlmCatalogEntry(
            id: defaultPiiDetectorId,
            displayName: "Nym PII Multilingual Small (Q8_0-emb/F16-body)",
            family: .modernBert,
            role: .piiDetector,
            license: "MIT",
            repo: "Wismut/nym-pii-multilingual-small",
            fileName: "nym-pii-multilingual-small-q8_0-emb-f16-body.gguf",
            url: URL(string: "https://huggingface.co/elizaos/pii-models-gguf/resolve/main/nym-pii-multilingual-small-q8_0-emb-f16-body.gguf")!,
            sizeBytes: 154_836_832,
            sha256: "047dca00892e3aff00ccc500095ab6c95d1f42f94da8a40300862bf4abd7ccf9",
            minRamMb: 2_048,
            contextLength: 512,
            recommended: true,
            optionalArtifacts: [],
            description: "Multilingual ModernBERT 40-class BIO token classifier for on-device PII detection before cloud inference."
        ),
    ]

    private static let byIdIndex: [String: LocalLlmCatalogEntry] = Dictionary(
        uniqueKeysWithValues: entries.map { ($0.id, $0) }
    )

    /// Looks up a curated model entry by identifier, returning nil when unknown.
    public static func entry(id: String) -> LocalLlmCatalogEntry? {
        byIdIndex[id.trimmingCharacters(in: .whitespacesAndNewlines)]
    }

    /// Returns the default recommended chat model entry.
    public static var defaultChatModel: LocalLlmCatalogEntry {
        byIdIndex[defaultModelId]!
    }

    /// Returns the default embedding model entry.
    public static var defaultEmbeddingModel: LocalLlmCatalogEntry {
        byIdIndex[defaultEmbeddingId]!
    }

    /// Returns the default on-device PII detector model entry.
    public static var defaultPiiDetectorModel: LocalLlmCatalogEntry {
        byIdIndex[defaultPiiDetectorId]!
    }

    /// Returns the optional on-device PII router model entry.
    public static var defaultPiiRouterModel: LocalLlmCatalogEntry {
        byIdIndex[defaultPiiRouterId]!
    }

    /// Total physical RAM of the current Apple device in MiB.
    public static func physicalMemoryMb() -> Int64 {
        Int64(ProcessInfo.processInfo.physicalMemory / (1024 * 1024))
    }

    /// Available disk capacity in MiB at `directory` (defaults to the local models storage root).
    public static func availableDiskSpaceMb(at directory: URL? = nil) -> Int64 {
        let target = directory ?? defaultModelsDirectory()
        let probe = existingAncestor(of: target)
        if let values = try? probe.resourceValues(forKeys: [
            .volumeAvailableCapacityForImportantUsageKey,
            .volumeAvailableCapacityKey,
        ]) {
            if let important = values.volumeAvailableCapacityForImportantUsage, important > 0 {
                return important / (1024 * 1024)
            }
            if let standard = values.volumeAvailableCapacity, standard > 0 {
                return Int64(standard) / (1024 * 1024)
            }
        }
        return 0
    }

    /// Classifies total device RAM (MiB) into constrained, standard, or high tiers.
    public static func ramTier(totalRamMb: Int64) -> LocalRamTier {
        if totalRamMb < standardRamThresholdMb { return .constrained }
        if totalRamMb < highRamThresholdMb { return .standard }
        return .high
    }

    /// Computes recommended resident LLM context tokens for the device RAM tier.
    public static func recommendedContextTokens(for entry: LocalLlmCatalogEntry, totalRamMb: Int64) -> Int {
        if entry.role == .embedding || entry.role == .piiRouter || entry.role == .piiDetector {
            return entry.contextLength
        }
        let byTier: Int
        if totalRamMb < standardRamThresholdMb {
            byTier = 4_096
        } else if totalRamMb < highRamThresholdMb {
            byTier = 8_192
        } else {
            byTier = 16_384
        }
        return min(entry.contextLength, byTier)
    }

    /// Evaluates whether `entry` fits safely on a device with the given RAM and free disk (MiB).
    public static func deviceFit(
        for entry: LocalLlmCatalogEntry,
        totalRamMb: Int64 = physicalMemoryMb(),
        freeDiskMb: Int64 = availableDiskSpaceMb()
    ) -> LocalModelDeviceFit {
        let fitsRam = totalRamMb >= Int64(entry.minRamMb)
        let requiredDisk = entry.requiredDiskMb
        let fitsDisk = freeDiskMb >= requiredDisk
        let tier = ramTier(totalRamMb: totalRamMb)
        let ctx = recommendedContextTokens(for: entry, totalRamMb: totalRamMb)

        let reason: String
        if !fitsRam && !fitsDisk {
            reason = "Requires at least \(entry.minRamMb) MB RAM and \(requiredDisk) MB free storage"
        } else if !fitsRam {
            reason = "Requires at least \(entry.minRamMb) MB RAM (device reports \(totalRamMb) MB)"
        } else if !fitsDisk {
            reason = "Requires at least \(requiredDisk) MB free storage (device has \(freeDiskMb) MB)"
        } else {
            reason = "Ready for \(tier.rawValue) memory profile (\(ctx) token context)"
        }

        return LocalModelDeviceFit(
            fits: fitsRam && fitsDisk,
            fitsRam: fitsRam,
            fitsDisk: fitsDisk,
            ramTier: tier,
            reason: reason,
            recommendedContextTokens: ctx
        )
    }

    /// Default storage root under Application Support (`ElizaLocalModels/`).
    public static func defaultModelsDirectory() -> URL {
        let fm = FileManager.default
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        return appSupport.appendingPathComponent(storageFolderName, isDirectory: true)
    }

    /// Directory dedicated to a specific catalog model.
    public static func modelDirectory(for entry: LocalLlmCatalogEntry, baseDirectory: URL? = nil) -> URL {
        (baseDirectory ?? defaultModelsDirectory())
            .appendingPathComponent(entry.id, isDirectory: true)
    }

    /// Verified final GGUF file path for a catalog entry.
    public static func modelFileURL(for entry: LocalLlmCatalogEntry, baseDirectory: URL? = nil) -> URL {
        modelDirectory(for: entry, baseDirectory: baseDirectory)
            .appendingPathComponent("text", isDirectory: true)
            .appendingPathComponent(entry.fileName, isDirectory: false)
    }

    /// Staging `.partial` file path used during resumable downloads.
    public static func partialFileURL(for entry: LocalLlmCatalogEntry, baseDirectory: URL? = nil) -> URL {
        modelFileURL(for: entry, baseDirectory: baseDirectory)
            .appendingPathExtension("partial")
    }

    /// Returns true when the verified GGUF file exists on disk with non-zero bytes.
    public static func isInstalled(_ entry: LocalLlmCatalogEntry, baseDirectory: URL? = nil) -> Bool {
        let url = modelFileURL(for: entry, baseDirectory: baseDirectory)
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? NSNumber else {
            return false
        }
        return size.int64Value > 0
    }

    /// Returns currently staged partial byte count for resumable download display.
    public static func partialBytes(for entry: LocalLlmCatalogEntry, baseDirectory: URL? = nil) -> Int64 {
        let url = partialFileURL(for: entry, baseDirectory: baseDirectory)
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? NSNumber else {
            return 0
        }
        return size.int64Value
    }

    /// Builds a complete catalog snapshot annotated with host hardware fit and install state.
    public static func snapshot(
        baseDirectory: URL? = nil,
        totalRamMb: Int64 = physicalMemoryMb(),
        freeDiskMb: Int64? = nil
    ) -> LocalCatalogSnapshot {
        let root = baseDirectory ?? defaultModelsDirectory()
        let diskMb = freeDiskMb ?? availableDiskSpaceMb(at: root)
        let infos = entries.map { entry in
            LocalCatalogModelInfo(
                entry: entry,
                fit: deviceFit(for: entry, totalRamMb: totalRamMb, freeDiskMb: diskMb),
                installed: isInstalled(entry, baseDirectory: root),
                partialBytes: partialBytes(for: entry, baseDirectory: root)
            )
        }
        return LocalCatalogSnapshot(
            defaultModelId: defaultModelId,
            defaultEmbeddingId: defaultEmbeddingId,
            deviceRamMb: totalRamMb,
            freeDiskMb: diskMb,
            ramTier: ramTier(totalRamMb: totalRamMb),
            models: infos
        )
    }

    private static func existingAncestor(of url: URL) -> URL {
        let fm = FileManager.default
        var current = url
        while !fm.fileExists(atPath: current.path) {
            let parent = current.deletingLastPathComponent()
            if parent.path == current.path {
                return URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true)
            }
            current = parent
        }
        return current
    }
}

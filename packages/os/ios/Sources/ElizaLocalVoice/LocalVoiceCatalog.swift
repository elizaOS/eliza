import Foundation

/// Functional role of an on-device neural voice asset.
public enum LocalVoiceAssetRole: String, Codable, Sendable, CaseIterable {
    case ttsModel
    case ttsVoice
    case g2pLexiconSource
    case vadModel
}

/// Supported native local neural TTS architectures compiled into `ElizaVoice.xcframework`.
public enum LocalTtsEngineKind: String, Codable, Sendable, CaseIterable {
    case auto
    case kokoro
    case paradee
}

/// Immutable commit-pinned and SHA-256 verified voice asset descriptor.
public struct LocalVoiceAsset: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let displayName: String
    public let role: LocalVoiceAssetRole
    public let license: String
    public let repo: String
    public let revision: String
    public let relativePath: String
    public let url: URL?
    public let sizeBytes: Int64
    public let sha256: String
    public let description: String

    public init(
        id: String,
        displayName: String,
        role: LocalVoiceAssetRole,
        license: String,
        repo: String,
        revision: String,
        relativePath: String,
        url: URL?,
        sizeBytes: Int64,
        sha256: String,
        description: String
    ) {
        self.id = id
        self.displayName = displayName
        self.role = role
        self.license = license
        self.repo = repo
        self.revision = revision
        self.relativePath = relativePath
        self.url = url
        self.sizeBytes = sizeBytes
        self.sha256 = sha256
        self.description = description
    }
}

/// Selectable neural voice preset for Kokoro-82M or Paradee-8M.
public struct LocalVoicePreset: Codable, Sendable, Equatable, Hashable, Identifiable {
    public let id: String
    public let displayName: String
    public let engine: LocalTtsEngineKind
    public let accent: String
    public let voiceName: String
    public let asset: LocalVoiceAsset?

    public init(
        id: String,
        displayName: String,
        engine: LocalTtsEngineKind,
        accent: String,
        voiceName: String,
        asset: LocalVoiceAsset?
    ) {
        self.id = id
        self.displayName = displayName
        self.engine = engine
        self.accent = accent
        self.voiceName = voiceName
        self.asset = asset
    }
}

/// Resolved local filesystem bundle required to initialize `LocalNeuralTtsEngine`.
public struct LocalTtsBundlePaths: Sendable, Equatable {
    public let engine: LocalTtsEngineKind
    public let voiceId: String
    public let modelURL: URL
    public let voicePathOrName: String?
    public let lexiconURL: URL

    public init(
        engine: LocalTtsEngineKind,
        voiceId: String,
        modelURL: URL,
        voicePathOrName: String?,
        lexiconURL: URL
    ) {
        self.engine = engine
        self.voiceId = voiceId
        self.modelURL = modelURL
        self.voicePathOrName = voicePathOrName
        self.lexiconURL = lexiconURL
    }
}

/// Curated, 100% Apache-2.0 / MIT (0 GPL) commit-pinned local neural voice catalog.
public enum LocalVoiceCatalog {
    /// Default Application Support subdirectory storing verified neural voice models.
    public static let storageFolderName = "ElizaLocalVoice"

    /// Immutable `elizaos/eliza-1` HuggingFace commit hosting Silero VAD v5 and Kokoro-82M GGUFs.
    public static let eliza1Revision = "1e4c73713e11f7ff42bc2a686cc5b178c8cac14f"

    /// Immutable `onnx-community/Kokoro-82M-v1.0-ONNX` commit hosting raw fp32 Kokoro voice presets.
    public static let kokoroVoicesRevision = "1939ad2a8e416c0acfeecc08a694d14ef25f2231"

    /// Immutable `hexgrad/misaki` commit hosting Apache-2.0 American English G2P lexicons.
    public static let misakiRevision = "fba1236595f2d2bf21d414ba6e57d25256afada3"

    /// Immutable `sahilmahendrakar/Paradee-8M-v1.2` commit matching `tools/paradee/pins.json`.
    public static let paradeeV12Revision = "ed2934d4df8a4fd891e29584c5e1104649409765"

    /// Default natural Alpha American English voice preset id.
    public static let defaultVoiceId = "af_heart"

    /// Deterministic compiled `misaki-en-us.lex` output path relative to storage root.
    public static let compiledMisakiLexiconRelativePath = "g2p/misaki-en-us.lex"

    /// Exact expected byte size of `misaki-en-us.lex` compiled from the pinned gold/silver JSONs.
    public static let compiledMisakiLexiconSizeBytes: Int64 = 12_947_790

    /// Exact expected SHA-256 digest of `misaki-en-us.lex` (`tools/misaki-g2p/pins.json`).
    public static let compiledMisakiLexiconSHA256 =
        "fbf09090cff0a41f3f579bf03ab9fc42710b04d7284767b10467a5f182c23925"

    /// Silero VAD v5 pure-C11 GGUF (620 KB, MIT).
    public static let sileroVadV5 = LocalVoiceAsset(
        id: "silero-vad-v5",
        displayName: "Silero VAD v5",
        role: .vadModel,
        license: "MIT",
        repo: "elizaos/eliza-1",
        revision: eliza1Revision,
        relativePath: "vad/silero-vad-v5.gguf",
        url: URL(string: "https://huggingface.co/elizaos/eliza-1/resolve/\(eliza1Revision)/bundles/e2b/vad/silero-vad-v5.gguf")!,
        sizeBytes: 620_736,
        sha256: "d348cd6d87ea53dcd3e6680698c88be326082e27dae899adef653d090bee4995",
        description: "Lightweight 16 kHz LSTM voice activity detector (512-sample / 32 ms frames, pure C11)."
    )

    /// Kokoro-82M v1.0 24 kHz neural TTS GGUF (155 MiB, Apache-2.0, Apple Accelerate AMX BLAS).
    public static let kokoro82mV10 = LocalVoiceAsset(
        id: "kokoro-82m-v1.0",
        displayName: "Kokoro-82M v1.0",
        role: .ttsModel,
        license: "Apache-2.0",
        repo: "elizaos/eliza-1",
        revision: eliza1Revision,
        relativePath: "tts/kokoro/kokoro-82m-v1_0.gguf",
        url: URL(string: "https://huggingface.co/elizaos/eliza-1/resolve/\(eliza1Revision)/bundles/e2b/tts/kokoro/kokoro-82m-v1_0.gguf")!,
        sizeBytes: 162_546_720,
        sha256: "165acd9d2d9b6c2d71fa5bd52b92a2559be08567f58ed496bade076e3d9cb46c",
        description: "Studio-quality 82M-parameter 24 kHz neural TTS powered by StyleTTS-2 + iSTFTNet on Apple Accelerate."
    )

    /// Paradee-8M v1.2 24 kHz Kokoro-distilled neural TTS GGUF (31 MiB, Apache-2.0).
    /// Supports locally staged / future HF-published GGUF converted with `tools/paradee/convert_paradee_pt_to_gguf.py --version 1.2`.
    public static let paradee8mV12 = LocalVoiceAsset(
        id: "paradee-8m-v1.2",
        displayName: "Paradee-8M v1.2",
        role: .ttsModel,
        license: "Apache-2.0",
        repo: "sahilmahendrakar/Paradee-8M-v1.2",
        revision: paradeeV12Revision,
        relativePath: "tts/paradee/paradee-8m-v1_2.gguf",
        url: nil,
        sizeBytes: 31_276_064,
        sha256: "4b2819180a9e3b096fb71a93d6a719794246ee230f7faa857edcc0bee2a1529e",
        description: "Ultra-fast 8M-parameter 24 kHz Kokoro distillation (~31 MB, ~70 MB RAM, built-in af_heart & am_puck styles)."
    )

    /// Misaki American English gold pronunciation lexicon source JSON (Apache-2.0).
    public static let misakiGoldJson = LocalVoiceAsset(
        id: "misaki-en-us-gold",
        displayName: "Misaki EN-US Gold Lexicon",
        role: .g2pLexiconSource,
        license: "Apache-2.0",
        repo: "hexgrad/misaki",
        revision: misakiRevision,
        relativePath: "g2p/us_gold.json",
        url: URL(string: "https://raw.githubusercontent.com/hexgrad/misaki/\(misakiRevision)/misaki/data/us_gold.json")!,
        sizeBytes: 3_000_469,
        sha256: "dc414872a49a28ae6c141463d502fd945f3b2fde040484fdc47d00cc4612686f",
        description: "Primary Apache-2.0 American English phoneme dictionary compiled on-device to misaki-en-us.lex."
    )

    /// Misaki American English silver pronunciation lexicon source JSON (Apache-2.0).
    public static let misakiSilverJson = LocalVoiceAsset(
        id: "misaki-en-us-silver",
        displayName: "Misaki EN-US Silver Lexicon",
        role: .g2pLexiconSource,
        license: "Apache-2.0",
        repo: "hexgrad/misaki",
        revision: misakiRevision,
        relativePath: "g2p/us_silver.json",
        url: URL(string: "https://raw.githubusercontent.com/hexgrad/misaki/\(misakiRevision)/misaki/data/us_silver.json")!,
        sizeBytes: 3_099_517,
        sha256: "de8f67be911bb6c659187b4a65fd966b6a30e56350e0f790d763210b053ac475",
        description: "Secondary Apache-2.0 American English phoneme dictionary compiled on-device to misaki-en-us.lex."
    )

    /// Curated Kokoro-82M American English neural voices (522 KB each, Apache-2.0).
    public static let kokoroVoices: [LocalVoicePreset] = [
        LocalVoicePreset(
            id: "af_heart",
            displayName: "Heart (Warm US Female)",
            engine: .kokoro,
            accent: "en-US",
            voiceName: "af_heart",
            asset: LocalVoiceAsset(
                id: "kokoro-voice-af_heart",
                displayName: "Kokoro Voice: af_heart",
                role: .ttsVoice,
                license: "Apache-2.0",
                repo: "onnx-community/Kokoro-82M-v1.0-ONNX",
                revision: kokoroVoicesRevision,
                relativePath: "tts/kokoro/voices/af_heart.bin",
                url: URL(string: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/\(kokoroVoicesRevision)/voices/af_heart.bin")!,
                sizeBytes: 522_240,
                sha256: "d583ccff3cdca2f7fae535cb998ac07e9fcb90f09737b9a41fa2734ec44a8f0b",
                description: "Natural, expressive American English female voice (default Alpha voice)."
            )
        ),
        LocalVoicePreset(
            id: "af_bella",
            displayName: "Bella (Clear US Female)",
            engine: .kokoro,
            accent: "en-US",
            voiceName: "af_bella",
            asset: LocalVoiceAsset(
                id: "kokoro-voice-af_bella",
                displayName: "Kokoro Voice: af_bella",
                role: .ttsVoice,
                license: "Apache-2.0",
                repo: "elizaos/eliza-1",
                revision: eliza1Revision,
                relativePath: "tts/kokoro/voices/af_bella.bin",
                url: URL(string: "https://huggingface.co/elizaos/eliza-1/resolve/\(eliza1Revision)/bundles/e2b/tts/kokoro/voices/af_bella.bin")!,
                sizeBytes: 522_240,
                sha256: "f69d836209b78eb8c66e75e3cda491e26ea838a3674257e9d4e5703cbaf55c8b",
                description: "Clear conversational American English female voice."
            )
        ),
        LocalVoicePreset(
            id: "af_sarah",
            displayName: "Sarah (Calm US Female)",
            engine: .kokoro,
            accent: "en-US",
            voiceName: "af_sarah",
            asset: LocalVoiceAsset(
                id: "kokoro-voice-af_sarah",
                displayName: "Kokoro Voice: af_sarah",
                role: .ttsVoice,
                license: "Apache-2.0",
                repo: "elizaos/eliza-1",
                revision: eliza1Revision,
                relativePath: "tts/kokoro/voices/af_sarah.bin",
                url: URL(string: "https://huggingface.co/elizaos/eliza-1/resolve/\(eliza1Revision)/bundles/e2b/tts/kokoro/voices/af_sarah.bin")!,
                sizeBytes: 522_240,
                sha256: "4409fbc125afabacc615d94db5398d847006a737b0247d6892b7a9a0007a2f0a",
                description: "Calm, balanced American English female voice."
            )
        ),
        LocalVoicePreset(
            id: "af_sky",
            displayName: "Sky (Bright US Female)",
            engine: .kokoro,
            accent: "en-US",
            voiceName: "af_sky",
            asset: LocalVoiceAsset(
                id: "kokoro-voice-af_sky",
                displayName: "Kokoro Voice: af_sky",
                role: .ttsVoice,
                license: "Apache-2.0",
                repo: "elizaos/eliza-1",
                revision: eliza1Revision,
                relativePath: "tts/kokoro/voices/af_sky.bin",
                url: URL(string: "https://huggingface.co/elizaos/eliza-1/resolve/\(eliza1Revision)/bundles/e2b/tts/kokoro/voices/af_sky.bin")!,
                sizeBytes: 522_240,
                sha256: "4435255c9744f3f31659e0d714ab7689bf65d9e77ec1cce060f083912614f0b9",
                description: "Bright, upbeat American English female voice."
            )
        ),
        LocalVoicePreset(
            id: "am_puck",
            displayName: "Puck (Natural US Male)",
            engine: .kokoro,
            accent: "en-US",
            voiceName: "am_puck",
            asset: LocalVoiceAsset(
                id: "kokoro-voice-am_puck",
                displayName: "Kokoro Voice: am_puck",
                role: .ttsVoice,
                license: "Apache-2.0",
                repo: "onnx-community/Kokoro-82M-v1.0-ONNX",
                revision: kokoroVoicesRevision,
                relativePath: "tts/kokoro/voices/am_puck.bin",
                url: URL(string: "https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/\(kokoroVoicesRevision)/voices/am_puck.bin")!,
                sizeBytes: 522_240,
                sha256: "fcf73c989033e9233e0b98713eca600c8c74dcc1614b37009d5450ff4a2274a0",
                description: "Natural, energetic American English male voice."
            )
        ),
        LocalVoicePreset(
            id: "am_michael",
            displayName: "Michael (Warm US Male)",
            engine: .kokoro,
            accent: "en-US",
            voiceName: "am_michael",
            asset: LocalVoiceAsset(
                id: "kokoro-voice-am_michael",
                displayName: "Kokoro Voice: am_michael",
                role: .ttsVoice,
                license: "Apache-2.0",
                repo: "elizaos/eliza-1",
                revision: eliza1Revision,
                relativePath: "tts/kokoro/voices/am_michael.bin",
                url: URL(string: "https://huggingface.co/elizaos/eliza-1/resolve/\(eliza1Revision)/bundles/e2b/tts/kokoro/voices/am_michael.bin")!,
                sizeBytes: 522_240,
                sha256: "1d1f21dd8da39c30705cd4c75d039d265e9bc4a2a93ed09bc9e1b1225eb95ba1",
                description: "Warm, articulate American English male voice."
            )
        ),
        LocalVoicePreset(
            id: "am_adam",
            displayName: "Adam (Deep US Male)",
            engine: .kokoro,
            accent: "en-US",
            voiceName: "am_adam",
            asset: LocalVoiceAsset(
                id: "kokoro-voice-am_adam",
                displayName: "Kokoro Voice: am_adam",
                role: .ttsVoice,
                license: "Apache-2.0",
                repo: "elizaos/eliza-1",
                revision: eliza1Revision,
                relativePath: "tts/kokoro/voices/am_adam.bin",
                url: URL(string: "https://huggingface.co/elizaos/eliza-1/resolve/\(eliza1Revision)/bundles/e2b/tts/kokoro/voices/am_adam.bin")!,
                sizeBytes: 522_240,
                sha256: "162b035ed91cfc48b6046982184c645f72edcdd1b82843347f605d7bf7b15716",
                description: "Deep, grounded American English male voice."
            )
        ),
    ]

    /// Paradee-8M v1.2 built-in American English voices (embedded in the GGUF style table).
    public static let paradeeVoices: [LocalVoicePreset] = [
        LocalVoicePreset(
            id: "paradee:af_heart",
            displayName: "Heart (Paradee-8M Fast US Female)",
            engine: .paradee,
            accent: "en-US",
            voiceName: "af_heart",
            asset: nil
        ),
        LocalVoicePreset(
            id: "paradee:am_puck",
            displayName: "Puck (Paradee-8M Fast US Male)",
            engine: .paradee,
            accent: "en-US",
            voiceName: "am_puck",
            asset: nil
        ),
    ]

    /// All curated assets in the catalog.
    public static var allAssets: [LocalVoiceAsset] {
        [sileroVadV5, kokoro82mV10, paradee8mV12, misakiGoldJson, misakiSilverJson]
            + kokoroVoices.compactMap(\.asset)
    }

    private static let kokoroVoiceById: [String: LocalVoicePreset] = Dictionary(
        uniqueKeysWithValues: kokoroVoices.map { ($0.id, $0) }
    )

    /// Looks up a Kokoro voice preset by id (e.g. `"af_heart"`), falling back to nil if unknown.
    public static func kokoroVoice(id: String) -> LocalVoicePreset? {
        kokoroVoiceById[id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
    }

    /// Default storage directory under Application Support (`ElizaLocalVoice/`).
    public static func defaultStorageDirectory() -> URL {
        let fm = FileManager.default
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        return appSupport.appendingPathComponent(storageFolderName, isDirectory: true)
    }

    /// Local destination path for a given asset inside `baseDirectory`.
    public static func fileURL(for asset: LocalVoiceAsset, baseDirectory: URL? = nil) -> URL {
        (baseDirectory ?? defaultStorageDirectory())
            .appendingPathComponent(asset.relativePath, isDirectory: false)
    }

    /// Local destination path for the compiled `misaki-en-us.lex` binary lexicon.
    public static func compiledMisakiLexiconURL(baseDirectory: URL? = nil) -> URL {
        (baseDirectory ?? defaultStorageDirectory())
            .appendingPathComponent(compiledMisakiLexiconRelativePath, isDirectory: false)
    }
}

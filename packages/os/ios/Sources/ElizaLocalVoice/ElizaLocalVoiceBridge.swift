import ElizaOSBridges
import Foundation

// MARK: - LocalNeuralTTSProvider Adapter (LocalNeuralTtsEngine -> ElizaOSBridges)

/// Zero-coupling adapter bridging `LocalNeuralTtsEngine` (Kokoro-82M / Paradee-8M)
/// into `ElizaOSBridges.LocalNeuralTTSProvider` for `OnDeviceVoiceEngine`.
public final class LocalNeuralTtsProviderAdapter: LocalNeuralTTSProvider, @unchecked Sendable {
    private struct LockedState {
        var engineIdentifier: String
        var status: LocalNeuralVoiceStatus
        var engineKind: LocalTtsEngineKind
    }

    private let engine: LocalNeuralTtsEngine
    private let baseDirectory: URL
    private let lock = NSLock()
    private var state: LockedState

    public init(
        engine: LocalNeuralTtsEngine,
        baseDirectory: URL = LocalVoiceCatalog.defaultStorageDirectory(),
        initialStatus: LocalNeuralVoiceStatus? = nil,
        engineKind: LocalTtsEngineKind = .auto
    ) {
        self.engine = engine
        self.baseDirectory = baseDirectory
        let resolvedIdentifier = Self.identifier(for: engineKind)
        let status = initialStatus ?? LocalNeuralVoiceStatus(
            available: LocalNeuralTtsEngine.isNativeBackendLinked,
            downloaded: false,
            downloading: false,
            downloadProgress: 0,
            modelId: Self.modelId(for: engineKind),
            engineName: resolvedIdentifier,
            sampleRateHz: 24_000,
            activeVoiceId: LocalVoiceCatalog.defaultVoiceId
        )
        self.state = LockedState(
            engineIdentifier: resolvedIdentifier,
            status: status,
            engineKind: engineKind
        )
    }

    public var engineIdentifier: String {
        lock.lock()
        defer { lock.unlock() }
        return state.engineIdentifier
    }

    public func status() -> LocalNeuralVoiceStatus {
        lock.lock()
        defer { lock.unlock() }
        return state.status
    }

    public func availableVoices() -> [LocalNeuralVoiceOption] {
        lock.lock()
        let activeKind = state.engineKind
        lock.unlock()

        var presets = LocalVoiceCatalog.kokoroVoices
        if activeKind == .paradee {
            presets = LocalVoiceCatalog.paradeeVoices + presets
        }
        return presets.map(Self.makeVoiceOption)
    }

    public func synthesize(text: String, voiceId: String?, speed: Float) async throws -> LocalNeuralSynthesisAudio {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw LocalNeuralTtsError.emptyInput
        }

        if let requestedVoice = voiceId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !requestedVoice.isEmpty {
            try await hotSwapVoiceIfInstalled(requestedVoiceId: requestedVoice)
        }

        let safeSpeed: Float
        if speed.isFinite, speed > 0 {
            safeSpeed = max(0.5, min(2.0, speed))
        } else {
            safeSpeed = 1.0
        }

        let result = try await engine.synthesize(trimmed, speed: safeSpeed)
        guard !result.samples.isEmpty else {
            throw LocalNeuralTtsError.synthesisFailed("Local neural TTS produced zero audio samples.")
        }

        let wavData = result.encodeWAV()
        return LocalNeuralSynthesisAudio(
            wavData: wavData,
            sampleRate: result.sampleRate,
            voiceId: result.voiceId,
            durationSeconds: result.audioDurationSeconds
        )
    }

    public func updateStatus(
        engineKind: LocalTtsEngineKind,
        downloaded: Bool,
        downloading: Bool,
        downloadProgress: Double,
        activeVoiceId: String,
        sampleRateHz: Int = 24_000,
        error: String? = nil
    ) {
        let identifier = Self.identifier(for: engineKind)
        let modelId = Self.modelId(for: engineKind)
        let next = LocalNeuralVoiceStatus(
            available: LocalNeuralTtsEngine.isNativeBackendLinked,
            downloaded: downloaded,
            downloading: downloading,
            downloadProgress: downloadProgress,
            modelId: modelId,
            engineName: identifier,
            sampleRateHz: sampleRateHz,
            activeVoiceId: activeVoiceId,
            error: error
        )
        lock.lock()
        state = LockedState(
            engineIdentifier: identifier,
            status: next,
            engineKind: engineKind
        )
        lock.unlock()
    }

    // MARK: - Private

    private func hotSwapVoiceIfInstalled(requestedVoiceId: String) async throws {
        let loaded = await engine.isLoaded
        guard loaded else { return }

        let currentVoice = await engine.activeVoiceId
        let normalized = requestedVoiceId.lowercased()
        guard normalized != currentVoice.lowercased() else { return }

        let activeEngine = await engine.activeEngine
        switch activeEngine {
        case .kokoro:
            guard let preset = LocalVoiceCatalog.kokoroVoice(id: normalized),
                  let voiceAsset = preset.asset else {
                return
            }
            let voiceURL = LocalVoiceCatalog.fileURL(for: voiceAsset, baseDirectory: baseDirectory)
            guard Self.fileSize(at: voiceURL) == voiceAsset.sizeBytes else {
                return
            }
            try await engine.setVoice(voicePathOrName: voiceURL.path, voiceId: preset.id)
            updateActiveVoiceId(preset.id)

        case .paradee:
            let stripped = normalized.hasPrefix("paradee:")
                ? String(normalized.dropFirst("paradee:".count))
                : normalized
            let paradeeMatch = LocalVoiceCatalog.paradeeVoices.first {
                $0.id.lowercased() == normalized || $0.voiceName.lowercased() == stripped
            }
            if let preset = paradeeMatch {
                try await engine.setVoice(voicePathOrName: preset.voiceName, voiceId: preset.id)
                updateActiveVoiceId(preset.id)
            }

        case .auto:
            break
        }
    }

    private func updateActiveVoiceId(_ voiceId: String) {
        lock.lock()
        let prev = state.status
        state.status = LocalNeuralVoiceStatus(
            available: prev.available,
            downloaded: prev.downloaded,
            downloading: prev.downloading,
            downloadProgress: prev.downloadProgress,
            modelId: prev.modelId,
            engineName: prev.engineName,
            sampleRateHz: prev.sampleRateHz,
            activeVoiceId: voiceId,
            error: prev.error
        )
        lock.unlock()
    }

    private static func identifier(for kind: LocalTtsEngineKind) -> String {
        switch kind {
        case .kokoro: return "kokoro-82m"
        case .paradee: return "paradee-8m"
        case .auto: return "local-neural"
        }
    }

    private static func modelId(for kind: LocalTtsEngineKind) -> String {
        switch kind {
        case .kokoro: return LocalVoiceCatalog.kokoro82mV10.id
        case .paradee: return LocalVoiceCatalog.paradee8mV12.id
        case .auto: return LocalVoiceCatalog.kokoro82mV10.id
        }
    }

    private static func makeVoiceOption(_ preset: LocalVoicePreset) -> LocalNeuralVoiceOption {
        let lowerVoice = preset.voiceName.lowercased()
        let gender: String?
        if lowerVoice.hasPrefix("af_") || lowerVoice.hasPrefix("bf_") {
            gender = "female"
        } else if lowerVoice.hasPrefix("am_") || lowerVoice.hasPrefix("bm_") {
            gender = "male"
        } else {
            gender = nil
        }

        let style: String?
        if let openParen = preset.displayName.firstIndex(of: "("),
           let closeParen = preset.displayName.lastIndex(of: ")"),
           openParen < closeParen {
            let inside = preset.displayName[preset.displayName.index(after: openParen)..<closeParen]
            style = String(inside)
        } else {
            style = nil
        }

        return LocalNeuralVoiceOption(
            id: preset.id,
            name: preset.displayName,
            language: preset.accent,
            gender: gender,
            style: style
        )
    }

    private static func fileSize(at url: URL) -> Int64 {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? NSNumber else {
            return 0
        }
        return size.int64Value
    }
}

// MARK: - LocalNeuralVADProvider Adapter (SileroVadEngine -> ElizaOSBridges)

/// Zero-coupling real-time-safe adapter bridging `SileroVadEngine` (620 KB pure C11 MIT)
/// into `ElizaOSBridges.LocalNeuralVADProvider` for `OnDeviceVoiceEngine`'s audio tap.
public final class SileroVadProviderAdapter: LocalNeuralVADProvider, @unchecked Sendable {
    public let engineIdentifier: String = "silero-vad-v5"

    private let engine: SileroVadEngine

    public init(engine: SileroVadEngine) {
        self.engine = engine
    }

    public var isReady: Bool {
        engine.isLoadedSync
    }

    public func speechProbability(pcm16k: [Float]) -> Float {
        guard engine.isLoadedSync, !pcm16k.isEmpty else {
            return 0
        }
        let window = SileroVadEngine.windowSamples
        if pcm16k.count == window {
            guard let raw = try? engine.speechProbabilitySync(pcm16kFrame: pcm16k), raw.isFinite else {
                return 0
            }
            return max(0, min(1, raw))
        }
        if pcm16k.count < window {
            var padded = pcm16k
            padded.append(contentsOf: repeatElement(Float(0), count: window - padded.count))
            guard let raw = try? engine.speechProbabilitySync(pcm16kFrame: padded), raw.isFinite else {
                return 0
            }
            return max(0, min(1, raw))
        }

        let frameCount = pcm16k.count / window
        var maxProb: Float = 0
        for idx in 0..<frameCount {
            let start = idx * window
            let frame = Array(pcm16k[start..<(start + window)])
            if let raw = try? engine.speechProbabilitySync(pcm16kFrame: frame), raw.isFinite {
                maxProb = max(maxProb, max(0, min(1, raw)))
            }
        }
        return maxProb
    }

    public func resetState() {
        try? engine.resetStateSync()
    }
}

// MARK: - Sendable Status & Progress Models for WebView / SwiftUI Callers

/// Per-voice download status returned inside `ElizaLocalVoiceStatusSnapshot.voices`.
public struct ElizaLocalVoiceEntry: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let downloaded: Bool
    public let sizeBytes: Int64

    public init(id: String, label: String, downloaded: Bool, sizeBytes: Int64) {
        self.id = id
        self.label = label
        self.downloaded = downloaded
        self.sizeBytes = sizeBytes
    }

    public func toDictionary() -> [String: Any] {
        [
            "id": id,
            "label": label,
            "downloaded": downloaded,
            "sizeBytes": sizeBytes,
        ]
    }
}

/// Complete on-device neural voice status snapshot exposed by `ElizaLocalVoiceManager`.
public struct ElizaLocalVoiceStatusSnapshot: Codable, Sendable, Equatable {
    public let available: Bool
    public let installed: Bool
    public let downloading: Bool
    public let progress: Double
    public let statusText: String
    public let activeEngine: String
    public let activeVoiceId: String
    public let voices: [ElizaLocalVoiceEntry]
    public let sileroVadInstalled: Bool
    public let totalInstalledBytes: Int64
    public let bundleSizeBytes: Int64

    public init(
        available: Bool,
        installed: Bool,
        downloading: Bool,
        progress: Double,
        statusText: String,
        activeEngine: String,
        activeVoiceId: String,
        voices: [ElizaLocalVoiceEntry],
        sileroVadInstalled: Bool,
        totalInstalledBytes: Int64,
        bundleSizeBytes: Int64
    ) {
        self.available = available
        self.installed = installed
        self.downloading = downloading
        self.progress = max(0, min(1, progress))
        self.statusText = statusText
        self.activeEngine = activeEngine
        self.activeVoiceId = activeVoiceId
        self.voices = voices
        self.sileroVadInstalled = sileroVadInstalled
        self.totalInstalledBytes = max(0, totalInstalledBytes)
        self.bundleSizeBytes = max(0, bundleSizeBytes)
    }

    public func toDictionary() -> [String: Any] {
        [
            "available": available,
            "installed": installed,
            "downloading": downloading,
            "progress": progress,
            "statusText": statusText,
            "activeEngine": activeEngine,
            "activeVoiceId": activeVoiceId,
            "voices": voices.map { $0.toDictionary() },
            "sileroVadInstalled": sileroVadInstalled,
            "totalInstalledBytes": totalInstalledBytes,
            "bundleSizeBytes": bundleSizeBytes,
        ]
    }
}

/// Smooth aggregate progress event emitted during `ElizaLocalVoiceManager.downloadVoicePack(...)`.
public struct ElizaLocalVoiceDownloadProgress: Codable, Sendable, Equatable {
    public let progress: Double
    public let statusText: String
    public let bytesDownloaded: Int64
    public let totalBytes: Int64
    public let currentAssetId: String
    public let state: LocalVoiceDownloadState

    public init(
        progress: Double,
        statusText: String,
        bytesDownloaded: Int64,
        totalBytes: Int64,
        currentAssetId: String,
        state: LocalVoiceDownloadState
    ) {
        self.progress = max(0, min(1, progress))
        self.statusText = statusText
        self.bytesDownloaded = max(0, bytesDownloaded)
        self.totalBytes = max(0, totalBytes)
        self.currentAssetId = currentAssetId
        self.state = state
    }

    public func toDictionary() -> [String: Any] {
        [
            "progress": progress,
            "statusText": statusText,
            "bytesDownloaded": bytesDownloaded,
            "totalBytes": totalBytes,
            "currentAssetId": currentAssetId,
            "state": state.rawValue,
        ]
    }
}

// MARK: - Manager Actor (`ElizaLocalVoiceManager`)

/// `actor` coordinating on-device Kokoro-82M / Paradee-8M neural TTS,
/// Apache-2.0 Misaki G2P lexicon compilation, Silero VAD v5, SHA-256 verified downloads,
/// voice hot-swapping, wideband previews, and automatic registration with `OnDeviceVoiceEngine`.
public actor ElizaLocalVoiceManager {
    public typealias PackProgressHandler = @Sendable (ElizaLocalVoiceDownloadProgress) async -> Void

    public static let shared = ElizaLocalVoiceManager()

    public static let selectedVoiceDefaultsKey = "eliza.localVoice.selectedVoiceId"
    public static let defaultPreviewText = "Hi, I'm Alpha. Everything is ready on your phone."

    /// Total download byte size of the default Kokoro-82M + Misaki EN-US + default voice + Silero VAD v5 pack.
    public static var defaultBundleSizeBytes: Int64 {
        let defaultVoiceBytes = LocalVoiceCatalog.kokoroVoice(id: LocalVoiceCatalog.defaultVoiceId)?.asset?.sizeBytes ?? 522_240
        return LocalVoiceCatalog.kokoro82mV10.sizeBytes
            + LocalVoiceCatalog.misakiGoldJson.sizeBytes
            + LocalVoiceCatalog.misakiSilverJson.sizeBytes
            + defaultVoiceBytes
            + LocalVoiceCatalog.sileroVadV5.sizeBytes
    }

    public let baseDirectory: URL

    private let store: LocalVoiceModelStore
    private let ttsEngine: LocalNeuralTtsEngine
    private let vadEngine: SileroVadEngine
    private let ttsAdapter: LocalNeuralTtsProviderAdapter
    private let vadAdapter: SileroVadProviderAdapter
    private let defaultsSuiteName: String?
    private let voiceEngineProvider: (@MainActor @Sendable () -> OnDeviceVoiceEngine)?

    private var selectedVoiceId: String
    private var isDownloadingPack = false
    private var isDownloadingVoice = false
    private var currentProgress: Double = 0
    private var currentStatusText: String = "Not downloaded"
    private var lastErrorMessage: String?
    private var activePackDownloadTask: Task<Void, Error>?
    private var activePackDownloadId: UUID?
    private var progressListeners: [UUID: PackProgressHandler] = [:]

    // Actor-isolated byte ledger for smooth aggregate voice-pack progress.
    private var packTrackedSizes: [String: Int64] = [:]
    private var packBytesByAsset: [String: Int64] = [:]
    private var packTotalBytes: Int64 = 0

    public init(
        baseDirectory: URL? = nil,
        session: URLSession? = nil,
        defaultsSuiteName: String? = nil,
        voiceEngineProvider: (@MainActor @Sendable () -> OnDeviceVoiceEngine)? = nil
    ) {
        let resolvedDir = baseDirectory ?? LocalVoiceCatalog.defaultStorageDirectory()
        self.baseDirectory = resolvedDir
        self.store = LocalVoiceModelStore(baseDirectory: resolvedDir, session: session)
        self.ttsEngine = LocalNeuralTtsEngine()
        self.vadEngine = SileroVadEngine()
        self.ttsAdapter = LocalNeuralTtsProviderAdapter(engine: ttsEngine, baseDirectory: resolvedDir)
        self.vadAdapter = SileroVadProviderAdapter(engine: vadEngine)
        self.defaultsSuiteName = defaultsSuiteName
        self.voiceEngineProvider = voiceEngineProvider

        let defaults = defaultsSuiteName.flatMap { UserDefaults(suiteName: $0) } ?? UserDefaults.standard
        let storedVoice = defaults.string(forKey: Self.selectedVoiceDefaultsKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        if let storedVoice, !storedVoice.isEmpty, Self.isKnownVoiceId(storedVoice) {
            self.selectedVoiceId = storedVoice
        } else {
            self.selectedVoiceId = LocalVoiceCatalog.defaultVoiceId
        }
    }

    // MARK: - Public API

    /// Checks `LocalVoiceModelStore` at startup: loads and registers Kokoro/Paradee TTS
    /// and Silero VAD v5 with `OnDeviceVoiceEngine.shared` whenever verified assets exist on disk.
    @discardableResult
    public func bootstrapIfInstalled() async -> ElizaLocalVoiceStatusSnapshot {
        guard LocalNeuralTtsEngine.isNativeBackendLinked else {
            currentStatusText = "Unavailable on this build"
            return await status()
        }

        // 1. Bootstrap Kokoro-82M or Paradee-8M TTS if installed alongside compiled Misaki lexicon.
        if let bundle = resolveInstalledTtsBundle(preferredVoiceId: selectedVoiceId) {
            do {
                let alreadyLoaded = await ttsEngine.isLoaded
                let loadedEngine = await ttsEngine.activeEngine
                let loadedVoice = await ttsEngine.activeVoiceId
                if !alreadyLoaded || loadedEngine != bundle.engine || loadedVoice.lowercased() != bundle.voiceId.lowercased() {
                    try await ttsEngine.load(bundle: bundle)
                }
                let activeEngine = await ttsEngine.activeEngine
                let activeVoice = await ttsEngine.activeVoiceId
                let sr = await ttsEngine.sampleRate
                selectedVoiceId = activeVoice
                persistSelectedVoiceId(activeVoice)
                ttsAdapter.updateStatus(
                    engineKind: activeEngine,
                    downloaded: true,
                    downloading: false,
                    downloadProgress: 1.0,
                    activeVoiceId: activeVoice,
                    sampleRateHz: sr
                )
                OnDeviceVoiceEngine.registerLocalNeuralTTS(ttsAdapter)
                lastErrorMessage = nil
                currentProgress = 1.0
                currentStatusText = Self.readyLabel(for: activeEngine)
            } catch {
                lastErrorMessage = error.localizedDescription
                currentStatusText = "Failed to load local voice: \(error.localizedDescription)"
                ttsAdapter.updateStatus(
                    engineKind: .auto,
                    downloaded: false,
                    downloading: false,
                    downloadProgress: 0,
                    activeVoiceId: selectedVoiceId,
                    error: error.localizedDescription
                )
            }
        }

        // 2. Bootstrap Silero VAD v5 if installed on disk.
        if await store.isSileroVadInstalled() {
            do {
                if !(await vadEngine.isLoaded) {
                    let vadURL = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.sileroVadV5, baseDirectory: baseDirectory)
                    try await vadEngine.load(modelURL: vadURL)
                }
                OnDeviceVoiceEngine.registerLocalNeuralVAD(vadAdapter)
            } catch {
                lastErrorMessage = error.localizedDescription
            }
        }

        return await status()
    }

    /// Returns a strongly-typed `Sendable` status snapshot of the local neural voice subsystem.
    public func status() async -> ElizaLocalVoiceStatusSnapshot {
        let available = LocalNeuralTtsEngine.isNativeBackendLinked
        let ttsLoaded = await ttsEngine.isLoaded
        let loadedEngineKind = await ttsEngine.activeEngine
        let loadedVoice = await ttsEngine.activeVoiceId
        let sileroInstalled = await store.isSileroVadInstalled()

        let installedBundle = resolveInstalledTtsBundle(preferredVoiceId: selectedVoiceId)
        let installed = installedBundle != nil
        let downloading = isDownloadingPack || isDownloadingVoice

        let activeEngineString: String
        if ttsLoaded {
            switch loadedEngineKind {
            case .kokoro: activeEngineString = "kokoro"
            case .paradee: activeEngineString = "paradee"
            case .auto: activeEngineString = "none"
            }
        } else {
            activeEngineString = "none"
        }

        let effectiveVoiceId = ttsLoaded ? loadedVoice : selectedVoiceId
        let effectiveProgress: Double
        if downloading {
            effectiveProgress = currentProgress
        } else if installed {
            effectiveProgress = 1.0
        } else {
            effectiveProgress = 0.0
        }

        let effectiveStatusText: String
        if !available {
            effectiveStatusText = "Unavailable on this build"
        } else if downloading {
            effectiveStatusText = currentStatusText
        } else if ttsLoaded {
            effectiveStatusText = Self.readyLabel(for: loadedEngineKind)
        } else if let bundle = installedBundle {
            effectiveStatusText = Self.installedLabel(for: bundle.engine)
        } else if let err = lastErrorMessage, !err.isEmpty {
            effectiveStatusText = "Download failed: \(err)"
        } else {
            effectiveStatusText = "Not downloaded"
        }

        var voices: [ElizaLocalVoiceEntry] = LocalVoiceCatalog.kokoroVoices.map { preset in
            let sizeBytes = preset.asset?.sizeBytes ?? 522_240
            let downloaded = isKokoroVoiceInstalled(preset)
            return ElizaLocalVoiceEntry(
                id: preset.id,
                label: preset.displayName,
                downloaded: downloaded,
                sizeBytes: sizeBytes
            )
        }

        if isParadeeModelInstalled() {
            let paradeeEntries = LocalVoiceCatalog.paradeeVoices.map { preset in
                ElizaLocalVoiceEntry(
                    id: preset.id,
                    label: preset.displayName,
                    downloaded: true,
                    sizeBytes: 0
                )
            }
            voices.append(contentsOf: paradeeEntries)
        }

        let totalInstalledBytes = computeInstalledBytes()

        return ElizaLocalVoiceStatusSnapshot(
            available: available,
            installed: installed,
            downloading: downloading,
            progress: effectiveProgress,
            statusText: effectiveStatusText,
            activeEngine: activeEngineString,
            activeVoiceId: effectiveVoiceId,
            voices: voices,
            sileroVadInstalled: sileroInstalled,
            totalInstalledBytes: totalInstalledBytes,
            bundleSizeBytes: Self.defaultBundleSizeBytes
        )
    }

    /// Returns a JSON-ready dictionary matching the WebView bridge contract:
    /// `{ available, installed, downloading, progress, statusText, activeEngine, activeVoiceId, voices, sileroVadInstalled, totalInstalledBytes, bundleSizeBytes }`.
    public func statusJSON() async -> [String: Any] {
        await status().toDictionary()
    }

    /// Downloads commit-pinned SHA-256-verified Kokoro-82M (155 MiB) + Apache-2.0 Misaki EN-US lexicon
    /// + selected voice (522 KB) + Silero VAD v5 (620 KB), loads both engines, registers them with
    /// `OnDeviceVoiceEngine.shared`, and activates `"local_neural"` with `voiceId`.
    /// Streams smooth `(progress, statusText)` updates (`0.0...1.0`) to `onProgress`.
    @discardableResult
    public func downloadVoicePack(
        voiceId: String = LocalVoiceCatalog.defaultVoiceId,
        onProgress: (@Sendable (Double, String) -> Void)? = nil
    ) async throws -> ElizaLocalVoiceStatusSnapshot {
        let adapted: PackProgressHandler?
        if let onProgress {
            adapted = { @Sendable event in
                onProgress(event.progress, event.statusText)
            }
        } else {
            adapted = nil
        }
        return try await downloadVoicePackInternal(voiceId: voiceId, onProgress: adapted)
    }

    /// Downloads the neural voice pack and streams detailed `ElizaLocalVoiceDownloadProgress` events
    /// (progress fraction, status text, byte counters, asset id, and lifecycle state).
    @discardableResult
    public func downloadVoicePack(
        voiceId: String = LocalVoiceCatalog.defaultVoiceId,
        onProgress: @escaping PackProgressHandler
    ) async throws -> ElizaLocalVoiceStatusSnapshot {
        try await downloadVoicePackInternal(voiceId: voiceId, onProgress: onProgress)
    }

    private func downloadVoicePackInternal(
        voiceId: String,
        onProgress: PackProgressHandler?
    ) async throws -> ElizaLocalVoiceStatusSnapshot {
        guard LocalNeuralTtsEngine.isNativeBackendLinked else {
            throw LocalNeuralTtsError.nativeLibraryNotLinked
        }
        let normalizedId = voiceId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard let preset = LocalVoiceCatalog.kokoroVoice(id: normalizedId),
              preset.asset != nil else {
            throw LocalVoiceModelStoreError.unknownVoicePreset(voiceId)
        }

        let listenerId = UUID()
        if let onProgress {
            progressListeners[listenerId] = onProgress
        }
        defer {
            progressListeners.removeValue(forKey: listenerId)
        }

        if let existingTask = activePackDownloadTask {
            try await existingTask.value
            return await status()
        }

        isDownloadingPack = true
        currentProgress = 0.0
        currentStatusText = "Preparing neural voice pack..."
        lastErrorMessage = nil
        ttsAdapter.updateStatus(
            engineKind: .kokoro,
            downloaded: await ttsEngine.isLoaded,
            downloading: true,
            downloadProgress: 0.0,
            activeVoiceId: preset.id
        )

        let task = Task<Void, Error> { [self] in
            try await self.performVoicePackDownload(preset: preset)
        }
        let downloadId = UUID()
        activePackDownloadTask = task
        activePackDownloadId = downloadId

        do {
            try await task.value
            if activePackDownloadId == downloadId {
                activePackDownloadTask = nil
                activePackDownloadId = nil
                isDownloadingPack = false
            }
            return await status()
        } catch {
            if activePackDownloadId == downloadId {
                activePackDownloadTask = nil
                activePackDownloadId = nil
                isDownloadingPack = false
            }
            let ttsLoaded = await ttsEngine.isLoaded
            let loadedKind = await ttsEngine.activeEngine
            if Task.isCancelled || error is CancellationError {
                currentStatusText = ttsLoaded ? Self.readyLabel(for: loadedKind) : "Download paused"
            } else {
                lastErrorMessage = error.localizedDescription
                currentStatusText = "Download failed: \(error.localizedDescription)"
            }
            ttsAdapter.updateStatus(
                engineKind: ttsLoaded ? loadedKind : .auto,
                downloaded: ttsLoaded,
                downloading: false,
                downloadProgress: ttsLoaded ? 1.0 : currentProgress,
                activeVoiceId: selectedVoiceId,
                error: lastErrorMessage
            )
            throw error
        }
    }

    /// Cancels an active voice pack download, preserving `.partial` bytes on disk for later resume.
    public func cancelDownload() async {
        let task = activePackDownloadTask
        let downloadId = activePackDownloadId
        task?.cancel()
        // Cancel the store downloads BEFORE awaiting the manager task: the
        // store runs unstructured tasks that do not inherit cancellation,
        // so awaiting first would wait out the whole download.
        for asset in LocalVoiceCatalog.allAssets {
            await store.cancelDownload(assetId: asset.id)
        }
        _ = try? await task?.value
        if let currentId = activePackDownloadId, currentId != downloadId {
            // A newer download started while cancelling; leave it alone.
            return
        }
        // Same generation, or the download already cleaned up after itself:
        // either way clear the downloading flag exactly here.
        activePackDownloadTask = nil
        activePackDownloadId = nil
        isDownloadingPack = false
        isDownloadingVoice = false
        let loaded = await ttsEngine.isLoaded
        currentStatusText = loaded ? Self.readyLabel(for: await ttsEngine.activeEngine) : "Download paused"
    }

    /// Ensures the requested voice preset is present (downloading the 522 KB `.bin` with SHA-256 verification
    /// if missing), hot-swaps the voice in `LocalNeuralTtsEngine`, persists selection in `UserDefaults`,
    /// and ensures `OnDeviceVoiceEngine` routes through `"local_neural"`.
    @discardableResult
    public func selectVoice(voiceId: String) async throws -> ElizaLocalVoiceStatusSnapshot {
        let normalizedId = voiceId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        // 1. Paradee built-in voice path (only when Paradee GGUF is installed on disk).
        if let paradeePreset = LocalVoiceCatalog.paradeeVoices.first(where: { $0.id.lowercased() == normalizedId }) {
            guard isParadeeModelInstalled(), hasCompiledMisakiLexicon() else {
                throw LocalNeuralTtsError.notLoaded
            }
            let lexURL = LocalVoiceCatalog.compiledMisakiLexiconURL(baseDirectory: baseDirectory)
            let paradeeURL = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.paradee8mV12, baseDirectory: baseDirectory)
            if await ttsEngine.isLoaded, await ttsEngine.activeEngine == .paradee {
                try await ttsEngine.setVoice(voicePathOrName: paradeePreset.voiceName, voiceId: paradeePreset.id)
            } else {
                try await ttsEngine.load(
                    modelURL: paradeeURL,
                    voicePathOrName: paradeePreset.voiceName,
                    lexiconURL: lexURL,
                    engine: .paradee,
                    voiceId: paradeePreset.id
                )
            }
            selectedVoiceId = paradeePreset.id
            persistSelectedVoiceId(paradeePreset.id)
            let sr = await ttsEngine.sampleRate
            ttsAdapter.updateStatus(
                engineKind: .paradee,
                downloaded: true,
                downloading: false,
                downloadProgress: 1.0,
                activeVoiceId: paradeePreset.id,
                sampleRateHz: sr
            )
            OnDeviceVoiceEngine.registerLocalNeuralTTS(ttsAdapter)
            await syncVoiceEngineSelection(voiceId: paradeePreset.id)
            return await status()
        }

        // 2. Curated Kokoro-82M voice path (522 KB SHA-256 verified .bin).
        guard let preset = LocalVoiceCatalog.kokoroVoice(id: normalizedId),
              let voiceAsset = preset.asset else {
            throw LocalVoiceModelStoreError.unknownVoicePreset(voiceId)
        }

        let voiceAlreadyOnDisk = isKokoroVoiceInstalled(preset)
        if !voiceAlreadyOnDisk {
            isDownloadingVoice = true
            currentStatusText = "Downloading voice \(preset.displayName)..."
        }
        defer {
            isDownloadingVoice = false
        }

        let voiceURL = try await store.ensureAsset(voiceAsset)

        selectedVoiceId = preset.id
        persistSelectedVoiceId(preset.id)

        if LocalNeuralTtsEngine.isNativeBackendLinked {
            if await ttsEngine.isLoaded, await ttsEngine.activeEngine == .kokoro {
                try await ttsEngine.setVoice(voicePathOrName: voiceURL.path, voiceId: preset.id)
                let sr = await ttsEngine.sampleRate
                ttsAdapter.updateStatus(
                    engineKind: .kokoro,
                    downloaded: true,
                    downloading: false,
                    downloadProgress: 1.0,
                    activeVoiceId: preset.id,
                    sampleRateHz: sr
                )
                OnDeviceVoiceEngine.registerLocalNeuralTTS(ttsAdapter)
                currentStatusText = Self.readyLabel(for: .kokoro)
            } else if isKokoroModelInstalled(), hasCompiledMisakiLexicon() {
                let modelURL = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.kokoro82mV10, baseDirectory: baseDirectory)
                let lexURL = LocalVoiceCatalog.compiledMisakiLexiconURL(baseDirectory: baseDirectory)
                try await ttsEngine.load(
                    modelURL: modelURL,
                    voicePathOrName: voiceURL.path,
                    lexiconURL: lexURL,
                    engine: .kokoro,
                    voiceId: preset.id
                )
                let sr = await ttsEngine.sampleRate
                ttsAdapter.updateStatus(
                    engineKind: .kokoro,
                    downloaded: true,
                    downloading: false,
                    downloadProgress: 1.0,
                    activeVoiceId: preset.id,
                    sampleRateHz: sr
                )
                OnDeviceVoiceEngine.registerLocalNeuralTTS(ttsAdapter)
                currentStatusText = Self.readyLabel(for: .kokoro)
            }
        }

        await syncVoiceEngineSelection(voiceId: preset.id)
        return await status()
    }

    /// Synthesizes and plays a live wideband neural voice preview through `OnDeviceVoiceEngine.shared`.
    /// Returns the playback identifier generated by `OnDeviceVoiceEngine`.
    @discardableResult
    public func previewVoice(
        voiceId: String,
        text: String = ElizaLocalVoiceManager.defaultPreviewText
    ) async throws -> String {
        guard LocalNeuralTtsEngine.isNativeBackendLinked else {
            throw LocalNeuralTtsError.nativeLibraryNotLinked
        }
        let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedText.isEmpty else {
            throw LocalNeuralTtsError.emptyInput
        }

        if !(await ttsEngine.isLoaded) {
            _ = await bootstrapIfInstalled()
        }

        _ = try await selectVoice(voiceId: voiceId)

        guard await ttsEngine.isLoaded else {
            throw LocalNeuralTtsError.notLoaded
        }

        OnDeviceVoiceEngine.registerLocalNeuralTTS(ttsAdapter)
        let requestId = "local-voice-preview-\(UUID().uuidString.prefix(8).lowercased())"
        let provider = self.voiceEngineProvider
        let playbackId = await MainActor.run {
            let engine = provider?() ?? OnDeviceVoiceEngine.shared
            engine.stopPlayback(requestId: nil)
            let pid = engine.synthesizeLocal(requestId: requestId, text: trimmedText, replace: true)
            engine.play(playbackId: pid, replace: true)
            return pid
        }
        return playbackId
    }

    /// Unloads TTS & VAD engines from memory without deleting downloaded model files on disk.
    public func unloadEngines() async {
        ttsEngine.cancel()
        OnDeviceVoiceEngine.registerLocalNeuralTTS(nil)
        OnDeviceVoiceEngine.registerLocalNeuralVAD(nil)
        await ttsEngine.unload()
        await vadEngine.unload()
        ttsAdapter.updateStatus(
            engineKind: .auto,
            downloaded: false,
            downloading: false,
            downloadProgress: 0,
            activeVoiceId: selectedVoiceId
        )
        if let installed = resolveInstalledTtsBundle(preferredVoiceId: selectedVoiceId) {
            currentStatusText = Self.installedLabel(for: installed.engine)
        } else {
            currentStatusText = "Not downloaded"
        }
    }

    /// Cancels downloads, unloads TTS & VAD engines, unregisters both adapters from `OnDeviceVoiceEngine`,
    /// resets `"local_neural"` preference back to `"auto"`, and deletes all downloaded files cleanly.
    @discardableResult
    public func deleteVoicePack() async throws -> ElizaLocalVoiceStatusSnapshot {
        // Cancel and await any in-flight download before deleting: deleting
        // first let the still-running download recreate the pack on disk
        // (and re-register engines) after the delete reported success.
        while let task = activePackDownloadTask {
            let downloadId = activePackDownloadId
            task.cancel()
            // Store tasks are unstructured; cancel them before awaiting the
            // manager task or the delete waits out the full download.
            for asset in LocalVoiceCatalog.allAssets {
                await store.cancelDownload(assetId: asset.id)
            }
            _ = try? await task.value
            if activePackDownloadTask != nil, activePackDownloadId == downloadId {
                // The finishing download clears its own registration via the
                // generation guard; clear a stale one here to avoid spinning.
                // A newer download started during the await (actor
                // reentrancy) has a different id: leave its registration
                // alone and let the loop cancel and await it before deleting.
                activePackDownloadTask = nil
                activePackDownloadId = nil
            }
        }
        ttsEngine.cancel()

        OnDeviceVoiceEngine.registerLocalNeuralTTS(nil)
        OnDeviceVoiceEngine.registerLocalNeuralVAD(nil)

        await ttsEngine.unload()
        await vadEngine.unload()
        try await store.deleteAll()

        isDownloadingPack = false
        isDownloadingVoice = false
        currentProgress = 0.0
        currentStatusText = "Not downloaded"
        lastErrorMessage = nil
        packTrackedSizes.removeAll()
        packBytesByAsset.removeAll()
        packTotalBytes = 0

        ttsAdapter.updateStatus(
            engineKind: .auto,
            downloaded: false,
            downloading: false,
            downloadProgress: 0.0,
            activeVoiceId: selectedVoiceId
        )

        let provider = self.voiceEngineProvider
        await MainActor.run {
            let engine = provider?() ?? OnDeviceVoiceEngine.shared
            if engine.getVoiceConfig().preferredProvider == VoiceProviderKind.localNeural.rawValue {
                _ = try? engine.saveVoiceConfig(preferredProvider: VoiceProviderKind.auto.rawValue)
            }
        }

        return await status()
    }

    // MARK: - Private Download & Progress Tracking

    private func performVoicePackDownload(preset: LocalVoicePreset) async throws {
        guard let voiceAsset = preset.asset else {
            throw LocalVoiceModelStoreError.unknownVoicePreset(preset.id)
        }

        packTrackedSizes = [
            LocalVoiceCatalog.sileroVadV5.id: LocalVoiceCatalog.sileroVadV5.sizeBytes,
            LocalVoiceCatalog.misakiGoldJson.id: LocalVoiceCatalog.misakiGoldJson.sizeBytes,
            LocalVoiceCatalog.misakiSilverJson.id: LocalVoiceCatalog.misakiSilverJson.sizeBytes,
            voiceAsset.id: voiceAsset.sizeBytes,
            LocalVoiceCatalog.kokoro82mV10.id: LocalVoiceCatalog.kokoro82mV10.sizeBytes,
        ]
        packTotalBytes = packTrackedSizes.values.reduce(Int64(0), +)
        packBytesByAsset = [:]

        // Pre-seed already-installed assets so cached/resumed packs advance smoothly without jumps.
        if await store.isSileroVadInstalled() {
            packBytesByAsset[LocalVoiceCatalog.sileroVadV5.id] = LocalVoiceCatalog.sileroVadV5.sizeBytes
        }
        if hasCompiledMisakiLexicon() {
            packBytesByAsset[LocalVoiceCatalog.misakiGoldJson.id] = LocalVoiceCatalog.misakiGoldJson.sizeBytes
            packBytesByAsset[LocalVoiceCatalog.misakiSilverJson.id] = LocalVoiceCatalog.misakiSilverJson.sizeBytes
        }
        if isKokoroVoiceInstalled(preset) {
            packBytesByAsset[voiceAsset.id] = voiceAsset.sizeBytes
        }
        if isKokoroModelInstalled() {
            packBytesByAsset[LocalVoiceCatalog.kokoro82mV10.id] = LocalVoiceCatalog.kokoro82mV10.sizeBytes
        }

        let onStoreProgress: LocalVoiceModelStore.ProgressHandler = { [weak self] event in
            await self?.handleStoreProgress(event)
        }

        // 1. Download & verify Silero VAD v5 (620 KB, MIT).
        let vadURL = try await store.ensureSileroVad(onProgress: onStoreProgress)
        packBytesByAsset[LocalVoiceCatalog.sileroVadV5.id] = LocalVoiceCatalog.sileroVadV5.sizeBytes

        // 2. Download & verify Kokoro-82M (155 MiB) + Misaki EN-US lexicon + selected voice (522 KB).
        let bundle = try await store.ensureKokoroBundle(voiceId: preset.id, onProgress: onStoreProgress)
        // A cancel during the download must not load/register the pack.
        try Task.checkCancellation()
        packBytesByAsset[LocalVoiceCatalog.misakiGoldJson.id] = LocalVoiceCatalog.misakiGoldJson.sizeBytes
        packBytesByAsset[LocalVoiceCatalog.misakiSilverJson.id] = LocalVoiceCatalog.misakiSilverJson.sizeBytes
        packBytesByAsset[voiceAsset.id] = voiceAsset.sizeBytes
        packBytesByAsset[LocalVoiceCatalog.kokoro82mV10.id] = LocalVoiceCatalog.kokoro82mV10.sizeBytes

        // 3. Load both engines into memory and register adapters with OnDeviceVoiceEngine.
        await emitAggregateProgress(
            fraction: max(currentProgress, 0.97),
            statusText: "Loading Kokoro-82M & Silero VAD...",
            bytesDownloaded: packTotalBytes,
            totalBytes: packTotalBytes,
            currentAssetId: LocalVoiceCatalog.kokoro82mV10.id,
            state: .verifying
        )

        try await ttsEngine.load(bundle: bundle)
        try await vadEngine.load(modelURL: vadURL)

        let activeEngine = await ttsEngine.activeEngine
        let activeVoice = await ttsEngine.activeVoiceId
        let sr = await ttsEngine.sampleRate

        selectedVoiceId = activeVoice
        persistSelectedVoiceId(activeVoice)

        ttsAdapter.updateStatus(
            engineKind: activeEngine,
            downloaded: true,
            downloading: false,
            downloadProgress: 1.0,
            activeVoiceId: activeVoice,
            sampleRateHz: sr
        )
        OnDeviceVoiceEngine.registerLocalNeuralTTS(ttsAdapter)
        OnDeviceVoiceEngine.registerLocalNeuralVAD(vadAdapter)

        await syncVoiceEngineSelection(voiceId: activeVoice)

        let readyText = Self.readyLabel(for: activeEngine)
        await emitAggregateProgress(
            fraction: 1.0,
            statusText: readyText,
            bytesDownloaded: packTotalBytes,
            totalBytes: packTotalBytes,
            currentAssetId: LocalVoiceCatalog.kokoro82mV10.id,
            state: .completed
        )
    }

    private func handleStoreProgress(_ event: LocalVoiceDownloadProgress) async {
        if let expectedSize = packTrackedSizes[event.assetId] {
            let clamped = min(expectedSize, max(0, event.bytesDownloaded))
            let prev = packBytesByAsset[event.assetId] ?? 0
            packBytesByAsset[event.assetId] = max(prev, clamped)
        } else if event.assetId == "misaki-en-us.lex" && event.state == .completed {
            packBytesByAsset[LocalVoiceCatalog.misakiGoldJson.id] = LocalVoiceCatalog.misakiGoldJson.sizeBytes
            packBytesByAsset[LocalVoiceCatalog.misakiSilverJson.id] = LocalVoiceCatalog.misakiSilverJson.sizeBytes
        }

        let aggregateDownloaded = packBytesByAsset.values.reduce(Int64(0), +)
        let rawFraction = packTotalBytes > 0
            ? Double(aggregateDownloaded) / Double(packTotalBytes)
            : 0.0
        let scaledFraction = min(0.95, max(currentProgress, rawFraction * 0.95))
        let pct = Int((scaledFraction * 100.0).rounded())

        let statusLine: String
        let aggregateState: LocalVoiceDownloadState
        switch event.state {
        case .compilingLexicon:
            statusLine = "Compiling Apache-2.0 Misaki lexicon..."
            aggregateState = .compilingLexicon
        case .verifying:
            statusLine = "Verifying \(Self.friendlyAssetName(for: event.assetId)) (SHA-256)..."
            aggregateState = .verifying
        case .downloading:
            statusLine = "Downloading \(Self.friendlyAssetName(for: event.assetId)) (\(pct)%)..."
            aggregateState = .downloading
        case .completed:
            statusLine = "Verified \(Self.friendlyAssetName(for: event.assetId)) (\(pct)%)"
            // Keep aggregate state as .downloading until the entire pack + engine load completes.
            aggregateState = .downloading
        case .cancelled:
            statusLine = "Download paused"
            aggregateState = .cancelled
        case .failed:
            statusLine = event.message ?? "Download failed"
            aggregateState = .failed
        case .idle:
            statusLine = "Preparing neural voice pack..."
            aggregateState = .downloading
        }

        await emitAggregateProgress(
            fraction: scaledFraction,
            statusText: statusLine,
            bytesDownloaded: aggregateDownloaded,
            totalBytes: packTotalBytes,
            currentAssetId: event.assetId,
            state: aggregateState
        )
    }

    private func emitAggregateProgress(
        fraction: Double,
        statusText: String,
        bytesDownloaded: Int64,
        totalBytes: Int64,
        currentAssetId: String,
        state: LocalVoiceDownloadState
    ) async {
        let clamped = max(0, min(1, fraction))
        currentProgress = clamped
        currentStatusText = statusText
        let packCompleted = (state == .completed && clamped >= 1.0)
        let packStillActive = isDownloadingPack && !packCompleted && state != .cancelled && state != .failed
        let engineLoaded = await ttsEngine.isLoaded
        ttsAdapter.updateStatus(
            engineKind: .kokoro,
            downloaded: packCompleted || engineLoaded,
            downloading: packStillActive,
            downloadProgress: clamped,
            activeVoiceId: selectedVoiceId
        )

        let snapshot = ElizaLocalVoiceDownloadProgress(
            progress: clamped,
            statusText: statusText,
            bytesDownloaded: bytesDownloaded,
            totalBytes: totalBytes,
            currentAssetId: currentAssetId,
            state: state
        )
        let listeners = Array(progressListeners.values)
        for listener in listeners {
            await listener(snapshot)
        }
    }

    // MARK: - Private Helpers

    private func syncVoiceEngineSelection(voiceId: String) async {
        let provider = self.voiceEngineProvider
        await MainActor.run {
            let engine = provider?() ?? OnDeviceVoiceEngine.shared
            _ = try? engine.saveVoiceConfig(
                voiceId: voiceId,
                preferredProvider: VoiceProviderKind.localNeural.rawValue
            )
        }
    }

    private func resolveInstalledTtsBundle(preferredVoiceId: String) -> LocalTtsBundlePaths? {
        guard hasCompiledMisakiLexicon() else { return nil }
        let lexURL = LocalVoiceCatalog.compiledMisakiLexiconURL(baseDirectory: baseDirectory)
        let normalizedPref = preferredVoiceId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        // Prefer Paradee if explicitly selected and installed on disk.
        if normalizedPref.hasPrefix("paradee:"), isParadeeModelInstalled() {
            let paradeeURL = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.paradee8mV12, baseDirectory: baseDirectory)
            let voiceName = String(normalizedPref.dropFirst("paradee:".count))
            return LocalTtsBundlePaths(
                engine: .paradee,
                voiceId: normalizedPref,
                modelURL: paradeeURL,
                voicePathOrName: voiceName.isEmpty ? LocalVoiceCatalog.defaultVoiceId : voiceName,
                lexiconURL: lexURL
            )
        }

        // Primary: Kokoro-82M v1.0 + installed voice preset.
        if isKokoroModelInstalled() {
            let modelURL = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.kokoro82mV10, baseDirectory: baseDirectory)
            if let preferredPreset = LocalVoiceCatalog.kokoroVoice(id: normalizedPref),
               let asset = preferredPreset.asset,
               isKokoroVoiceInstalled(preferredPreset) {
                let voiceURL = LocalVoiceCatalog.fileURL(for: asset, baseDirectory: baseDirectory)
                return LocalTtsBundlePaths(
                    engine: .kokoro,
                    voiceId: preferredPreset.id,
                    modelURL: modelURL,
                    voicePathOrName: voiceURL.path,
                    lexiconURL: lexURL
                )
            }
            if let fallbackPreset = LocalVoiceCatalog.kokoroVoices.first(where: { isKokoroVoiceInstalled($0) }),
               let asset = fallbackPreset.asset {
                let voiceURL = LocalVoiceCatalog.fileURL(for: asset, baseDirectory: baseDirectory)
                return LocalTtsBundlePaths(
                    engine: .kokoro,
                    voiceId: fallbackPreset.id,
                    modelURL: modelURL,
                    voicePathOrName: voiceURL.path,
                    lexiconURL: lexURL
                )
            }
        }

        // Fallback: locally staged Paradee-8M GGUF.
        if isParadeeModelInstalled() {
            let paradeeURL = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.paradee8mV12, baseDirectory: baseDirectory)
            let defaultParadee = LocalVoiceCatalog.paradeeVoices.first
            return LocalTtsBundlePaths(
                engine: .paradee,
                voiceId: defaultParadee?.id ?? "paradee:af_heart",
                modelURL: paradeeURL,
                voicePathOrName: defaultParadee?.voiceName ?? LocalVoiceCatalog.defaultVoiceId,
                lexiconURL: lexURL
            )
        }

        return nil
    }

    private func hasCompiledMisakiLexicon() -> Bool {
        let url = LocalVoiceCatalog.compiledMisakiLexiconURL(baseDirectory: baseDirectory)
        return Self.fileSize(at: url) == LocalVoiceCatalog.compiledMisakiLexiconSizeBytes
    }

    private func isKokoroModelInstalled() -> Bool {
        let url = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.kokoro82mV10, baseDirectory: baseDirectory)
        return Self.fileSize(at: url) == LocalVoiceCatalog.kokoro82mV10.sizeBytes
    }

    private func isParadeeModelInstalled() -> Bool {
        let url = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.paradee8mV12, baseDirectory: baseDirectory)
        return Self.fileSize(at: url) > 0
    }

    private func isKokoroVoiceInstalled(_ preset: LocalVoicePreset) -> Bool {
        guard let asset = preset.asset else { return false }
        let url = LocalVoiceCatalog.fileURL(for: asset, baseDirectory: baseDirectory)
        return Self.fileSize(at: url) == asset.sizeBytes
    }

    private func computeInstalledBytes() -> Int64 {
        let fm = FileManager.default
        guard fm.fileExists(atPath: baseDirectory.path),
              let enumerator = fm.enumerator(
                at: baseDirectory,
                includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
                options: [.skipsHiddenFiles]
              ) else {
            return 0
        }
        var total: Int64 = 0
        for case let fileURL as URL in enumerator {
            let ext = fileURL.pathExtension.lowercased()
            if ext == "partial" || ext == "part" {
                continue
            }
            guard let values = try? fileURL.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                  values.isRegularFile == true,
                  let size = values.fileSize else {
                continue
            }
            total += Int64(size)
        }
        return total
    }

    private func persistSelectedVoiceId(_ voiceId: String) {
        let defaults = defaultsSuiteName.flatMap { UserDefaults(suiteName: $0) } ?? UserDefaults.standard
        defaults.set(voiceId, forKey: Self.selectedVoiceDefaultsKey)
    }

    private static func isKnownVoiceId(_ id: String) -> Bool {
        LocalVoiceCatalog.kokoroVoice(id: id) != nil
            || LocalVoiceCatalog.paradeeVoices.contains(where: { $0.id.lowercased() == id })
    }

    private static func readyLabel(for engine: LocalTtsEngineKind) -> String {
        switch engine {
        case .kokoro: return "Ready (Kokoro-82M)"
        case .paradee: return "Ready (Paradee-8M)"
        case .auto: return "Ready"
        }
    }

    private static func installedLabel(for engine: LocalTtsEngineKind) -> String {
        switch engine {
        case .kokoro: return "Installed (Kokoro-82M)"
        case .paradee: return "Installed (Paradee-8M)"
        case .auto: return "Installed"
        }
    }

    private static func friendlyAssetName(for assetId: String) -> String {
        if assetId == LocalVoiceCatalog.kokoro82mV10.id { return "Kokoro-82M" }
        if assetId == LocalVoiceCatalog.sileroVadV5.id { return "Silero VAD v5" }
        if assetId == LocalVoiceCatalog.misakiGoldJson.id || assetId == LocalVoiceCatalog.misakiSilverJson.id || assetId == "misaki-en-us.lex" {
            return "Misaki EN-US lexicon"
        }
        if assetId.hasPrefix("kokoro-voice-") {
            return "voice \(assetId.replacingOccurrences(of: "kokoro-voice-", with: ""))"
        }
        return assetId
    }

    private static func fileSize(at url: URL) -> Int64 {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? NSNumber else {
            return 0
        }
        return size.int64Value
    }
}

import Foundation
#if os(iOS)
import UIKit
#endif

/// Active runtime status snapshot exposed by `LocalInferenceCoordinator.status()`.
public struct LocalInferenceStatus: Codable, Sendable, Equatable {
    public let engineLinked: Bool
    public let engineReady: Bool
    public let supportsGPUOffload: Bool
    public let engineVersion: String
    public let activeModelId: String?
    public let activeStatus: String
    public let activeContextLength: Int
    public let loadedEmbeddingModelId: String?
    public let activeEmbeddingModelId: String?
    public let activeEmbeddingStatus: String
    public let activeStreamIds: [String]
    public let lastError: String?
    public let deviceRamMb: Int64
    public let freeDiskMb: Int64
    public let ramTier: LocalRamTier

    public init(
        engineLinked: Bool,
        engineReady: Bool,
        supportsGPUOffload: Bool,
        engineVersion: String,
        activeModelId: String?,
        activeStatus: String,
        activeContextLength: Int,
        loadedEmbeddingModelId: String?,
        activeEmbeddingModelId: String? = nil,
        activeEmbeddingStatus: String? = nil,
        activeStreamIds: [String],
        lastError: String?,
        deviceRamMb: Int64,
        freeDiskMb: Int64,
        ramTier: LocalRamTier
    ) {
        let resolvedEmbeddingId = activeEmbeddingModelId ?? loadedEmbeddingModelId
        self.engineLinked = engineLinked
        self.engineReady = engineReady
        self.supportsGPUOffload = supportsGPUOffload
        self.engineVersion = engineVersion
        self.activeModelId = activeModelId
        self.activeStatus = activeStatus
        self.activeContextLength = activeContextLength
        self.loadedEmbeddingModelId = resolvedEmbeddingId
        self.activeEmbeddingModelId = resolvedEmbeddingId
        self.activeEmbeddingStatus = activeEmbeddingStatus ?? (resolvedEmbeddingId != nil ? "ready" : "idle")
        self.activeStreamIds = activeStreamIds
        self.lastError = lastError
        self.deviceRamMb = deviceRamMb
        self.freeDiskMb = freeDiskMb
        self.ramTier = ramTier
    }
}

/// Catalog snapshot enriched with live active chat and embedding model slot identifiers.
public struct LocalCoordinatorCatalogSnapshot: Codable, Sendable, Equatable {
    public let defaultModelId: String
    public let defaultEmbeddingId: String
    public let activeModelId: String?
    public let activeEmbeddingModelId: String?
    public let deviceRamMb: Int64
    public let freeDiskMb: Int64
    public let ramTier: LocalRamTier
    public let models: [LocalCatalogModelInfo]

    public init(
        snapshot: LocalCatalogSnapshot,
        activeModelId: String?,
        activeEmbeddingModelId: String?
    ) {
        self.defaultModelId = snapshot.defaultModelId
        self.defaultEmbeddingId = snapshot.defaultEmbeddingId
        self.activeModelId = activeModelId
        self.activeEmbeddingModelId = activeEmbeddingModelId
        self.deviceRamMb = snapshot.deviceRamMb
        self.freeDiskMb = snapshot.freeDiskMb
        self.ramTier = snapshot.ramTier
        self.models = snapshot.models
    }
}

/// Result returned when activating a local GGUF model.
public struct LocalActivationResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let modelId: String
    public let activeStatus: String
    public let loadedContextLength: Int
    public let gpuLayers: Int32

    public init(
        ok: Bool,
        modelId: String,
        activeStatus: String,
        loadedContextLength: Int,
        gpuLayers: Int32
    ) {
        self.ok = ok
        self.modelId = modelId
        self.activeStatus = activeStatus
        self.loadedContextLength = loadedContextLength
        self.gpuLayers = gpuLayers
    }
}

/// Complete structured output from `LocalInferenceCoordinator.generateStream(...)`.
public struct LocalInferenceCompletion: Codable, Sendable, Equatable {
    public let streamId: String
    public let modelId: String
    public let text: String
    public let toolCalls: [LocalToolCall]
    public let finishReason: String
    public let usage: LocalTokenUsage
    public let aborted: Bool

    public init(
        streamId: String,
        modelId: String,
        text: String,
        toolCalls: [LocalToolCall],
        finishReason: String,
        usage: LocalTokenUsage,
        aborted: Bool
    ) {
        self.streamId = streamId
        self.modelId = modelId
        self.text = text
        self.toolCalls = toolCalls
        self.finishReason = finishReason
        self.usage = usage
        self.aborted = aborted
    }
}

/// Errors thrown by `LocalInferenceCoordinator`.
public enum LocalInferenceCoordinatorError: Error, LocalizedError, Sendable, Equatable {
    case unknownModel(String)
    case modelNotInstalled(String)
    case noActiveModel
    case wrongModelRole(expected: LocalModelRole, actual: LocalModelRole)

    public var errorDescription: String? {
        switch self {
        case .unknownModel(let id):
            return "Unknown local model id: \(id)"
        case .modelNotInstalled(let id):
            return "Local model '\(id)' is not downloaded yet"
        case .noActiveModel:
            return "No local model is currently active; call activate(modelId:) first"
        case .wrongModelRole(let expected, let actual):
            return "Expected a \(expected.rawValue) model, but got \(actual.rawValue)"
        }
    }
}

/// Unified `@MainActor` facade coordinating the SHA-256 GGUF catalog, resumable downloads,
/// Apple Metal `llama.cpp` inference, streaming cancellation, embeddings, and memory-pressure unloading.
@MainActor
public final class LocalInferenceCoordinator {
    public static let shared = LocalInferenceCoordinator()

    private let baseDirectory: URL
    private let downloader: LocalModelDownloader
    private let chatEngine: any LocalInferenceBackend
    private let embeddingEngine: any LocalInferenceBackend
    private let piiEngine: any LocalInferenceBackend

    private var activeModelInfo: LoadedLlamaModelInfo?
    private var loadedEmbeddingInfo: LoadedLlamaModelInfo?
    private var loadedPiiInfo: LoadedLlamaModelInfo?
    private var activeStatusLabel: String = "idle"
    private var activeEmbeddingStatusLabel: String = "idle"
    private var activePiiStatusLabel: String = "idle"
    private var lastErrorMessage: String?
    private var activeStreams: [String: (flag: LlamaAbortFlag, task: Task<Void, Never>?)] = [:]
    private var memoryWarningObserver: NSObjectProtocol?

    /// Identifier of the currently loaded chat model (e.g. `gemma-4-e2b-it-q4` or `qwen3.5-4b-q4`), if any.
    public var activeModelId: String? {
        activeModelInfo?.modelId
    }

    /// Identifier of the currently loaded concurrent embedding model (e.g. `bge-small-en-v1.5`), if any.
    public var activeEmbeddingModelId: String? {
        loadedEmbeddingInfo?.modelId
    }

    /// Identifier of the currently loaded concurrent on-device PII model (e.g. `nym-pii-multilingual-small`), if any.
    public var activePiiModelId: String? {
        loadedPiiInfo?.modelId
    }

    /// True only while the on-device PII detector model is actively loaded in memory.
    public var isPiiLoaded: Bool {
        loadedPiiInfo != nil
    }

    public init(
        baseDirectory: URL? = nil,
        downloader: LocalModelDownloader? = nil,
        chatEngine: LlamaMetalEngine = LlamaMetalEngine(),
        embeddingEngine: LlamaMetalEngine = LlamaMetalEngine(),
        piiEngine: LlamaMetalEngine = LlamaMetalEngine()
    ) {
        let root = baseDirectory ?? LocalLlmCatalog.defaultModelsDirectory()
        self.baseDirectory = root
        self.downloader = downloader ?? LocalModelDownloader(baseDirectory: root)
        self.chatEngine = chatEngine
        self.embeddingEngine = embeddingEngine
        self.piiEngine = piiEngine
        installMemoryWarningObserver()
    }

    internal init(
        baseDirectory: URL? = nil,
        downloader: LocalModelDownloader? = nil,
        chatBackend: any LocalInferenceBackend,
        embeddingBackend: any LocalInferenceBackend,
        piiBackend: any LocalInferenceBackend = LlamaMetalEngine()
    ) {
        let root = baseDirectory ?? LocalLlmCatalog.defaultModelsDirectory()
        self.baseDirectory = root
        self.downloader = downloader ?? LocalModelDownloader(baseDirectory: root)
        self.chatEngine = chatBackend
        self.embeddingEngine = embeddingBackend
        self.piiEngine = piiBackend
        installMemoryWarningObserver()
    }

    deinit {
        if let observer = memoryWarningObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    /// Returns live engine readiness, Metal capabilities, active chat & embedding slots, and host RAM/disk metrics.
    public func status() -> LocalInferenceStatus {
        let caps = LlamaMetalEngine.backendCapabilities()
        let ramMb = LocalLlmCatalog.physicalMemoryMb()
        let diskMb = LocalLlmCatalog.availableDiskSpaceMb(at: baseDirectory)
        return LocalInferenceStatus(
            engineLinked: caps.nativeEngineLinked,
            engineReady: caps.nativeEngineLinked && activeModelInfo != nil,
            supportsGPUOffload: caps.supportsGPUOffload,
            engineVersion: caps.engineVersion,
            activeModelId: activeModelInfo?.modelId,
            activeStatus: activeStatusLabel,
            activeContextLength: activeModelInfo?.contextLength ?? 0,
            loadedEmbeddingModelId: loadedEmbeddingInfo?.modelId,
            activeEmbeddingModelId: loadedEmbeddingInfo?.modelId,
            activeEmbeddingStatus: activeEmbeddingStatusLabel,
            activeStreamIds: Array(activeStreams.keys).sorted(),
            lastError: lastErrorMessage,
            deviceRamMb: ramMb,
            freeDiskMb: diskMb,
            ramTier: LocalLlmCatalog.ramTier(totalRamMb: ramMb)
        )
    }

    /// Returns the pinned GGUF catalog annotated with host RAM/disk eligibility, local install state,
    /// and live active chat (`activeModelId`) + embedding (`activeEmbeddingModelId`) slots.
    public func catalog() -> LocalCoordinatorCatalogSnapshot {
        LocalCoordinatorCatalogSnapshot(
            snapshot: LocalLlmCatalog.snapshot(baseDirectory: baseDirectory),
            activeModelId: activeModelInfo?.modelId,
            activeEmbeddingModelId: loadedEmbeddingInfo?.modelId
        )
    }

    /// Starts or resumes a download for `modelId` with live byte progress and streaming SHA-256 verification.
    /// Automatically warms the dedicated `embeddingEngine` slot when an embedding model finishes downloading,
    /// without unloading any active chat model.
    @discardableResult
    public func download(
        modelId: String,
        onProgress: LocalModelDownloader.ProgressHandler? = nil
    ) async throws -> URL {
        do {
            let url = try await downloader.download(modelId: modelId, onProgress: onProgress)
            lastErrorMessage = nil
            if let entry = LocalLlmCatalog.entry(id: modelId),
               entry.role == .embedding,
               loadedEmbeddingInfo == nil {
                _ = try? await activate(modelId: entry.id, verifyChecksum: false)
            }
            return url
        } catch {
            lastErrorMessage = error.localizedDescription
            throw error
        }
    }

    /// Cancels an active download while preserving partial bytes on disk for resume.
    @discardableResult
    public func cancelDownload(modelId: String) async -> Bool {
        await downloader.cancelDownload(modelId: modelId)
    }

    /// Verifies and loads an installed catalog model into its dedicated Apple Metal slot:
    /// chat models load into `chatEngine` (`activeModelId`), while embedding models load into
    /// `embeddingEngine` (`activeEmbeddingModelId`) without disturbing the other slot.
    @discardableResult
    public func activate(
        modelId: String,
        verifyChecksum: Bool = true
    ) async throws -> LocalActivationResult {
        guard let entry = LocalLlmCatalog.entry(id: modelId) else {
            throw LocalInferenceCoordinatorError.unknownModel(modelId)
        }
        let fileURL = LocalLlmCatalog.modelFileURL(for: entry, baseDirectory: baseDirectory)
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            throw LocalInferenceCoordinatorError.modelNotInstalled(modelId)
        }

        if verifyChecksum {
            try LocalModelDownloader.verifyFile(
                at: fileURL,
                expectedSHA256: entry.sha256,
                expectedSizeBytes: entry.sizeBytes
            )
        }

        let ramMb = LocalLlmCatalog.physicalMemoryMb()
        let recommendedCtx = LocalLlmCatalog.recommendedContextTokens(for: entry, totalRamMb: ramMb)

        do {
            let isPiiRole = (entry.role == .piiRouter || entry.role == .piiDetector)
            let engine: any LocalInferenceBackend = entry.role == .embedding
                ? embeddingEngine
                : (isPiiRole ? piiEngine : chatEngine)
            let loaded = try await engine.loadModel(
                path: fileURL.path,
                modelId: entry.id,
                family: entry.family,
                role: entry.role,
                contextLength: recommendedCtx,
                gpuLayers: nil
            )
            if entry.role == .embedding {
                loadedEmbeddingInfo = loaded
                activeEmbeddingStatusLabel = "ready"
            } else if isPiiRole {
                loadedPiiInfo = loaded
                activePiiStatusLabel = "ready"
            } else {
                activeModelInfo = loaded
                activeStatusLabel = "ready"
            }
            lastErrorMessage = nil
            return LocalActivationResult(
                ok: true,
                modelId: loaded.modelId,
                activeStatus: "ready",
                loadedContextLength: loaded.contextLength,
                gpuLayers: loaded.gpuLayers
            )
        } catch {
            if entry.role == .embedding {
                activeEmbeddingStatusLabel = "failed"
            } else if entry.role == .piiRouter || entry.role == .piiDetector {
                activePiiStatusLabel = "failed"
            } else {
                activeStatusLabel = "failed"
            }
            lastErrorMessage = error.localizedDescription
            throw error
        }
    }

    /// Ensures the dedicated embedding slot (`bge-small-en-v1.5`) is loaded if installed on disk,
    /// without disturbing the active chat model. Returns `true` when ready for `embed(text:)`.
    @discardableResult
    public func ensureEmbeddingModelLoaded(verifyChecksum: Bool = false) async -> Bool {
        if loadedEmbeddingInfo != nil {
            return true
        }
        let candidates = [LocalLlmCatalog.defaultEmbeddingModel] + LocalLlmCatalog.entries.filter {
            $0.role == .embedding && $0.id != LocalLlmCatalog.defaultEmbeddingId
        }
        for candidate in candidates {
            if LocalLlmCatalog.isInstalled(candidate, baseDirectory: baseDirectory) {
                if (try? await activate(modelId: candidate.id, verifyChecksum: verifyChecksum)) != nil {
                    return true
                }
            }
        }
        return false
    }

    /// Aborts active generation streams and unloads ONLY the chat model, keeping the compact embedding model warm.
    public func unloadChat() async {
        for (_, entry) in activeStreams {
            entry.flag.abort()
            entry.task?.cancel()
        }
        activeStreams.removeAll()
        await chatEngine.unload()
        activeModelInfo = nil
        activeStatusLabel = "idle"
    }

    /// Unloads ONLY the dedicated embedding model, keeping any active chat model resident.
    public func unloadEmbedding() async {
        await embeddingEngine.unload()
        loadedEmbeddingInfo = nil
        activeEmbeddingStatusLabel = "idle"
    }

    /// Ensures the dedicated PII detector slot is loaded if installed on disk,
    /// without disturbing the active chat or embedding model.
    @discardableResult
    public func ensurePiiModelLoaded(modelId: String? = nil, verifyChecksum: Bool = false) async -> Bool {
        if let loaded = loadedPiiInfo, modelId == nil || loaded.modelId == modelId {
            return true
        }
        let candidates: [LocalLlmCatalogEntry]
        if let requested = modelId, let entry = LocalLlmCatalog.entry(id: requested),
           entry.role == .piiDetector || entry.role == .piiRouter {
            candidates = [entry]
        } else {
            candidates = LocalLlmCatalog.entries.filter { $0.role == .piiDetector }
        }
        for candidate in candidates {
            if LocalLlmCatalog.isInstalled(candidate, baseDirectory: baseDirectory) {
                if (try? await activate(modelId: candidate.id, verifyChecksum: verifyChecksum)) != nil {
                    return true
                }
            }
        }
        return false
    }

    /// Unloads ONLY the dedicated PII model, keeping any active chat or embedding model resident.
    public func unloadPii() async {
        await piiEngine.unload()
        loadedPiiInfo = nil
        activePiiStatusLabel = "idle"
    }

    /// Aborts any active generation streams and unloads resident chat, embedding, and PII models from unified memory.
    public func unload() async {
        await unloadChat()
        await unloadEmbedding()
        await unloadPii()
    }

    /// Unloads (if active in its corresponding slot) and deletes an installed or partially downloaded model from disk.
    public func delete(modelId: String) async throws {
        guard let entry = LocalLlmCatalog.entry(id: modelId) else {
            throw LocalInferenceCoordinatorError.unknownModel(modelId)
        }
        if activeModelInfo?.modelId == entry.id {
            await unloadChat()
        }
        if loadedEmbeddingInfo?.modelId == entry.id {
            await unloadEmbedding()
        }
        if loadedPiiInfo?.modelId == entry.id {
            await unloadPii()
        }
        try await downloader.delete(modelId: entry.id)
    }

    /// Runs a streaming chat completion using the currently active chat model.
    public func generateStream(
        streamId: String = UUID().uuidString,
        systemPrompt: String,
        prompt: String,
        maxTokens: Int = 1_024,
        temperature: Double = 0.2,
        onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)? = nil
    ) async throws -> LocalInferenceCompletion {
        var messages: [LocalChatMessage] = []
        let trimmedSystem = systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedSystem.isEmpty {
            messages.append(LocalChatMessage(role: "system", content: trimmedSystem))
        }
        messages.append(LocalChatMessage(role: "user", content: prompt))
        return try await generateStream(
            streamId: streamId,
            messages: messages,
            tools: [],
            maxTokens: maxTokens,
            temperature: temperature,
            onDelta: onDelta
        )
    }

    /// Runs a multi-turn streaming chat completion with optional structured tool declarations.
    public func generateStream(
        streamId: String = UUID().uuidString,
        messages: [LocalChatMessage],
        tools: [LocalToolSpec] = [],
        maxTokens: Int = 1_024,
        temperature: Double = 0.2,
        onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)? = nil
    ) async throws -> LocalInferenceCompletion {
        guard let active = activeModelInfo else {
            throw LocalInferenceCoordinatorError.noActiveModel
        }

        let formattedPrompt = LocalChatTemplate.formatPrompt(
            familyOrModelId: active.family.rawValue,
            messages: messages,
            tools: tools
        )
        let stopSequences = LocalChatTemplate.stopSequences(for: active.family.rawValue)
        let allowedTools: Set<String>? = tools.isEmpty ? nil : Set(tools.map(\.name))

        let abortFlag = LlamaAbortFlag()
        activeStreams[streamId] = (flag: abortFlag, task: nil)
        defer { activeStreams.removeValue(forKey: streamId) }

        do {
            let safeTemperature = temperature.isFinite ? max(0.0, min(2.0, temperature)) : 0.0
            let raw = try await chatEngine.generateStream(
                prompt: formattedPrompt,
                stopSequences: stopSequences,
                maxTokens: maxTokens,
                temperature: safeTemperature,
                topP: 0.9,
                topK: 40,
                abortFlag: abortFlag,
                onDelta: onDelta
            )
            let parsed = LocalChatTemplate.parseOutput(
                familyOrModelId: active.family.rawValue,
                rawOutput: raw.rawText,
                allowedToolNames: allowedTools,
                promptTokens: raw.promptTokens,
                completionTokens: raw.completionTokens
            )
            lastErrorMessage = nil
            return LocalInferenceCompletion(
                streamId: streamId,
                modelId: active.modelId,
                text: parsed.text,
                toolCalls: parsed.toolCalls,
                finishReason: raw.aborted ? "aborted" : parsed.finishReason,
                usage: parsed.usage,
                aborted: raw.aborted
            )
        } catch {
            lastErrorMessage = error.localizedDescription
            throw error
        }
    }

    /// Aborts an in-flight generation stream identified by `streamId`.
    public func abort(streamId: String) async {
        guard let entry = activeStreams[streamId] else { return }
        entry.flag.abort()
        entry.task?.cancel()
    }

    /// Computes an L2-normalized embedding vector for `text` using the dedicated `embeddingEngine` slot.
    /// Automatically loads `bge-small-en-v1.5` (if downloaded on disk) without unloading the active chat model.
    public func embed(text: String) async throws -> [Float] {
        if loadedEmbeddingInfo == nil {
            let defaultEmbed = LocalLlmCatalog.defaultEmbeddingModel
            let candidates = [defaultEmbed] + LocalLlmCatalog.entries.filter {
                $0.role == .embedding && $0.id != defaultEmbed.id
            }
            if let installed = candidates.first(where: { LocalLlmCatalog.isInstalled($0, baseDirectory: baseDirectory) }) {
                _ = try await activate(modelId: installed.id, verifyChecksum: false)
            } else {
                throw LocalInferenceCoordinatorError.modelNotInstalled(defaultEmbed.id)
            }
        }
        do {
            let vector = try await embeddingEngine.embed(text: text)
            lastErrorMessage = nil
            return vector
        } catch {
            lastErrorMessage = error.localizedDescription
            throw error
        }
    }

    private func installMemoryWarningObserver() {
        #if os(iOS)
        memoryWarningObserver = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                await self?.unload()
            }
        }
        #endif
    }
}

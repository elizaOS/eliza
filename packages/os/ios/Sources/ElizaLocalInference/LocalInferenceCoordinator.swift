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
        activeStreamIds: [String],
        lastError: String?,
        deviceRamMb: Int64,
        freeDiskMb: Int64,
        ramTier: LocalRamTier
    ) {
        self.engineLinked = engineLinked
        self.engineReady = engineReady
        self.supportsGPUOffload = supportsGPUOffload
        self.engineVersion = engineVersion
        self.activeModelId = activeModelId
        self.activeStatus = activeStatus
        self.activeContextLength = activeContextLength
        self.loadedEmbeddingModelId = loadedEmbeddingModelId
        self.activeStreamIds = activeStreamIds
        self.lastError = lastError
        self.deviceRamMb = deviceRamMb
        self.freeDiskMb = freeDiskMb
        self.ramTier = ramTier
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
    private let chatEngine: LlamaMetalEngine
    private let embeddingEngine: LlamaMetalEngine

    private var activeModelInfo: LoadedLlamaModelInfo?
    private var loadedEmbeddingInfo: LoadedLlamaModelInfo?
    private var activeStatusLabel: String = "idle"
    private var lastErrorMessage: String?
    private var activeStreams: [String: (flag: LlamaAbortFlag, task: Task<Void, Never>?)] = [:]
    private var memoryWarningObserver: NSObjectProtocol?

    public init(
        baseDirectory: URL? = nil,
        downloader: LocalModelDownloader? = nil,
        chatEngine: LlamaMetalEngine = LlamaMetalEngine(),
        embeddingEngine: LlamaMetalEngine = LlamaMetalEngine()
    ) {
        let root = baseDirectory ?? LocalLlmCatalog.defaultModelsDirectory()
        self.baseDirectory = root
        self.downloader = downloader ?? LocalModelDownloader(baseDirectory: root)
        self.chatEngine = chatEngine
        self.embeddingEngine = embeddingEngine
        installMemoryWarningObserver()
    }

    deinit {
        if let observer = memoryWarningObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    /// Returns live engine readiness, Metal capabilities, active model, and host RAM/disk metrics.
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
            activeStreamIds: Array(activeStreams.keys).sorted(),
            lastError: lastErrorMessage,
            deviceRamMb: ramMb,
            freeDiskMb: diskMb,
            ramTier: LocalLlmCatalog.ramTier(totalRamMb: ramMb)
        )
    }

    /// Returns the pinned GGUF catalog annotated with host RAM/disk eligibility and local install state.
    public func catalog() -> LocalCatalogSnapshot {
        LocalLlmCatalog.snapshot(baseDirectory: baseDirectory)
    }

    /// Starts or resumes a download for `modelId` with live byte progress and streaming SHA-256 verification.
    @discardableResult
    public func download(
        modelId: String,
        onProgress: LocalModelDownloader.ProgressHandler? = nil
    ) async throws -> URL {
        do {
            let url = try await downloader.download(modelId: modelId, onProgress: onProgress)
            lastErrorMessage = nil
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

    /// Verifies and loads an installed catalog model into the Apple Metal engine.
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
            let engine = entry.role == .embedding ? embeddingEngine : chatEngine
            let loaded = try await engine.loadModel(
                path: fileURL.path,
                modelId: entry.id,
                family: entry.family,
                role: entry.role,
                contextLength: recommendedCtx
            )
            if entry.role == .embedding {
                loadedEmbeddingInfo = loaded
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
            if entry.role != .embedding {
                activeStatusLabel = "failed"
            }
            lastErrorMessage = error.localizedDescription
            throw error
        }
    }

    /// Aborts any active generation streams and unloads resident models from unified memory.
    public func unload() async {
        for (_, entry) in activeStreams {
            entry.flag.abort()
            entry.task?.cancel()
        }
        activeStreams.removeAll()
        await chatEngine.unload()
        await embeddingEngine.unload()
        activeModelInfo = nil
        loadedEmbeddingInfo = nil
        activeStatusLabel = "idle"
    }

    /// Unloads (if active) and deletes an installed or partially downloaded model from disk.
    public func delete(modelId: String) async throws {
        guard let entry = LocalLlmCatalog.entry(id: modelId) else {
            throw LocalInferenceCoordinatorError.unknownModel(modelId)
        }
        if activeModelInfo?.modelId == entry.id {
            await chatEngine.unload()
            activeModelInfo = nil
            activeStatusLabel = "idle"
        }
        if loadedEmbeddingInfo?.modelId == entry.id {
            await embeddingEngine.unload()
            loadedEmbeddingInfo = nil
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
            let raw = try await chatEngine.generateStream(
                prompt: formattedPrompt,
                stopSequences: stopSequences,
                maxTokens: maxTokens,
                temperature: temperature,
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

    /// Computes an L2-normalized embedding vector for `text`.
    /// Automatically loads `bge-small-en-v1.5` if installed and no embedding model is loaded yet.
    public func embed(text: String) async throws -> [Float] {
        if loadedEmbeddingInfo == nil {
            let defaultEmbed = LocalLlmCatalog.defaultEmbeddingModel
            if LocalLlmCatalog.isInstalled(defaultEmbed, baseDirectory: baseDirectory) {
                _ = try await activate(modelId: defaultEmbed.id, verifyChecksum: false)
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

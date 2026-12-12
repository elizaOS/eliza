import Foundation

#if canImport(ElizaLlama)
import ElizaLlama
#endif

/// Thread-safe cooperative abort flag shared between Swift Tasks, `abort(streamId:)`,
/// and llama.cpp's C `ggml_abort_callback`.
public final class LlamaAbortFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var aborted = false

    public init() {}

    public func abort() {
        lock.lock()
        aborted = true
        lock.unlock()
    }

    public func reset() {
        lock.lock()
        aborted = false
        lock.unlock()
    }

    public var isAborted: Bool {
        lock.lock()
        defer { lock.unlock() }
        return aborted
    }
}

/// Runtime capabilities probed from the linked Apple Metal `ElizaLlama.xcframework`.
public struct LlamaBackendCapabilities: Codable, Sendable, Equatable {
    public let nativeEngineLinked: Bool
    public let supportsGPUOffload: Bool
    public let maxDevices: Int
    public let engineVersion: String
    public let systemInfo: String

    public init(
        nativeEngineLinked: Bool,
        supportsGPUOffload: Bool,
        maxDevices: Int,
        engineVersion: String,
        systemInfo: String
    ) {
        self.nativeEngineLinked = nativeEngineLinked
        self.supportsGPUOffload = supportsGPUOffload
        self.maxDevices = maxDevices
        self.engineVersion = engineVersion
        self.systemInfo = systemInfo
    }
}

/// Raw token generation output returned by `LlamaMetalEngine` prior to chat/tool-call parsing.
public struct LlamaRawGenerationResult: Sendable, Equatable {
    public let rawText: String
    public let promptTokens: Int
    public let completionTokens: Int
    public let aborted: Bool
    public let stoppedBySequence: Bool

    public init(
        rawText: String,
        promptTokens: Int,
        completionTokens: Int,
        aborted: Bool,
        stoppedBySequence: Bool
    ) {
        self.rawText = rawText
        self.promptTokens = promptTokens
        self.completionTokens = completionTokens
        self.aborted = aborted
        self.stoppedBySequence = stoppedBySequence
    }
}

/// Metadata for the currently resident GGUF model inside `LlamaMetalEngine`.
public struct LoadedLlamaModelInfo: Codable, Sendable, Equatable {
    public let modelId: String
    public let filePath: String
    public let family: LocalModelFamily
    public let role: LocalModelRole
    public let contextLength: Int
    public let gpuLayers: Int32
    public let embeddingDimensions: Int

    public init(
        modelId: String,
        filePath: String,
        family: LocalModelFamily,
        role: LocalModelRole,
        contextLength: Int,
        gpuLayers: Int32,
        embeddingDimensions: Int
    ) {
        self.modelId = modelId
        self.filePath = filePath
        self.family = family
        self.role = role
        self.contextLength = contextLength
        self.gpuLayers = gpuLayers
        self.embeddingDimensions = embeddingDimensions
    }
}

/// Errors thrown by `LlamaMetalEngine`.
public enum LlamaMetalEngineError: Error, LocalizedError, Sendable, Equatable {
    case nativeEngineUnavailable
    case modelFileMissing(String)
    case modelNotLoaded
    case modelLoadFailed(String)
    case contextCreationFailed(String)
    case tokenizationFailed(String)
    case decodeFailed(Int32)
    case embeddingFailed(String)
    case aborted

    public var errorDescription: String? {
        switch self {
        case .nativeEngineUnavailable:
            return "ElizaLlama.xcframework is not linked. Run packages/os/ios/scripts/build-apple-xcframework.sh to compile the Metal engine."
        case .modelFileMissing(let path):
            return "Local GGUF model file not found at \(path)"
        case .modelNotLoaded:
            return "No local GGUF model is currently loaded"
        case .modelLoadFailed(let path):
            return "llama.cpp failed to load GGUF model at \(path)"
        case .contextCreationFailed(let reason):
            return "llama.cpp failed to initialize inference context: \(reason)"
        case .tokenizationFailed(let reason):
            return "llama.cpp tokenization failed: \(reason)"
        case .decodeFailed(let code):
            return "llama.cpp decode failed with status \(code)"
        case .embeddingFailed(let reason):
            return "llama.cpp embedding extraction failed: \(reason)"
        case .aborted:
            return "Local inference generation was aborted"
        }
    }
}

#if canImport(ElizaLlama)
private let llamaAbortCallbackTrampoline: ggml_abort_callback = { userData in
    guard let userData else { return false }
    let flag = Unmanaged<LlamaAbortFlag>.fromOpaque(userData).takeUnretainedValue()
    return flag.isAborted
}

private enum LlamaBackendBootstrap {
    private static let lock = NSLock()
    private static var initialized = false

    static func ensureInitialized() {
        lock.lock()
        defer { lock.unlock() }
        guard !initialized else { return }
        llama_backend_init()
        initialized = true
    }
}
#endif

/// Internal abstraction over `LlamaMetalEngine` enabling deterministic multi-slot coordinator tests
/// without requiring multi-gigabyte GGUF model fixtures on disk.
internal protocol LocalInferenceBackend: Sendable {
    func currentModel() async -> LoadedLlamaModelInfo?
    @discardableResult
    func loadModel(
        path: String,
        modelId: String,
        family: LocalModelFamily,
        role: LocalModelRole,
        contextLength: Int,
        gpuLayers: Int32?
    ) async throws -> LoadedLlamaModelInfo
    func unload() async
    func generateStream(
        prompt: String,
        stopSequences: [String],
        maxTokens: Int,
        temperature: Double,
        topP: Double,
        topK: Int,
        abortFlag: LlamaAbortFlag?,
        onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)?
    ) async throws -> LlamaRawGenerationResult
    func embed(text: String) async throws -> [Float]
}

/// Actor wrapping the pinned `elizaOS/llama.cpp` Apple Metal C API for on-device chat generation and embeddings.
public actor LlamaMetalEngine: LocalInferenceBackend {
    /// True when compiled and linked against `ElizaLlama.xcframework`.
    public static var isNativeEngineLinked: Bool {
        #if canImport(ElizaLlama)
        return true
        #else
        return false
        #endif
    }

    /// Initializes the llama.cpp backend (idempotently) and probes Metal GPU offload capabilities.
    public static func backendCapabilities() -> LlamaBackendCapabilities {
        #if canImport(ElizaLlama)
        LlamaBackendBootstrap.ensureInitialized()
        let gpuOffload = llama_supports_gpu_offload()
        let maxDevices = Int(llama_max_devices())
        let version = llama_version().map { String(cString: $0) } ?? "unknown"
        let sysInfo = llama_print_system_info().map { String(cString: $0) } ?? ""
        return LlamaBackendCapabilities(
            nativeEngineLinked: true,
            supportsGPUOffload: gpuOffload,
            maxDevices: maxDevices,
            engineVersion: version,
            systemInfo: sysInfo
        )
        #else
        return LlamaBackendCapabilities(
            nativeEngineLinked: false,
            supportsGPUOffload: false,
            maxDevices: 0,
            engineVersion: "unlinked",
            systemInfo: ""
        )
        #endif
    }

    private var loadedInfo: LoadedLlamaModelInfo?

    #if canImport(ElizaLlama)
    private var modelPtr: OpaquePointer?
    private var contextPtr: OpaquePointer?
    #endif

    public init() {}

    deinit {
        #if canImport(ElizaLlama)
        if let ctx = contextPtr {
            llama_free(ctx)
        }
        if let model = modelPtr {
            llama_model_free(model)
        }
        #endif
    }

    /// Returns metadata for the currently loaded model, or nil if idle.
    public func currentModel() -> LoadedLlamaModelInfo? {
        loadedInfo
    }

    /// Loads a GGUF model from disk into Metal/CPU memory and creates its reusable inference context.
    @discardableResult
    public func loadModel(
        path: String,
        modelId: String,
        family: LocalModelFamily,
        role: LocalModelRole = .chat,
        contextLength: Int = 4_096,
        gpuLayers: Int32? = nil
    ) throws -> LoadedLlamaModelInfo {
        #if canImport(ElizaLlama)
        guard FileManager.default.fileExists(atPath: path) else {
            throw LlamaMetalEngineError.modelFileMissing(path)
        }

        LlamaBackendBootstrap.ensureInitialized()
        unload()

        var modelParams = llama_model_default_params()
        let effectiveGpuLayers: Int32
        if let gpuLayers {
            effectiveGpuLayers = gpuLayers
        } else {
            #if targetEnvironment(simulator)
            effectiveGpuLayers = 0
            #else
            effectiveGpuLayers = llama_supports_gpu_offload() ? 99 : 0
            #endif
        }
        modelParams.n_gpu_layers = effectiveGpuLayers

        guard let model = path.withCString({ llama_model_load_from_file($0, modelParams) }) else {
            throw LlamaMetalEngineError.modelLoadFailed(path)
        }

        let trainCtx = max(512, Int(llama_model_n_ctx_train(model)))
        let effectiveCtx = max(256, min(contextLength, trainCtx))
        let batchSize = min(512, effectiveCtx)
        let threadCount = max(1, min(8, ProcessInfo.processInfo.activeProcessorCount - 1))

        var ctxParams = llama_context_default_params()
        ctxParams.n_ctx = UInt32(effectiveCtx)
        ctxParams.n_batch = UInt32(batchSize)
        ctxParams.n_ubatch = UInt32(batchSize)
        ctxParams.n_threads = Int32(threadCount)
        ctxParams.n_threads_batch = Int32(threadCount)
        let isEncoderRole = (role == .embedding || role == .piiRouter || role == .piiDetector)
        ctxParams.embeddings = isEncoderRole
        if role == .embedding {
            ctxParams.pooling_type = LLAMA_POOLING_TYPE_UNSPECIFIED
            ctxParams.attention_type = LLAMA_ATTENTION_TYPE_UNSPECIFIED
        } else if role == .piiRouter {
            ctxParams.pooling_type = LLAMA_POOLING_TYPE_RANK
            ctxParams.attention_type = LLAMA_ATTENTION_TYPE_NON_CAUSAL
        } else if role == .piiDetector {
            ctxParams.pooling_type = LLAMA_POOLING_TYPE_NONE
            ctxParams.attention_type = LLAMA_ATTENTION_TYPE_NON_CAUSAL
        }
        ctxParams.offload_kqv = (effectiveGpuLayers != 0)
        ctxParams.no_perf = true

        guard let ctx = llama_init_from_model(model, ctxParams) else {
            llama_model_free(model)
            throw LlamaMetalEngineError.contextCreationFailed("llama_init_from_model returned NULL")
        }

        let embdDims = Int(llama_model_n_embd(model))
        let actualCtx = Int(llama_n_ctx(ctx))

        self.modelPtr = model
        self.contextPtr = ctx
        let info = LoadedLlamaModelInfo(
            modelId: modelId,
            filePath: path,
            family: family,
            role: role,
            contextLength: actualCtx,
            gpuLayers: effectiveGpuLayers,
            embeddingDimensions: embdDims
        )
        self.loadedInfo = info
        return info
        #else
        throw LlamaMetalEngineError.nativeEngineUnavailable
        #endif
    }

    /// Releases the loaded context and model weights from unified memory.
    public func unload() {
        #if canImport(ElizaLlama)
        if let ctx = contextPtr {
            llama_set_abort_callback(ctx, nil, nil)
            llama_free(ctx)
            contextPtr = nil
        }
        if let model = modelPtr {
            llama_model_free(model)
            modelPtr = nil
        }
        #endif
        loadedInfo = nil
    }

    /// Generates a streaming completion for an already-formatted prompt string.
    public func generateStream(
        prompt: String,
        stopSequences: [String] = [],
        maxTokens: Int = 1_024,
        temperature: Double = 0.2,
        topP: Double = 0.9,
        topK: Int = 40,
        abortFlag: LlamaAbortFlag? = nil,
        onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)? = nil
    ) async throws -> LlamaRawGenerationResult {
        #if canImport(ElizaLlama)
        guard let model = modelPtr, let ctx = contextPtr else {
            throw LlamaMetalEngineError.modelNotLoaded
        }
        guard let vocab = llama_model_get_vocab(model) else {
            throw LlamaMetalEngineError.tokenizationFailed("llama_model_get_vocab returned NULL")
        }

        let flag = abortFlag ?? LlamaAbortFlag()
        let retainedFlag = Unmanaged.passRetained(flag)
        llama_set_abort_callback(ctx, llamaAbortCallbackTrampoline, retainedFlag.toOpaque())
        defer {
            llama_set_abort_callback(ctx, nil, nil)
            retainedFlag.release()
        }

        if let memory = llama_get_memory(ctx) {
            llama_memory_clear(memory, true)
        }

        let promptTokens = try tokenize(prompt, vocab: vocab, addSpecial: true, parseSpecial: true)
        guard !promptTokens.isEmpty else {
            return LlamaRawGenerationResult(
                rawText: "",
                promptTokens: 0,
                completionTokens: 0,
                aborted: false,
                stoppedBySequence: false
            )
        }

        let nCtx = Int(llama_n_ctx(ctx))
        let maxPrompt = max(1, nCtx - 16)
        let clippedPrompt = promptTokens.count > maxPrompt
            ? Array(promptTokens.suffix(maxPrompt))
            : promptTokens

        let nBatch = max(1, Int(llama_n_batch(ctx)))
        var batch = llama_batch_init(Int32(nBatch), 0, 1)
        defer { llama_batch_free(batch) }

        // Prefill prompt in n_batch-sized chunks.
        var pos = 0
        while pos < clippedPrompt.count {
            if Task.isCancelled || flag.isAborted {
                flag.abort()
                return LlamaRawGenerationResult(
                    rawText: "",
                    promptTokens: clippedPrompt.count,
                    completionTokens: 0,
                    aborted: true,
                    stoppedBySequence: false
                )
            }
            let chunkEnd = min(pos + nBatch, clippedPrompt.count)
            let chunkCount = chunkEnd - pos
            batch.n_tokens = Int32(chunkCount)
            for i in 0..<chunkCount {
                batch.token[i] = clippedPrompt[pos + i]
                batch.pos[i] = Int32(pos + i)
                batch.n_seq_id[i] = 1
                if let seqIds = batch.seq_id[i] {
                    seqIds[0] = 0
                }
                batch.logits[i] = (pos + i == clippedPrompt.count - 1) ? 1 : 0
            }
            let rc = llama_decode(ctx, batch)
            if rc == 2 || Task.isCancelled || flag.isAborted {
                flag.abort()
                return LlamaRawGenerationResult(
                    rawText: "",
                    promptTokens: clippedPrompt.count,
                    completionTokens: 0,
                    aborted: true,
                    stoppedBySequence: false
                )
            }
            if rc != 0 {
                throw LlamaMetalEngineError.decodeFailed(rc)
            }
            pos = chunkEnd
        }

        // Build sampler chain.
        let chainParams = llama_sampler_chain_default_params()
        guard let sampler = llama_sampler_chain_init(chainParams) else {
            throw LlamaMetalEngineError.contextCreationFailed("llama_sampler_chain_init returned NULL")
        }
        defer { llama_sampler_free(sampler) }

        let clampedTemp = Self.normalizedTemperature(temperature)
        if Self.shouldUseGreedySampling(temperature: temperature) {
            llama_sampler_chain_add(sampler, llama_sampler_init_greedy())
        } else {
            if topK > 0 {
                llama_sampler_chain_add(sampler, llama_sampler_init_top_k(Int32(topK)))
            }
            let clampedTopP = Float(max(0.05, min(1.0, topP)))
            llama_sampler_chain_add(sampler, llama_sampler_init_top_p(clampedTopP, 1))
            llama_sampler_chain_add(sampler, llama_sampler_init_temp(clampedTemp))
            llama_sampler_chain_add(sampler, llama_sampler_init_dist(UInt32.random(in: 1...UInt32.max)))
        }

        let maxGen = max(1, min(maxTokens, max(1, nCtx - clippedPrompt.count)))
        let maxStopLen = stopSequences.map(\.count).max() ?? 0

        var generatedBytes: [UInt8] = []
        var rawAccumulated = ""
        var emittedText = ""
        var completionCount = 0
        var aborted = false
        var stoppedBySequence = false

        for _ in 0..<maxGen {
            if Task.isCancelled || flag.isAborted {
                flag.abort()
                aborted = true
                break
            }

            let nextToken = llama_sampler_sample(sampler, ctx, -1)
            if llama_vocab_is_eog(vocab, nextToken) {
                break
            }

            completionCount += 1
            let pieceBytes = tokenToBytes(nextToken, vocab: vocab)
            generatedBytes.append(contentsOf: pieceBytes)

            let decoded = extractValidUTF8Prefix(from: &generatedBytes)
            if !decoded.isEmpty {
                rawAccumulated += decoded

                // Check whether any stop sequence appeared.
                if let stopRange = earliestStopRange(in: rawAccumulated, stopSequences: stopSequences) {
                    let cleanFinal = String(rawAccumulated[..<stopRange.lowerBound])
                    if cleanFinal.count > emittedText.count {
                        let delta = String(cleanFinal.dropFirst(emittedText.count))
                        emittedText = cleanFinal
                        await onDelta?(delta, emittedText)
                    }
                    rawAccumulated = cleanFinal
                    stoppedBySequence = true
                    break
                }

                // Hold back up to `maxStopLen` trailing characters so partial stop markers do not stream out.
                let safeEmitCount = max(0, rawAccumulated.count - maxStopLen)
                if safeEmitCount > emittedText.count {
                    let safePrefix = String(rawAccumulated.prefix(safeEmitCount))
                    let delta = String(safePrefix.dropFirst(emittedText.count))
                    emittedText = safePrefix
                    if !delta.isEmpty {
                        await onDelta?(delta, emittedText)
                    }
                }
            }

            // Advance decoder by 1 token.
            batch.n_tokens = 1
            batch.token[0] = nextToken
            batch.pos[0] = Int32(pos)
            batch.n_seq_id[0] = 1
            if let seqIds = batch.seq_id[0] {
                seqIds[0] = 0
            }
            batch.logits[0] = 1
            pos += 1

            let rc = llama_decode(ctx, batch)
            if rc == 2 || Task.isCancelled || flag.isAborted {
                flag.abort()
                aborted = true
                break
            }
            if rc != 0 {
                throw LlamaMetalEngineError.decodeFailed(rc)
            }
        }

        // Flush any remaining held-back characters (excluding stop markers).
        if !aborted && !stoppedBySequence {
            if !generatedBytes.isEmpty {
                rawAccumulated += String(decoding: generatedBytes, as: UTF8.self)
                generatedBytes.removeAll()
            }
            if rawAccumulated.count > emittedText.count {
                let delta = String(rawAccumulated.dropFirst(emittedText.count))
                emittedText = rawAccumulated
                if !delta.isEmpty {
                    await onDelta?(delta, emittedText)
                }
            }
        }

        return LlamaRawGenerationResult(
            rawText: rawAccumulated,
            promptTokens: clippedPrompt.count,
            completionTokens: completionCount,
            aborted: aborted,
            stoppedBySequence: stoppedBySequence
        )
        #else
        throw LlamaMetalEngineError.nativeEngineUnavailable
        #endif
    }

    /// Computes an L2-normalized embedding vector for `text` using the currently loaded embedding model.
    public func embed(text: String) throws -> [Float] {
        #if canImport(ElizaLlama)
        guard let model = modelPtr, let ctx = contextPtr else {
            throw LlamaMetalEngineError.modelNotLoaded
        }
        guard let vocab = llama_model_get_vocab(model) else {
            throw LlamaMetalEngineError.tokenizationFailed("llama_model_get_vocab returned NULL")
        }

        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw LlamaMetalEngineError.embeddingFailed("Input text is empty")
        }

        if let memory = llama_get_memory(ctx) {
            llama_memory_clear(memory, true)
        }
        llama_set_embeddings(ctx, true)

        let tokens = try tokenize(trimmed, vocab: vocab, addSpecial: true, parseSpecial: false)
        guard !tokens.isEmpty else {
            throw LlamaMetalEngineError.embeddingFailed("Input text produced zero tokens")
        }

        let nCtx = max(1, Int(llama_n_ctx(ctx)))
        let nBatch = max(1, Int(llama_n_batch(ctx)))
        let clipped = Array(tokens.prefix(min(nCtx, nBatch)))

        var batch = llama_batch_init(Int32(clipped.count), 0, 1)
        defer { llama_batch_free(batch) }

        batch.n_tokens = Int32(clipped.count)
        for i in 0..<clipped.count {
            batch.token[i] = clipped[i]
            batch.pos[i] = Int32(i)
            batch.n_seq_id[i] = 1
            if let seqIds = batch.seq_id[i] {
                seqIds[0] = 0
            }
            batch.logits[i] = 1
        }

        let hasEncoder = llama_model_has_encoder(model)
        let hasDecoder = llama_model_has_decoder(model)
        let rc: Int32
        if hasEncoder && !hasDecoder {
            rc = llama_encode(ctx, batch)
        } else {
            rc = llama_decode(ctx, batch)
        }
        if rc != 0 {
            throw LlamaMetalEngineError.decodeFailed(rc)
        }

        let nEmbd = Int(llama_model_n_embd(model))
        guard nEmbd > 0 else {
            throw LlamaMetalEngineError.embeddingFailed("Model reported invalid embedding dimension \(nEmbd)")
        }

        let ptr: UnsafeMutablePointer<Float>?
        if llama_pooling_type(ctx) != LLAMA_POOLING_TYPE_NONE {
            ptr = llama_get_embeddings_seq(ctx, 0) ?? llama_get_embeddings_ith(ctx, -1) ?? llama_get_embeddings(ctx)
        } else {
            ptr = llama_get_embeddings_ith(ctx, Int32(clipped.count - 1)) ?? llama_get_embeddings(ctx)
        }
        guard let embdPtr = ptr else {
            throw LlamaMetalEngineError.embeddingFailed("llama_get_embeddings returned NULL")
        }

        let raw = Array(UnsafeBufferPointer(start: embdPtr, count: nEmbd))
        return Self.l2Normalize(raw)
        #else
        throw LlamaMetalEngineError.nativeEngineUnavailable
        #endif
    }

    // MARK: - Helpers

    #if canImport(ElizaLlama)
    private func tokenize(
        _ text: String,
        vocab: OpaquePointer,
        addSpecial: Bool,
        parseSpecial: Bool
    ) throws -> [llama_token] {
        let utf8 = Array(text.utf8)
        let initialCap = max(16, utf8.count + 8)
        var tokens = [llama_token](repeating: 0, count: initialCap)

        let count = utf8.withUnsafeBufferPointer { buf -> Int32 in
            buf.baseAddress?.withMemoryRebound(to: CChar.self, capacity: buf.count) { cPtr in
                llama_tokenize(
                    vocab,
                    cPtr,
                    Int32(buf.count),
                    &tokens,
                    Int32(tokens.count),
                    addSpecial,
                    parseSpecial
                )
            } ?? 0
        }

        if count >= 0 {
            return Array(tokens.prefix(Int(count)))
        }
        if count == Int32.min {
            throw LlamaMetalEngineError.tokenizationFailed("Tokenization overflow")
        }

        let needed = Int(-count)
        tokens = [llama_token](repeating: 0, count: needed)
        let retry = utf8.withUnsafeBufferPointer { buf -> Int32 in
            buf.baseAddress?.withMemoryRebound(to: CChar.self, capacity: buf.count) { cPtr in
                llama_tokenize(
                    vocab,
                    cPtr,
                    Int32(buf.count),
                    &tokens,
                    Int32(tokens.count),
                    addSpecial,
                    parseSpecial
                )
            } ?? 0
        }
        guard retry >= 0 else {
            throw LlamaMetalEngineError.tokenizationFailed("Retry failed with status \(retry)")
        }
        return Array(tokens.prefix(Int(retry)))
    }

    private func tokenToBytes(_ token: llama_token, vocab: OpaquePointer) -> [UInt8] {
        var buf = [CChar](repeating: 0, count: 64)
        var n = llama_token_to_piece(vocab, token, &buf, Int32(buf.count), 0, false)
        if n < 0 {
            buf = [CChar](repeating: 0, count: Int(-n))
            n = llama_token_to_piece(vocab, token, &buf, Int32(buf.count), 0, false)
        }
        guard n > 0 else { return [] }
        return buf.prefix(Int(n)).map { UInt8(bitPattern: $0) }
    }
    #endif

    private func extractValidUTF8Prefix(from bytes: inout [UInt8]) -> String {
        guard !bytes.isEmpty else { return "" }
        // Fast path: entire buffer is valid UTF-8.
        if let full = String(bytes: bytes, encoding: .utf8) {
            bytes.removeAll(keepingCapacity: true)
            return full
        }
        // Trim up to 3 trailing incomplete continuation/lead bytes of a split multi-byte sequence.
        let maxTrim = min(3, bytes.count)
        for trim in 1...maxTrim {
            let prefixLen = bytes.count - trim
            if prefixLen == 0 {
                return ""
            }
            if let valid = String(bytes: bytes[..<prefixLen], encoding: .utf8) {
                bytes.removeFirst(prefixLen)
                return valid
            }
        }
        // Fallback: lossy decode so invalid byte sequences never stall streaming.
        let fallback = String(decoding: bytes, as: UTF8.self)
        bytes.removeAll(keepingCapacity: true)
        return fallback
    }

    private func earliestStopRange(in text: String, stopSequences: [String]) -> Range<String.Index>? {
        var earliest: Range<String.Index>?
        for stop in stopSequences where !stop.isEmpty {
            if let range = text.range(of: stop) {
                if earliest == nil || range.lowerBound < earliest!.lowerBound {
                    earliest = range
                }
            }
        }
        return earliest
    }

    internal static func normalizedTemperature(_ temperature: Double) -> Float {
        guard temperature.isFinite else { return 0.0 }
        return Float(max(0.0, min(2.0, temperature)))
    }

    internal static func shouldUseGreedySampling(temperature: Double) -> Bool {
        normalizedTemperature(temperature) <= 0.01
    }

    internal static func l2Normalize(_ vector: [Float]) -> [Float] {
        var sumSq: Double = 0
        for v in vector {
            sumSq += Double(v) * Double(v)
        }
        guard sumSq > 1e-12 else { return vector }
        let invNorm = Float(1.0 / sqrt(sumSq))
        return vector.map { $0 * invNorm }
    }
}

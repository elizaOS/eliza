import Foundation
#if ELIZA_VOICE_LINKED
import CElizaVoice
#endif

/// Errors raised by `LocalNeuralTtsEngine`.
public enum LocalNeuralTtsError: Error, LocalizedError, Sendable, Equatable {
    case nativeLibraryNotLinked
    case notLoaded
    case emptyInput
    case loadFailed(String)
    case g2pFailed(String)
    case synthesisFailed(String)
    case cancelled

    public var errorDescription: String? {
        switch self {
        case .nativeLibraryNotLinked:
            return "ElizaVoice.xcframework is not linked into this build. Run scripts/build-apple-voice-xcframework.sh."
        case .notLoaded:
            return "Local neural TTS model is not loaded."
        case .emptyInput:
            return "Cannot synthesize empty text."
        case .loadFailed(let msg):
            return "Failed to load local neural TTS model: \(msg)"
        case .g2pFailed(let msg):
            return "Misaki G2P failed: \(msg)"
        case .synthesisFailed(let msg):
            return "Local neural TTS synthesis failed: \(msg)"
        case .cancelled:
            return "Local neural TTS synthesis was cancelled."
        }
    }
}

/// Complete waveform and telemetry output from one on-device neural TTS synthesis pass.
public struct LocalTtsSynthesisResult: Sendable, Equatable {
    public let samples: [Float]
    public let sampleRate: Int
    public let engine: LocalTtsEngineKind
    public let voiceId: String
    public let phonemes: String?
    public let elapsedSeconds: Double
    public let audioDurationSeconds: Double
    public let realTimeFactor: Double
    public let rms: Float
    public let peak: Float

    public init(
        samples: [Float],
        sampleRate: Int,
        engine: LocalTtsEngineKind,
        voiceId: String,
        phonemes: String? = nil,
        elapsedSeconds: Double
    ) {
        self.samples = samples
        self.sampleRate = sampleRate
        self.engine = engine
        self.voiceId = voiceId
        self.phonemes = phonemes
        self.elapsedSeconds = max(0, elapsedSeconds)
        let duration = sampleRate > 0 ? Double(samples.count) / Double(sampleRate) : 0
        self.audioDurationSeconds = duration
        self.realTimeFactor = duration > 0 ? (max(0, elapsedSeconds) / duration) : 0

        var sumSquares: Double = 0
        var maxAbs: Float = 0
        for s in samples {
            let finite = s.isFinite ? s : 0
            sumSquares += Double(finite) * Double(finite)
            let a = abs(finite)
            if a > maxAbs { maxAbs = a }
        }
        self.rms = samples.isEmpty ? 0 : Float(sqrt(sumSquares / Double(samples.count)))
        self.peak = maxAbs
    }

    /// Encodes the mono Float32 PCM waveform as a standard 16-bit PCM RIFF WAV file.
    public func encodeWAV() -> Data {
        Self.encodePCM16WAV(samples: samples, sampleRate: sampleRate)
    }

    /// Encodes mono Float32 PCM (`[-1, 1]`) into a 16-bit little-endian RIFF WAV payload.
    public static func encodePCM16WAV(samples: [Float], sampleRate: Int) -> Data {
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate = UInt32(sampleRate) * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign = channels * (bitsPerSample / 8)
        let dataByteCount = UInt32(samples.count * MemoryLayout<Int16>.size)
        let riffChunkSize = UInt32(36) + dataByteCount

        var wav = Data(capacity: Int(44 + dataByteCount))
        wav.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // "RIFF"
        appendLE(riffChunkSize, to: &wav)
        wav.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // "WAVE"

        wav.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // "fmt "
        appendLE(UInt32(16), to: &wav)                   // PCM subchunk size
        appendLE(UInt16(1), to: &wav)                    // PCM format = 1
        appendLE(channels, to: &wav)
        appendLE(UInt32(sampleRate), to: &wav)
        appendLE(byteRate, to: &wav)
        appendLE(blockAlign, to: &wav)
        appendLE(bitsPerSample, to: &wav)

        wav.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // "data"
        appendLE(dataByteCount, to: &wav)

        for sample in samples {
            let clamped = max(-1.0, min(1.0, sample.isFinite ? Double(sample) : 0.0))
            let scaled = Int16((clamped * 32767.0).rounded())
            appendLE(scaled, to: &wav)
        }
        return wav
    }

    private static func appendLE<T: FixedWidthInteger>(_ value: T, to data: inout Data) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
}

/// Thread-safe handle box enabling `nonisolated func cancel()` during in-flight synthesis.
private final class TtsHandleBox: @unchecked Sendable {
    private let lock = NSLock()
    #if ELIZA_VOICE_LINKED
    private var rawHandle: OpaquePointer?
    #endif

    #if ELIZA_VOICE_LINKED
    func replace(with next: OpaquePointer?) {
        lock.lock()
        let previous = rawHandle
        rawHandle = next
        lock.unlock()
        if let previous {
            eliza_voice_tts_free(previous)
        }
    }

    func current() -> OpaquePointer? {
        lock.lock()
        defer { lock.unlock() }
        return rawHandle
    }

    func requestCancel() {
        lock.lock()
        let ptr = rawHandle
        lock.unlock()
        if let ptr {
            eliza_voice_tts_cancel(ptr)
        }
    }

    deinit {
        if let rawHandle {
            eliza_voice_tts_free(rawHandle)
        }
    }
    #else
    func requestCancel() {}
    #endif
}

/// Native on-device 24 kHz neural TTS engine backed by `ElizaVoice.xcframework`
/// (Kokoro-82M & Paradee-8M + Apache-2.0 Misaki G2P on Apple Accelerate).
public actor LocalNeuralTtsEngine {
    /// True when `ElizaVoice.xcframework` is compiled and linked into this binary.
    public static var isNativeBackendLinked: Bool {
        #if ELIZA_VOICE_LINKED
        return true
        #else
        return false
        #endif
    }

    /// Always `false` in sanctioned builds (0 GPL eSpeak-NG code linked).
    public static var isEspeakLinked: Bool {
        #if ELIZA_VOICE_LINKED
        return eliza_voice_espeak_linked() != 0
        #else
        return false
        #endif
    }

    private let handleBox = TtsHandleBox()
    private var loadedEngine: LocalTtsEngineKind = .auto
    private var loadedVoiceId: String = LocalVoiceCatalog.defaultVoiceId
    private var loadedSampleRate: Int = 24_000

    public init() {}

    /// Active engine kind once loaded (`.kokoro` or `.paradee`).
    public var activeEngine: LocalTtsEngineKind {
        loadedEngine
    }

    /// Active voice identifier.
    public var activeVoiceId: String {
        loadedVoiceId
    }

    /// Active output sample rate in Hz (24000).
    public var sampleRate: Int {
        loadedSampleRate
    }

    /// Whether a neural TTS model is currently resident in memory.
    public var isLoaded: Bool {
        #if ELIZA_VOICE_LINKED
        return handleBox.current() != nil
        #else
        return false
        #endif
    }

    /// Loads a verified `LocalTtsBundlePaths` from `LocalVoiceModelStore`.
    public func load(bundle: LocalTtsBundlePaths) throws {
        try load(
            modelURL: bundle.modelURL,
            voicePathOrName: bundle.voicePathOrName,
            lexiconURL: bundle.lexiconURL,
            engine: bundle.engine,
            voiceId: bundle.voiceId
        )
    }

    /// Loads a Kokoro-82M or Paradee-8M GGUF model and Apache-2.0 Misaki lexicon into memory.
    public func load(
        modelURL: URL,
        voicePathOrName: String?,
        lexiconURL: URL?,
        engine: LocalTtsEngineKind = .auto,
        voiceId: String = LocalVoiceCatalog.defaultVoiceId
    ) throws {
        #if ELIZA_VOICE_LINKED
        let cEngine: eliza_voice_tts_engine_t
        switch engine {
        case .auto: cEngine = ELIZA_VOICE_TTS_AUTO
        case .kokoro: cEngine = ELIZA_VOICE_TTS_KOKORO
        case .paradee: cEngine = ELIZA_VOICE_TTS_PARADEE
        }

        var errPtr: UnsafeMutablePointer<CChar>?
        let newHandle: OpaquePointer? = modelURL.path.withCString { modelCStr in
            let withVoice: (UnsafePointer<CChar>?) -> OpaquePointer? = { voiceCStr in
                let withLex: (UnsafePointer<CChar>?) -> OpaquePointer? = { lexCStr in
                    var cfg = eliza_voice_tts_config_t(
                        engine: cEngine,
                        model_gguf_path: modelCStr,
                        voice_path_or_name: voiceCStr,
                        misaki_lexicon_path: lexCStr
                    )
                    return eliza_voice_tts_create(&cfg, &errPtr)
                }
                if let lexPath = lexiconURL?.path {
                    return lexPath.withCString { withLex($0) }
                }
                return withLex(nil)
            }
            if let voicePathOrName, !voicePathOrName.isEmpty {
                return voicePathOrName.withCString { withVoice($0) }
            }
            return withVoice(nil)
        }

        let errMessage = Self.consumeCError(errPtr)
        guard let newHandle else {
            throw LocalNeuralTtsError.loadFailed(errMessage ?? "eliza_voice_tts_create returned NULL")
        }

        handleBox.replace(with: newHandle)
        let resolvedKind = eliza_voice_tts_engine_kind(newHandle)
        switch resolvedKind {
        case ELIZA_VOICE_TTS_KOKORO: loadedEngine = .kokoro
        case ELIZA_VOICE_TTS_PARADEE: loadedEngine = .paradee
        default: loadedEngine = engine
        }
        let sr = Int(eliza_voice_tts_sample_rate(newHandle))
        loadedSampleRate = sr > 0 ? sr : 24_000
        loadedVoiceId = voiceId
        #else
        throw LocalNeuralTtsError.nativeLibraryNotLinked
        #endif
    }

    /// Hot-swaps the active voice preset (Kokoro `.bin` path or Paradee voice id) without reloading weights.
    public func setVoice(voicePathOrName: String, voiceId: String? = nil) throws {
        #if ELIZA_VOICE_LINKED
        guard let handle = handleBox.current() else {
            throw LocalNeuralTtsError.notLoaded
        }
        var errPtr: UnsafeMutablePointer<CChar>?
        let rc = voicePathOrName.withCString { cVoice in
            eliza_voice_tts_set_voice(handle, cVoice, &errPtr)
        }
        let errMessage = Self.consumeCError(errPtr)
        guard rc == ELIZA_VOICE_OK.rawValue else {
            throw LocalNeuralTtsError.loadFailed(errMessage ?? "eliza_voice_tts_set_voice failed (rc=\(rc))")
        }
        if let voiceId {
            loadedVoiceId = voiceId
        }
        #else
        throw LocalNeuralTtsError.nativeLibraryNotLinked
        #endif
    }

    /// Converts English text to Misaki phoneme chunks (`'\n'`-separated) for inspection or testing.
    public func phonemize(_ text: String) throws -> String {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw LocalNeuralTtsError.emptyInput
        }
        #if ELIZA_VOICE_LINKED
        guard let handle = handleBox.current() else {
            throw LocalNeuralTtsError.notLoaded
        }
        var outPtr: UnsafeMutablePointer<CChar>?
        var errPtr: UnsafeMutablePointer<CChar>?
        let rc = trimmed.withCString { cText in
            eliza_voice_tts_phonemize(handle, cText, &outPtr, &errPtr)
        }
        let errMessage = Self.consumeCError(errPtr)
        defer {
            if let outPtr { eliza_voice_free_buffer(outPtr) }
        }
        guard rc == ELIZA_VOICE_OK.rawValue, let outPtr else {
            throw LocalNeuralTtsError.g2pFailed(errMessage ?? "eliza_voice_tts_phonemize failed (rc=\(rc))")
        }
        return String(cString: outPtr)
        #else
        throw LocalNeuralTtsError.nativeLibraryNotLinked
        #endif
    }

    /// Synthesizes UTF-8 English text into mono 24 kHz Float32 PCM using the loaded neural model + Misaki G2P.
    public func synthesize(_ text: String, speed: Float = 1.0) throws -> LocalTtsSynthesisResult {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw LocalNeuralTtsError.emptyInput
        }
        #if ELIZA_VOICE_LINKED
        guard let handle = handleBox.current() else {
            throw LocalNeuralTtsError.notLoaded
        }

        let start = CFAbsoluteTimeGetCurrent()
        let phonemesPreview = try? phonemize(trimmed)

        var pcmPtr: UnsafeMutablePointer<Float>?
        var sampleCount: Int = 0
        var outSampleRate: Int32 = Int32(loadedSampleRate)
        var errPtr: UnsafeMutablePointer<CChar>?

        let rc = trimmed.withCString { cText in
            eliza_voice_tts_synthesize(
                handle,
                cText,
                speed,
                &pcmPtr,
                &sampleCount,
                &outSampleRate,
                &errPtr
            )
        }
        let elapsed = CFAbsoluteTimeGetCurrent() - start
        let errMessage = Self.consumeCError(errPtr)
        defer {
            if let pcmPtr { eliza_voice_free_buffer(pcmPtr) }
        }

        if rc == ELIZA_VOICE_E_CANCELLED.rawValue {
            throw LocalNeuralTtsError.cancelled
        }
        if rc == ELIZA_VOICE_E_G2P_FAILED.rawValue {
            throw LocalNeuralTtsError.g2pFailed(errMessage ?? "G2P failed")
        }
        guard rc == ELIZA_VOICE_OK.rawValue else {
            throw LocalNeuralTtsError.synthesisFailed(errMessage ?? "synthesis failed (rc=\(rc))")
        }

        let samples: [Float]
        if let pcmPtr, sampleCount > 0 {
            samples = Array(UnsafeBufferPointer(start: pcmPtr, count: sampleCount))
        } else {
            samples = []
        }

        return LocalTtsSynthesisResult(
            samples: samples,
            sampleRate: Int(outSampleRate > 0 ? outSampleRate : Int32(loadedSampleRate)),
            engine: loadedEngine,
            voiceId: loadedVoiceId,
            phonemes: phonemesPreview,
            elapsedSeconds: elapsed
        )
        #else
        throw LocalNeuralTtsError.nativeLibraryNotLinked
        #endif
    }

    /// Synthesizes precomputed Misaki/Kokoro phoneme string directly into mono 24 kHz Float32 PCM.
    public func synthesizePhonemes(_ phonemes: String, speed: Float = 1.0) throws -> LocalTtsSynthesisResult {
        let trimmed = phonemes.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw LocalNeuralTtsError.emptyInput
        }
        #if ELIZA_VOICE_LINKED
        guard let handle = handleBox.current() else {
            throw LocalNeuralTtsError.notLoaded
        }

        let start = CFAbsoluteTimeGetCurrent()
        var pcmPtr: UnsafeMutablePointer<Float>?
        var sampleCount: Int = 0
        var outSampleRate: Int32 = Int32(loadedSampleRate)
        var errPtr: UnsafeMutablePointer<CChar>?

        let rc = trimmed.withCString { cPhonemes in
            eliza_voice_tts_synthesize_phonemes(
                handle,
                cPhonemes,
                speed,
                &pcmPtr,
                &sampleCount,
                &outSampleRate,
                &errPtr
            )
        }
        let elapsed = CFAbsoluteTimeGetCurrent() - start
        let errMessage = Self.consumeCError(errPtr)
        defer {
            if let pcmPtr { eliza_voice_free_buffer(pcmPtr) }
        }

        if rc == ELIZA_VOICE_E_CANCELLED.rawValue {
            throw LocalNeuralTtsError.cancelled
        }
        guard rc == ELIZA_VOICE_OK.rawValue else {
            throw LocalNeuralTtsError.synthesisFailed(errMessage ?? "phoneme synthesis failed (rc=\(rc))")
        }

        let samples: [Float]
        if let pcmPtr, sampleCount > 0 {
            samples = Array(UnsafeBufferPointer(start: pcmPtr, count: sampleCount))
        } else {
            samples = []
        }

        return LocalTtsSynthesisResult(
            samples: samples,
            sampleRate: Int(outSampleRate > 0 ? outSampleRate : Int32(loadedSampleRate)),
            engine: loadedEngine,
            voiceId: loadedVoiceId,
            phonemes: trimmed,
            elapsedSeconds: elapsed
        )
        #else
        throw LocalNeuralTtsError.nativeLibraryNotLinked
        #endif
    }

    /// Requests immediate cooperative cancellation of any in-flight synthesis (safe from any thread).
    public nonisolated func cancel() {
        handleBox.requestCancel()
    }

    /// Unloads the resident neural TTS model and releases memory.
    public func unload() {
        #if ELIZA_VOICE_LINKED
        handleBox.replace(with: nil)
        #endif
        loadedEngine = .auto
    }

    #if ELIZA_VOICE_LINKED
    private static func consumeCError(_ ptr: UnsafeMutablePointer<CChar>?) -> String? {
        guard let ptr else { return nil }
        defer { eliza_voice_free_buffer(ptr) }
        return String(cString: ptr)
    }
    #endif
}

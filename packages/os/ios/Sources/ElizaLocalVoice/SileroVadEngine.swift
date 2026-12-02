import Foundation
#if ELIZA_VOICE_LINKED
import CElizaVoice
#endif

/// Errors thrown by `SileroVadEngine`.
public enum SileroVadError: Error, LocalizedError, Sendable, Equatable {
    case nativeLibraryNotLinked
    case notLoaded
    case invalidFrameLength(expected: Int, actual: Int)
    case invalidSampleRate(Int)
    case loadFailed(String)
    case inferenceFailed(String)

    public var errorDescription: String? {
        switch self {
        case .nativeLibraryNotLinked:
            return "ElizaVoice.xcframework is not linked into this build. Run scripts/build-apple-voice-xcframework.sh."
        case .notLoaded:
            return "Silero VAD v5 model is not loaded."
        case .invalidFrameLength(let expected, let actual):
            return "Silero VAD v5 requires exactly \(expected) samples at 16 kHz (got \(actual))."
        case .invalidSampleRate(let rate):
            return "Invalid audio sample rate: \(rate) Hz."
        case .loadFailed(let msg):
            return "Failed to load Silero VAD v5 GGUF: \(msg)"
        case .inferenceFailed(let msg):
            return "Silero VAD v5 inference failed: \(msg)"
        }
    }
}

/// Summary statistics from running Silero VAD v5 across a PCM audio clip.
public struct SileroVadAnalysis: Sendable, Equatable {
    public let frameProbabilities: [Float]
    public let maxProbability: Float
    public let meanProbability: Float
    public let activeFrameCount: Int
    public let speechRatio: Float
    public let threshold: Float

    public init(frameProbabilities: [Float], threshold: Float) {
        self.frameProbabilities = frameProbabilities
        self.threshold = threshold
        self.maxProbability = frameProbabilities.max() ?? 0
        if frameProbabilities.isEmpty {
            self.meanProbability = 0
            self.activeFrameCount = 0
            self.speechRatio = 0
        } else {
            let sum = frameProbabilities.reduce(Float(0), +)
            self.meanProbability = sum / Float(frameProbabilities.count)
            let active = frameProbabilities.filter { $0 >= threshold }.count
            self.activeFrameCount = active
            self.speechRatio = Float(active) / Float(frameProbabilities.count)
        }
    }
}

/// Thread-safe handle box protecting the native Silero VAD v5 C handle and its
/// recurrent LSTM state across both actor callers and real-time audio tap threads.
private final class VadHandleBox: @unchecked Sendable {
    private let lock = NSLock()
    #if ELIZA_VOICE_LINKED
    private var rawHandle: OpaquePointer?
    #endif

    var isLoaded: Bool {
        #if ELIZA_VOICE_LINKED
        lock.lock()
        let loaded = rawHandle != nil
        lock.unlock()
        return loaded
        #else
        return false
        #endif
    }

    #if ELIZA_VOICE_LINKED
    func replace(with next: OpaquePointer?) {
        lock.lock()
        let previous = rawHandle
        rawHandle = next
        lock.unlock()
        if let previous {
            eliza_voice_vad_free(previous)
        }
    }

    func resetState() throws {
        lock.lock()
        defer { lock.unlock() }
        guard let handle = rawHandle else {
            throw SileroVadError.notLoaded
        }
        let rc = eliza_voice_vad_reset(handle)
        guard rc == ELIZA_VOICE_OK.rawValue else {
            throw SileroVadError.inferenceFailed("eliza_voice_vad_reset failed (rc=\(rc))")
        }
    }

    func process(frame: [Float]) throws -> Float {
        lock.lock()
        defer { lock.unlock() }
        guard let handle = rawHandle else {
            throw SileroVadError.notLoaded
        }
        var prob: Float = 0
        var errPtr: UnsafeMutablePointer<CChar>?
        let rc = frame.withUnsafeBufferPointer { buf -> Int32 in
            eliza_voice_vad_process(handle, buf.baseAddress, buf.count, &prob, &errPtr)
        }
        let errMessage: String?
        if let errPtr {
            errMessage = String(cString: errPtr)
            eliza_voice_free_buffer(errPtr)
        } else {
            errMessage = nil
        }
        guard rc == ELIZA_VOICE_OK.rawValue else {
            throw SileroVadError.inferenceFailed(errMessage ?? "eliza_voice_vad_process failed (rc=\(rc))")
        }
        return prob
    }

    deinit {
        if let rawHandle {
            eliza_voice_vad_free(rawHandle)
        }
    }
    #endif
}

/// Native on-device Silero VAD v5 engine (620 KB pure C11 MIT) backed by `ElizaVoice.xcframework`.
public actor SileroVadEngine {
    /// Native model sample rate (16 kHz).
    public static let sampleRateHz = 16_000

    /// Native frame window size in samples (512 samples = 32 ms @ 16 kHz).
    public static let windowSamples = 512

    /// True when `ElizaVoice.xcframework` is linked into this binary.
    public static var isNativeBackendLinked: Bool {
        #if ELIZA_VOICE_LINKED
        return true
        #else
        return false
        #endif
    }

    /// Diagnostic backend name reported by `silero_vad_active_backend()`.
    public static var activeBackend: String {
        #if ELIZA_VOICE_LINKED
        return String(cString: eliza_voice_vad_backend())
        #else
        return "unlinked"
        #endif
    }

    private let handleBox = VadHandleBox()

    public init() {}

    /// Whether a Silero VAD v5 GGUF session is currently open.
    public var isLoaded: Bool {
        handleBox.isLoaded
    }

    /// Lock-protected synchronous readiness check safe to call from real-time audio tap threads.
    public nonisolated var isLoadedSync: Bool {
        handleBox.isLoaded
    }

    /// Opens a Silero VAD v5 GGUF session from disk.
    public func load(modelURL: URL) throws {
        #if ELIZA_VOICE_LINKED
        var errPtr: UnsafeMutablePointer<CChar>?
        let newHandle = modelURL.path.withCString { cPath in
            eliza_voice_vad_create(cPath, &errPtr)
        }
        let errMessage = Self.consumeCError(errPtr)
        guard let newHandle else {
            throw SileroVadError.loadFailed(errMessage ?? "eliza_voice_vad_create returned NULL")
        }
        handleBox.replace(with: newHandle)
        #else
        throw SileroVadError.nativeLibraryNotLinked
        #endif
    }

    /// Resets the recurrent LSTM hidden/cell state (call at every utterance boundary).
    public func resetState() throws {
        try resetStateSync()
    }

    /// Lock-protected synchronous LSTM state reset safe to call from audio tap or non-isolated contexts.
    public nonisolated func resetStateSync() throws {
        #if ELIZA_VOICE_LINKED
        try handleBox.resetState()
        #else
        throw SileroVadError.nativeLibraryNotLinked
        #endif
    }

    /// Scores one 512-sample 16 kHz mono Float32 PCM window, returning speech probability in `[0, 1]`.
    public func speechProbability(pcm16kFrame: [Float]) throws -> Float {
        try speechProbabilitySync(pcm16kFrame: pcm16kFrame)
    }

    /// Lock-protected synchronous 512-sample frame scoring safe for real-time `AVAudioEngine` input taps.
    public nonisolated func speechProbabilitySync(pcm16kFrame: [Float]) throws -> Float {
        guard pcm16kFrame.count == Self.windowSamples else {
            throw SileroVadError.invalidFrameLength(expected: Self.windowSamples, actual: pcm16kFrame.count)
        }
        #if ELIZA_VOICE_LINKED
        return try handleBox.process(frame: pcm16kFrame)
        #else
        throw SileroVadError.nativeLibraryNotLinked
        #endif
    }

    /// Analyzes an arbitrary-length mono Float32 PCM buffer at `sampleRate` (resampling to 16 kHz if needed).
    public func analyze(
        pcm: [Float],
        sampleRate: Int,
        threshold: Float = 0.5,
        resetBefore: Bool = true
    ) throws -> SileroVadAnalysis {
        guard sampleRate > 0 else {
            throw SileroVadError.invalidSampleRate(sampleRate)
        }
        if resetBefore {
            try resetState()
        }
        guard !pcm.isEmpty else {
            return SileroVadAnalysis(frameProbabilities: [], threshold: threshold)
        }

        let pcm16k: [Float]
        if sampleRate == Self.sampleRateHz {
            pcm16k = pcm
        } else {
            pcm16k = try Self.resampleLinear(pcm, from: sampleRate, to: Self.sampleRateHz)
        }

        let frameCount = pcm16k.count / Self.windowSamples
        guard frameCount > 0 else {
            var padded = pcm16k
            padded.append(contentsOf: repeatElement(Float(0), count: Self.windowSamples - padded.count))
            let prob = try speechProbability(pcm16kFrame: padded)
            return SileroVadAnalysis(frameProbabilities: [prob], threshold: threshold)
        }

        var probs: [Float] = []
        probs.reserveCapacity(frameCount)
        for frameIdx in 0..<frameCount {
            let start = frameIdx * Self.windowSamples
            let end = start + Self.windowSamples
            let frame = Array(pcm16k[start..<end])
            let prob = try speechProbability(pcm16kFrame: frame)
            probs.append(prob)
        }
        return SileroVadAnalysis(frameProbabilities: probs, threshold: threshold)
    }

    /// Linearly resamples mono Float32 PCM between sample rates (e.g. 24 kHz TTS or 48 kHz mic -> 16 kHz VAD).
    public static func resampleLinear(
        _ pcm: [Float],
        from srcRate: Int,
        to dstRate: Int
    ) throws -> [Float] {
        guard srcRate > 0 else { throw SileroVadError.invalidSampleRate(srcRate) }
        guard dstRate > 0 else { throw SileroVadError.invalidSampleRate(dstRate) }
        guard !pcm.isEmpty else { return [] }
        if srcRate == dstRate { return pcm }

        #if ELIZA_VOICE_LINKED
        let capacity = Int(ceil(Double(pcm.count) * Double(dstRate) / Double(srcRate))) + 16
        var dst = [Float](repeating: 0, count: capacity)
        let written: Int32 = pcm.withUnsafeBufferPointer { srcBuf in
            dst.withUnsafeMutableBufferPointer { dstBuf in
                eliza_voice_vad_resample_linear(
                    srcBuf.baseAddress,
                    srcBuf.count,
                    Int32(srcRate),
                    dstBuf.baseAddress,
                    dstBuf.count,
                    Int32(dstRate)
                )
            }
        }
        guard written >= 0 else {
            throw SileroVadError.inferenceFailed("eliza_voice_vad_resample_linear failed (rc=\(written))")
        }
        return Array(dst.prefix(Int(written)))
        #else
        let outCount = max(1, Int(ceil(Double(pcm.count) * Double(dstRate) / Double(srcRate))))
        let ratio = Double(srcRate) / Double(dstRate)
        var out = [Float](repeating: 0, count: outCount)
        for i in 0..<outCount {
            let srcPos = Double(i) * ratio
            let idx = min(pcm.count - 1, Int(srcPos))
            let nextIdx = min(pcm.count - 1, idx + 1)
            let frac = Float(srcPos - Double(idx))
            out[i] = pcm[idx] * (1.0 - frac) + pcm[nextIdx] * frac
        }
        return out
        #endif
    }

    /// Closes the active Silero VAD v5 session.
    public func unload() {
        #if ELIZA_VOICE_LINKED
        handleBox.replace(with: nil)
        #endif
    }

    #if ELIZA_VOICE_LINKED
    private static func consumeCError(_ ptr: UnsafeMutablePointer<CChar>?) -> String? {
        guard let ptr else { return nil }
        defer { eliza_voice_free_buffer(ptr) }
        return String(cString: ptr)
    }
    #endif
}

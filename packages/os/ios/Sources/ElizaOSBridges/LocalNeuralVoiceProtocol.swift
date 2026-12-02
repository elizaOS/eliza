import AVFoundation
import Foundation

// MARK: - Local Neural TTS Provider Protocol (Paradee-8M / Kokoro-82M)

/// Metadata describing a single selectable voice exposed by a `LocalNeuralTTSProvider`
/// (e.g., `"af_heart"`, `"af_bella"`, `"am_michael"`).
public struct LocalNeuralVoiceOption: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let language: String
    public let gender: String?
    public let style: String?

    public init(
        id: String,
        name: String,
        language: String = "en-US",
        gender: String? = nil,
        style: String? = nil
    ) {
        self.id = id
        self.name = name
        self.language = language
        self.gender = gender
        self.style = style
    }

    public func toDictionary() -> [String: Any] {
        var out: [String: Any] = [
            "id": id,
            "name": name,
            "language": language,
        ]
        if let gender { out["gender"] = gender }
        if let style { out["style"] = style }
        return out
    }
}

/// Download and readiness status for a plug-in local neural TTS backend.
public struct LocalNeuralVoiceStatus: Codable, Sendable, Equatable {
    public let available: Bool
    public let downloaded: Bool
    public let downloading: Bool
    public let downloadProgress: Double
    public let modelId: String
    public let engineName: String
    public let sampleRateHz: Int
    public let activeVoiceId: String
    public let error: String?

    public init(
        available: Bool,
        downloaded: Bool,
        downloading: Bool = false,
        downloadProgress: Double = 0,
        modelId: String = "",
        engineName: String = "local_neural",
        sampleRateHz: Int = 24_000,
        activeVoiceId: String = "",
        error: String? = nil
    ) {
        self.available = available
        self.downloaded = downloaded
        self.downloading = downloading
        self.downloadProgress = max(0, min(1, downloadProgress))
        self.modelId = modelId
        self.engineName = engineName
        self.sampleRateHz = sampleRateHz
        self.activeVoiceId = activeVoiceId
        self.error = error
    }

    public func toDictionary() -> [String: Any] {
        var out: [String: Any] = [
            "available": available,
            "downloaded": downloaded,
            "downloading": downloading,
            "downloadProgress": downloadProgress,
            "modelId": modelId,
            "engineName": engineName,
            "sampleRateHz": sampleRateHz,
            "activeVoiceId": activeVoiceId,
        ]
        if let error { out["error"] = error }
        return out
    }
}

/// Synthesized audio buffer returned by a `LocalNeuralTTSProvider`.
/// Supports either pre-encoded 24 kHz RIFF/WAVE bytes (`wavData`) or raw Float32 PCM (`-1.0...1.0`)
/// converted automatically to 16-bit PCM WAV for `AVAudioPlayer`.
public struct LocalNeuralSynthesisAudio: Sendable, Equatable {
    public let wavData: Data
    public let sampleRate: Int
    public let voiceId: String
    public let durationSeconds: Double

    public init(
        wavData: Data,
        sampleRate: Int = 24_000,
        voiceId: String = "",
        durationSeconds: Double = 0
    ) {
        self.wavData = wavData
        self.sampleRate = sampleRate
        self.voiceId = voiceId
        self.durationSeconds = durationSeconds
    }

    public init(
        pcmFloat32Samples: [Float],
        sampleRate: Int = 24_000,
        voiceId: String = ""
    ) {
        let clampedRate = max(8_000, sampleRate)
        self.wavData = LocalNeuralAudioCodec.encodeWav(pcmFloat32: pcmFloat32Samples, sampleRate: clampedRate)
        self.sampleRate = clampedRate
        self.voiceId = voiceId
        self.durationSeconds = Double(pcmFloat32Samples.count) / Double(clampedRate)
    }
}

/// Zero-coupling protocol for plug-in local neural TTS engines (e.g., Paradee-8M, Kokoro-82M via `ElizaLocalVoice`).
/// Register at startup with `OnDeviceVoiceEngine.registerLocalNeuralTTS(_:)`.
public protocol LocalNeuralTTSProvider: Sendable {
    /// Human-readable identifier (e.g., `"paradee-8m"` or `"kokoro-82m"`).
    var engineIdentifier: String { get }

    /// Current availability and model download status.
    func status() -> LocalNeuralVoiceStatus

    /// Voices supported by this provider.
    func availableVoices() -> [LocalNeuralVoiceOption]

    /// Synthesizes `text` into 24 kHz PCM/WAV audio.
    func synthesize(text: String, voiceId: String?, speed: Float) async throws -> LocalNeuralSynthesisAudio
}

public extension LocalNeuralTTSProvider {
    var isReady: Bool {
        let s = status()
        return s.available && s.downloaded
    }
}

// MARK: - Local Neural VAD Provider Protocol (Silero VAD v5)

/// Zero-coupling protocol for plug-in neural voice activity detection (e.g., Silero VAD v5 via `ElizaLocalVoice`).
/// Register at startup with `OnDeviceVoiceEngine.registerLocalNeuralVAD(_:)`.
public protocol LocalNeuralVADProvider: Sendable {
    /// Human-readable identifier (e.g., `"silero-vad-v5"`).
    var engineIdentifier: String { get }

    /// True once the neural VAD model is loaded and ready to process 16 kHz PCM frames.
    var isReady: Bool { get }

    /// Returns speech probability in `0.0...1.0` for mono 16 kHz Float32 PCM samples (`-1.0...1.0`).
    func speechProbability(pcm16k: [Float]) -> Float

    /// Resets recurrent hidden state between capture turns.
    func resetState()
}

public extension LocalNeuralVADProvider {
    func resetState() {}
}

// MARK: - Modern Speech Recognition Hook (iOS 26 / macOS 26 SpeechAnalyzer & Plug-ins)

/// Optional plug-in hook for modern streaming speech recognition (e.g., iOS 26 `SpeechAnalyzer` / `SpeechTranscriber`
/// or local Whisper) without coupling `ElizaOSBridges` to specific model implementations.
public protocol ModernSpeechRecognizerProvider: Sendable {
    var engineIdentifier: String { get }
    var isAvailable: Bool { get }

    /// Starts a recognition stream for `captureId`, delivering `(transcript, isFinal)` updates.
    func startStream(
        captureId: String,
        localeIdentifier: String,
        onTranscript: @escaping @Sendable (_ text: String, _ isFinal: Bool) -> Void,
        onError: @escaping @Sendable (_ errorMessage: String) -> Void
    ) throws

    /// Appends raw audio capture buffers from `AVAudioEngine`.
    func append(buffer: AVAudioPCMBuffer)

    /// Finishes and tears down the active recognition stream.
    func finishStream(captureId: String)
}

// MARK: - PCM / WAV & 16 kHz Resampling Utilities

public enum LocalNeuralAudioCodec {
    /// Encodes mono Float32 PCM (`-1.0...1.0`) into standard 16-bit signed little-endian RIFF/WAVE bytes.
    public static func encodeWav(pcmFloat32 samples: [Float], sampleRate: Int = 24_000) -> Data {
        let rate = UInt32(max(8_000, sampleRate))
        let numChannels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let dataSize = UInt32(samples.count * 2)
        let riffChunkSize = 36 + dataSize
        let byteRate = rate * UInt32(numChannels) * UInt32(bitsPerSample / 8)
        let blockAlign = numChannels * (bitsPerSample / 8)

        var data = Data(capacity: Int(44 + dataSize))
        func appendLE<T: FixedWidthInteger>(_ value: T) {
            var le = value.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }

        data.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // "RIFF"
        appendLE(riffChunkSize)
        data.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // "WAVE"
        data.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // "fmt "
        appendLE(UInt32(16))
        appendLE(UInt16(1)) // PCM
        appendLE(numChannels)
        appendLE(rate)
        appendLE(byteRate)
        appendLE(blockAlign)
        appendLE(bitsPerSample)
        data.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // "data"
        appendLE(dataSize)

        for sample in samples {
            let finite = sample.isFinite ? sample : 0
            let clamped = max(-1.0, min(1.0, finite))
            let scaled = Int16((clamped * 32_767.0).rounded())
            appendLE(scaled)
        }
        return data
    }

    /// Extracts mono Float32 PCM samples (`-1.0...1.0`) from an `AVAudioPCMBuffer`.
    public static func extractMonoFloat32(from buffer: AVAudioPCMBuffer) -> [Float] {
        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0 else { return [] }

        if let floatData = buffer.floatChannelData {
            let channel = floatData[0]
            var samples = [Float](repeating: 0, count: frameLength)
            for i in 0..<frameLength {
                let s = channel[i]
                samples[i] = s.isFinite ? max(-1.0, min(1.0, s)) : 0
            }
            return samples
        }

        if let int16Data = buffer.int16ChannelData {
            let channel = int16Data[0]
            let scale: Float = 1.0 / 32_768.0
            var samples = [Float](repeating: 0, count: frameLength)
            for i in 0..<frameLength {
                samples[i] = Float(channel[i]) * scale
            }
            return samples
        }

        return []
    }

    /// Linearly resamples mono Float32 PCM from `sourceSampleRate` to `targetSampleRate` (e.g. 48 kHz -> 16 kHz for Silero VAD).
    public static func resampleMono(
        samples: [Float],
        from sourceSampleRate: Double,
        to targetSampleRate: Double = 16_000
    ) -> [Float] {
        guard !samples.isEmpty, sourceSampleRate > 0, targetSampleRate > 0 else { return [] }
        if abs(sourceSampleRate - targetSampleRate) < 1.0 {
            return samples
        }
        let ratio = sourceSampleRate / targetSampleRate
        let outCount = max(1, Int((Double(samples.count) / ratio).rounded(.down)))
        var out = [Float](repeating: 0, count: outCount)
        let lastIdx = samples.count - 1
        for i in 0..<outCount {
            let srcPos = Double(i) * ratio
            let idx0 = min(lastIdx, Int(srcPos))
            let idx1 = min(lastIdx, idx0 + 1)
            let frac = Float(srcPos - Double(idx0))
            out[i] = samples[idx0] * (1.0 - frac) + samples[idx1] * frac
        }
        return out
    }
}

import AVFoundation
import Foundation
import Speech
import ElizaMemoryGraphCore

private final class VoiceEchoMuteGate: @unchecked Sendable {
    private let lock = NSLock()
    private var muteUntil: CFAbsoluteTime = 0

    func muteIndefinitely() {
        lock.lock()
        muteUntil = .greatestFiniteMagnitude
        lock.unlock()
    }

    func mute(forSeconds seconds: TimeInterval) {
        lock.lock()
        muteUntil = CFAbsoluteTimeGetCurrent() + max(0, seconds)
        lock.unlock()
    }

    func unmute() {
        lock.lock()
        muteUntil = 0
        lock.unlock()
    }

    func isMutedNow() -> Bool {
        lock.lock()
        let muted = CFAbsoluteTimeGetCurrent() < muteUntil
        lock.unlock()
        return muted
    }
}

public struct VoiceCapability: Sendable, Equatable {
    public let echoCancelled: Bool
    public let fullDuplexBargeIn: Bool
    public let hardwareVoiceProcessing: Bool

    public init(
        echoCancelled: Bool,
        fullDuplexBargeIn: Bool,
        hardwareVoiceProcessing: Bool
    ) {
        self.echoCancelled = echoCancelled
        self.fullDuplexBargeIn = fullDuplexBargeIn
        self.hardwareVoiceProcessing = hardwareVoiceProcessing
    }
}

public struct VoiceCandidate: Sendable, Equatable {
    public let identifier: String
    public let name: String
    public let language: String
    public let quality: AVSpeechSynthesisVoiceQuality

    public init(
        identifier: String,
        name: String,
        language: String,
        quality: AVSpeechSynthesisVoiceQuality
    ) {
        self.identifier = identifier
        self.name = name
        self.language = language
        self.quality = quality
    }
}

internal struct VoiceActivitySnapshot: Sendable, Equatable {
    let currentRms: Float
    let noiseFloorRms: Float
    let speechThresholdRms: Float
    let bargeInThresholdRms: Float
    let isSpeechActive: Bool
    let hasDetectedSpeech: Bool
    let secondsSinceLastSpeechActivity: TimeInterval?
    let recentBargeInPeakRms: Float
    let consecutiveBargeInFrames: Int
    let secondsSinceBargeInEnergy: TimeInterval?
    let lastNeuralSpeechProbability: Float?
}

internal struct VoiceActivityTransition: Sendable, Equatable {
    let isSpeechActive: Bool
    let speechJustStarted: Bool
    let speechJustEnded: Bool
}

internal final class VoiceActivityMonitor: @unchecked Sendable {
    static let baseSpeechRmsThreshold: Float = 0.015
    static let baseBargeInRmsThreshold: Float = 0.038
    static let initialNoiseFloorRms: Float = 0.008
    static let minNoiseFloorRms: Float = 0.004
    static let maxNoiseFloorRms: Float = 0.045
    static let neuralSpeechStartThreshold: Float = 0.50
    static let neuralSpeechHoldThreshold: Float = 0.35
    static let neuralBargeInThreshold: Float = 0.65

    private let lock = NSLock()
    private var noiseFloorRms: Float = VoiceActivityMonitor.initialNoiseFloorRms
    private var currentRms: Float = 0
    private var isSpeechActive = false
    private var hasDetectedSpeech = false
    private var lastSpeechActivityAt: CFAbsoluteTime = 0
    private var consecutiveSpeechFrames = 0
    private var consecutiveBargeInFrames = 0
    private var recentBargeInPeakRms: Float = 0
    private var lastBargeInEnergyAt: CFAbsoluteTime = 0
    private var lastNeuralSpeechProbability: Float?

    func reset() {
        lock.lock()
        noiseFloorRms = Self.initialNoiseFloorRms
        currentRms = 0
        isSpeechActive = false
        hasDetectedSpeech = false
        lastSpeechActivityAt = 0
        consecutiveSpeechFrames = 0
        consecutiveBargeInFrames = 0
        recentBargeInPeakRms = 0
        lastBargeInEnergyAt = 0
        lastNeuralSpeechProbability = nil
        lock.unlock()
    }

    func resetBargeInBurst() {
        lock.lock()
        consecutiveBargeInFrames = 0
        recentBargeInPeakRms = 0
        lastBargeInEnergyAt = 0
        lock.unlock()
    }

    @discardableResult
    func recordBuffer(
        rms rawRms: Float,
        neuralSpeechProbability rawProb: Float? = nil,
        at timestamp: CFAbsoluteTime
    ) -> VoiceActivityTransition {
        let rms = rawRms.isFinite && rawRms > 0 ? rawRms : 0
        let neuralProb: Float? = rawProb.flatMap { p in
            guard p.isFinite else { return nil }
            return max(0, min(1, p))
        }

        lock.lock()
        defer { lock.unlock() }

        let speechThreshold = max(Self.baseSpeechRmsThreshold, noiseFloorRms * 2.4)
        let bargeInThreshold = max(Self.baseBargeInRmsThreshold, noiseFloorRms * 3.5)

        let wasSpeechActive = isSpeechActive
        currentRms = rms
        if let neuralProb {
            lastNeuralSpeechProbability = neuralProb
        }

        let detectedSpeech: Bool
        if let prob = neuralProb {
            let activeCutoff = wasSpeechActive ? Self.neuralSpeechHoldThreshold : Self.neuralSpeechStartThreshold
            detectedSpeech = prob >= activeCutoff || (rms >= speechThreshold * 2.0 && prob >= 0.30)
        } else {
            detectedSpeech = rms >= speechThreshold
        }

        if detectedSpeech {
            isSpeechActive = true
            hasDetectedSpeech = true
            lastSpeechActivityAt = timestamp
            consecutiveSpeechFrames += 1
        } else {
            isSpeechActive = false
            consecutiveSpeechFrames = 0
            let adapted = noiseFloorRms * 0.94 + rms * 0.06
            noiseFloorRms = min(Self.maxNoiseFloorRms, max(Self.minNoiseFloorRms, adapted))
        }

        let bargeInTriggered: Bool
        if let prob = neuralProb {
            bargeInTriggered = rms >= bargeInThreshold && prob >= Self.neuralBargeInThreshold
        } else {
            bargeInTriggered = rms >= bargeInThreshold
        }

        if bargeInTriggered {
            consecutiveBargeInFrames += 1
            if timestamp - lastBargeInEnergyAt > 0.75 {
                recentBargeInPeakRms = rms
            } else {
                recentBargeInPeakRms = max(recentBargeInPeakRms, rms)
            }
            lastBargeInEnergyAt = timestamp
        } else if consecutiveBargeInFrames > 0 {
            consecutiveBargeInFrames -= 1
            if timestamp - lastBargeInEnergyAt > 0.75 {
                recentBargeInPeakRms = 0
            }
        }

        return VoiceActivityTransition(
            isSpeechActive: isSpeechActive,
            speechJustStarted: !wasSpeechActive && isSpeechActive,
            speechJustEnded: wasSpeechActive && !isSpeechActive
        )
    }

    func snapshot(at timestamp: CFAbsoluteTime) -> VoiceActivitySnapshot {
        lock.lock()
        defer { lock.unlock() }

        let speechThreshold = max(Self.baseSpeechRmsThreshold, noiseFloorRms * 2.4)
        let bargeInThreshold = max(Self.baseBargeInRmsThreshold, noiseFloorRms * 3.5)
        let secondsSinceSpeech: TimeInterval? = hasDetectedSpeech && lastSpeechActivityAt > 0
            ? max(0, timestamp - lastSpeechActivityAt)
            : nil
        let secondsSinceBargeIn: TimeInterval? = lastBargeInEnergyAt > 0
            ? max(0, timestamp - lastBargeInEnergyAt)
            : nil
        let effectivePeak: Float = (secondsSinceBargeIn ?? .greatestFiniteMagnitude) <= 0.75
            ? recentBargeInPeakRms
            : 0

        return VoiceActivitySnapshot(
            currentRms: currentRms,
            noiseFloorRms: noiseFloorRms,
            speechThresholdRms: speechThreshold,
            bargeInThresholdRms: bargeInThreshold,
            isSpeechActive: isSpeechActive,
            hasDetectedSpeech: hasDetectedSpeech,
            secondsSinceLastSpeechActivity: secondsSinceSpeech,
            recentBargeInPeakRms: effectivePeak,
            consecutiveBargeInFrames: consecutiveBargeInFrames,
            secondsSinceBargeInEnergy: secondsSinceBargeIn,
            lastNeuralSpeechProbability: lastNeuralSpeechProbability
        )
    }
}

/// Describes why the voice engine is configuring `AVAudioSession` so routing & DSP policies stay explicit and testable.
public enum VoiceAudioSessionPurpose: String, Codable, Sendable, Equatable {
    case playback
    case captureHiFi
    case captureFullDuplex
    case dictationRecording
}

/// Deterministic `AVAudioSession` routing & DSP plan applied on iOS and inspected directly in cross-platform unit tests.
public struct VoiceAudioSessionPlan: Codable, Sendable, Equatable {
    public let purpose: VoiceAudioSessionPurpose
    public let categoryName: String
    public let modeName: String
    public let allowBluetoothA2DP: Bool
    public let allowBluetoothHFP: Bool
    public let defaultToSpeaker: Bool
    public let duckOthers: Bool
    public let enableVoiceProcessingIO: Bool

    public init(
        purpose: VoiceAudioSessionPurpose,
        categoryName: String,
        modeName: String,
        allowBluetoothA2DP: Bool,
        allowBluetoothHFP: Bool,
        defaultToSpeaker: Bool,
        duckOthers: Bool,
        enableVoiceProcessingIO: Bool
    ) {
        self.purpose = purpose
        self.categoryName = categoryName
        self.modeName = modeName
        self.allowBluetoothA2DP = allowBluetoothA2DP
        self.allowBluetoothHFP = allowBluetoothHFP
        self.defaultToSpeaker = defaultToSpeaker
        self.duckOthers = duckOthers
        self.enableVoiceProcessingIO = enableVoiceProcessingIO
    }
}

/// Selectable voice TTS backends supported by `OnDeviceVoiceEngine`.
public enum VoiceProviderKind: String, Codable, Sendable, CaseIterable, Equatable {
    case auto
    case localNeural = "local_neural"
    case cartesia
    case openai
    case apple

    public static func parse(_ raw: String?) -> VoiceProviderKind? {
        guard let raw else { return nil }
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch normalized {
        case "auto", "": return .auto
        case "local_neural", "local-neural", "localneural", "local", "paradee", "kokoro":
            return .localNeural
        case "cartesia", "sonic":
            return .cartesia
        case "openai", "gpt-4o-mini-tts":
            return .openai
        case "apple", "system", "avspeech":
            return .apple
        default:
            return VoiceProviderKind(rawValue: normalized)
        }
    }
}

private enum DirectVoiceKeyBinding: String, Codable {
    case cartesia
    case openai

    init?(preference: VoiceProviderKind, key: String) {
        let cartesiaStyle = key.hasPrefix("sk_car_")
        let openAiStyle = key.hasPrefix("sk-") && !key.hasPrefix("sk-ant-") && !key.hasPrefix("sk-or-")
        switch preference {
        case .cartesia:
            guard !openAiStyle else { return nil }
            self = .cartesia
        case .openai:
            guard !cartesiaStyle else { return nil }
            self = .openai
        case .auto, .localNeural, .apple:
            if cartesiaStyle { self = .cartesia }
            else if key.hasPrefix("sk-proj-") { self = .openai }
            else { return nil }
        }
    }
}

private enum DirectVoiceKeyError: LocalizedError {
    case providerRequired

    var errorDescription: String? { "Select the provider for the voice API key." }
}

private final class LockedLocalNeuralVoiceRegistry: @unchecked Sendable {
    private let lock = NSLock()
    private var ttsProvider: (any LocalNeuralTTSProvider)?
    private var vadProvider: (any LocalNeuralVADProvider)?
    private var modernSpeechProvider: (any ModernSpeechRecognizerProvider)?

    func setTTS(_ provider: (any LocalNeuralTTSProvider)?) {
        lock.lock()
        ttsProvider = provider
        lock.unlock()
    }

    func getTTS() -> (any LocalNeuralTTSProvider)? {
        lock.lock()
        defer { lock.unlock() }
        return ttsProvider
    }

    func setVAD(_ provider: (any LocalNeuralVADProvider)?) {
        lock.lock()
        vadProvider = provider
        lock.unlock()
    }

    func getVAD() -> (any LocalNeuralVADProvider)? {
        lock.lock()
        defer { lock.unlock() }
        return vadProvider
    }

    func setModernSpeech(_ provider: (any ModernSpeechRecognizerProvider)?) {
        lock.lock()
        modernSpeechProvider = provider
        lock.unlock()
    }

    func getModernSpeech() -> (any ModernSpeechRecognizerProvider)? {
        lock.lock()
        defer { lock.unlock() }
        return modernSpeechProvider
    }

    func clearAll() {
        lock.lock()
        ttsProvider = nil
        vadProvider = nil
        modernSpeechProvider = nil
        lock.unlock()
    }
}

/// Lock-protected sink allowing the `AVAudioEngine` input tap to stay installed across
/// `SFSpeechRecognizer` error 1110 re-arms without audible tap teardown/reinstall stutters.
private final class LockedRecognitionBufferSink: @unchecked Sendable {
    private let lock = NSLock()
    private var activeRequest: SFSpeechAudioBufferRecognitionRequest?
    private var modernProvider: (any ModernSpeechRecognizerProvider)?

    func setRequest(_ request: SFSpeechAudioBufferRecognitionRequest?) {
        lock.lock()
        activeRequest = request
        lock.unlock()
    }

    func setModernProvider(_ provider: (any ModernSpeechRecognizerProvider)?) {
        lock.lock()
        modernProvider = provider
        lock.unlock()
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        let req = activeRequest
        let modern = modernProvider
        lock.unlock()
        if let modern {
            modern.append(buffer: buffer)
        } else {
            req?.append(buffer)
        }
    }

    func clear() {
        lock.lock()
        activeRequest = nil
        modernProvider = nil
        lock.unlock()
    }
}

/// Resamples incoming live audio buffers to 16 kHz mono and emits 512-sample (32 ms) Silero VAD v5 windows.
private final class VadResampleAccumulator: @unchecked Sendable {
    private let lock = NSLock()
    private var pending16k: [Float] = []
    private let frameSize = 512

    func reset() {
        lock.lock()
        pending16k.removeAll(keepingCapacity: true)
        lock.unlock()
    }

    func score(buffer: AVAudioPCMBuffer, using provider: any LocalNeuralVADProvider) -> Float? {
        let mono = LocalNeuralAudioCodec.extractMonoFloat32(from: buffer)
        guard !mono.isEmpty else { return nil }
        let resampled = LocalNeuralAudioCodec.resampleMono(
            samples: mono,
            from: buffer.format.sampleRate,
            to: 16_000
        )
        guard !resampled.isEmpty else { return nil }

        var framesToScore: [[Float]] = []
        lock.lock()
        pending16k.append(contentsOf: resampled)
        while pending16k.count >= frameSize {
            framesToScore.append(Array(pending16k.prefix(frameSize)))
            pending16k.removeFirst(frameSize)
        }
        lock.unlock()

        guard !framesToScore.isEmpty else { return nil }
        var maxProb: Float = 0
        for frame in framesToScore {
            let p = provider.speechProbability(pcm16k: frame)
            if p.isFinite {
                maxProb = max(maxProb, max(0, min(1, p)))
            }
        }
        return maxProb
    }
}

private final class LockedTranscriptionGate: @unchecked Sendable {
    private let lock = NSLock()
    private var resumed = false
    private var task: SFSpeechRecognitionTask?
    private var timeoutWorkItem: DispatchWorkItem?
    private var latestText = ""

    func attach(task: SFSpeechRecognitionTask, timeout: DispatchWorkItem) {
        lock.lock()
        if resumed {
            lock.unlock()
            task.cancel()
            timeout.cancel()
            return
        }
        self.task = task
        self.timeoutWorkItem = timeout
        lock.unlock()
    }

    func updatePartial(_ text: String) {
        guard !text.isEmpty else { return }
        lock.lock()
        if !resumed {
            latestText = text
        }
        lock.unlock()
    }

    func finish(with text: String?, cancelTask: Bool, continuation: CheckedContinuation<String, Never>) {
        lock.lock()
        guard !resumed else {
            lock.unlock()
            return
        }
        resumed = true
        let activeTask = task
        let work = timeoutWorkItem
        let fallback = latestText
        task = nil
        timeoutWorkItem = nil
        lock.unlock()

        work?.cancel()
        if cancelTask {
            activeTask?.cancel()
        }
        continuation.resume(returning: text ?? fallback)
    }
}

public struct DirectVoiceConfigSnapshot: Codable, Sendable, Equatable {
    public let enabled: Bool
    public let configured: Bool
    public let provider: String
    public let modelId: String
    public let voiceId: String
    public let maskedKey: String
    public let preferredProvider: String
    public let highFidelityPlayback: Bool
    public let localNeuralAvailable: Bool
    public let localNeuralDownloaded: Bool
    public let localNeuralEngine: String
    public let openAiModelId: String
    public let openAiVoiceId: String
    public let openAiFallbackKeyAvailable: Bool
    public let activeVoiceQuality: String
    public let appleVoiceName: String
    public let vadEngine: String
    public let modernSpeechAvailable: Bool

    public init(
        enabled: Bool,
        configured: Bool,
        provider: String,
        modelId: String,
        voiceId: String,
        maskedKey: String,
        preferredProvider: String = VoiceProviderKind.auto.rawValue,
        highFidelityPlayback: Bool = true,
        localNeuralAvailable: Bool = false,
        localNeuralDownloaded: Bool = false,
        localNeuralEngine: String = "",
        openAiModelId: String = OnDeviceVoiceEngine.defaultOpenAiTtsModelId,
        openAiVoiceId: String = OnDeviceVoiceEngine.defaultOpenAiTtsVoiceId,
        openAiFallbackKeyAvailable: Bool = false,
        activeVoiceQuality: String = "compact",
        appleVoiceName: String = "",
        vadEngine: String = "rms",
        modernSpeechAvailable: Bool = false
    ) {
        self.enabled = enabled
        self.configured = configured
        self.provider = provider
        self.modelId = modelId
        self.voiceId = voiceId
        self.maskedKey = maskedKey
        self.preferredProvider = preferredProvider
        self.highFidelityPlayback = highFidelityPlayback
        self.localNeuralAvailable = localNeuralAvailable
        self.localNeuralDownloaded = localNeuralDownloaded
        self.localNeuralEngine = localNeuralEngine
        self.openAiModelId = openAiModelId
        self.openAiVoiceId = openAiVoiceId
        self.openAiFallbackKeyAvailable = openAiFallbackKeyAvailable
        self.activeVoiceQuality = activeVoiceQuality
        self.appleVoiceName = appleVoiceName
        self.vadEngine = vadEngine
        self.modernSpeechAvailable = modernSpeechAvailable
    }

    public func toDictionary() -> [String: Any] {
        [
            "enabled": enabled,
            "configured": configured,
            "provider": provider,
            "modelId": modelId,
            "voiceId": voiceId,
            "maskedKey": maskedKey,
            "preferredProvider": preferredProvider,
            "highFidelityPlayback": highFidelityPlayback,
            "localNeuralAvailable": localNeuralAvailable,
            "localNeuralDownloaded": localNeuralDownloaded,
            "localNeuralEngine": localNeuralEngine,
            "openAiModelId": openAiModelId,
            "openAiVoiceId": openAiVoiceId,
            "openAiFallbackKeyAvailable": openAiFallbackKeyAvailable,
            "activeVoiceQuality": activeVoiceQuality,
            "appleVoiceName": appleVoiceName,
            "vadEngine": vadEngine,
            "modernSpeechAvailable": modernSpeechAvailable,
        ]
    }
}

public typealias VoiceEngineConfig = DirectVoiceConfigSnapshot

@MainActor
public final class OnDeviceVoiceEngine: NSObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
    public static let shared = OnDeviceVoiceEngine()

    private nonisolated static let localNeuralRegistry = LockedLocalNeuralVoiceRegistry()

    public nonisolated static let defaultCartesiaModelId = "sonic-3.5"
    public nonisolated static let defaultCartesiaVoiceId = "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4"
    public nonisolated static let cartesiaApiVersion = "2026-03-01"
    public nonisolated static let cartesiaTtsURL = URL(string: "https://api.cartesia.ai/tts/bytes")!
    public nonisolated static let maxCartesiaTranscriptChars = 5_000
    public nonisolated static let maxCartesiaWavBytes = 8 * 1024 * 1024

    public nonisolated static let openAiTtsURL = URL(string: "https://api.openai.com/v1/audio/speech")!
    public nonisolated static let defaultOpenAiTtsModelId = "gpt-4o-mini-tts"
    public nonisolated static let defaultOpenAiTtsVoiceId = "coral"
    public nonisolated static let maxOpenAiTranscriptChars = 4_096
    public nonisolated static let supportedOpenAiTtsVoices: Set<String> = [
        "coral", "marin", "alloy", "ash", "ballad", "cedar",
        "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse",
    ]
    public nonisolated static let maxChunkSynthesisChars = 220

    private enum VoiceDefaultsKey {
        static let enabled = "eliza.directVoice.enabled"
        static let modelId = "eliza.directVoice.modelId"
        static let voiceId = "eliza.directVoice.voiceId"
        static let preferredProvider = "eliza.directVoice.preferredProvider"
        static let highFidelityPlayback = "eliza.directVoice.highFidelityPlayback"
        static let openAiModelId = "eliza.directVoice.openAiModelId"
        static let openAiVoiceId = "eliza.directVoice.openAiVoiceId"
        static let localNeuralVoiceId = "eliza.directVoice.localNeuralVoiceId"
    }

    // MARK: - Plug-In Local Neural TTS / Silero VAD / Modern Speech Registration

    /// Registers (or clears when `nil`) an on-device neural TTS backend (e.g., Paradee-8M / Kokoro-82M from `ElizaLocalVoice`).
    public nonisolated static func registerLocalNeuralTTS(_ provider: (any LocalNeuralTTSProvider)?) {
        localNeuralRegistry.setTTS(provider)
    }

    public nonisolated static func registeredLocalNeuralTTS() -> (any LocalNeuralTTSProvider)? {
        localNeuralRegistry.getTTS()
    }

    /// Registers (or clears when `nil`) an on-device neural VAD backend (e.g., Silero VAD v5 from `ElizaLocalVoice`).
    public nonisolated static func registerLocalNeuralVAD(_ provider: (any LocalNeuralVADProvider)?) {
        localNeuralRegistry.setVAD(provider)
    }

    public nonisolated static func registeredLocalNeuralVAD() -> (any LocalNeuralVADProvider)? {
        localNeuralRegistry.getVAD()
    }

    /// Registers (or clears when `nil`) a modern speech recognition provider (e.g., iOS 26 `SpeechAnalyzer` wrapper).
    public nonisolated static func registerModernSpeechRecognizer(_ provider: (any ModernSpeechRecognizerProvider)?) {
        localNeuralRegistry.setModernSpeech(provider)
    }

    public nonisolated static func registeredModernSpeechRecognizer() -> (any ModernSpeechRecognizerProvider)? {
        localNeuralRegistry.getModernSpeech()
    }

    public nonisolated static func clearLocalNeuralProviders() {
        localNeuralRegistry.clearAll()
    }

    /// Reports whether iOS 26 / macOS 26 modern `SpeechTranscriber` is available on this OS build.
    public nonisolated static var isModernSpeechAnalyzerAvailable: Bool {
        if #available(iOS 26.0, macOS 26.0, *) {
            return SpeechTranscriber.isAvailable
        }
        return false
    }

    /// Pure deterministic audio-session policy helper so routing & DSP guarantees are verified in unit tests.
    public nonisolated static func audioSessionPlan(for purpose: VoiceAudioSessionPurpose) -> VoiceAudioSessionPlan {
        switch purpose {
        case .playback:
            // Full-bandwidth wideband playback (.playback natively uses A2DP on Bluetooth & stereo speaker;
            // NEVER narrowband .voiceChat or 8/16 kHz mono .allowBluetoothHFP).
            return VoiceAudioSessionPlan(
                purpose: .playback,
                categoryName: "playback",
                modeName: "spokenAudio",
                allowBluetoothA2DP: true,
                allowBluetoothHFP: false,
                defaultToSpeaker: true,
                duckOthers: true,
                enableVoiceProcessingIO: false
            )
        case .captureHiFi:
            // Clean wideband half-duplex mic capture with A2DP Bluetooth output preserved (no HFP downgrade,
            // no .voiceChat telephony bandpass EQ, no VP-IO).
            return VoiceAudioSessionPlan(
                purpose: .captureHiFi,
                categoryName: "playAndRecord",
                modeName: "default",
                allowBluetoothA2DP: true,
                allowBluetoothHFP: false,
                defaultToSpeaker: true,
                duckOthers: false,
                enableVoiceProcessingIO: false
            )
        case .captureFullDuplex:
            // Opt-in legacy full-duplex AEC capture ONLY when highFidelityPlayback == false.
            return VoiceAudioSessionPlan(
                purpose: .captureFullDuplex,
                categoryName: "playAndRecord",
                modeName: "voiceChat",
                allowBluetoothA2DP: true,
                allowBluetoothHFP: false,
                defaultToSpeaker: true,
                duckOthers: false,
                enableVoiceProcessingIO: true
            )
        case .dictationRecording:
            return VoiceAudioSessionPlan(
                purpose: .dictationRecording,
                categoryName: "playAndRecord",
                modeName: "measurement",
                allowBluetoothA2DP: true,
                allowBluetoothHFP: false,
                defaultToSpeaker: true,
                duckOthers: false,
                enableVoiceProcessingIO: false
            )
        }
    }

    public var onEvent: ((_ eventName: String, _ payload: [String: Any]) -> Void)?

    private let urlSession: URLSession
    private let voiceDefaults: UserDefaults
    private let secretStore: DirectSecretStore

    private let synthesizer = AVSpeechSynthesizer()
    private let muteGate = VoiceEchoMuteGate()
    private let vadMonitor = VoiceActivityMonitor()
    private let vadResampler = VadResampleAccumulator()
    private let recognitionBufferSink = LockedRecognitionBufferSink()
    private var preferredVoice: AVSpeechSynthesisVoice?
    private var isOutputMuted = false
    private var isPlaybackSessionActive = false
    private var hardwareAecActive = false

    private enum ResolvedTtsBackend {
        case localNeural(provider: any LocalNeuralTTSProvider, voiceId: String?)
        case cartesia(apiKey: String, modelId: String, voiceId: String)
        case openai(apiKey: String, modelId: String, voiceId: String)
        case apple

        var name: String {
            switch self {
            case .localNeural: return "local_neural"
            case .cartesia: return "cartesia"
            case .openai: return "openai"
            case .apple: return "apple"
            }
        }
    }

    private struct QueuedUtterance {
        let playbackId: String
        let requestId: String
        let text: String
    }

    private struct PrefetchedWavChunk {
        let chunkText: String
        let task: Task<Data?, Never>
    }

    private struct PrefetchedWavBundle {
        let backendName: String
        let chunks: [PrefetchedWavChunk]
    }

    private struct PendingWavPlayback {
        let item: QueuedUtterance
        let backendName: String
        let chunkText: String
        let remainingFallbackText: String
        let isFinalChunkOfPlayback: Bool
        let prefetchTask: Task<Data?, Never>?
        let synthesizeOnDemand: @Sendable () async -> Data?
    }

    private var preparedUtterances: [String: QueuedUtterance] = [:]
    private var prefetchedWavBundles: [String: PrefetchedWavBundle] = [:]
    private var activeUtterances: [ObjectIdentifier: QueuedUtterance] = [:]
    private var activeWavTask: Task<Void, Never>?
    private var activeAudioPlayer: AVAudioPlayer?
    private var activeWavPlayback: PendingWavPlayback?
    private var activeWavGeneration: UInt64 = 0
    private var pendingWavQueue: [PendingWavPlayback] = []
    private var lastSpokenNormalized = ""
    private var lastSpokenWords: Set<String> = []
    private var lastSpokenEndedAt: CFAbsoluteTime = 0

    // Test-introspection hooks (unused in production)
    internal private(set) var lastPlaybackBackend: String = ""
    internal private(set) var cartesiaFallbackCount: Int = 0
    internal private(set) var lastAudioSessionPlan: VoiceAudioSessionPlan?
    internal private(set) var audioSessionHistory: [VoiceAudioSessionPlan] = []
    internal private(set) var deferredCaptureId: String?
    internal private(set) var deferredCaptureBargeIn: Bool = false
    internal private(set) var audioTapInstallCount: Int = 0
    internal var onAppleSynthesizerFallback: ((_ playbackId: String, _ requestId: String, _ text: String) -> Void)?
    internal var onWavSynthesizedForTesting: ((_ backendName: String, _ wavData: Data) -> Void)?
    internal var appleSpeechHandlerForTesting: ((_ utterance: AVSpeechUtterance, _ playbackId: String, _ requestId: String) -> Void)?
    internal var bypassHardwareCaptureForTesting: Bool = false

    // Live voice capture (Talk mode)
    private var audioEngine: AVAudioEngine?
    private var audioEngineTapInstalled = false
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var activeModernSpeechProvider: (any ModernSpeechRecognizerProvider)?
    private var activeCaptureId: String?
    private var activeBargeIn = false
    private var didEmitBargeInForCurrentTurn = false
    private var latestPartialText = ""
    private var lastPartialChangedAt: CFAbsoluteTime = 0
    private var silenceTimer: Timer?
    private var recognitionGeneration: UInt64 = 0
    private var noSpeechRearmCount = 0
    private var lastNoSpeechRearmAt: CFAbsoluteTime = 0
    private static let maxNoSpeechRearms = 20

    // Adaptive VAD endpointing constants
    internal nonisolated static let initialWaitBeforeSpeechDelay: TimeInterval = 2.2
    internal nonisolated static let activeSpeechHoldDelay: TimeInterval = 1.35
    internal nonisolated static let stabilizedPostSpeechDelay: TimeInterval = 0.85
    internal nonisolated static let singleWordUnsettledDelay: TimeInterval = 1.05
    internal nonisolated static let whisperFallbackDelay: TimeInterval = 1.10
    internal nonisolated static let minimumCommitFloorDelay: TimeInterval = 0.35
    internal nonisolated static let minimumBargeInFrames = 2

    // Dictation recording (Mic button)
    private var audioRecorder: AVAudioRecorder?
    private var activeRecordingId: String?
    private var activeRecordingURL: URL?
    private var activeRecordingStartedAt: Date?
    private var completedRecordings: [String: URL] = [:]

    private convenience override init() {
        self.init(
            urlSession: .shared,
            defaults: AppGroupContainer.sharedDefaults,
            secretStore: KeychainDirectSecretStore()
        )
    }

    internal init(
        urlSession: URLSession,
        defaults: UserDefaults,
        secretStore: DirectSecretStore
    ) {
        self.urlSession = urlSession
        self.voiceDefaults = defaults
        self.secretStore = secretStore
        super.init()
        synthesizer.delegate = self
    }

    /// Clean high-fidelity half-duplex mode (defaults to `true`).
    /// Keeps TTS strictly in wideband `.playback` + `.spokenAudio` without mid-speech `.voiceChat` / HFP hijacks.
    public var highFidelityPlayback: Bool {
        get {
            if voiceDefaults.object(forKey: VoiceDefaultsKey.highFidelityPlayback) == nil {
                return true
            }
            return voiceDefaults.bool(forKey: VoiceDefaultsKey.highFidelityPlayback)
        }
        set {
            voiceDefaults.set(newValue, forKey: VoiceDefaultsKey.highFidelityPlayback)
        }
    }

    /// Active Apple speech voice quality tier (`"premium"`, `"enhanced"`, or `"compact"`) so UI can inform
    /// users when only a compact voice such as Samantha is installed.
    public var activeVoiceQuality: String {
        warmSpeechOutput()
        return Self.voiceQualityLabel(for: preferredVoice?.quality ?? .default)
    }

    public nonisolated static func voiceQualityLabel(for quality: AVSpeechSynthesisVoiceQuality) -> String {
        switch quality {
        case .premium: return "premium"
        case .enhanced: return "enhanced"
        default: return "compact"
        }
    }

    private var isAnyTtsActive: Bool {
        synthesizer.isSpeaking
            || !activeUtterances.isEmpty
            || activeWavTask != nil
            || (activeAudioPlayer?.isPlaying == true)
            || activeWavPlayback != nil
    }

    private var isPlaybackActiveOrQueued: Bool {
        isAnyTtsActive || !pendingWavQueue.isEmpty || !preparedUtterances.isEmpty
    }

    // MARK: - Multi-Provider Voice Configuration (Local Neural / Cartesia / OpenAI / Apple)

    public func getVoiceConfig() -> DirectVoiceConfigSnapshot {
        warmSpeechOutput()
        let enabled = voiceDefaults.bool(forKey: VoiceDefaultsKey.enabled)
        let preferred = VoiceProviderKind.parse(voiceDefaults.string(forKey: VoiceDefaultsKey.preferredProvider)) ?? .auto

        let storedModelId = (voiceDefaults.string(forKey: VoiceDefaultsKey.modelId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let cartesiaModelId = storedModelId.isEmpty ? Self.defaultCartesiaModelId : storedModelId
        let storedVoiceId = (voiceDefaults.string(forKey: VoiceDefaultsKey.voiceId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let cartesiaVoiceId = storedVoiceId.isEmpty ? Self.defaultCartesiaVoiceId : storedVoiceId

        let storedOpenAiModel = (voiceDefaults.string(forKey: VoiceDefaultsKey.openAiModelId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let openAiModelId = storedOpenAiModel.isEmpty ? Self.defaultOpenAiTtsModelId : storedOpenAiModel
        let storedOpenAiVoice = (voiceDefaults.string(forKey: VoiceDefaultsKey.openAiVoiceId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let openAiVoiceId = Self.resolveOpenAiVoiceId(storedOpenAiVoice)

        let localProvider = Self.registeredLocalNeuralTTS()
        let localStatus = localProvider?.status()
        let localAvailable = localStatus?.available ?? false
        let localDownloaded = localStatus?.downloaded ?? false
        let localEngine = localProvider?.engineIdentifier ?? localStatus?.engineName ?? ""

        let rawVoiceKey = storedVoiceCredential()?.key
        let openAiFallbackKey = loadFallbackOpenAiLlmApiKey()
        let openAiFallbackAvailable = openAiFallbackKey != nil
        let resolvedBackend = resolveActiveTtsBackend()

        let effectiveProvider = resolvedBackend.name
        let effectiveModelId: String
        let effectiveVoiceId: String
        let effectiveConfigured: Bool
        let effectiveMaskedKey: String

        switch resolvedBackend {
        case .localNeural(_, let localVoice):
            let statusModel = (localStatus?.modelId.isEmpty == false) ? localStatus!.modelId : localEngine
            effectiveModelId = statusModel.isEmpty ? "local-neural" : statusModel
            effectiveVoiceId = localVoice ?? localStatus?.activeVoiceId ?? ""
            effectiveConfigured = true
            effectiveMaskedKey = DirectKeySecurity.maskApiKey(rawVoiceKey)
        case .openai(let key, let model, let voice):
            effectiveModelId = model
            effectiveVoiceId = voice
            effectiveConfigured = true
            effectiveMaskedKey = DirectKeySecurity.maskApiKey(key)
        case .cartesia(let key, let model, let voice):
            effectiveModelId = model
            effectiveVoiceId = voice
            effectiveConfigured = true
            effectiveMaskedKey = DirectKeySecurity.maskApiKey(key)
        case .apple:
            if preferred == .openai {
                effectiveModelId = openAiModelId
                effectiveVoiceId = openAiVoiceId
                let candidateKey = storedVoiceKey(for: .openai) ?? openAiFallbackKey
                effectiveConfigured = candidateKey != nil
                effectiveMaskedKey = DirectKeySecurity.maskApiKey(candidateKey)
            } else {
                effectiveModelId = cartesiaModelId
                effectiveVoiceId = cartesiaVoiceId
                let cartesiaKey = storedVoiceKey(for: .cartesia)
                effectiveConfigured = cartesiaKey != nil
                effectiveMaskedKey = DirectKeySecurity.maskApiKey(cartesiaKey)
            }
        }

        let vadProvider = Self.registeredLocalNeuralVAD()
        let vadEngineName = (vadProvider?.isReady == true) ? (vadProvider?.engineIdentifier ?? "silero-vad-v5") : "rms"

        return DirectVoiceConfigSnapshot(
            enabled: enabled,
            configured: effectiveConfigured,
            provider: effectiveProvider,
            modelId: effectiveModelId,
            voiceId: effectiveVoiceId,
            maskedKey: effectiveMaskedKey,
            preferredProvider: preferred.rawValue,
            highFidelityPlayback: highFidelityPlayback,
            localNeuralAvailable: localAvailable,
            localNeuralDownloaded: localDownloaded,
            localNeuralEngine: localEngine,
            openAiModelId: openAiModelId,
            openAiVoiceId: openAiVoiceId,
            openAiFallbackKeyAvailable: openAiFallbackAvailable,
            activeVoiceQuality: Self.voiceQualityLabel(for: preferredVoice?.quality ?? .default),
            appleVoiceName: preferredVoice?.name ?? "",
            vadEngine: vadEngineName,
            modernSpeechAvailable: Self.isModernSpeechAnalyzerAvailable
        )
    }

    @discardableResult
    public func saveVoiceConfig(
        enabled: Bool? = nil,
        apiKey: String? = nil,
        clearKey: Bool = false,
        modelId: String? = nil,
        voiceId: String? = nil,
        preferredProvider: String? = nil,
        highFidelityPlayback: Bool? = nil
    ) throws -> DirectVoiceConfigSnapshot {
        // Validate key BEFORE mutating persisted state.
        var validatedNewKey: String?
        if !clearKey, let rawKey = apiKey {
            let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                guard let valid = DirectKeySecurity.validateApiKey(trimmed) else {
                    throw DirectLlmError.invalidApiKey
                }
                validatedNewKey = valid
            }
        }

        let savedPreference = VoiceProviderKind.parse(voiceDefaults.string(forKey: VoiceDefaultsKey.preferredProvider)) ?? .auto
        let resolvedPreference = preferredProvider.map { VoiceProviderKind.parse($0) ?? .auto } ?? savedPreference
        if clearKey {
            try secretStore.removeSecret(slot: ElizaSecureStoreCore.directVoiceApiKeySlot)
        } else if let validatedNewKey {
            guard let binding = DirectVoiceKeyBinding(preference: resolvedPreference, key: validatedNewKey) else {
                if resolvedPreference == .cartesia || resolvedPreference == .openai { throw DirectLlmError.invalidApiKey }
                throw DirectVoiceKeyError.providerRequired
            }
            try NativeDirectKey(binding: binding, key: validatedNewKey)
                .write(to: secretStore, slot: ElizaSecureStoreCore.directVoiceApiKeySlot)
        }

        if preferredProvider != nil {
            voiceDefaults.set(resolvedPreference.rawValue, forKey: VoiceDefaultsKey.preferredProvider)
        }

        if let highFidelityPlayback {
            voiceDefaults.set(highFidelityPlayback, forKey: VoiceDefaultsKey.highFidelityPlayback)
        }

        if let modelId {
            let trimmed = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
            if resolvedPreference == .openai || Self.looksLikeOpenAiTtsModel(trimmed) {
                voiceDefaults.set(
                    trimmed.isEmpty ? Self.defaultOpenAiTtsModelId : trimmed,
                    forKey: VoiceDefaultsKey.openAiModelId
                )
            } else {
                voiceDefaults.set(
                    trimmed.isEmpty ? Self.defaultCartesiaModelId : trimmed,
                    forKey: VoiceDefaultsKey.modelId
                )
            }
        }
        if let voiceId {
            let trimmed = voiceId.trimmingCharacters(in: .whitespacesAndNewlines)
            if resolvedPreference == .openai {
                voiceDefaults.set(
                    Self.resolveOpenAiVoiceId(trimmed),
                    forKey: VoiceDefaultsKey.openAiVoiceId
                )
            } else if resolvedPreference == .localNeural {
                voiceDefaults.set(trimmed, forKey: VoiceDefaultsKey.localNeuralVoiceId)
            } else {
                voiceDefaults.set(
                    trimmed.isEmpty ? Self.defaultCartesiaVoiceId : trimmed,
                    forKey: VoiceDefaultsKey.voiceId
                )
            }
        }
        if let enabled {
            voiceDefaults.set(enabled, forKey: VoiceDefaultsKey.enabled)
        } else if clearKey {
            voiceDefaults.set(false, forKey: VoiceDefaultsKey.enabled)
        }

        let snapshot = getVoiceConfig()
        ElizaDiagnosticsLog.record(
            "Voice saveVoiceConfig provider=\(snapshot.provider) preferred=\(snapshot.preferredProvider) modelId=\(snapshot.modelId) enabled=\(snapshot.enabled) configured=\(snapshot.configured) hiFi=\(snapshot.highFidelityPlayback)"
        )
        return snapshot
    }

    private func storedVoiceCredential() -> NativeDirectKey<DirectVoiceKeyBinding>? {
        NativeDirectKey.read(from: secretStore, slot: ElizaSecureStoreCore.directVoiceApiKeySlot)
    }

    private func storedVoiceKey(for binding: DirectVoiceKeyBinding) -> String? {
        let record = storedVoiceCredential()
        return record?.binding == binding ? record?.key : nil
    }

    private func loadFallbackOpenAiLlmApiKey() -> String? {
        DirectLlmCoordinator.openAiVoiceFallback(defaults: voiceDefaults, secretStore: secretStore)
    }

    private func resolveOpenAiTtsCredentials() -> (apiKey: String, modelId: String, voiceId: String)? {
        let key = storedVoiceKey(for: .openai) ?? loadFallbackOpenAiLlmApiKey()
        guard let apiKey = key else { return nil }
        let storedModel = (voiceDefaults.string(forKey: VoiceDefaultsKey.openAiModelId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let modelId = Self.resolveOpenAiModelId(storedModel)
        let storedVoice = (voiceDefaults.string(forKey: VoiceDefaultsKey.openAiVoiceId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let voiceId = Self.resolveOpenAiVoiceId(storedVoice)
        return (apiKey: apiKey, modelId: modelId, voiceId: voiceId)
    }

    private func resolveCartesiaCredentials(requireEnabled: Bool = true) -> (apiKey: String, modelId: String, voiceId: String)? {
        if requireEnabled && !voiceDefaults.bool(forKey: VoiceDefaultsKey.enabled) {
            return nil
        }
        guard let apiKey = storedVoiceKey(for: .cartesia) else {
            return nil
        }
        let storedModel = (voiceDefaults.string(forKey: VoiceDefaultsKey.modelId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let storedVoice = (voiceDefaults.string(forKey: VoiceDefaultsKey.voiceId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return (
            apiKey: apiKey,
            modelId: storedModel.isEmpty ? Self.defaultCartesiaModelId : storedModel,
            voiceId: storedVoice.isEmpty ? Self.defaultCartesiaVoiceId : storedVoice
        )
    }

    private func resolveActiveTtsBackend() -> ResolvedTtsBackend {
        let preferred = VoiceProviderKind.parse(voiceDefaults.string(forKey: VoiceDefaultsKey.preferredProvider)) ?? .auto
        let enabled = voiceDefaults.bool(forKey: VoiceDefaultsKey.enabled)
        let localProvider = Self.registeredLocalNeuralTTS()
        let localReadyProvider: (any LocalNeuralTTSProvider)? = (localProvider?.isReady == true) ? localProvider : nil
        let storedLocalVoice = (voiceDefaults.string(forKey: VoiceDefaultsKey.localNeuralVoiceId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let localVoiceOpt = storedLocalVoice.isEmpty ? nil : storedLocalVoice

        switch preferred {
        case .apple:
            return .apple
        case .localNeural:
            if let localReadyProvider {
                return .localNeural(provider: localReadyProvider, voiceId: localVoiceOpt)
            }
            if let cartesia = resolveCartesiaCredentials(requireEnabled: true) {
                return .cartesia(apiKey: cartesia.apiKey, modelId: cartesia.modelId, voiceId: cartesia.voiceId)
            }
            return .apple
        case .openai:
            if enabled, let openai = resolveOpenAiTtsCredentials() {
                return .openai(apiKey: openai.apiKey, modelId: openai.modelId, voiceId: openai.voiceId)
            }
            if let localReadyProvider {
                return .localNeural(provider: localReadyProvider, voiceId: localVoiceOpt)
            }
            return .apple
        case .cartesia:
            if let cartesia = resolveCartesiaCredentials(requireEnabled: true) {
                return .cartesia(apiKey: cartesia.apiKey, modelId: cartesia.modelId, voiceId: cartesia.voiceId)
            }
            if let localReadyProvider {
                return .localNeural(provider: localReadyProvider, voiceId: localVoiceOpt)
            }
            return .apple
        case .auto:
            // Automatic top preference: downloaded on-device neural TTS (Paradee-8M / Kokoro-82M).
            if let localReadyProvider {
                return .localNeural(provider: localReadyProvider, voiceId: localVoiceOpt)
            }
            if let cartesia = resolveCartesiaCredentials(requireEnabled: true) {
                return .cartesia(apiKey: cartesia.apiKey, modelId: cartesia.modelId, voiceId: cartesia.voiceId)
            }
            if enabled, let openai = resolveOpenAiTtsCredentials() {
                return .openai(apiKey: openai.apiKey, modelId: openai.modelId, voiceId: openai.voiceId)
            }
            return .apple
        }
    }

    // OpenAI retires gpt-4o-mini-tts, tts-1 and tts-1-hd on 6 Jan 2027
    // (see #41788). Accept any OpenAI TTS-style id so a stored newer model
    // is not silently replaced by a retiring default; gpt-realtime ids are
    // deliberately excluded because they do not work on /v1/audio/speech.
    internal nonisolated static func looksLikeOpenAiTtsModel(_ raw: String) -> Bool {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower == "tts-1" || lower == "tts-1-hd" || lower == "gpt-4o-mini-tts" || lower.hasPrefix("gpt-4o-mini-tts-") {
            return true
        }
        // gpt-realtime ids do not work on /v1/audio/speech, even when they
        // mention tts (e.g. gpt-realtime-tts), so reject them explicitly
        // before the looser rules below can admit them.
        if lower.hasPrefix("gpt-realtime") {
            return false
        }
        if lower.hasPrefix("tts-") {
            // Require a non-empty suffix: bare "tts-" is not a model id.
            return lower.count > "tts-".count
        }
        guard lower.hasPrefix("gpt-") else {
            return false
        }
        // Anchor "tts" as its own hyphen-delimited segment, so ids like
        // "gpt-4o" or "gpt-ttsfoo" do not slip through.
        return lower.split(separator: "-").contains("tts")
    }

    internal nonisolated static func resolveOpenAiModelId(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, looksLikeOpenAiTtsModel(trimmed) else {
            return defaultOpenAiTtsModelId
        }
        return trimmed
    }

    internal nonisolated static func resolveOpenAiVoiceId(_ raw: String) -> String {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty, supportedOpenAiTtsVoices.contains(lower) else {
            return defaultOpenAiTtsVoiceId
        }
        return lower
    }

    /// Splits long speech paragraphs on sentence boundaries so the first chunk starts playing
    /// immediately while subsequent chunks synthesize concurrently.
    internal nonisolated static func splitSpeechChunks(_ text: String, maxChunkChars: Int = maxChunkSynthesisChars) -> [String] {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let limit = max(60, maxChunkChars)
        if trimmed.count <= limit {
            return [trimmed]
        }

        // Split on sentence boundaries while keeping terminal punctuation attached.
        var sentences: [String] = []
        var current = ""
        let chars = Array(trimmed)
        for idx in chars.indices {
            let ch = chars[idx]
            current.append(ch)
            let isTerminal = (ch == "." || ch == "!" || ch == "?" || ch == "\n")
            let nextIsSpaceOrEnd = (idx + 1 == chars.count) || chars[idx + 1].isWhitespace
            if isTerminal && nextIsSpaceOrEnd {
                let piece = current.trimmingCharacters(in: .whitespacesAndNewlines)
                if !piece.isEmpty {
                    sentences.append(piece)
                }
                current = ""
            }
        }
        let trailing = current.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trailing.isEmpty {
            sentences.append(trailing)
        }

        var chunks: [String] = []
        var bucket = ""
        for sentence in sentences {
            if sentence.count > limit {
                if !bucket.isEmpty {
                    chunks.append(bucket)
                    bucket = ""
                }
                // Split an extra-long sentence on word boundaries.
                var wordBucket = ""
                for word in sentence.split(whereSeparator: \.isWhitespace) {
                    let candidate = wordBucket.isEmpty ? String(word) : "\(wordBucket) \(word)"
                    if candidate.count > limit && !wordBucket.isEmpty {
                        chunks.append(wordBucket)
                        wordBucket = String(word)
                    } else {
                        wordBucket = candidate
                    }
                }
                if !wordBucket.isEmpty {
                    chunks.append(wordBucket)
                }
                continue
            }

            let candidate = bucket.isEmpty ? sentence : "\(bucket) \(sentence)"
            if candidate.count > limit && !bucket.isEmpty {
                chunks.append(bucket)
                bucket = sentence
            } else {
                bucket = candidate
            }
        }
        if !bucket.isEmpty {
            chunks.append(bucket)
        }
        return chunks.isEmpty ? [trimmed] : chunks
    }

    internal nonisolated static func buildCartesiaTtsRequest(
        text: String,
        apiKey: String,
        modelId: String = OnDeviceVoiceEngine.defaultCartesiaModelId,
        voiceId: String = OnDeviceVoiceEngine.defaultCartesiaVoiceId
    ) throws -> URLRequest {
        guard let validKey = DirectKeySecurity.validateApiKey(apiKey) else {
            throw DirectLlmError.invalidApiKey
        }
        let resolvedModel = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedVoice = voiceId.trimmingCharacters(in: .whitespacesAndNewlines)
        let transcript = String(text.prefix(maxCartesiaTranscriptChars))

        let payload: [String: Any] = [
            "model_id": resolvedModel.isEmpty ? defaultCartesiaModelId : resolvedModel,
            "transcript": transcript,
            "voice": [
                "mode": "id",
                "id": resolvedVoice.isEmpty ? defaultCartesiaVoiceId : resolvedVoice,
            ],
            "output_format": [
                "container": "wav",
                "encoding": "pcm_s16le",
                "sample_rate": 24_000,
            ],
        ]
        let body = try JSONSerialization.data(withJSONObject: payload, options: [])
        var request = URLRequest(url: cartesiaTtsURL)
        request.httpMethod = "POST"
        request.httpBody = body
        request.timeoutInterval = 20
        request.setValue("Bearer \(validKey)", forHTTPHeaderField: "Authorization")
        request.setValue(cartesiaApiVersion, forHTTPHeaderField: "Cartesia-Version")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return request
    }

    internal nonisolated static func buildOpenAiTtsRequest(
        text: String,
        apiKey: String,
        modelId: String = OnDeviceVoiceEngine.defaultOpenAiTtsModelId,
        voiceId: String = OnDeviceVoiceEngine.defaultOpenAiTtsVoiceId
    ) throws -> URLRequest {
        guard let validKey = DirectKeySecurity.validateApiKey(apiKey) else {
            throw DirectLlmError.invalidApiKey
        }
        let resolvedModel = resolveOpenAiModelId(modelId)
        let resolvedVoice = resolveOpenAiVoiceId(voiceId)
        let input = String(text.prefix(maxOpenAiTranscriptChars))

        let payload: [String: Any] = [
            "model": resolvedModel,
            "input": input,
            "voice": resolvedVoice,
            "response_format": "wav",
        ]
        let body = try JSONSerialization.data(withJSONObject: payload, options: [])
        var request = URLRequest(url: openAiTtsURL)
        request.httpMethod = "POST"
        request.httpBody = body
        request.timeoutInterval = 20
        request.setValue("Bearer \(validKey)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return request
    }

    internal nonisolated static func isValidWavData(_ data: Data) -> Bool {
        guard data.count >= 44, data.count <= maxCartesiaWavBytes else {
            return false
        }
        let bytes = [UInt8](data.prefix(12))
        // "RIFF" at 0..3 and "WAVE" at 8..11
        return bytes[0] == 0x52 && bytes[1] == 0x49 && bytes[2] == 0x46 && bytes[3] == 0x46
            && bytes[8] == 0x57 && bytes[9] == 0x41 && bytes[10] == 0x56 && bytes[11] == 0x45
    }

    private nonisolated static func fetchCartesiaWavData(
        session: URLSession,
        text: String,
        apiKey: String,
        modelId: String,
        voiceId: String
    ) async -> Data? {
        guard !Task.isCancelled else { return nil }
        do {
            let request = try buildCartesiaTtsRequest(
                text: text,
                apiKey: apiKey,
                modelId: modelId,
                voiceId: voiceId
            )
            let (data, response) = try await session.data(for: request)
            guard !Task.isCancelled else { return nil }
            guard let http = response as? HTTPURLResponse else {
                ElizaDiagnosticsLog.record("Voice Cartesia TTS failed: invalid HTTP response")
                return nil
            }
            guard (200..<300).contains(http.statusCode) else {
                ElizaDiagnosticsLog.record("Voice Cartesia TTS HTTP \(http.statusCode); falling back to Apple TTS")
                return nil
            }
            guard isValidWavData(data) else {
                ElizaDiagnosticsLog.record("Voice Cartesia TTS invalid WAV payload (\(data.count) bytes); falling back to Apple TTS")
                return nil
            }
            return data
        } catch is CancellationError {
            return nil
        } catch let urlError as URLError where urlError.code == .cancelled {
            return nil
        } catch {
            ElizaDiagnosticsLog.record("Voice Cartesia TTS error: \(error.localizedDescription); falling back to Apple TTS")
            return nil
        }
    }

    private nonisolated static func fetchOpenAiWavData(
        session: URLSession,
        text: String,
        apiKey: String,
        modelId: String,
        voiceId: String
    ) async -> Data? {
        guard !Task.isCancelled else { return nil }
        do {
            let request = try buildOpenAiTtsRequest(
                text: text,
                apiKey: apiKey,
                modelId: modelId,
                voiceId: voiceId
            )
            let (data, response) = try await session.data(for: request)
            guard !Task.isCancelled else { return nil }
            guard let http = response as? HTTPURLResponse else {
                ElizaDiagnosticsLog.record("Voice OpenAI TTS failed: invalid HTTP response")
                return nil
            }
            guard (200..<300).contains(http.statusCode) else {
                ElizaDiagnosticsLog.record("Voice OpenAI TTS HTTP \(http.statusCode); falling back to Apple TTS")
                return nil
            }
            guard isValidWavData(data) else {
                ElizaDiagnosticsLog.record("Voice OpenAI TTS invalid WAV payload (\(data.count) bytes); falling back to Apple TTS")
                return nil
            }
            return data
        } catch is CancellationError {
            return nil
        } catch let urlError as URLError where urlError.code == .cancelled {
            return nil
        } catch {
            ElizaDiagnosticsLog.record("Voice OpenAI TTS error: \(error.localizedDescription); falling back to Apple TTS")
            return nil
        }
    }

    private nonisolated static func synthesizeLocalNeuralWavData(
        provider: any LocalNeuralTTSProvider,
        text: String,
        voiceId: String?
    ) async -> Data? {
        guard !Task.isCancelled else { return nil }
        do {
            let audio = try await provider.synthesize(text: text, voiceId: voiceId, speed: 1.0)
            guard !Task.isCancelled else { return nil }
            guard isValidWavData(audio.wavData) else {
                ElizaDiagnosticsLog.record("Voice local neural TTS returned invalid WAV (\(audio.wavData.count) bytes); falling back to Apple TTS")
                return nil
            }
            return audio.wavData
        } catch is CancellationError {
            return nil
        } catch {
            ElizaDiagnosticsLog.record("Voice local neural TTS error: \(error.localizedDescription); falling back to Apple TTS")
            return nil
        }
    }

    public var voiceCapability: VoiceCapability {
        let effectiveAec = !highFidelityPlayback && hardwareAecActive
        return VoiceCapability(
            echoCancelled: effectiveAec,
            fullDuplexBargeIn: effectiveAec && activeBargeIn,
            hardwareVoiceProcessing: effectiveAec
        )
    }

    private var isFullDuplexCaptureActive: Bool {
        !highFidelityPlayback && hardwareAecActive && activeBargeIn && activeCaptureId != nil
    }

    public func checkPermissions() -> String {
        let mic = AVAudioApplication.shared.recordPermission
        switch mic {
        case .granted:
            let speech = SFSpeechRecognizer.authorizationStatus()
            if speech == .denied || speech == .restricted {
                return "denied"
            }
            return speech == .authorized ? "granted" : "prompt"
        case .denied:
            return "denied"
        case .undetermined:
            return "prompt"
        @unknown default:
            return "prompt"
        }
    }

    public func requestPermissions() async -> String {
        let micGranted: Bool = await withCheckedContinuation { cont in
            AVAudioApplication.requestRecordPermission { granted in
                cont.resume(returning: granted)
            }
        }
        guard micGranted else {
            return "denied"
        }
        let speechStatus: SFSpeechRecognizerAuthorizationStatus = await withCheckedContinuation { cont in
            SFSpeechRecognizer.requestAuthorization { status in
                cont.resume(returning: status)
            }
        }
        return speechStatus == .authorized ? "granted" : "denied"
    }

    public func warmSpeechOutput() {
        if preferredVoice == nil {
            preferredVoice = selectBestVoice()
        }
    }

    public func localSpeechStatus(ttsOnly: Bool) -> (ready: Bool, ttsReady: Bool) {
        warmSpeechOutput()
        let modernReady = Self.registeredModernSpeechRecognizer()?.isAvailable == true
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer()
        let asrReady = modernReady || (recognizer?.isAvailable ?? false)
        return (ready: ttsOnly ? true : asrReady, ttsReady: true)
    }

    /// Extended status dictionary exposing `activeVoiceQuality` (`"premium" | "enhanced" | "compact"`),
    /// active TTS provider, local neural availability, Silero VAD status, and modern Speech support.
    public func localSpeechStatusDetails(ttsOnly: Bool) -> [String: Any] {
        let basic = localSpeechStatus(ttsOnly: ttsOnly)
        let config = getVoiceConfig()
        return [
            "ready": basic.ready,
            "ttsReady": basic.ttsReady,
            "provider": config.provider,
            "activeVoiceQuality": config.activeVoiceQuality,
            "appleVoiceName": config.appleVoiceName,
            "highFidelityPlayback": config.highFidelityPlayback,
            "localNeuralAvailable": config.localNeuralAvailable,
            "localNeuralDownloaded": config.localNeuralDownloaded,
            "localNeuralEngine": config.localNeuralEngine,
            "vadEngine": config.vadEngine,
            "modernSpeechAvailable": config.modernSpeechAvailable,
        ]
    }

    public func liveCaptureStatus() -> (available: Bool, nativeTransport: Bool) {
        let modernReady = Self.registeredModernSpeechRecognizer()?.isAvailable == true
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer()
        let ok = modernReady || (recognizer?.isAvailable ?? false)
        return (available: ok, nativeTransport: ok)
    }

    @discardableResult
    private func applyAudioSessionPlan(_ purpose: VoiceAudioSessionPurpose) throws -> VoiceAudioSessionPlan {
        let plan = Self.audioSessionPlan(for: purpose)
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        switch purpose {
        case .playback:
            let alreadyConfigured = isPlaybackSessionActive
                && session.category == .playback
                && session.mode == .spokenAudio
            if !alreadyConfigured {
                try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
                try session.setActive(true)
            }
            isPlaybackSessionActive = true
        case .captureHiFi:
            try session.setCategory(
                .playAndRecord,
                mode: .default,
                options: [.defaultToSpeaker, .allowBluetoothA2DP]
            )
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            isPlaybackSessionActive = false
        case .captureFullDuplex:
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, .allowBluetoothA2DP]
            )
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            isPlaybackSessionActive = false
        case .dictationRecording:
            try session.setCategory(
                .playAndRecord,
                mode: .measurement,
                options: [.defaultToSpeaker, .allowBluetoothA2DP]
            )
            try session.setActive(true)
            isPlaybackSessionActive = false
        }
        #else
        isPlaybackSessionActive = (purpose == .playback)
        #endif

        lastAudioSessionPlan = plan
        audioSessionHistory.append(plan)
        if audioSessionHistory.count > 32 {
            audioSessionHistory.removeFirst(audioSessionHistory.count - 32)
        }
        return plan
    }

    public func startLiveCapture(captureId: String, bargeIn: Bool) async -> (captureId: String, nativeAsr: Bool, echoCancelled: Bool) {
        stopLiveCaptureInternal(discard: true, clearDeferred: true)

        if !bypassHardwareCaptureForTesting {
            let grant = checkPermissions()
            if grant != "granted" {
                let requested = await requestPermissions()
                guard requested == "granted" else {
                    onEvent?("liveCaptureEnded", ["captureId": captureId, "error": "permission-denied"])
                    return (captureId, false, false)
                }
            }

            let modernReady = Self.registeredModernSpeechRecognizer()?.isAvailable == true
            let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer()
            guard modernReady || (recognizer?.isAvailable == true) else {
                onEvent?("liveCaptureEnded", ["captureId": captureId, "error": "recognizer-unavailable"])
                return (captureId, false, false)
            }
        }

        // CRITICAL AUDIO DSP GUARD:
        // In high-fidelity half-duplex mode (the default), NEVER yank AVAudioSession out of clean
        // wideband `.playback` + `.spokenAudio` into `.playAndRecord` / `.voiceChat` while TTS is
        // actively speaking or queued! Defer mic arming cleanly until playback finishes and report
        // `echoCancelled: false` so JS stays synced without hijacking audio mid-word.
        if highFidelityPlayback && isPlaybackActiveOrQueued {
            deferredCaptureId = captureId
            deferredCaptureBargeIn = bargeIn
            hardwareAecActive = false
            activeBargeIn = false
            muteGate.muteIndefinitely()
            ElizaDiagnosticsLog.record(
                "Voice startLiveCapture deferred id=\(captureId) (TTS playback active in high-fidelity mode; audio session preserved)"
            )
            return (captureId, true, false)
        }

        return armLiveCaptureSession(captureId: captureId, bargeIn: bargeIn)
    }

    @discardableResult
    private func armLiveCaptureSession(captureId: String, bargeIn: Bool) -> (captureId: String, nativeAsr: Bool, echoCancelled: Bool) {
        deferredCaptureId = nil
        deferredCaptureBargeIn = false

        if bypassHardwareCaptureForTesting {
            let useFullDuplex = !highFidelityPlayback && bargeIn
            _ = try? applyAudioSessionPlan(useFullDuplex ? .captureFullDuplex : .captureHiFi)
            self.activeCaptureId = captureId
            self.hardwareAecActive = useFullDuplex
            self.activeBargeIn = useFullDuplex
            self.didEmitBargeInForCurrentTurn = false
            self.latestPartialText = ""
            self.lastPartialChangedAt = 0
            self.noSpeechRearmCount = 0
            self.lastNoSpeechRearmAt = 0
            self.vadMonitor.reset()
            self.vadResampler.reset()
            Self.registeredLocalNeuralVAD()?.resetState()
            if !isAnyTtsActive {
                self.muteGate.unmute()
            }
            return (captureId, true, self.hardwareAecActive)
        }

        let modernProvider = Self.registeredModernSpeechRecognizer()
        let useModernSpeech = (modernProvider?.isAvailable == true)
        let sfRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer()
        guard useModernSpeech || (sfRecognizer?.isAvailable == true) else {
            onEvent?("liveCaptureEnded", ["captureId": captureId, "error": "recognizer-unavailable"])
            return (captureId, false, false)
        }

        do {
            let wantFullDuplex = !highFidelityPlayback && bargeIn
            _ = try applyAudioSessionPlan(wantFullDuplex ? .captureFullDuplex : .captureHiFi)

            let engine = AVAudioEngine()
            let aecEnabled = wantFullDuplex ? enableHardwareVoiceProcessing(on: engine) : false

            self.audioEngine = engine
            self.audioEngineTapInstalled = false
            self.activeCaptureId = captureId
            self.hardwareAecActive = aecEnabled
            self.activeBargeIn = aecEnabled && bargeIn
            self.didEmitBargeInForCurrentTurn = false
            self.latestPartialText = ""
            self.lastPartialChangedAt = 0
            self.noSpeechRearmCount = 0
            self.lastNoSpeechRearmAt = 0
            self.vadMonitor.reset()
            self.vadResampler.reset()
            Self.registeredLocalNeuralVAD()?.resetState()

            if aecEnabled || !isAnyTtsActive {
                self.muteGate.unmute()
            }

            try installCaptureInputTapIfNeeded(captureId: captureId, engine: engine)
            if useModernSpeech, let provider = modernProvider {
                try startModernRecognitionStream(captureId: captureId, provider: provider)
            } else if let recognizer = sfRecognizer {
                try startRecognitionTask(captureId: captureId, recognizer: recognizer)
            }

            if !engine.isRunning {
                engine.prepare()
                try engine.start()
            }

            ElizaDiagnosticsLog.record(
                "Voice startLiveCapture id=\(captureId) hiFi=\(highFidelityPlayback) modernSpeech=\(useModernSpeech) onDevice=\(sfRecognizer?.supportsOnDeviceRecognition ?? false) hardwareAec=\(aecEnabled) fullDuplexBargeIn=\(self.activeBargeIn)"
            )
            return (captureId, true, self.hardwareAecActive)
        } catch {
            ElizaDiagnosticsLog.record("Voice startLiveCapture error: \(error.localizedDescription)")
            stopLiveCaptureInternal(discard: true, clearDeferred: true)
            onEvent?("liveCaptureEnded", ["captureId": captureId, "error": error.localizedDescription])
            return (captureId, false, false)
        }
    }

    /// Attempt hardware Acoustic Echo Cancellation (VoiceProcessingIO) on physical iOS devices
    /// ONLY when explicitly opted out of `highFidelityPlayback`. In default high-fidelity mode,
    /// always returns `false` so CoreAudio never engages narrowband telephony VoiceProcessingIO DSP.
    private func enableHardwareVoiceProcessing(on engine: AVAudioEngine) -> Bool {
        guard !highFidelityPlayback else {
            return false
        }
        #if os(iOS) && !targetEnvironment(simulator)
        do {
            try engine.inputNode.setVoiceProcessingEnabled(true)
            return engine.inputNode.isVoiceProcessingEnabled
        } catch {
            ElizaDiagnosticsLog.record("Voice hardware AEC (VP-IO) init failed; falling back to half-duplex: \(error.localizedDescription)")
            return false
        }
        #else
        _ = engine
        return false
        #endif
    }

    /// Installs the `AVAudioEngine` input tap ONCE per capture session so `SFSpeechRecognizer` error 1110
    /// re-arms swap ONLY the recognition request in-place with ZERO 150 ms audio-pipeline teardown stutter.
    private func installCaptureInputTapIfNeeded(captureId: String, engine: AVAudioEngine) throws {
        guard !audioEngineTapInstalled else { return }

        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw NSError(domain: "OnDeviceVoiceEngine", code: -1, userInfo: [NSLocalizedDescriptionKey: "no-audio-input"])
        }

        let gate = self.muteGate
        let vad = self.vadMonitor
        let resampler = self.vadResampler
        let sink = self.recognitionBufferSink
        let fullDuplexAec = self.hardwareAecActive && self.activeBargeIn

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            // Half-duplex safety: drop microphone buffers while TTS is speaking or cooling down.
            if !fullDuplexAec && gate.isMutedNow() {
                return
            }

            let now = CFAbsoluteTimeGetCurrent()
            let rms = OnDeviceVoiceEngine.computeBufferRMS(buffer: buffer)
            let neuralProb: Float?
            if let neuralVad = OnDeviceVoiceEngine.registeredLocalNeuralVAD(), neuralVad.isReady {
                neuralProb = resampler.score(buffer: buffer, using: neuralVad)
            } else {
                neuralProb = nil
            }
            let transition = vad.recordBuffer(rms: rms, neuralSpeechProbability: neuralProb, at: now)

            if transition.speechJustEnded {
                Task { @MainActor [weak self] in
                    guard let self,
                          self.activeCaptureId == captureId,
                          !self.latestPartialText.isEmpty else { return }
                    let ttsBlocking = self.isAnyTtsActive && !self.didEmitBargeInForCurrentTurn
                    if !ttsBlocking {
                        self.scheduleSilenceFinalize(captureId: captureId)
                    }
                }
            }

            sink.append(buffer)
        }
        audioEngineTapInstalled = true
        audioTapInstallCount += 1
    }

    private func startModernRecognitionStream(captureId: String, provider: any ModernSpeechRecognizerProvider) throws {
        recognitionGeneration &+= 1
        let generation = recognitionGeneration

        recognitionBufferSink.setRequest(nil)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil

        activeModernSpeechProvider = provider
        recognitionBufferSink.setModernProvider(provider)

        try provider.startStream(
            captureId: captureId,
            localeIdentifier: "en-US",
            onTranscript: { [weak self] rawText, isFinal in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.activeCaptureId == captureId,
                          self.recognitionGeneration == generation else { return }
                    self.handleLiveTranscriptUpdate(captureId: captureId, text: rawText, isFinal: isFinal)
                }
            },
            onError: { [weak self] errorMessage in
                Task { @MainActor [weak self] in
                    guard let self,
                          self.activeCaptureId == captureId,
                          self.recognitionGeneration == generation else { return }
                    let spoken = self.latestPartialText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !spoken.isEmpty {
                        self.finalizeLiveCapture(captureId: captureId)
                        return
                    }
                    self.stopLiveCaptureInternal(discard: true, clearDeferred: true)
                    self.onEvent?("liveCaptureEnded", ["captureId": captureId, "error": errorMessage])
                }
            }
        )
    }

    private func startRecognitionTask(captureId: String, recognizer: SFSpeechRecognizer) throws {
        recognitionGeneration &+= 1
        let generation = recognitionGeneration

        recognitionBufferSink.setModernProvider(nil)
        recognitionBufferSink.setRequest(nil)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.addsPunctuation = true
        if recognizer.supportsOnDeviceRecognition {
            request.requiresOnDeviceRecognition = true
        }

        // Swap the active request atomically into the already-running audio tap — zero engine stutter!
        self.recognitionRequest = request
        self.recognitionBufferSink.setRequest(request)

        self.recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self,
                      self.activeCaptureId == captureId,
                      self.recognitionGeneration == generation else { return }

                let isSpeakingNow = self.isAnyTtsActive
                let fullDuplexBargeInEnabled = !self.highFidelityPlayback && self.hardwareAecActive && self.activeBargeIn

                // Half-duplex suppression during active TTS or acoustic cooldown.
                if !fullDuplexBargeInEnabled && (isSpeakingNow || self.muteGate.isMutedNow()) {
                    self.latestPartialText = ""
                    self.lastPartialChangedAt = 0
                    self.silenceTimer?.invalidate()
                    self.silenceTimer = nil
                    return
                }

                // Full-duplex hardware AEC barge-in gate while Alpha is actively speaking.
                if fullDuplexBargeInEnabled && isSpeakingNow && !self.didEmitBargeInForCurrentTurn {
                    if let result {
                        let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                        let now = CFAbsoluteTimeGetCurrent()
                        let vadSnapshot = self.vadMonitor.snapshot(at: now)
                        if Self.shouldTriggerFullDuplexBargeIn(
                            transcript: text,
                            lastSpokenNormalized: self.lastSpokenNormalized,
                            lastSpokenWords: self.lastSpokenWords,
                            recentPeakRms: vadSnapshot.recentBargeInPeakRms,
                            consecutiveBargeInFrames: vadSnapshot.consecutiveBargeInFrames,
                            bargeInThresholdRms: vadSnapshot.bargeInThresholdRms,
                            secondsSinceBargeInEnergy: vadSnapshot.secondsSinceBargeInEnergy,
                            alreadyTriggered: self.didEmitBargeInForCurrentTurn
                        ) {
                            self.handleFullDuplexBargeIn(captureId: captureId, transcript: text, isFinal: result.isFinal)
                        }
                    } else if let error {
                        let nsErr = error as NSError
                        if Self.isRecoverableNoSpeechError(nsErr), self.noSpeechRearmCount < Self.maxNoSpeechRearms {
                            self.noSpeechRearmCount += 1
                            ElizaDiagnosticsLog.record("Voice full-duplex no-speech timeout (\(nsErr.code)) capture=\(captureId); re-arming in-place (\(self.noSpeechRearmCount)/\(Self.maxNoSpeechRearms))")
                            self.rearmLiveRecognition(captureId: captureId)
                        }
                    }
                    return
                }

                if let result {
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    self.handleLiveTranscriptUpdate(captureId: captureId, text: text, isFinal: result.isFinal)
                } else if let error {
                    let spoken = self.latestPartialText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !spoken.isEmpty {
                        self.finalizeLiveCapture(captureId: captureId)
                        return
                    }
                    let nsErr = error as NSError
                    // Apple SFSpeechRecognizer fires code 1110 ("No speech detected") / 203 ("Retry") after brief silence.
                    // Swap the recognition request in-place without tearing down AVAudioEngine or causing a 150 ms stutter!
                    if Self.isRecoverableNoSpeechError(nsErr), self.noSpeechRearmCount < Self.maxNoSpeechRearms {
                        self.noSpeechRearmCount += 1
                        ElizaDiagnosticsLog.record("Voice no-speech timeout (\(nsErr.code)) capture=\(captureId); re-arming in-place (\(self.noSpeechRearmCount)/\(Self.maxNoSpeechRearms))")
                        self.rearmLiveRecognition(captureId: captureId)
                        return
                    }
                    // Ignore expected cancel codes when user stops manually.
                    let benign = nsErr.code == 216 || nsErr.code == 301 || Self.isRecoverableNoSpeechError(nsErr)
                    self.stopLiveCaptureInternal(discard: true, clearDeferred: true)
                    if benign {
                        self.onEvent?("liveCaptureEnded", ["captureId": captureId])
                    } else {
                        self.onEvent?("liveCaptureEnded", ["captureId": captureId, "error": error.localizedDescription])
                    }
                }
            }
        }
    }

    internal nonisolated static func isRecoverableNoSpeechError(_ error: NSError) -> Bool {
        error.code == 1110 || error.code == 203
    }

    internal nonisolated static func rearmDebounceNanoseconds(elapsedSinceLastRearm: TimeInterval) -> UInt64 {
        // If prior 1110 was > 500 ms ago (normal silence timeout), re-arm nearly instantaneously (20 ms)
        // with zero audio-engine teardown stutter. Only back off gently if errors fire back-to-back.
        if elapsedSinceLastRearm >= 0.50 {
            return 20_000_000
        }
        return 120_000_000
    }

    private func handleLiveTranscriptUpdate(captureId: String, text rawText: String, isFinal: Bool) {
        let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty {
            noSpeechRearmCount = 0
            if text != latestPartialText {
                latestPartialText = text
                lastPartialChangedAt = CFAbsoluteTimeGetCurrent()
            }
            scheduleSilenceFinalize(captureId: captureId)
        }
        if isFinal {
            finalizeLiveCapture(captureId: captureId)
        }
    }

    private func handleFullDuplexBargeIn(captureId: String, transcript: String, isFinal: Bool) {
        didEmitBargeInForCurrentTurn = true
        noSpeechRearmCount = 0

        // Cancel any queued and currently speaking TTS immediately without muting the live mic.
        let leftover = preparedUtterances
        preparedUtterances.removeAll()
        for (_, bundle) in prefetchedWavBundles {
            for chunk in bundle.chunks {
                chunk.task.cancel()
            }
        }
        prefetchedWavBundles.removeAll()
        for (pid, item) in leftover {
            onEvent?("playbackStopped", ["playbackId": pid, "requestId": item.requestId])
        }
        _ = cancelWavPlaybacks(matchingRequestId: nil)
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
        isPlaybackSessionActive = false
        lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()

        ElizaDiagnosticsLog.record("Voice full-duplex barge-in triggered capture=\(captureId) transcript=\(String(transcript.prefix(64)))")
        onEvent?("liveCaptureBargeIn", [
            "captureId": captureId,
            "echoCancelled": true,
            "transcript": transcript,
        ])

        latestPartialText = transcript
        lastPartialChangedAt = CFAbsoluteTimeGetCurrent()
        scheduleSilenceFinalize(captureId: captureId)
        if isFinal {
            finalizeLiveCapture(captureId: captureId)
        }
    }

    private func rearmLiveRecognition(captureId: String) {
        recognitionGeneration &+= 1
        let pendingGen = recognitionGeneration
        recognitionBufferSink.setRequest(nil)
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil

        let now = CFAbsoluteTimeGetCurrent()
        let elapsed = lastNoSpeechRearmAt > 0 ? max(0, now - lastNoSpeechRearmAt) : 10.0
        lastNoSpeechRearmAt = now
        let debounceNs = Self.rearmDebounceNanoseconds(elapsedSinceLastRearm: elapsed)

        Task { @MainActor [weak self] in
            if debounceNs > 0 {
                try? await Task.sleep(nanoseconds: debounceNs)
            }
            guard let self,
                  self.activeCaptureId == captureId,
                  self.recognitionGeneration == pendingGen,
                  let engine = self.audioEngine,
                  engine.isRunning,
                  let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer(),
                  recognizer.isAvailable else {
                return
            }
            let allowDuringPlayback = !self.highFidelityPlayback && self.hardwareAecActive && self.activeBargeIn
            guard allowDuringPlayback || !self.isAnyTtsActive else {
                return
            }
            do {
                // In-place request swap: audioEngine and input tap stay continuously running!
                try self.startRecognitionTask(captureId: captureId, recognizer: recognizer)
            } catch {
                ElizaDiagnosticsLog.record("Voice re-arm failed capture=\(captureId): \(error.localizedDescription)")
                self.stopLiveCaptureInternal(discard: true, clearDeferred: true)
                self.onEvent?("liveCaptureEnded", ["captureId": captureId, "error": error.localizedDescription])
            }
        }
    }

    public func stopLiveCapture(captureId: String, discard: Bool) -> (captureId: String, serverClosed: Bool) {
        if deferredCaptureId == captureId {
            deferredCaptureId = nil
            deferredCaptureBargeIn = false
            return (captureId, true)
        }
        if activeCaptureId == captureId {
            let pending = latestPartialText.trimmingCharacters(in: .whitespacesAndNewlines)
            stopLiveCaptureInternal(discard: true, clearDeferred: true)
            if !discard, !pending.isEmpty {
                onEvent?("liveCaptureTranscript", [
                    "captureId": captureId,
                    "final": ["text": pending],
                ])
            }
        }
        return (captureId, true)
    }

    private func scheduleSilenceFinalize(captureId: String) {
        let now = CFAbsoluteTimeGetCurrent()
        let vad = vadMonitor.snapshot(at: now)
        let stableSeconds = lastPartialChangedAt > 0 ? max(0, now - lastPartialChangedAt) : 0
        let delay = Self.adaptiveEndpointDelay(
            hasNonEmptyTranscript: !latestPartialText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            transcript: latestPartialText,
            isSpeechCurrentlyActive: vad.isSpeechActive,
            secondsSinceLastSpeechActivity: vad.secondsSinceLastSpeechActivity,
            transcriptStableSeconds: stableSeconds
        )

        silenceTimer?.invalidate()
        silenceTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.activeCaptureId == captureId else { return }
                // If the user resumed speaking just before the timer fired, extend gracefully.
                let freshVad = self.vadMonitor.snapshot(at: CFAbsoluteTimeGetCurrent())
                if freshVad.isSpeechActive {
                    self.scheduleSilenceFinalize(captureId: captureId)
                    return
                }
                self.finalizeLiveCapture(captureId: captureId)
            }
        }
    }

    // MARK: - Pure Deterministic Helpers (Echo Guard, RMS VAD, Adaptive Endpointing, Voice Ranking)

    internal nonisolated static func normalizeEchoWords(_ raw: String) -> (normalized: String, words: [String]) {
        let lower = raw.lowercased()
        let cleaned = lower.unicodeScalars.map { CharacterSet.alphanumerics.contains($0) ? Character($0) : " " }
        let joined = String(cleaned).split(whereSeparator: \.isWhitespace).map(String.init)
        return (joined.joined(separator: " "), joined)
    }

    internal nonisolated static func isLikelySelfEcho(
        transcript: String,
        lastSpokenNormalized: String,
        lastSpokenWords: Set<String>,
        elapsedSeconds: TimeInterval
    ) -> Bool {
        guard elapsedSeconds >= 0, elapsedSeconds < 1.8, !lastSpokenNormalized.isEmpty else { return false }
        let candidate = normalizeEchoWords(transcript)
        guard !candidate.words.isEmpty else { return false }
        if candidate.normalized.count >= 12, lastSpokenNormalized.contains(candidate.normalized) {
            return true
        }
        guard candidate.words.count >= 3 else { return false }
        let overlap = candidate.words.filter { lastSpokenWords.contains($0) }.count
        return Double(overlap) / Double(candidate.words.count) >= 0.65
    }

    internal nonisolated static func shouldTriggerFullDuplexBargeIn(
        transcript: String,
        lastSpokenNormalized: String,
        lastSpokenWords: Set<String>,
        recentPeakRms: Float,
        consecutiveBargeInFrames: Int,
        bargeInThresholdRms: Float,
        secondsSinceBargeInEnergy: TimeInterval?,
        alreadyTriggered: Bool
    ) -> Bool {
        guard !alreadyTriggered else { return false }
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        // Require recent real vocal energy above the barge-in RMS threshold.
        guard let elapsedEnergy = secondsSinceBargeInEnergy,
              elapsedEnergy >= 0,
              elapsedEnergy <= 0.75,
              recentPeakRms >= bargeInThresholdRms,
              consecutiveBargeInFrames >= minimumBargeInFrames else {
            return false
        }

        // Reject transcript if it looks like residual echo of Alpha's currently spoken utterance.
        if isLikelySelfEcho(
            transcript: trimmed,
            lastSpokenNormalized: lastSpokenNormalized,
            lastSpokenWords: lastSpokenWords,
            elapsedSeconds: 0
        ) {
            return false
        }

        let candidate = normalizeEchoWords(trimmed)
        guard !candidate.words.isEmpty else { return false }

        // While TTS is actively playing, if every single heard word is already present in Alpha's
        // spoken text (e.g. a leaked 1-2 word echo snippet), do not falsely trigger barge-in.
        if !lastSpokenWords.isEmpty, candidate.words.allSatisfy({ lastSpokenWords.contains($0) }) {
            return false
        }

        return true
    }

    internal nonisolated static func computeBufferRMS(samples: [Float]) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sumSquares: Double = 0
        var validCount = 0
        for sample in samples where sample.isFinite {
            let d = Double(sample)
            sumSquares += d * d
            validCount += 1
        }
        guard validCount > 0 else { return 0 }
        return Float(sqrt(sumSquares / Double(validCount)))
    }

    internal nonisolated static func computeBufferRMS(buffer: AVAudioPCMBuffer) -> Float {
        let frameLength = Int(buffer.frameLength)
        guard frameLength > 0 else { return 0 }

        if let floatData = buffer.floatChannelData {
            let channel = floatData[0]
            var sumSquares: Double = 0
            var validCount = 0
            for idx in 0..<frameLength {
                let s = channel[idx]
                if s.isFinite {
                    let d = Double(s)
                    sumSquares += d * d
                    validCount += 1
                }
            }
            guard validCount > 0 else { return 0 }
            return Float(sqrt(sumSquares / Double(validCount)))
        }

        if let int16Data = buffer.int16ChannelData {
            let channel = int16Data[0]
            let scale = 1.0 / 32768.0
            var sumSquares: Double = 0
            for idx in 0..<frameLength {
                let d = Double(channel[idx]) * scale
                sumSquares += d * d
            }
            return Float(sqrt(sumSquares / Double(frameLength)))
        }

        return 0
    }

    internal nonisolated static func adaptiveEndpointDelay(
        hasNonEmptyTranscript: Bool,
        transcript: String,
        isSpeechCurrentlyActive: Bool,
        secondsSinceLastSpeechActivity: TimeInterval?,
        transcriptStableSeconds: TimeInterval
    ) -> TimeInterval {
        let trimmed = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard hasNonEmptyTranscript, !trimmed.isEmpty else {
            return initialWaitBeforeSpeechDelay
        }

        if isSpeechCurrentlyActive {
            return activeSpeechHoldDelay
        }

        let words = trimmed.split(whereSeparator: \.isWhitespace)
        let hasTerminalPunctuation = trimmed.hasSuffix(".") || trimmed.hasSuffix("?") || trimmed.hasSuffix("!")
        let isStabilized = words.count >= 2 || hasTerminalPunctuation || transcriptStableSeconds >= 0.25

        if let silenceElapsed = secondsSinceLastSpeechActivity, silenceElapsed >= 0 {
            let targetWindow = isStabilized ? stabilizedPostSpeechDelay : singleWordUnsettledDelay
            let remaining = targetWindow - min(silenceElapsed, targetWindow)
            return max(minimumCommitFloorDelay, remaining)
        }

        // Soft speech / whisper fallback where ASR captured words below the RMS speech threshold.
        if transcriptStableSeconds >= 0.30 || hasTerminalPunctuation {
            return stabilizedPostSpeechDelay
        }
        return whisperFallbackDelay
    }

    private nonisolated static let preferredNaturalVoiceNames: [String] = [
        "zoe",
        "ava",
        "samantha",
        "nicky",
        "allison",
        "noelle",
        "evan",
        "tom",
        "serena",
        "daniel",
        "siri",
    ]

    private nonisolated static let noveltyVoiceNames: Set<String> = [
        "albert",
        "bad news",
        "badnews",
        "bahh",
        "bells",
        "boing",
        "bubbles",
        "cellos",
        "deranged",
        "eddy",
        "flo",
        "good news",
        "goodnews",
        "grandma",
        "grandpa",
        "hysterical",
        "jester",
        "junior",
        "kathy",
        "organ",
        "ralph",
        "reed",
        "rocko",
        "sandy",
        "shelley",
        "superstar",
        "trinoids",
        "whisper",
        "wobble",
        "zarvox",
    ]

    internal nonisolated static func normalizeLocaleTag(_ raw: String) -> (full: String, language: String) {
        let stripped = raw.split(separator: "@", maxSplits: 1).first.map(String.init) ?? raw
        let normalized = stripped
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "_", with: "-")
            .lowercased()
        let parts = normalized.split(separator: "-").map(String.init)
        guard let lang = parts.first, !lang.isEmpty else {
            return ("en-us", "en")
        }
        if parts.count >= 2, let region = parts.last, region.count == 2 || region.count == 3 {
            return ("\(lang)-\(region)", lang)
        }
        return (normalized, lang)
    }

    internal nonisolated static func rankVoiceCandidates(
        _ candidates: [VoiceCandidate],
        preferredLocaleIdentifier: String = Locale.current.identifier
    ) -> [VoiceCandidate] {
        guard !candidates.isEmpty else { return [] }

        let target = normalizeLocaleTag(preferredLocaleIdentifier)
        let exactLanguagePool = candidates.filter { normalizeLocaleTag($0.language).language == target.language }
        let fallbackEnglishPool = candidates.filter { normalizeLocaleTag($0.language).language == "en" }

        let workingPool: [VoiceCandidate]
        let effectiveTargetFull: String
        if !exactLanguagePool.isEmpty {
            workingPool = exactLanguagePool
            effectiveTargetFull = target.full
        } else if !fallbackEnglishPool.isEmpty {
            workingPool = fallbackEnglishPool
            effectiveTargetFull = "en-us"
        } else {
            workingPool = candidates
            effectiveTargetFull = target.full
        }

        func score(_ candidate: VoiceCandidate) -> Int {
            var total = 0

            // Quality tier: .premium > .enhanced > .default
            switch candidate.quality {
            case .premium:
                total += 3000
            case .enhanced:
                total += 2000
            default:
                total += 1000
            }

            // Locale match bonus (exact user locale > en-US fallback > same language other region)
            let candLocale = normalizeLocaleTag(candidate.language)
            if candLocale.full == effectiveTargetFull {
                total += 400
            } else if candLocale.full == "en-us" {
                total += 250
            } else {
                total += 100
            }

            let lowerName = candidate.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let lowerId = candidate.identifier.lowercased()

            // Penalize novelty / robotic voices so natural human voices always win.
            if candidate.quality == .default,
               noveltyVoiceNames.contains(where: { lowerName == $0 || lowerName.hasPrefix("\($0) ") || lowerId.contains(".\($0)") }) {
                total -= 5000
            }

            // Natural neural voice preference bonus (Zoe, Ava, Samantha, Nicky, etc.).
            for (index, preferred) in preferredNaturalVoiceNames.enumerated() {
                if lowerName == preferred
                    || lowerName.hasPrefix("\(preferred) ")
                    || lowerName.hasPrefix("\(preferred)(")
                    || lowerId.contains(".\(preferred).")
                    || lowerId.hasSuffix(".\(preferred)") {
                    total += max(10, 100 - (index * 5))
                    break
                }
            }

            return total
        }

        return workingPool.sorted { lhs, rhs in
            let lScore = score(lhs)
            let rScore = score(rhs)
            if lScore != rScore {
                return lScore > rScore
            }
            return lhs.identifier < rhs.identifier
        }
    }

    internal nonisolated static func selectBestVoiceCandidate(
        from candidates: [VoiceCandidate],
        preferredLocaleIdentifier: String = Locale.current.identifier
    ) -> VoiceCandidate? {
        rankVoiceCandidates(candidates, preferredLocaleIdentifier: preferredLocaleIdentifier).first
    }

    private func isLikelySelfEcho(_ transcript: String) -> Bool {
        let elapsed = CFAbsoluteTimeGetCurrent() - lastSpokenEndedAt
        return Self.isLikelySelfEcho(
            transcript: transcript,
            lastSpokenNormalized: lastSpokenNormalized,
            lastSpokenWords: lastSpokenWords,
            elapsedSeconds: elapsed
        )
    }

    private func finalizeLiveCapture(captureId: String) {
        let finalText = latestPartialText.trimmingCharacters(in: .whitespacesAndNewlines)
        stopLiveCaptureInternal(discard: true, clearDeferred: true)
        if !finalText.isEmpty, isLikelySelfEcho(finalText) {
            ElizaDiagnosticsLog.record("Voice discarded likely TTS self-echo: \(String(finalText.prefix(80)))")
            onEvent?("liveCaptureEnded", ["captureId": captureId])
            return
        }
        if !finalText.isEmpty {
            onEvent?("liveCaptureTranscript", [
                "captureId": captureId,
                "final": ["text": finalText],
            ])
        } else {
            onEvent?("liveCaptureEnded", ["captureId": captureId])
        }
    }

    private func stopLiveCaptureInternal(discard: Bool, clearDeferred: Bool = true) {
        recognitionGeneration &+= 1
        silenceTimer?.invalidate()
        silenceTimer = nil
        if discard {
            latestPartialText = ""
            lastPartialChangedAt = 0
        }
        if let captureId = activeCaptureId, let modern = activeModernSpeechProvider {
            modern.finishStream(captureId: captureId)
        }
        activeModernSpeechProvider = nil
        recognitionBufferSink.clear()
        activeCaptureId = nil
        if clearDeferred {
            deferredCaptureId = nil
            deferredCaptureBargeIn = false
        }
        hardwareAecActive = false
        activeBargeIn = false
        didEmitBargeInForCurrentTurn = false
        noSpeechRearmCount = 0
        lastNoSpeechRearmAt = 0
        vadMonitor.reset()
        vadResampler.reset()
        Self.registeredLocalNeuralVAD()?.resetState()
        if let engine = audioEngine {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
        }
        audioEngine = nil
        audioEngineTapInstalled = false
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
    }

    private func resumeDeferredCaptureIfReady() {
        guard highFidelityPlayback,
              !isPlaybackActiveOrQueued,
              activeCaptureId == nil,
              let pendingCaptureId = deferredCaptureId else {
            return
        }
        let pendingBargeIn = deferredCaptureBargeIn
        deferredCaptureId = nil
        deferredCaptureBargeIn = false
        ElizaDiagnosticsLog.record("Voice resuming deferred high-fidelity capture id=\(pendingCaptureId) after TTS playback completed")
        _ = armLiveCaptureSession(captureId: pendingCaptureId, bargeIn: pendingBargeIn)
    }

    // MARK: - Multi-Provider TTS Playback (Local Neural / Cartesia Sonic / OpenAI TTS / Apple Wideband)

    private func makeChunkSynthesizer(
        for backend: ResolvedTtsBackend,
        chunkText: String
    ) -> (@Sendable () async -> Data?)? {
        let sessionRef = self.urlSession
        switch backend {
        case .localNeural(let provider, let voiceId):
            return {
                await Self.synthesizeLocalNeuralWavData(
                    provider: provider,
                    text: chunkText,
                    voiceId: voiceId
                )
            }
        case .cartesia(let apiKey, let modelId, let voiceId):
            return {
                await Self.fetchCartesiaWavData(
                    session: sessionRef,
                    text: chunkText,
                    apiKey: apiKey,
                    modelId: modelId,
                    voiceId: voiceId
                )
            }
        case .openai(let apiKey, let modelId, let voiceId):
            return {
                await Self.fetchOpenAiWavData(
                    session: sessionRef,
                    text: chunkText,
                    apiKey: apiKey,
                    modelId: modelId,
                    voiceId: voiceId
                )
            }
        case .apple:
            return nil
        }
    }

    public func synthesizeLocal(requestId: String, text: String, replace: Bool) -> String {
        warmSpeechOutput()
        let cleaned = sanitizeForSpeech(text)
        let playbackId = "ios-tts-\(UUID().uuidString.prefix(10).lowercased())"
        if replace {
            preparedUtterances.removeAll()
            for (_, bundle) in prefetchedWavBundles {
                for chunk in bundle.chunks {
                    chunk.task.cancel()
                }
            }
            prefetchedWavBundles.removeAll()
        }
        preparedUtterances[playbackId] = QueuedUtterance(
            playbackId: playbackId,
            requestId: requestId,
            text: cleaned
        )
        if !cleaned.isEmpty {
            let backend = resolveActiveTtsBackend()
            if backend.name != "apple" {
                let textChunks = Self.splitSpeechChunks(cleaned)
                var prefetchedChunks: [PrefetchedWavChunk] = []
                prefetchedChunks.reserveCapacity(textChunks.count)
                for chunkText in textChunks {
                    if let synthFn = makeChunkSynthesizer(for: backend, chunkText: chunkText) {
                        let task = Task<Data?, Never> {
                            await synthFn()
                        }
                        prefetchedChunks.append(PrefetchedWavChunk(chunkText: chunkText, task: task))
                    }
                }
                if !prefetchedChunks.isEmpty {
                    prefetchedWavBundles[playbackId] = PrefetchedWavBundle(
                        backendName: backend.name,
                        chunks: prefetchedChunks
                    )
                }
            }
        }
        return playbackId
    }

    public func play(playbackId: String, replace: Bool) {
        let prefetchBundle = prefetchedWavBundles.removeValue(forKey: playbackId)
        guard let item = preparedUtterances.removeValue(forKey: playbackId) else {
            if let prefetchBundle {
                for chunk in prefetchBundle.chunks { chunk.task.cancel() }
            }
            onEvent?("playbackFailed", ["playbackId": playbackId])
            return
        }
        if replace {
            if synthesizer.isSpeaking {
                synthesizer.stopSpeaking(at: .immediate)
            }
            _ = cancelWavPlaybacks(matchingRequestId: nil)
        }
        if isOutputMuted || item.text.isEmpty {
            if let prefetchBundle {
                for chunk in prefetchBundle.chunks { chunk.task.cancel() }
            }
            onEvent?("playbackEnded", ["playbackId": item.playbackId, "requestId": item.requestId])
            resumeDeferredCaptureIfReady()
            return
        }

        let norm = Self.normalizeEchoWords(item.text)
        lastSpokenNormalized = norm.normalized
        lastSpokenWords = Set(norm.words)
        latestPartialText = ""
        lastPartialChangedAt = 0
        didEmitBargeInForCurrentTurn = false
        silenceTimer?.invalidate()
        silenceTimer = nil

        if isFullDuplexCaptureActive {
            // Opt-in hardware AEC (VP-IO) full-duplex mode only when highFidelityPlayback == false.
            muteGate.unmute()
            vadMonitor.resetBargeInBurst()
        } else {
            // High-fidelity half-duplex mode (default):
            // Engage echo mute and cleanly suspend any active capture BEFORE configuring wideband
            // `.playback` + `.spokenAudio` so TTS NEVER plays through narrowband `.playAndRecord` / `.voiceChat`!
            muteGate.muteIndefinitely()
            if let captureId = activeCaptureId {
                let savedBargeIn = activeBargeIn
                if highFidelityPlayback {
                    // Suspend into deferred capture without emitting a bouncing `liveCaptureEnded`;
                    // mic resumes cleanly right after playback finishes!
                    stopLiveCaptureInternal(discard: true, clearDeferred: false)
                    deferredCaptureId = captureId
                    deferredCaptureBargeIn = savedBargeIn
                } else {
                    stopLiveCaptureInternal(discard: true, clearDeferred: true)
                    onEvent?("liveCaptureEnded", ["captureId": captureId])
                }
            }

            do {
                _ = try applyAudioSessionPlan(.playback)
            } catch {
                isPlaybackSessionActive = false
                ElizaDiagnosticsLog.record("Voice TTS session warning: \(error.localizedDescription)")
            }
        }

        let backend = resolveActiveTtsBackend()
        if backend.name != "apple" {
            let chunksToQueue: [PendingWavPlayback]
            if let prefetchBundle, prefetchBundle.backendName == backend.name, !prefetchBundle.chunks.isEmpty {
                let allTexts = prefetchBundle.chunks.map(\.chunkText)
                chunksToQueue = prefetchBundle.chunks.enumerated().map { idx, chunk in
                    let remaining = allTexts[idx...].joined(separator: " ")
                    let fallbackSynth = makeChunkSynthesizer(for: backend, chunkText: chunk.chunkText) ?? { nil }
                    return PendingWavPlayback(
                        item: item,
                        backendName: backend.name,
                        chunkText: chunk.chunkText,
                        remainingFallbackText: remaining,
                        isFinalChunkOfPlayback: idx == prefetchBundle.chunks.count - 1,
                        prefetchTask: chunk.task,
                        synthesizeOnDemand: fallbackSynth
                    )
                }
            } else {
                if let prefetchBundle {
                    for chunk in prefetchBundle.chunks { chunk.task.cancel() }
                }
                let textChunks = Self.splitSpeechChunks(item.text)
                chunksToQueue = textChunks.enumerated().map { idx, chunkText in
                    let remaining = textChunks[idx...].joined(separator: " ")
                    let synth = makeChunkSynthesizer(for: backend, chunkText: chunkText) ?? { nil }
                    return PendingWavPlayback(
                        item: item,
                        backendName: backend.name,
                        chunkText: chunkText,
                        remainingFallbackText: remaining,
                        isFinalChunkOfPlayback: idx == textChunks.count - 1,
                        prefetchTask: nil,
                        synthesizeOnDemand: synth
                    )
                }
            }

            if !chunksToQueue.isEmpty {
                if activeWavPlayback != nil || activeWavTask != nil || (activeAudioPlayer?.isPlaying == true) {
                    pendingWavQueue.append(contentsOf: chunksToQueue)
                } else {
                    let first = chunksToQueue[0]
                    if chunksToQueue.count > 1 {
                        pendingWavQueue.append(contentsOf: chunksToQueue.dropFirst())
                    }
                    startWavPlayback(first)
                }
                return
            }
        }

        if let prefetchBundle {
            for chunk in prefetchBundle.chunks { chunk.task.cancel() }
        }
        speakWithAppleSynthesizer(item)
    }

    private func speakWithAppleSynthesizer(_ item: QueuedUtterance) {
        lastPlaybackBackend = "apple"
        let utterance = AVSpeechUtterance(string: item.text)
        utterance.voice = preferredVoice ?? selectBestVoice()
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 1.04
        utterance.pitchMultiplier = 1.0
        utterance.preUtteranceDelay = 0.02
        utterance.postUtteranceDelay = 0.04
        if let testHandler = appleSpeechHandlerForTesting {
            testHandler(utterance, item.playbackId, item.requestId)
            return
        }
        activeUtterances[ObjectIdentifier(utterance)] = item
        synthesizer.speak(utterance)
    }

    private func dropRemainingQueuedChunks(forPlaybackId playbackId: String) {
        var kept: [PendingWavPlayback] = []
        for entry in pendingWavQueue {
            if entry.item.playbackId == playbackId {
                entry.prefetchTask?.cancel()
            } else {
                kept.append(entry)
            }
        }
        pendingWavQueue = kept
    }

    private func startWavPlayback(_ pending: PendingWavPlayback) {
        activeWavGeneration &+= 1
        let generation = activeWavGeneration
        activeWavPlayback = pending

        activeWavTask = Task { @MainActor [weak self] in
            let wavData: Data?
            if let prefetch = pending.prefetchTask {
                wavData = await prefetch.value
            } else {
                wavData = await pending.synthesizeOnDemand()
            }

            guard let self,
                  !Task.isCancelled,
                  self.activeWavGeneration == generation,
                  !self.isOutputMuted else {
                return
            }
            self.activeWavTask = nil

            if let wavData, Self.isValidWavData(wavData) {
                self.onWavSynthesizedForTesting?(pending.backendName, wavData)
                do {
                    let player = try AVAudioPlayer(data: wavData, fileTypeHint: AVFileType.wav.rawValue)
                    player.delegate = self
                    player.prepareToPlay()
                    if player.play() {
                        self.activeAudioPlayer = player
                        self.lastPlaybackBackend = pending.backendName
                        return
                    }
                    ElizaDiagnosticsLog.record("Voice \(pending.backendName) AVAudioPlayer.play() returned false; falling back to Apple TTS")
                } catch {
                    ElizaDiagnosticsLog.record("Voice \(pending.backendName) AVAudioPlayer init failed: \(error.localizedDescription); falling back to Apple TTS")
                }
            }

            // Seamless fallback to wideband AVSpeechSynthesizer so voice never breaks.
            self.activeWavPlayback = nil
            self.dropRemainingQueuedChunks(forPlaybackId: pending.item.playbackId)
            self.cartesiaFallbackCount += 1
            let fallbackItem = QueuedUtterance(
                playbackId: pending.item.playbackId,
                requestId: pending.item.requestId,
                text: pending.remainingFallbackText
            )
            self.speakWithAppleSynthesizer(fallbackItem)
            self.onAppleSynthesizerFallback?(fallbackItem.playbackId, fallbackItem.requestId, fallbackItem.text)
        }
    }

    private func drainNextWavIfIdle() {
        guard !isOutputMuted,
              activeWavPlayback == nil,
              activeWavTask == nil,
              activeAudioPlayer == nil else {
            return
        }
        if !pendingWavQueue.isEmpty {
            let next = pendingWavQueue.removeFirst()
            startWavPlayback(next)
            return
        }
        resumeDeferredCaptureIfReady()
    }

    @discardableResult
    private func cancelWavPlaybacks(matchingRequestId requestId: String?) -> Bool {
        var cancelledAny = false
        var emittedStoppedPlaybackIds: Set<String> = []

        func emitStoppedOnce(for item: QueuedUtterance) {
            guard emittedStoppedPlaybackIds.insert(item.playbackId).inserted else { return }
            onEvent?("playbackStopped", ["playbackId": item.playbackId, "requestId": item.requestId])
        }

        if let requestId {
            var remainingQueue: [PendingWavPlayback] = []
            for queued in pendingWavQueue {
                if queued.item.requestId == requestId {
                    queued.prefetchTask?.cancel()
                    cancelledAny = true
                    emitStoppedOnce(for: queued.item)
                } else {
                    remainingQueue.append(queued)
                }
            }
            pendingWavQueue = remainingQueue

            if let active = activeWavPlayback, active.item.requestId == requestId {
                activeWavGeneration &+= 1
                activeWavTask?.cancel()
                activeWavTask = nil
                activeAudioPlayer?.stop()
                activeAudioPlayer?.delegate = nil
                activeAudioPlayer = nil
                activeWavPlayback = nil
                cancelledAny = true
                emitStoppedOnce(for: active.item)
                drainNextWavIfIdle()
            }
        } else {
            let queuedCopy = pendingWavQueue
            pendingWavQueue.removeAll()
            for queued in queuedCopy {
                queued.prefetchTask?.cancel()
                cancelledAny = true
                emitStoppedOnce(for: queued.item)
            }
            if let active = activeWavPlayback {
                activeWavGeneration &+= 1
                activeWavTask?.cancel()
                activeWavTask = nil
                activeAudioPlayer?.stop()
                activeAudioPlayer?.delegate = nil
                activeAudioPlayer = nil
                activeWavPlayback = nil
                cancelledAny = true
                emitStoppedOnce(for: active.item)
            } else {
                activeWavGeneration &+= 1
                activeWavTask?.cancel()
                activeWavTask = nil
                activeAudioPlayer?.stop()
                activeAudioPlayer?.delegate = nil
                activeAudioPlayer = nil
            }
        }

        return cancelledAny
    }

    public func setSpeechOutputMuted(_ muted: Bool) {
        isOutputMuted = muted
        if muted {
            let stoppedSynthesizer = synthesizer.isSpeaking
            if stoppedSynthesizer {
                synthesizer.stopSpeaking(at: .immediate)
            }
            let stoppedWav = cancelWavPlaybacks(matchingRequestId: nil)
            if stoppedSynthesizer || stoppedWav {
                lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                if !isFullDuplexCaptureActive {
                    muteGate.mute(forSeconds: 0.45)
                }
                isPlaybackSessionActive = false
            }
            resumeDeferredCaptureIfReady()
        }
    }

    public func stopPlayback(requestId: String?) {
        let keepMicOpen = isFullDuplexCaptureActive
        if let requestId {
            for (pid, item) in preparedUtterances where item.requestId == requestId {
                preparedUtterances.removeValue(forKey: pid)
                if let bundle = prefetchedWavBundles.removeValue(forKey: pid) {
                    for chunk in bundle.chunks { chunk.task.cancel() }
                }
                onEvent?("playbackStopped", ["playbackId": pid, "requestId": requestId])
            }
            let stoppedWav = cancelWavPlaybacks(matchingRequestId: requestId)
            let matchesSynthesizer = activeUtterances.values.contains { $0.requestId == requestId }
            if matchesSynthesizer {
                if synthesizer.isSpeaking || synthesizer.isPaused {
                    synthesizer.stopSpeaking(at: .immediate)
                }
            }
            if matchesSynthesizer || stoppedWav {
                lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                if !keepMicOpen && !isAnyTtsActive {
                    muteGate.mute(forSeconds: 0.45)
                }
                if !isAnyTtsActive {
                    isPlaybackSessionActive = false
                }
            }
        } else {
            let leftover = preparedUtterances
            preparedUtterances.removeAll()
            for (_, bundle) in prefetchedWavBundles {
                for chunk in bundle.chunks { chunk.task.cancel() }
            }
            prefetchedWavBundles.removeAll()
            for (pid, item) in leftover {
                onEvent?("playbackStopped", ["playbackId": pid, "requestId": item.requestId])
            }
            _ = cancelWavPlaybacks(matchingRequestId: nil)
            if synthesizer.isSpeaking || synthesizer.isPaused {
                synthesizer.stopSpeaking(at: .immediate)
            }
            lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
            if !keepMicOpen {
                muteGate.mute(forSeconds: 0.45)
            }
            isPlaybackSessionActive = false
        }
        resumeDeferredCaptureIfReady()
    }

    public nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [weak self] in
            guard let self,
                  self.activeAudioPlayer === player,
                  let finished = self.activeWavPlayback else {
                return
            }
            self.activeAudioPlayer = nil
            self.activeWavPlayback = nil

            let stillSpeaking = self.isAnyTtsActive || !self.pendingWavQueue.isEmpty
            if !stillSpeaking {
                self.isPlaybackSessionActive = false
                self.lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                self.didEmitBargeInForCurrentTurn = false
                if !self.isFullDuplexCaptureActive {
                    self.muteGate.mute(forSeconds: flag ? 0.65 : 0.45)
                    if flag {
                        try? await Task.sleep(nanoseconds: 380_000_000)
                    }
                }
            }

            if !flag {
                self.dropRemainingQueuedChunks(forPlaybackId: finished.item.playbackId)
                self.onEvent?("playbackFailed", ["playbackId": finished.item.playbackId, "requestId": finished.item.requestId])
            } else if finished.isFinalChunkOfPlayback {
                self.onEvent?("playbackEnded", ["playbackId": finished.item.playbackId, "requestId": finished.item.requestId])
            }
            self.drainNextWavIfIdle()
        }
    }

    public nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        Task { @MainActor [weak self] in
            guard let self,
                  self.activeAudioPlayer === player,
                  let failed = self.activeWavPlayback else {
                return
            }
            self.activeAudioPlayer = nil
            self.activeWavPlayback = nil
            self.dropRemainingQueuedChunks(forPlaybackId: failed.item.playbackId)
            let detail = error?.localizedDescription ?? "unknown"
            ElizaDiagnosticsLog.record("Voice \(failed.backendName) decode error (\(detail)); falling back to Apple TTS")
            self.cartesiaFallbackCount += 1
            let fallbackItem = QueuedUtterance(
                playbackId: failed.item.playbackId,
                requestId: failed.item.requestId,
                text: failed.remainingFallbackText
            )
            self.speakWithAppleSynthesizer(fallbackItem)
            self.onAppleSynthesizerFallback?(fallbackItem.playbackId, fallbackItem.requestId, fallbackItem.text)
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let item = self.activeUtterances.removeValue(forKey: key) else { return }
            let stillSpeaking = self.isAnyTtsActive || !self.pendingWavQueue.isEmpty
            if !stillSpeaking {
                self.isPlaybackSessionActive = false
                self.lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                self.didEmitBargeInForCurrentTurn = false
                if !self.isFullDuplexCaptureActive {
                    self.muteGate.mute(forSeconds: 0.65)
                    // Let iPhone speaker hardware and room reverb fully settle before signaling playbackEnded.
                    try? await Task.sleep(nanoseconds: 380_000_000)
                }
            }
            self.onEvent?("playbackEnded", ["playbackId": item.playbackId, "requestId": item.requestId])
            self.drainNextWavIfIdle()
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let item = self.activeUtterances.removeValue(forKey: key) else { return }
            if !self.isAnyTtsActive && self.pendingWavQueue.isEmpty {
                self.isPlaybackSessionActive = false
                self.lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                if !self.isFullDuplexCaptureActive {
                    self.muteGate.mute(forSeconds: 0.45)
                }
            }
            self.onEvent?("playbackStopped", ["playbackId": item.playbackId, "requestId": item.requestId])
            self.drainNextWavIfIdle()
        }
    }

    private func selectBestVoice(locale: Locale = .current) -> AVSpeechSynthesisVoice? {
        let voices = AVSpeechSynthesisVoice.speechVoices()
        let candidates = voices.map {
            VoiceCandidate(
                identifier: $0.identifier,
                name: $0.name,
                language: $0.language,
                quality: $0.quality
            )
        }
        if let best = Self.selectBestVoiceCandidate(from: candidates, preferredLocaleIdentifier: locale.identifier),
           let matched = voices.first(where: { $0.identifier == best.identifier }) {
            return matched
        }
        return AVSpeechSynthesisVoice(language: locale.identifier) ?? AVSpeechSynthesisVoice(language: "en-US")
    }

    private func sanitizeForSpeech(_ raw: String) -> String {
        raw
            .replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "__", with: "")
            .replacingOccurrences(of: "`", with: "")
            .replacingOccurrences(of: "• ", with: "")
            .replacingOccurrences(of: "# ", with: "")
            .replacingOccurrences(of: "## ", with: "")
            .replacingOccurrences(of: "### ", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - On-Device Dictation Recording

    public func startRecording() async -> String? {
        let grant = checkPermissions()
        if grant != "granted" {
            let requested = await requestPermissions()
            guard requested == "granted" else { return nil }
        }
        cancelRecording()

        let recordingId = "ios-rec-\(UUID().uuidString.prefix(10).lowercased())"
        let fileURL = FileManager.default.temporaryDirectory.appendingPathComponent("\(recordingId).m4a")
        do {
            _ = try applyAudioSessionPlan(.dictationRecording)
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                AVSampleRateKey: 16000,
                AVNumberOfChannelsKey: 1,
                AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
            ]
            let recorder = try AVAudioRecorder(url: fileURL, settings: settings)
            recorder.prepareToRecord()
            guard recorder.record() else { return nil }
            audioRecorder = recorder
            activeRecordingId = recordingId
            activeRecordingURL = fileURL
            activeRecordingStartedAt = Date()
            return recordingId
        } catch {
            ElizaDiagnosticsLog.record("Voice startRecording error: \(error.localizedDescription)")
            return nil
        }
    }

    public func stopRecording() -> [String: Any] {
        guard let recorder = audioRecorder,
              let recId = activeRecordingId,
              let url = activeRecordingURL else {
            return ["recordingId": "", "status": "failed"]
        }
        let durationMs = max(0, Int((Date().timeIntervalSince(activeRecordingStartedAt ?? Date())) * 1000))
        recorder.stop()
        audioRecorder = nil
        activeRecordingId = nil
        activeRecordingURL = nil
        activeRecordingStartedAt = nil
        completedRecordings[recId] = url
        let payload: [String: Any] = [
            "recordingId": recId,
            "status": "recorded",
            "durationMs": durationMs,
        ]
        onEvent?("recordingStopped", payload)
        return payload
    }

    public func cancelRecording() {
        audioRecorder?.stop()
        audioRecorder = nil
        if let url = activeRecordingURL {
            try? FileManager.default.removeItem(at: url)
        }
        activeRecordingId = nil
        activeRecordingURL = nil
        activeRecordingStartedAt = nil
    }

    public func transcribeLocalRecording(recordingId: String) async -> String {
        guard let fileURL = completedRecordings.removeValue(forKey: recordingId) else {
            return ""
        }
        defer { try? FileManager.default.removeItem(at: fileURL) }
        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer(),
              recognizer.isAvailable else {
            return ""
        }
        return await withCheckedContinuation { cont in
            let request = SFSpeechURLRecognitionRequest(url: fileURL)
            request.shouldReportPartialResults = false
            request.addsPunctuation = true
            if recognizer.supportsOnDeviceRecognition {
                request.requiresOnDeviceRecognition = true
            }
            let gate = LockedTranscriptionGate()
            let timeoutWork = DispatchWorkItem {
                gate.finish(with: nil, cancelTask: true, continuation: cont)
            }
            let task = recognizer.recognitionTask(with: request) { result, error in
                if let result {
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    gate.updatePartial(text)
                    if result.isFinal {
                        gate.finish(with: text, cancelTask: false, continuation: cont)
                    }
                } else if error != nil {
                    gate.finish(with: nil, cancelTask: true, continuation: cont)
                }
            }
            gate.attach(task: task, timeout: timeoutWork)
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 15.0, execute: timeoutWork)
        }
    }
}

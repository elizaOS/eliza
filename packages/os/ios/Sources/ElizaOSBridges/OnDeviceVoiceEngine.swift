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
    func recordBuffer(rms rawRms: Float, at timestamp: CFAbsoluteTime) -> VoiceActivityTransition {
        let rms = rawRms.isFinite && rawRms > 0 ? rawRms : 0
        lock.lock()
        defer { lock.unlock() }

        let speechThreshold = max(Self.baseSpeechRmsThreshold, noiseFloorRms * 2.4)
        let bargeInThreshold = max(Self.baseBargeInRmsThreshold, noiseFloorRms * 3.5)

        let wasSpeechActive = isSpeechActive
        currentRms = rms

        if rms >= speechThreshold {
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

        if rms >= bargeInThreshold {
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
            secondsSinceBargeInEnergy: secondsSinceBargeIn
        )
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

    public init(
        enabled: Bool,
        configured: Bool,
        provider: String,
        modelId: String,
        voiceId: String,
        maskedKey: String
    ) {
        self.enabled = enabled
        self.configured = configured
        self.provider = provider
        self.modelId = modelId
        self.voiceId = voiceId
        self.maskedKey = maskedKey
    }

    public func toDictionary() -> [String: Any] {
        [
            "enabled": enabled,
            "configured": configured,
            "provider": provider,
            "modelId": modelId,
            "voiceId": voiceId,
            "maskedKey": maskedKey,
        ]
    }
}

@MainActor
public final class OnDeviceVoiceEngine: NSObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
    public static let shared = OnDeviceVoiceEngine()

    public nonisolated static let defaultCartesiaModelId = "sonic-3.5"
    public nonisolated static let defaultCartesiaVoiceId = "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4"
    public nonisolated static let cartesiaApiVersion = "2026-03-01"
    public nonisolated static let cartesiaTtsURL = URL(string: "https://api.cartesia.ai/tts/bytes")!
    public nonisolated static let maxCartesiaTranscriptChars = 5_000
    public nonisolated static let maxCartesiaWavBytes = 8 * 1024 * 1024

    private enum VoiceDefaultsKey {
        static let enabled = "eliza.directVoice.enabled"
        static let modelId = "eliza.directVoice.modelId"
        static let voiceId = "eliza.directVoice.voiceId"
    }

    public var onEvent: ((_ eventName: String, _ payload: [String: Any]) -> Void)?

    private let urlSession: URLSession
    private let voiceDefaults: UserDefaults
    private let secretStore: DirectSecretStore

    private let synthesizer = AVSpeechSynthesizer()
    private let muteGate = VoiceEchoMuteGate()
    private let vadMonitor = VoiceActivityMonitor()
    private var preferredVoice: AVSpeechSynthesisVoice?
    private var isOutputMuted = false
    private var isPlaybackSessionActive = false
    private var hardwareAecActive = false

    private struct QueuedUtterance {
        let playbackId: String
        let requestId: String
        let text: String
    }

    private struct PendingCartesiaPlayback {
        let item: QueuedUtterance
        let prefetchTask: Task<Data?, Never>?
        let apiKey: String
        let modelId: String
        let voiceId: String
    }

    private var preparedUtterances: [String: QueuedUtterance] = [:]
    private var prefetchedCartesiaTasks: [String: Task<Data?, Never>] = [:]
    private var activeUtterances: [ObjectIdentifier: QueuedUtterance] = [:]
    private var activeCartesiaTask: Task<Void, Never>?
    private var activeAudioPlayer: AVAudioPlayer?
    private var activeCartesiaUtterance: QueuedUtterance?
    private var activeCartesiaGeneration: UInt64 = 0
    private var pendingCartesiaQueue: [PendingCartesiaPlayback] = []
    private var lastSpokenNormalized = ""
    private var lastSpokenWords: Set<String> = []
    private var lastSpokenEndedAt: CFAbsoluteTime = 0

    // Test-introspection hooks (unused in production)
    internal private(set) var lastPlaybackBackend: String = ""
    internal private(set) var cartesiaFallbackCount: Int = 0
    internal var onAppleSynthesizerFallback: ((_ playbackId: String, _ requestId: String, _ text: String) -> Void)?
    internal var appleSpeechHandlerForTesting: ((_ utterance: AVSpeechUtterance, _ playbackId: String, _ requestId: String) -> Void)?

    // Live voice capture (Talk mode)
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var activeCaptureId: String?
    private var activeBargeIn = false
    private var didEmitBargeInForCurrentTurn = false
    private var latestPartialText = ""
    private var lastPartialChangedAt: CFAbsoluteTime = 0
    private var silenceTimer: Timer?
    private var recognitionGeneration: UInt64 = 0
    private var noSpeechRearmCount = 0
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

    private var isAnyTtsActive: Bool {
        synthesizer.isSpeaking
            || !activeUtterances.isEmpty
            || activeCartesiaTask != nil
            || (activeAudioPlayer?.isPlaying == true)
            || activeCartesiaUtterance != nil
    }

    // MARK: - Cartesia Direct-Key Voice Configuration

    public func getVoiceConfig() -> DirectVoiceConfigSnapshot {
        let enabled = voiceDefaults.bool(forKey: VoiceDefaultsKey.enabled)
        let storedModelId = (voiceDefaults.string(forKey: VoiceDefaultsKey.modelId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let modelId = storedModelId.isEmpty ? Self.defaultCartesiaModelId : storedModelId
        let storedVoiceId = (voiceDefaults.string(forKey: VoiceDefaultsKey.voiceId) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let voiceId = storedVoiceId.isEmpty ? Self.defaultCartesiaVoiceId : storedVoiceId

        let rawKey = loadStoredCartesiaApiKey()
        let configured = rawKey != nil
        let maskedKey = DirectKeySecurity.maskApiKey(rawKey)
        let provider = (enabled && configured) ? "cartesia" : "apple"

        return DirectVoiceConfigSnapshot(
            enabled: enabled,
            configured: configured,
            provider: provider,
            modelId: modelId,
            voiceId: voiceId,
            maskedKey: maskedKey
        )
    }

    @discardableResult
    public func saveVoiceConfig(
        enabled: Bool? = nil,
        apiKey: String? = nil,
        clearKey: Bool = false,
        modelId: String? = nil,
        voiceId: String? = nil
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

        if clearKey {
            try secretStore.removeSecret(slot: ElizaSecureStoreCore.directVoiceApiKeySlot)
        } else if let validatedNewKey {
            try secretStore.writeSecret(validatedNewKey, slot: ElizaSecureStoreCore.directVoiceApiKeySlot)
        }

        if let modelId {
            let trimmed = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
            voiceDefaults.set(
                trimmed.isEmpty ? Self.defaultCartesiaModelId : trimmed,
                forKey: VoiceDefaultsKey.modelId
            )
        }
        if let voiceId {
            let trimmed = voiceId.trimmingCharacters(in: .whitespacesAndNewlines)
            voiceDefaults.set(
                trimmed.isEmpty ? Self.defaultCartesiaVoiceId : trimmed,
                forKey: VoiceDefaultsKey.voiceId
            )
        }
        if let enabled {
            voiceDefaults.set(enabled, forKey: VoiceDefaultsKey.enabled)
        } else if clearKey {
            voiceDefaults.set(false, forKey: VoiceDefaultsKey.enabled)
        }

        let snapshot = getVoiceConfig()
        ElizaDiagnosticsLog.record(
            "Voice saveVoiceConfig provider=\(snapshot.provider) modelId=\(snapshot.modelId) enabled=\(snapshot.enabled) configured=\(snapshot.configured)"
        )
        return snapshot
    }

    private func loadStoredCartesiaApiKey() -> String? {
        guard let raw = try? secretStore.readSecret(slot: ElizaSecureStoreCore.directVoiceApiKeySlot) else {
            return nil
        }
        return DirectKeySecurity.validateApiKey(raw)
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

    public var voiceCapability: VoiceCapability {
        VoiceCapability(
            echoCancelled: hardwareAecActive,
            fullDuplexBargeIn: hardwareAecActive && activeBargeIn,
            hardwareVoiceProcessing: hardwareAecActive
        )
    }

    private var isFullDuplexCaptureActive: Bool {
        hardwareAecActive && activeBargeIn && activeCaptureId != nil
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
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer()
        let asrReady = (recognizer?.isAvailable ?? false)
        return (ready: ttsOnly ? true : asrReady, ttsReady: true)
    }

    public func liveCaptureStatus() -> (available: Bool, nativeTransport: Bool) {
        let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer()
        let ok = recognizer?.isAvailable ?? false
        return (available: ok, nativeTransport: ok)
    }

    public func startLiveCapture(captureId: String, bargeIn: Bool) async -> (captureId: String, nativeAsr: Bool, echoCancelled: Bool) {
        stopLiveCaptureInternal(discard: true)

        let grant = checkPermissions()
        if grant != "granted" {
            let requested = await requestPermissions()
            guard requested == "granted" else {
                onEvent?("liveCaptureEnded", ["captureId": captureId, "error": "permission-denied"])
                return (captureId, false, false)
            }
        }

        guard let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer(),
              recognizer.isAvailable else {
            onEvent?("liveCaptureEnded", ["captureId": captureId, "error": "recognizer-unavailable"])
            return (captureId, false, false)
        }

        do {
            #if os(iOS)
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, .allowBluetoothHFP]
            )
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            #endif
            self.isPlaybackSessionActive = false

            let engine = AVAudioEngine()
            let aecEnabled = enableHardwareVoiceProcessing(on: engine)

            self.audioEngine = engine
            self.activeCaptureId = captureId
            self.hardwareAecActive = aecEnabled
            self.activeBargeIn = aecEnabled && bargeIn
            self.didEmitBargeInForCurrentTurn = false
            self.latestPartialText = ""
            self.lastPartialChangedAt = 0
            self.noSpeechRearmCount = 0
            self.vadMonitor.reset()

            if aecEnabled {
                self.muteGate.unmute()
            }

            try startRecognitionTask(captureId: captureId, engine: engine, recognizer: recognizer)

            ElizaDiagnosticsLog.record(
                "Voice startLiveCapture id=\(captureId) onDevice=\(recognizer.supportsOnDeviceRecognition) hardwareAec=\(aecEnabled) fullDuplexBargeIn=\(self.activeBargeIn)"
            )
            return (captureId, true, self.hardwareAecActive)
        } catch {
            ElizaDiagnosticsLog.record("Voice startLiveCapture error: \(error.localizedDescription)")
            stopLiveCaptureInternal(discard: true)
            onEvent?("liveCaptureEnded", ["captureId": captureId, "error": error.localizedDescription])
            return (captureId, false, false)
        }
    }

    /// Attempt hardware Acoustic Echo Cancellation (VoiceProcessingIO) on physical iOS devices
    /// BEFORE configuring the input tap. On Simulator, macOS, or if VP-IO init fails, returns false
    /// so capture stays in proven half-duplex mode with `VoiceEchoMuteGate`.
    private func enableHardwareVoiceProcessing(on engine: AVAudioEngine) -> Bool {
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

    private func startRecognitionTask(captureId: String, engine: AVAudioEngine, recognizer: SFSpeechRecognizer) throws {
        recognitionGeneration &+= 1
        let generation = recognitionGeneration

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

        let inputNode = engine.inputNode
        let format = inputNode.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw NSError(domain: "OnDeviceVoiceEngine", code: -1, userInfo: [NSLocalizedDescriptionKey: "no-audio-input"])
        }

        let gate = self.muteGate
        let vad = self.vadMonitor
        let fullDuplexAec = self.hardwareAecActive && self.activeBargeIn

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            // Half-duplex safety: drop microphone buffers while TTS is speaking or cooling down.
            if !fullDuplexAec && gate.isMutedNow() {
                return
            }

            let now = CFAbsoluteTimeGetCurrent()
            let rms = OnDeviceVoiceEngine.computeBufferRMS(buffer: buffer)
            let transition = vad.recordBuffer(rms: rms, at: now)

            if transition.speechJustEnded {
                Task { @MainActor [weak self] in
                    guard let self,
                          self.activeCaptureId == captureId,
                          self.recognitionGeneration == generation,
                          !self.latestPartialText.isEmpty else { return }
                    let ttsBlocking = self.isAnyTtsActive && !self.didEmitBargeInForCurrentTurn
                    if !ttsBlocking {
                        self.scheduleSilenceFinalize(captureId: captureId)
                    }
                }
            }

            request.append(buffer)
        }

        if !engine.isRunning {
            engine.prepare()
            try engine.start()
        }

        self.recognitionRequest = request
        self.recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            Task { @MainActor [weak self] in
                guard let self,
                      self.activeCaptureId == captureId,
                      self.recognitionGeneration == generation else { return }

                let isSpeakingNow = self.isAnyTtsActive
                let fullDuplexBargeInEnabled = self.hardwareAecActive && self.activeBargeIn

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
                        if nsErr.code == 1110, self.noSpeechRearmCount < Self.maxNoSpeechRearms {
                            self.noSpeechRearmCount += 1
                            ElizaDiagnosticsLog.record("Voice full-duplex no-speech timeout (1110) capture=\(captureId); re-arming (\(self.noSpeechRearmCount)/\(Self.maxNoSpeechRearms))")
                            self.rearmLiveRecognition(captureId: captureId)
                        }
                    }
                    return
                }

                if let result {
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty {
                        self.noSpeechRearmCount = 0
                        if text != self.latestPartialText {
                            self.latestPartialText = text
                            self.lastPartialChangedAt = CFAbsoluteTimeGetCurrent()
                        }
                        self.scheduleSilenceFinalize(captureId: captureId)
                    }
                    if result.isFinal {
                        self.finalizeLiveCapture(captureId: captureId)
                    }
                } else if let error {
                    let spoken = self.latestPartialText.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !spoken.isEmpty {
                        self.finalizeLiveCapture(captureId: captureId)
                        return
                    }
                    let nsErr = error as NSError
                    // Apple SFSpeechRecognizer fires code 1110 ("No speech detected") after brief silence.
                    // Re-arm recognition on the same active capture instead of killing an active Talk session.
                    if nsErr.code == 1110, self.noSpeechRearmCount < Self.maxNoSpeechRearms {
                        self.noSpeechRearmCount += 1
                        ElizaDiagnosticsLog.record("Voice no-speech timeout (1110) capture=\(captureId); re-arming (\(self.noSpeechRearmCount)/\(Self.maxNoSpeechRearms))")
                        self.rearmLiveRecognition(captureId: captureId)
                        return
                    }
                    // Ignore expected cancel codes when user stops manually.
                    let benign = nsErr.code == 216 || nsErr.code == 301 || nsErr.code == 1110
                    self.stopLiveCaptureInternal(discard: true)
                    if benign {
                        self.onEvent?("liveCaptureEnded", ["captureId": captureId])
                    } else {
                        self.onEvent?("liveCaptureEnded", ["captureId": captureId, "error": error.localizedDescription])
                    }
                }
            }
        }
    }

    private func handleFullDuplexBargeIn(captureId: String, transcript: String, isFinal: Bool) {
        didEmitBargeInForCurrentTurn = true
        noSpeechRearmCount = 0

        // Cancel any queued and currently speaking TTS immediately without muting the live mic.
        let leftover = preparedUtterances
        preparedUtterances.removeAll()
        for (_, task) in prefetchedCartesiaTasks {
            task.cancel()
        }
        prefetchedCartesiaTasks.removeAll()
        for (pid, item) in leftover {
            onEvent?("playbackStopped", ["playbackId": pid, "requestId": item.requestId])
        }
        _ = cancelCartesiaPlaybacks(matchingRequestId: nil)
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
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil

        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 150_000_000)
            guard let self,
                  self.activeCaptureId == captureId,
                  self.recognitionGeneration == pendingGen,
                  let engine = self.audioEngine,
                  let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer(),
                  recognizer.isAvailable else {
                return
            }
            let allowDuringPlayback = self.hardwareAecActive && self.activeBargeIn
            guard allowDuringPlayback || !self.isAnyTtsActive else {
                return
            }
            do {
                try self.startRecognitionTask(captureId: captureId, engine: engine, recognizer: recognizer)
            } catch {
                ElizaDiagnosticsLog.record("Voice re-arm failed capture=\(captureId): \(error.localizedDescription)")
                self.stopLiveCaptureInternal(discard: true)
                self.onEvent?("liveCaptureEnded", ["captureId": captureId, "error": error.localizedDescription])
            }
        }
    }

    public func stopLiveCapture(captureId: String, discard: Bool) -> (captureId: String, serverClosed: Bool) {
        if activeCaptureId == captureId {
            let pending = latestPartialText.trimmingCharacters(in: .whitespacesAndNewlines)
            stopLiveCaptureInternal(discard: true)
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
        stopLiveCaptureInternal(discard: true)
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

    private func stopLiveCaptureInternal(discard: Bool) {
        recognitionGeneration &+= 1
        silenceTimer?.invalidate()
        silenceTimer = nil
        if discard {
            latestPartialText = ""
            lastPartialChangedAt = 0
        }
        activeCaptureId = nil
        hardwareAecActive = false
        activeBargeIn = false
        didEmitBargeInForCurrentTurn = false
        noSpeechRearmCount = 0
        vadMonitor.reset()
        if let engine = audioEngine {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
        }
        audioEngine = nil
        recognitionRequest?.endAudio()
        recognitionRequest = nil
        recognitionTask?.cancel()
        recognitionTask = nil
    }

    // MARK: - On-Device Neural TTS & Cartesia Sonic TTS

    private func activeCartesiaCredentials() -> (apiKey: String, modelId: String, voiceId: String)? {
        guard voiceDefaults.bool(forKey: VoiceDefaultsKey.enabled),
              let apiKey = loadStoredCartesiaApiKey() else {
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

    public func synthesizeLocal(requestId: String, text: String, replace: Bool) -> String {
        warmSpeechOutput()
        let cleaned = sanitizeForSpeech(text)
        let playbackId = "ios-tts-\(UUID().uuidString.prefix(10).lowercased())"
        if replace {
            preparedUtterances.removeAll()
            for (_, task) in prefetchedCartesiaTasks {
                task.cancel()
            }
            prefetchedCartesiaTasks.removeAll()
        }
        preparedUtterances[playbackId] = QueuedUtterance(
            playbackId: playbackId,
            requestId: requestId,
            text: cleaned
        )
        if !cleaned.isEmpty, let cartesia = activeCartesiaCredentials() {
            let sessionRef = self.urlSession
            let task = Task<Data?, Never> {
                await Self.fetchCartesiaWavData(
                    session: sessionRef,
                    text: cleaned,
                    apiKey: cartesia.apiKey,
                    modelId: cartesia.modelId,
                    voiceId: cartesia.voiceId
                )
            }
            prefetchedCartesiaTasks[playbackId] = task
        }
        return playbackId
    }

    public func play(playbackId: String, replace: Bool) {
        let prefetchTask = prefetchedCartesiaTasks.removeValue(forKey: playbackId)
        guard let item = preparedUtterances.removeValue(forKey: playbackId) else {
            prefetchTask?.cancel()
            onEvent?("playbackFailed", ["playbackId": playbackId])
            return
        }
        if replace {
            if synthesizer.isSpeaking {
                synthesizer.stopSpeaking(at: .immediate)
            }
            _ = cancelCartesiaPlaybacks(matchingRequestId: nil)
        }
        if isOutputMuted || item.text.isEmpty {
            prefetchTask?.cancel()
            onEvent?("playbackEnded", ["playbackId": item.playbackId, "requestId": item.requestId])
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
            // Hardware AEC (VP-IO) is active: keep the live input tap and .playAndRecord/.voiceChat
            // session open so speaking over Alpha immediately cancels TTS and emits liveCaptureBargeIn.
            muteGate.unmute()
            vadMonitor.resetBargeInBurst()
        } else {
            // Half-duplex safety: engage mic echo mute and close any open capture before speaking
            // so Alpha cannot hear itself on Simulator or devices without VP-IO AEC.
            muteGate.muteIndefinitely()
            if let captureId = activeCaptureId {
                stopLiveCaptureInternal(discard: true)
                onEvent?("liveCaptureEnded", ["captureId": captureId])
            }

            #if os(iOS)
            let session = AVAudioSession.sharedInstance()
            let alreadyInPlayback = isPlaybackSessionActive
                && isAnyTtsActive
                && session.category == .playback
                && session.mode == .spokenAudio
            if !alreadyInPlayback {
                do {
                    try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
                    try session.setActive(true)
                    isPlaybackSessionActive = true
                } catch {
                    isPlaybackSessionActive = false
                    ElizaDiagnosticsLog.record("Voice TTS session warning: \(error.localizedDescription)")
                }
            }
            #endif
        }

        if let cartesia = activeCartesiaCredentials() {
            let pending = PendingCartesiaPlayback(
                item: item,
                prefetchTask: prefetchTask,
                apiKey: cartesia.apiKey,
                modelId: cartesia.modelId,
                voiceId: cartesia.voiceId
            )
            if activeCartesiaUtterance != nil || activeCartesiaTask != nil || (activeAudioPlayer?.isPlaying == true) {
                pendingCartesiaQueue.append(pending)
            } else {
                startCartesiaPlayback(pending)
            }
            return
        }

        prefetchTask?.cancel()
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

    private func startCartesiaPlayback(_ pending: PendingCartesiaPlayback) {
        activeCartesiaGeneration &+= 1
        let generation = activeCartesiaGeneration
        activeCartesiaUtterance = pending.item
        let sessionRef = self.urlSession

        activeCartesiaTask = Task { @MainActor [weak self] in
            let wavData: Data?
            if let prefetch = pending.prefetchTask {
                wavData = await prefetch.value
            } else {
                wavData = await Self.fetchCartesiaWavData(
                    session: sessionRef,
                    text: pending.item.text,
                    apiKey: pending.apiKey,
                    modelId: pending.modelId,
                    voiceId: pending.voiceId
                )
            }

            guard let self,
                  !Task.isCancelled,
                  self.activeCartesiaGeneration == generation,
                  !self.isOutputMuted else {
                return
            }
            self.activeCartesiaTask = nil

            if let wavData, Self.isValidWavData(wavData) {
                do {
                    let player = try AVAudioPlayer(data: wavData, fileTypeHint: AVFileType.wav.rawValue)
                    player.delegate = self
                    player.prepareToPlay()
                    if player.play() {
                        self.activeAudioPlayer = player
                        self.lastPlaybackBackend = "cartesia"
                        return
                    }
                    ElizaDiagnosticsLog.record("Voice Cartesia AVAudioPlayer.play() returned false; falling back to Apple TTS")
                } catch {
                    ElizaDiagnosticsLog.record("Voice Cartesia AVAudioPlayer init failed: \(error.localizedDescription); falling back to Apple TTS")
                }
            }

            // Seamless fallback to AVSpeechSynthesizer so voice never breaks.
            self.activeCartesiaUtterance = nil
            self.cartesiaFallbackCount += 1
            self.speakWithAppleSynthesizer(pending.item)
            self.onAppleSynthesizerFallback?(pending.item.playbackId, pending.item.requestId, pending.item.text)
        }
    }

    private func drainNextCartesiaIfIdle() {
        guard !isOutputMuted,
              activeCartesiaUtterance == nil,
              activeCartesiaTask == nil,
              activeAudioPlayer == nil,
              !pendingCartesiaQueue.isEmpty else {
            return
        }
        let next = pendingCartesiaQueue.removeFirst()
        startCartesiaPlayback(next)
    }

    @discardableResult
    private func cancelCartesiaPlaybacks(matchingRequestId requestId: String?) -> Bool {
        var cancelledAny = false

        if let requestId {
            var remainingQueue: [PendingCartesiaPlayback] = []
            for queued in pendingCartesiaQueue {
                if queued.item.requestId == requestId {
                    queued.prefetchTask?.cancel()
                    cancelledAny = true
                    onEvent?("playbackStopped", ["playbackId": queued.item.playbackId, "requestId": queued.item.requestId])
                } else {
                    remainingQueue.append(queued)
                }
            }
            pendingCartesiaQueue = remainingQueue

            if let active = activeCartesiaUtterance, active.requestId == requestId {
                activeCartesiaGeneration &+= 1
                activeCartesiaTask?.cancel()
                activeCartesiaTask = nil
                activeAudioPlayer?.stop()
                activeAudioPlayer?.delegate = nil
                activeAudioPlayer = nil
                activeCartesiaUtterance = nil
                cancelledAny = true
                onEvent?("playbackStopped", ["playbackId": active.playbackId, "requestId": active.requestId])
                drainNextCartesiaIfIdle()
            }
        } else {
            let queuedCopy = pendingCartesiaQueue
            pendingCartesiaQueue.removeAll()
            for queued in queuedCopy {
                queued.prefetchTask?.cancel()
                cancelledAny = true
                onEvent?("playbackStopped", ["playbackId": queued.item.playbackId, "requestId": queued.item.requestId])
            }
            if let active = activeCartesiaUtterance {
                activeCartesiaGeneration &+= 1
                activeCartesiaTask?.cancel()
                activeCartesiaTask = nil
                activeAudioPlayer?.stop()
                activeAudioPlayer?.delegate = nil
                activeAudioPlayer = nil
                activeCartesiaUtterance = nil
                cancelledAny = true
                onEvent?("playbackStopped", ["playbackId": active.playbackId, "requestId": active.requestId])
            } else {
                activeCartesiaGeneration &+= 1
                activeCartesiaTask?.cancel()
                activeCartesiaTask = nil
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
            let stoppedCartesia = cancelCartesiaPlaybacks(matchingRequestId: nil)
            if stoppedSynthesizer || stoppedCartesia {
                lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                if !isFullDuplexCaptureActive {
                    muteGate.mute(forSeconds: 0.45)
                }
                isPlaybackSessionActive = false
            }
        }
    }

    public func stopPlayback(requestId: String?) {
        let keepMicOpen = isFullDuplexCaptureActive
        if let requestId {
            for (pid, item) in preparedUtterances where item.requestId == requestId {
                preparedUtterances.removeValue(forKey: pid)
                prefetchedCartesiaTasks.removeValue(forKey: pid)?.cancel()
                onEvent?("playbackStopped", ["playbackId": pid, "requestId": requestId])
            }
            let stoppedCartesia = cancelCartesiaPlaybacks(matchingRequestId: requestId)
            let matchesSynthesizer = activeUtterances.values.contains { $0.requestId == requestId }
            if matchesSynthesizer {
                if synthesizer.isSpeaking || synthesizer.isPaused {
                    synthesizer.stopSpeaking(at: .immediate)
                }
            }
            if matchesSynthesizer || stoppedCartesia {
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
            for (_, task) in prefetchedCartesiaTasks {
                task.cancel()
            }
            prefetchedCartesiaTasks.removeAll()
            for (pid, item) in leftover {
                onEvent?("playbackStopped", ["playbackId": pid, "requestId": item.requestId])
            }
            _ = cancelCartesiaPlaybacks(matchingRequestId: nil)
            if synthesizer.isSpeaking || synthesizer.isPaused {
                synthesizer.stopSpeaking(at: .immediate)
            }
            lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
            if !keepMicOpen {
                muteGate.mute(forSeconds: 0.45)
            }
            isPlaybackSessionActive = false
        }
    }

    public nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [weak self] in
            guard let self,
                  self.activeAudioPlayer === player,
                  let item = self.activeCartesiaUtterance else {
                return
            }
            self.activeAudioPlayer = nil
            self.activeCartesiaUtterance = nil

            let stillSpeaking = self.isAnyTtsActive || !self.pendingCartesiaQueue.isEmpty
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

            if flag {
                self.onEvent?("playbackEnded", ["playbackId": item.playbackId, "requestId": item.requestId])
            } else {
                self.onEvent?("playbackFailed", ["playbackId": item.playbackId, "requestId": item.requestId])
            }
            self.drainNextCartesiaIfIdle()
        }
    }

    public nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
        Task { @MainActor [weak self] in
            guard let self,
                  self.activeAudioPlayer === player,
                  let item = self.activeCartesiaUtterance else {
                return
            }
            self.activeAudioPlayer = nil
            self.activeCartesiaUtterance = nil
            let detail = error?.localizedDescription ?? "unknown"
            ElizaDiagnosticsLog.record("Voice Cartesia decode error (\(detail)); falling back to Apple TTS")
            self.cartesiaFallbackCount += 1
            self.speakWithAppleSynthesizer(item)
            self.onAppleSynthesizerFallback?(item.playbackId, item.requestId, item.text)
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let item = self.activeUtterances.removeValue(forKey: key) else { return }
            let stillSpeaking = self.isAnyTtsActive || !self.pendingCartesiaQueue.isEmpty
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
            self.drainNextCartesiaIfIdle()
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let item = self.activeUtterances.removeValue(forKey: key) else { return }
            if !self.isAnyTtsActive && self.pendingCartesiaQueue.isEmpty {
                self.isPlaybackSessionActive = false
                self.lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                if !self.isFullDuplexCaptureActive {
                    self.muteGate.mute(forSeconds: 0.45)
                }
            }
            self.onEvent?("playbackStopped", ["playbackId": item.playbackId, "requestId": item.requestId])
            self.drainNextCartesiaIfIdle()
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
            #if os(iOS)
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try session.setActive(true)
            #endif
            isPlaybackSessionActive = false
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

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

    func isMutedNow() -> Bool {
        lock.lock()
        let muted = CFAbsoluteTimeGetCurrent() < muteUntil
        lock.unlock()
        return muted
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

@MainActor
public final class OnDeviceVoiceEngine: NSObject, AVSpeechSynthesizerDelegate {
    public static let shared = OnDeviceVoiceEngine()

    public var onEvent: ((_ eventName: String, _ payload: [String: Any]) -> Void)?

    private let synthesizer = AVSpeechSynthesizer()
    private let muteGate = VoiceEchoMuteGate()
    private var preferredVoice: AVSpeechSynthesisVoice?
    private var isOutputMuted = false
    private var isPlaybackSessionActive = false

    private struct QueuedUtterance {
        let playbackId: String
        let requestId: String
        let text: String
    }

    private var preparedUtterances: [String: QueuedUtterance] = [:]
    private var activeUtterances: [ObjectIdentifier: QueuedUtterance] = [:]
    private var lastSpokenNormalized = ""
    private var lastSpokenWords: Set<String> = []
    private var lastSpokenEndedAt: CFAbsoluteTime = 0

    // Live voice capture (Talk mode)
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var activeCaptureId: String?
    private var activeBargeIn = false
    private var didEmitBargeInForCurrentTurn = false
    private var latestPartialText = ""
    private var silenceTimer: Timer?
    private var recognitionGeneration: UInt64 = 0
    private var noSpeechRearmCount = 0
    private static let maxNoSpeechRearms = 20

    // Dictation recording (Mic button)
    private var audioRecorder: AVAudioRecorder?
    private var activeRecordingId: String?
    private var activeRecordingURL: URL?
    private var activeRecordingStartedAt: Date?
    private var completedRecordings: [String: URL] = [:]

    private override init() {
        super.init()
        synthesizer.delegate = self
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
            preferredVoice = selectBestEnglishVoice()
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
                options: [.defaultToSpeaker, .allowBluetoothHFP, .allowBluetoothA2DP, .duckOthers]
            )
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            #endif
            self.isPlaybackSessionActive = false

            let engine = AVAudioEngine()
            self.audioEngine = engine
            self.activeCaptureId = captureId
            // AVSpeechSynthesizer plays outside AVAudioEngine's VoiceProcessingIO graph, so speakerphone barge-in
            // would feed Alpha's own TTS back into ASR. Run honest half-duplex capture with echo gating.
            self.activeBargeIn = false
            self.didEmitBargeInForCurrentTurn = false
            self.latestPartialText = ""
            self.noSpeechRearmCount = 0

            try startRecognitionTask(captureId: captureId, engine: engine, recognizer: recognizer)

            ElizaDiagnosticsLog.record("Voice startLiveCapture id=\(captureId) onDevice=\(recognizer.supportsOnDeviceRecognition) halfDuplex=true")
            return (captureId, true, false)
        } catch {
            ElizaDiagnosticsLog.record("Voice startLiveCapture error: \(error.localizedDescription)")
            stopLiveCaptureInternal(discard: true)
            onEvent?("liveCaptureEnded", ["captureId": captureId, "error": error.localizedDescription])
            return (captureId, false, false)
        }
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
        inputNode.removeTap(onBus: 0)
        inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            // Drop microphone buffers while TTS is speaking or cooling down so Alpha never hears itself.
            if gate.isMutedNow() {
                return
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
                if self.synthesizer.isSpeaking || !self.activeUtterances.isEmpty || self.muteGate.isMutedNow() {
                    self.latestPartialText = ""
                    self.silenceTimer?.invalidate()
                    self.silenceTimer = nil
                    return
                }
                if let result {
                    let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty {
                        self.noSpeechRearmCount = 0
                        self.latestPartialText = text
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
                  !self.synthesizer.isSpeaking,
                  self.activeUtterances.isEmpty,
                  let engine = self.audioEngine,
                  let recognizer = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) ?? SFSpeechRecognizer(),
                  recognizer.isAvailable else {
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
        silenceTimer?.invalidate()
        silenceTimer = Timer.scheduledTimer(withTimeInterval: 1.45, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.activeCaptureId == captureId else { return }
                self.finalizeLiveCapture(captureId: captureId)
            }
        }
    }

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
        }
        activeCaptureId = nil
        noSpeechRearmCount = 0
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

    // MARK: - On-Device Neural TTS

    public func synthesizeLocal(requestId: String, text: String, replace: Bool) -> String {
        warmSpeechOutput()
        let cleaned = sanitizeForSpeech(text)
        let playbackId = "ios-tts-\(UUID().uuidString.prefix(10).lowercased())"
        if replace {
            preparedUtterances.removeAll()
        }
        preparedUtterances[playbackId] = QueuedUtterance(
            playbackId: playbackId,
            requestId: requestId,
            text: cleaned
        )
        return playbackId
    }

    public func play(playbackId: String, replace: Bool) {
        guard let item = preparedUtterances.removeValue(forKey: playbackId) else {
            onEvent?("playbackFailed", ["playbackId": playbackId])
            return
        }
        if replace && synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        if isOutputMuted || item.text.isEmpty {
            onEvent?("playbackEnded", ["playbackId": item.playbackId, "requestId": item.requestId])
            return
        }

        // Engage mic echo mute and discard any open capture buffer before speaking so Alpha cannot hear itself.
        muteGate.muteIndefinitely()
        latestPartialText = ""
        silenceTimer?.invalidate()
        silenceTimer = nil
        if let captureId = activeCaptureId {
            stopLiveCaptureInternal(discard: true)
            onEvent?("liveCaptureEnded", ["captureId": captureId])
        }
        let norm = Self.normalizeEchoWords(item.text)
        lastSpokenNormalized = norm.normalized
        lastSpokenWords = Set(norm.words)

        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        let alreadyInPlayback = isPlaybackSessionActive
            && (synthesizer.isSpeaking || !activeUtterances.isEmpty)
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

        let utterance = AVSpeechUtterance(string: item.text)
        utterance.voice = preferredVoice ?? selectBestEnglishVoice()
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate * 1.04
        utterance.pitchMultiplier = 1.0
        utterance.preUtteranceDelay = 0.02
        utterance.postUtteranceDelay = 0.04
        activeUtterances[ObjectIdentifier(utterance)] = item
        synthesizer.speak(utterance)
    }

    public func setSpeechOutputMuted(_ muted: Bool) {
        isOutputMuted = muted
        if muted && synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
            lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
            muteGate.mute(forSeconds: 0.45)
        }
    }

    public func stopPlayback(requestId: String?) {
        if let requestId {
            for (pid, item) in preparedUtterances where item.requestId == requestId {
                preparedUtterances.removeValue(forKey: pid)
                onEvent?("playbackStopped", ["playbackId": pid, "requestId": requestId])
            }
            let matchesActive = activeUtterances.values.contains { $0.requestId == requestId }
            if matchesActive {
                if synthesizer.isSpeaking || synthesizer.isPaused {
                    synthesizer.stopSpeaking(at: .immediate)
                }
                lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                muteGate.mute(forSeconds: 0.45)
                isPlaybackSessionActive = false
            }
        } else {
            let leftover = preparedUtterances
            preparedUtterances.removeAll()
            for (pid, item) in leftover {
                onEvent?("playbackStopped", ["playbackId": pid, "requestId": item.requestId])
            }
            if synthesizer.isSpeaking || synthesizer.isPaused {
                synthesizer.stopSpeaking(at: .immediate)
            }
            lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
            muteGate.mute(forSeconds: 0.45)
            isPlaybackSessionActive = false
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let item = self.activeUtterances.removeValue(forKey: key) else { return }
            let stillSpeaking = self.synthesizer.isSpeaking || !self.activeUtterances.isEmpty
            if !stillSpeaking {
                self.isPlaybackSessionActive = false
                self.lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                self.muteGate.mute(forSeconds: 0.65)
                // Let iPhone speaker hardware and room reverb fully settle before signaling playbackEnded.
                try? await Task.sleep(nanoseconds: 380_000_000)
            }
            self.onEvent?("playbackEnded", ["playbackId": item.playbackId, "requestId": item.requestId])
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let item = self.activeUtterances.removeValue(forKey: key) else { return }
            if !self.synthesizer.isSpeaking && self.activeUtterances.isEmpty {
                self.isPlaybackSessionActive = false
                self.lastSpokenEndedAt = CFAbsoluteTimeGetCurrent()
                self.muteGate.mute(forSeconds: 0.45)
            }
            self.onEvent?("playbackStopped", ["playbackId": item.playbackId, "requestId": item.requestId])
        }
    }

    private func selectBestEnglishVoice() -> AVSpeechSynthesisVoice? {
        let voices = AVSpeechSynthesisVoice.speechVoices().filter { $0.language.lowercased().hasPrefix("en") }
        if let premium = voices.first(where: { $0.quality == .premium && $0.language == "en-US" }) {
            return premium
        }
        if let enhanced = voices.first(where: { $0.quality == .enhanced && $0.language == "en-US" }) {
            return enhanced
        }
        if let anyEnhanced = voices.first(where: { $0.quality == .enhanced || $0.quality == .premium }) {
            return anyEnhanced
        }
        return AVSpeechSynthesisVoice(language: "en-US")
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

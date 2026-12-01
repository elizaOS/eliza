import AVFoundation
import Foundation
import Speech
import ElizaMemoryGraphCore

@MainActor
public final class OnDeviceVoiceEngine: NSObject, AVSpeechSynthesizerDelegate {
    public static let shared = OnDeviceVoiceEngine()

    public var onEvent: ((_ eventName: String, _ payload: [String: Any]) -> Void)?

    private let synthesizer = AVSpeechSynthesizer()
    private var preferredVoice: AVSpeechSynthesisVoice?
    private var isOutputMuted = false

    private struct QueuedUtterance {
        let playbackId: String
        let requestId: String
        let text: String
    }

    private var preparedUtterances: [String: QueuedUtterance] = [:]
    private var activeUtterances: [ObjectIdentifier: QueuedUtterance] = [:]

    // Live voice capture (Talk mode)
    private var audioEngine: AVAudioEngine?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var activeCaptureId: String?
    private var activeBargeIn = true
    private var didEmitBargeInForCurrentTurn = false
    private var latestPartialText = ""
    private var silenceTimer: Timer?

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
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(
                .playAndRecord,
                mode: .voiceChat,
                options: [.defaultToSpeaker, .allowBluetoothHFP, .allowBluetoothA2DP, .duckOthers]
            )
            try session.setActive(true, options: .notifyOthersOnDeactivation)

            let engine = AVAudioEngine()
            let request = SFSpeechAudioBufferRecognitionRequest()
            request.shouldReportPartialResults = true
            request.addsPunctuation = true
            if recognizer.supportsOnDeviceRecognition {
                request.requiresOnDeviceRecognition = true
            }

            let inputNode = engine.inputNode
            let format = inputNode.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else {
                onEvent?("liveCaptureEnded", ["captureId": captureId, "error": "no-audio-input"])
                return (captureId, false, false)
            }

            inputNode.removeTap(onBus: 0)
            inputNode.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
                request.append(buffer)
            }

            engine.prepare()
            try engine.start()

            self.audioEngine = engine
            self.recognitionRequest = request
            self.activeCaptureId = captureId
            self.activeBargeIn = bargeIn
            self.didEmitBargeInForCurrentTurn = false
            self.latestPartialText = ""

            ElizaDiagnosticsLog.record("Voice startLiveCapture id=\(captureId) onDevice=\(recognizer.supportsOnDeviceRecognition)")

            self.recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
                Task { @MainActor [weak self] in
                    guard let self, self.activeCaptureId == captureId else { return }
                    if let result {
                        let text = result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines)
                        if !text.isEmpty {
                            if self.activeBargeIn, !self.didEmitBargeInForCurrentTurn, self.synthesizer.isSpeaking {
                                self.didEmitBargeInForCurrentTurn = true
                                self.stopPlayback(requestId: nil)
                                self.onEvent?("liveCaptureBargeIn", ["captureId": captureId])
                            }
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
                        } else {
                            let nsErr = error as NSError
                            // Ignore expected cancel/no-speech codes when user stops manually.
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

            return (captureId, true, true)
        } catch {
            ElizaDiagnosticsLog.record("Voice startLiveCapture error: \(error.localizedDescription)")
            stopLiveCaptureInternal(discard: true)
            onEvent?("liveCaptureEnded", ["captureId": captureId, "error": error.localizedDescription])
            return (captureId, false, false)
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
        silenceTimer = Timer.scheduledTimer(withTimeInterval: 1.25, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.activeCaptureId == captureId else { return }
                self.finalizeLiveCapture(captureId: captureId)
            }
        }
    }

    private func finalizeLiveCapture(captureId: String) {
        let finalText = latestPartialText.trimmingCharacters(in: .whitespacesAndNewlines)
        stopLiveCaptureInternal(discard: true)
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
        silenceTimer?.invalidate()
        silenceTimer = nil
        if discard {
            latestPartialText = ""
        }
        activeCaptureId = nil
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

        do {
            let session = AVAudioSession.sharedInstance()
            if activeCaptureId == nil {
                try session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
                try session.setActive(true)
            }
        } catch {
            ElizaDiagnosticsLog.record("Voice TTS session warning: \(error.localizedDescription)")
        }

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
        }
    }

    public func stopPlayback(requestId: String?) {
        if let requestId {
            for (pid, item) in preparedUtterances where item.requestId == requestId {
                preparedUtterances.removeValue(forKey: pid)
                onEvent?("playbackStopped", ["playbackId": pid, "requestId": requestId])
            }
        } else {
            let leftover = preparedUtterances
            preparedUtterances.removeAll()
            for (pid, item) in leftover {
                onEvent?("playbackStopped", ["playbackId": pid, "requestId": item.requestId])
            }
        }
        if synthesizer.isSpeaking || synthesizer.isPaused {
            synthesizer.stopSpeaking(at: .immediate)
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let item = self.activeUtterances.removeValue(forKey: key) else { return }
            self.onEvent?("playbackEnded", ["playbackId": item.playbackId, "requestId": item.requestId])
        }
    }

    public nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        let key = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in
            guard let self, let item = self.activeUtterances.removeValue(forKey: key) else { return }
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
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .measurement, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try session.setActive(true)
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
            var resumed = false
            recognizer.recognitionTask(with: request) { result, error in
                guard !resumed else { return }
                if let result, result.isFinal {
                    resumed = true
                    cont.resume(returning: result.bestTranscription.formattedString.trimmingCharacters(in: .whitespacesAndNewlines))
                } else if error != nil {
                    resumed = true
                    cont.resume(returning: "")
                }
            }
        }
    }
}

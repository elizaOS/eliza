import AVFoundation
import Foundation
import XCTest
@testable import ElizaOSBridges

// MARK: - Test Doubles (In-Memory Secret Store, Mock URLProtocol, Mock Local Neural TTS & Silero VAD)

private final class VoiceTestSecretStore: DirectSecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String] = [:]

    func readSecret(slot: String) throws -> String? {
        lock.lock()
        defer { lock.unlock() }
        return values[slot]
    }

    func writeSecret(_ value: String, slot: String) throws {
        lock.lock()
        defer { lock.unlock() }
        values[slot] = value
    }

    func removeSecret(slot: String) throws {
        lock.lock()
        defer { lock.unlock() }
        values.removeValue(forKey: slot)
    }
}

private final class VoiceDspMockURLProtocol: URLProtocol, @unchecked Sendable {
    struct CapturedRequest {
        let url: URL?
        let method: String?
        let headers: [String: String]
        let bodyData: Data?

        func bodyJSON() -> [String: Any]? {
            guard let bodyData else { return nil }
            return try? JSONSerialization.jsonObject(with: bodyData) as? [String: Any]
        }
    }

    struct Plan {
        let statusCode: Int
        let headers: [String: String]
        let body: Data
        let error: Error?
    }

    private static let lock = NSLock()
    private static var handler: ((CapturedRequest) -> Plan)?
    private static var recorded: [CapturedRequest] = []

    static func reset(handler: @escaping (CapturedRequest) -> Plan) {
        lock.lock()
        self.handler = handler
        self.recorded = []
        lock.unlock()
    }

    static func clear() {
        lock.lock()
        self.handler = nil
        self.recorded = []
        lock.unlock()
    }

    static func requests() -> [CapturedRequest] {
        lock.lock()
        defer { lock.unlock() }
        return recorded
    }

    static func makeSession() -> URLSession {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [VoiceDspMockURLProtocol.self]
        return URLSession(configuration: cfg)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let body = request.httpBody ?? Self.readStream(request.httpBodyStream)
        let captured = CapturedRequest(
            url: request.url,
            method: request.httpMethod,
            headers: request.allHTTPHeaderFields ?? [:],
            bodyData: body
        )
        Self.lock.lock()
        Self.recorded.append(captured)
        let active = Self.handler
        Self.lock.unlock()

        guard let active else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let plan = active(captured)
        if let err = plan.error {
            client?.urlProtocol(self, didFailWithError: err)
            return
        }
        let resp = HTTPURLResponse(
            url: request.url ?? URL(string: "https://example.invalid")!,
            statusCode: plan.statusCode,
            httpVersion: "HTTP/1.1",
            headerFields: plan.headers
        )!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        if !plan.body.isEmpty {
            client?.urlProtocol(self, didLoad: plan.body)
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    private static func readStream(_ stream: InputStream?) -> Data? {
        guard let stream else { return nil }
        stream.open()
        defer { stream.close() }
        var out = Data()
        var buf = [UInt8](repeating: 0, count: 4096)
        while stream.hasBytesAvailable {
            let n = stream.read(&buf, maxLength: buf.count)
            if n > 0 { out.append(buf, count: n) } else { break }
        }
        return out.isEmpty ? nil : out
    }
}

private final class MockLocalNeuralTTSProvider: LocalNeuralTTSProvider, @unchecked Sendable {
    let engineIdentifier: String
    private let downloaded: Bool
    private let shouldFail: Bool
    private let synthesisDelayNs: UInt64
    private let wavDurationMs: Int
    private let lock = NSLock()
    private var synthesizedTexts: [String] = []

    init(
        engineIdentifier: String = "paradee-8m",
        downloaded: Bool = true,
        shouldFail: Bool = false,
        synthesisDelayNs: UInt64 = 0,
        wavDurationMs: Int = 60
    ) {
        self.engineIdentifier = engineIdentifier
        self.downloaded = downloaded
        self.shouldFail = shouldFail
        self.synthesisDelayNs = synthesisDelayNs
        self.wavDurationMs = wavDurationMs
    }

    func recordedTexts() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return synthesizedTexts
    }

    func status() -> LocalNeuralVoiceStatus {
        LocalNeuralVoiceStatus(
            available: true,
            downloaded: downloaded,
            downloading: false,
            downloadProgress: downloaded ? 1.0 : 0.0,
            modelId: engineIdentifier,
            engineName: engineIdentifier,
            sampleRateHz: 24_000,
            activeVoiceId: "af_heart"
        )
    }

    func availableVoices() -> [LocalNeuralVoiceOption] {
        [
            LocalNeuralVoiceOption(id: "af_heart", name: "Heart", language: "en-US", gender: "female", style: "warm"),
            LocalNeuralVoiceOption(id: "am_michael", name: "Michael", language: "en-US", gender: "male", style: "crisp"),
        ]
    }

    private func appendRecordedText(_ text: String) {
        lock.lock()
        synthesizedTexts.append(text)
        lock.unlock()
    }

    func synthesize(text: String, voiceId: String?, speed: Float) async throws -> LocalNeuralSynthesisAudio {
        appendRecordedText(text)

        if synthesisDelayNs > 0 {
            try await Task.sleep(nanoseconds: synthesisDelayNs)
        }
        if shouldFail {
            throw NSError(domain: "MockLocalNeuralTTS", code: 500, userInfo: [NSLocalizedDescriptionKey: "mock synth failure"])
        }
        let sampleCount = max(1, (24_000 * wavDurationMs) / 1000)
        // Generate gentle low-amplitude 24 kHz sine wave PCM so AVAudioPlayer plays cleanly.
        var samples = [Float](repeating: 0, count: sampleCount)
        for i in 0..<sampleCount {
            samples[i] = 0.02 * sin(Float(i) * 2.0 * .pi * 440.0 / 24_000.0)
        }
        return LocalNeuralSynthesisAudio(
            pcmFloat32Samples: samples,
            sampleRate: 24_000,
            voiceId: voiceId ?? "af_heart"
        )
    }
}

private final class MockSileroVADProvider: LocalNeuralVADProvider, @unchecked Sendable {
    let engineIdentifier: String = "silero-vad-v5"
    let isReady: Bool
    private let fixedProbability: Float
    private let lock = NSLock()
    private(set) var callCount: Int = 0
    private(set) var resetCount: Int = 0

    init(isReady: Bool = true, fixedProbability: Float = 0.88) {
        self.isReady = isReady
        self.fixedProbability = fixedProbability
    }

    func speechProbability(pcm16k: [Float]) -> Float {
        lock.lock()
        callCount += 1
        lock.unlock()
        return pcm16k.isEmpty ? 0 : fixedProbability
    }

    func resetState() {
        lock.lock()
        resetCount += 1
        lock.unlock()
    }
}

private func makeTestWav(sampleRate: Int = 24_000, durationMs: Int = 50) -> Data {
    let count = max(1, (sampleRate * durationMs) / 1000)
    return LocalNeuralAudioCodec.encodeWav(pcmFloat32: [Float](repeating: 0, count: count), sampleRate: sampleRate)
}

// MARK: - Voice DSP, Audio Session Routing, Multi-Provider TTS & Silero VAD Tests

final class VoiceDspAndPersonaTests: XCTestCase {
    private var defaultsSuiteName: String!
    private var ephemeralDefaults: UserDefaults!

    override func setUp() {
        super.setUp()
        defaultsSuiteName = "ai.elizaos.tests.voicedsp.\(UUID().uuidString)"
        ephemeralDefaults = UserDefaults(suiteName: defaultsSuiteName)!
        VoiceDspMockURLProtocol.clear()
        OnDeviceVoiceEngine.clearLocalNeuralProviders()
    }

    override func tearDown() {
        OnDeviceVoiceEngine.clearLocalNeuralProviders()
        VoiceDspMockURLProtocol.clear()
        if let suite = defaultsSuiteName {
            UserDefaults.standard.removePersistentDomain(forName: suite)
        }
        ephemeralDefaults = nil
        defaultsSuiteName = nil
        super.tearDown()
    }

    // MARK: - 1. Audio Session DSP Policy (Zero Narrowband .voiceChat / HFP Hijack)

    func testAudioSessionPlansEnforceWidebandPlaybackAndNoHfpDowngrade() {
        let playback = OnDeviceVoiceEngine.audioSessionPlan(for: .playback)
        XCTAssertEqual(playback.categoryName, "playback")
        XCTAssertEqual(playback.modeName, "spokenAudio")
        XCTAssertTrue(playback.allowBluetoothA2DP)
        XCTAssertFalse(playback.allowBluetoothHFP)
        XCTAssertFalse(playback.enableVoiceProcessingIO)
        XCTAssertTrue(playback.duckOthers)

        let captureHiFi = OnDeviceVoiceEngine.audioSessionPlan(for: .captureHiFi)
        XCTAssertEqual(captureHiFi.categoryName, "playAndRecord")
        XCTAssertEqual(captureHiFi.modeName, "default")
        XCTAssertNotEqual(captureHiFi.modeName, "voiceChat")
        XCTAssertTrue(captureHiFi.allowBluetoothA2DP)
        XCTAssertFalse(captureHiFi.allowBluetoothHFP)
        XCTAssertTrue(captureHiFi.defaultToSpeaker)
        XCTAssertFalse(captureHiFi.enableVoiceProcessingIO)

        let dictation = OnDeviceVoiceEngine.audioSessionPlan(for: .dictationRecording)
        XCTAssertEqual(dictation.categoryName, "playAndRecord")
        XCTAssertEqual(dictation.modeName, "measurement")
        XCTAssertTrue(dictation.allowBluetoothA2DP)
        XCTAssertFalse(dictation.allowBluetoothHFP)
        XCTAssertFalse(dictation.enableVoiceProcessingIO)
    }

    @MainActor
    func testStartLiveCaptureNeverHijacksActiveTtsPlaybackAndAutoResumesCleanly() async throws {
        let mockNeural = MockLocalNeuralTTSProvider(
            engineIdentifier: "paradee-8m",
            downloaded: true,
            synthesisDelayNs: 120_000_000,
            wavDurationMs: 80
        )
        OnDeviceVoiceEngine.registerLocalNeuralTTS(mockNeural)

        let engine = OnDeviceVoiceEngine(
            urlSession: VoiceDspMockURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: VoiceTestSecretStore()
        )
        engine.bypassHardwareCaptureForTesting = true
        defer {
            engine.stopPlayback(requestId: nil)
            _ = engine.stopLiveCapture(captureId: "cap-mid-speech", discard: true)
            engine.onEvent = nil
        }

        // High-fidelity playback defaults to true!
        XCTAssertTrue(engine.highFidelityPlayback)

        let endedExp = expectation(description: "Playback completes cleanly before deferred capture arms")
        engine.onEvent = { name, _ in
            if name == "playbackEnded" {
                endedExp.fulfill()
            }
        }

        // Sentence 1 starts playing -> AVAudioSession configured to wideband .playback / .spokenAudio.
        let pid = engine.synthesizeLocal(requestId: "req-hifi-1", text: "Hello from Alpha in wideband audio.", replace: true)
        engine.play(playbackId: pid, replace: true)

        XCTAssertEqual(engine.lastAudioSessionPlan?.purpose, .playback)
        XCTAssertEqual(engine.lastAudioSessionPlan?.modeName, "spokenAudio")
        XCTAssertFalse(engine.lastAudioSessionPlan?.allowBluetoothHFP ?? true)

        // Simulate app__voice.ts firing `Listen` concurrently on sentence 1 while TTS is actively running!
        let captureRes = await engine.startLiveCapture(captureId: "cap-mid-speech", bargeIn: true)
        XCTAssertEqual(captureRes.captureId, "cap-mid-speech")
        XCTAssertTrue(captureRes.nativeAsr)
        XCTAssertFalse(captureRes.echoCancelled, "High-fidelity half-duplex mode must report echoCancelled=false")
        XCTAssertEqual(engine.deferredCaptureId, "cap-mid-speech", "Capture must defer cleanly while TTS is running")

        // CRITICAL ASSERTION: Audio session MUST STILL be .playback / .spokenAudio — ZERO mid-speech .voiceChat hijack!
        XCTAssertEqual(engine.lastAudioSessionPlan?.purpose, .playback)
        XCTAssertEqual(engine.audioSessionHistory.map(\.purpose), [.playback])
        XCTAssertFalse(engine.voiceCapability.echoCancelled)
        XCTAssertFalse(engine.voiceCapability.hardwareVoiceProcessing)

        // Once TTS finishes, deferred capture automatically arms in clean .captureHiFi mode (NOT .voiceChat)!
        await fulfillment(of: [endedExp], timeout: 4.0)
        // Give MainActor one tick for drainNextWavIfIdle -> resumeDeferredCaptureIfReady.
        try await Task.sleep(nanoseconds: 50_000_000)

        XCTAssertNil(engine.deferredCaptureId)
        XCTAssertEqual(engine.lastAudioSessionPlan?.purpose, .captureHiFi)
        XCTAssertEqual(engine.lastAudioSessionPlan?.modeName, "default")
        XCTAssertFalse(engine.lastAudioSessionPlan?.allowBluetoothHFP ?? true)
        XCTAssertFalse(engine.lastAudioSessionPlan?.enableVoiceProcessingIO ?? true)
        XCTAssertEqual(engine.audioSessionHistory.map(\.purpose), [.playback, .captureHiFi])
    }

    // MARK: - 2. Local Neural TTS Protocol (Top Auto Preference & Seamless Apple Fallback)

    @MainActor
    func testLocalNeuralTtsTakesAutomaticTopPreferenceWhenDownloadedAndFallsBackOnError() async throws {
        let secrets = VoiceTestSecretStore()
        let engine = OnDeviceVoiceEngine(
            urlSession: VoiceDspMockURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secrets
        )
        defer {
            engine.stopPlayback(requestId: nil)
            engine.onEvent = nil
            engine.appleSpeechHandlerForTesting = nil
            engine.onAppleSynthesizerFallback = nil
        }

        // Configure Cartesia first -> active provider is "cartesia" when no local neural model is downloaded.
        _ = try engine.saveVoiceConfig(enabled: true, apiKey: "sk_car_test_key_9999")
        XCTAssertEqual(engine.getVoiceConfig().provider, "cartesia")

        // Register a NOT-yet-downloaded local neural provider -> still uses Cartesia until download completes.
        OnDeviceVoiceEngine.registerLocalNeuralTTS(MockLocalNeuralTTSProvider(engineIdentifier: "kokoro-82m", downloaded: false))
        let notDownloadedCfg = engine.getVoiceConfig()
        XCTAssertTrue(notDownloadedCfg.localNeuralAvailable)
        XCTAssertFalse(notDownloadedCfg.localNeuralDownloaded)
        XCTAssertEqual(notDownloadedCfg.provider, "cartesia")

        // Register a DOWNLOADED local neural provider -> AUTOMATIC TOP PREFERENCE ("local_neural")!
        let readyLocal = MockLocalNeuralTTSProvider(engineIdentifier: "paradee-8m", downloaded: true)
        OnDeviceVoiceEngine.registerLocalNeuralTTS(readyLocal)
        let readyCfg = engine.getVoiceConfig()
        XCTAssertEqual(readyCfg.provider, "local_neural")
        XCTAssertTrue(readyCfg.localNeuralAvailable)
        XCTAssertTrue(readyCfg.localNeuralDownloaded)
        XCTAssertEqual(readyCfg.localNeuralEngine, "paradee-8m")
        XCTAssertEqual(readyCfg.toDictionary()["provider"] as? String, "local_neural")

        let endedExp = expectation(description: "Local neural TTS plays 24kHz WAV cleanly")
        engine.onEvent = { name, _ in
            if name == "playbackEnded" {
                endedExp.fulfill()
            }
        }
        let pid = engine.synthesizeLocal(requestId: "req-local-1", text: "Hello! I'm Alpha.", replace: true)
        engine.play(playbackId: pid, replace: true)
        await fulfillment(of: [endedExp], timeout: 4.0)

        XCTAssertEqual(engine.lastPlaybackBackend, "local_neural")
        XCTAssertEqual(readyLocal.recordedTexts(), ["Hello! I'm Alpha."])

        // If local neural synthesis throws, seamlessly falls back to Apple wideband AVSpeechSynthesizer.
        OnDeviceVoiceEngine.registerLocalNeuralTTS(MockLocalNeuralTTSProvider(engineIdentifier: "paradee-8m", downloaded: true, shouldFail: true))
        let fallbackExp = expectation(description: "Local neural synthesis failure falls back to Apple TTS")
        engine.appleSpeechHandlerForTesting = { _, _, _ in }
        engine.onAppleSynthesizerFallback = { _, reqId, text in
            if reqId == "req-local-fail", text == "Recover cleanly." {
                fallbackExp.fulfill()
            }
        }
        let pidFail = engine.synthesizeLocal(requestId: "req-local-fail", text: "Recover cleanly.", replace: true)
        engine.play(playbackId: pidFail, replace: true)
        await fulfillment(of: [fallbackExp], timeout: 3.0)
        XCTAssertEqual(engine.lastPlaybackBackend, "apple")
    }

    // MARK: - 3. OpenAI gpt-4o-mini-tts Provider & Direct LLM Key Fallback

    @MainActor
    func testOpenAiTtsWireContractDedicatedKeyAndDirectLlmKeyFallback() async throws {
        // 1. Wire request contract & Cartesia-ID safety sanitization
        let req = try OnDeviceVoiceEngine.buildOpenAiTtsRequest(
            text: "Your 3 minute tea timer is set.",
            apiKey: "sk-proj-openai-voice-test-1234",
            modelId: "sonic-3.5", // switching from Cartesia must sanitize cleanly to gpt-4o-mini-tts
            voiceId: "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4" // Cartesia UUID must sanitize cleanly to coral
        )
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.url?.absoluteString, "https://api.openai.com/v1/audio/speech")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer sk-proj-openai-voice-test-1234")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json")
        let body = try JSONSerialization.jsonObject(with: XCTUnwrap(req.httpBody)) as? [String: Any]
        XCTAssertEqual(body?["model"] as? String, "gpt-4o-mini-tts")
        XCTAssertEqual(body?["voice"] as? String, "coral")
        XCTAssertEqual(body?["response_format"] as? String, "wav")
        XCTAssertEqual(body?["input"] as? String, "Your 3 minute tea timer is set.")

        // 2. Fallback to `direct-llm-api-key` when OpenAI LLM key is saved (no separate voice key!)
        let secrets = VoiceTestSecretStore()
        let rawOpenAiLlmKey = "sk-proj-shared-openai-llm-key-7788"
        let session = VoiceDspMockURLProtocol.makeSession()
        let llm = DirectLlmCoordinator(session: session, defaults: ephemeralDefaults, secretStore: secrets)
        _ = try await llm.saveConfig(provider: .openai, apiKey: rawOpenAiLlmKey)

        let engine = OnDeviceVoiceEngine(
            urlSession: session,
            defaults: ephemeralDefaults,
            secretStore: secrets
        )
        defer {
            engine.stopPlayback(requestId: nil)
            engine.onEvent = nil
        }

        let cfg = try engine.saveVoiceConfig(
            enabled: true,
            modelId: "gpt-4o-mini-tts",
            voiceId: "marin",
            preferredProvider: "openai"
        )
        XCTAssertEqual(cfg.provider, "openai")
        XCTAssertTrue(cfg.configured)
        XCTAssertTrue(cfg.openAiFallbackKeyAvailable)
        XCTAssertEqual(cfg.modelId, "gpt-4o-mini-tts")
        XCTAssertEqual(cfg.voiceId, "marin")
        XCTAssertEqual(cfg.maskedKey, "sk-proj-...7788")
        XCTAssertFalse(String(describing: cfg.toDictionary()).contains(rawOpenAiLlmKey))

        let wav = makeTestWav(sampleRate: 24_000, durationMs: 40)
        VoiceDspMockURLProtocol.reset { _ in
            VoiceDspMockURLProtocol.Plan(
                statusCode: 200,
                headers: ["Content-Type": "audio/wav"],
                body: wav,
                error: nil
            )
        }

        let endedExp = expectation(description: "OpenAI TTS plays WAV using fallback LLM key")
        engine.onEvent = { name, _ in
            if name == "playbackEnded" {
                endedExp.fulfill()
            }
        }
        let pid = engine.synthesizeLocal(requestId: "req-openai-1", text: "Good morning! Your schedule is clear.", replace: true)
        engine.play(playbackId: pid, replace: true)
        await fulfillment(of: [endedExp], timeout: 4.0)

        XCTAssertEqual(engine.lastPlaybackBackend, "openai")
        let reqs = VoiceDspMockURLProtocol.requests()
        XCTAssertEqual(reqs.count, 1)
        XCTAssertEqual(reqs[0].url?.absoluteString, "https://api.openai.com/v1/audio/speech")
        XCTAssertEqual(reqs[0].headers["Authorization"], "Bearer \(rawOpenAiLlmKey)")
        XCTAssertEqual(reqs[0].bodyJSON()?["model"] as? String, "gpt-4o-mini-tts")
        XCTAssertEqual(reqs[0].bodyJSON()?["voice"] as? String, "marin")
        XCTAssertEqual(reqs[0].bodyJSON()?["response_format"] as? String, "wav")

        // 3. Safety: Cerebras LLM key in direct-llm-api-key must NEVER be misidentified as OpenAI TTS key!
        _ = try await llm.saveConfig(provider: .cerebras, apiKey: "fixture-opaque-llm-credential")
        let nonOpenAiCfg = engine.getVoiceConfig()
        XCTAssertFalse(nonOpenAiCfg.openAiFallbackKeyAvailable)
        XCTAssertEqual(nonOpenAiCfg.provider, "apple")

        _ = try await llm.saveConfig(provider: .openai)
        XCTAssertFalse(engine.getVoiceConfig().openAiFallbackKeyAvailable)
        _ = try await llm.saveConfig(baseUrl: "https://proxy.example.test/v1", apiKey: "fixture-compatible-service-key")
        XCTAssertFalse(engine.getVoiceConfig().openAiFallbackKeyAvailable)
        _ = try await llm.saveConfig(baseUrl: DirectLlmProvider.openai.defaultBaseUrl)
        XCTAssertFalse(engine.getVoiceConfig().openAiFallbackKeyAvailable)

        let autoCfg = try engine.saveVoiceConfig(apiKey: "sk-proj-openai-voice-only-5566", preferredProvider: "auto")
        XCTAssertEqual(autoCfg.provider, "openai")

        _ = try engine.saveVoiceConfig(apiKey: "sk_car_cartesia-only-key-4321")
        let cartesiaKeyCfg = try engine.saveVoiceConfig(preferredProvider: "openai")
        XCTAssertEqual(cartesiaKeyCfg.provider, "apple")
        XCTAssertFalse(cartesiaKeyCfg.configured)

        let savedOpaque = try engine.saveVoiceConfig(apiKey: "fixture-opaque-voice-credential", preferredProvider: "cartesia")
        XCTAssertEqual(savedOpaque.provider, "cartesia")
        let reopened = OnDeviceVoiceEngine(urlSession: session, defaults: ephemeralDefaults, secretStore: secrets)
        let switched = try reopened.saveVoiceConfig(preferredProvider: "openai")
        XCTAssertEqual(switched.provider, "apple")
        XCTAssertFalse(switched.configured)
        XCTAssertEqual(switched.maskedKey, "")
        XCTAssertEqual(try reopened.saveVoiceConfig(preferredProvider: "cartesia").provider, "cartesia")
        let cleared = try reopened.saveVoiceConfig(clearKey: true)
        XCTAssertFalse(cleared.configured)
        XCTAssertNil(try secrets.readSecret(slot: ElizaSecureStoreCore.directVoiceApiKeySlot))

        let untaggedVoice = "untagged-voice-credential"
        try secrets.writeSecret(untaggedVoice, slot: ElizaSecureStoreCore.directVoiceApiKeySlot)
        try secrets.writeSecret(rawOpenAiLlmKey, slot: ElizaSecureStoreCore.directLlmApiKeySlot)
        XCTAssertThrowsError(try reopened.saveVoiceConfig(apiKey: untaggedVoice, preferredProvider: "auto"))
        let dormantLlm = await llm.getConfig()
        XCTAssertFalse(dormantLlm.configured)
        let dormant = try reopened.saveVoiceConfig(enabled: true, preferredProvider: "openai")
        XCTAssertFalse(dormant.configured)
        XCTAssertFalse(dormant.openAiFallbackKeyAvailable)
        XCTAssertEqual(try secrets.readSecret(slot: ElizaSecureStoreCore.directVoiceApiKeySlot), untaggedVoice)
        XCTAssertEqual(try secrets.readSecret(slot: ElizaSecureStoreCore.directLlmApiKeySlot), rawOpenAiLlmKey)
        XCTAssertEqual(try reopened.saveVoiceConfig(apiKey: untaggedVoice).provider, "openai")
    }

    // MARK: - 4. Chunked Fast Synthesis, Apple Voice Quality, Silero VAD & STT 1110 Recovery

    @MainActor
    func testChunkedMultiSentencePlaybackEmitsPlaybackEndedOnce() async throws {
        let mockNeural = MockLocalNeuralTTSProvider(engineIdentifier: "paradee-8m", downloaded: true, wavDurationMs: 30)
        OnDeviceVoiceEngine.registerLocalNeuralTTS(mockNeural)

        let engine = OnDeviceVoiceEngine(
            urlSession: VoiceDspMockURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: VoiceTestSecretStore()
        )
        defer {
            engine.stopPlayback(requestId: nil)
            engine.onEvent = nil
        }

        let longParagraph = "First sentence gives you a crisp summary of your morning calendar and weather in San Francisco right now. Second sentence checks your reminders and confirms your groceries note has milk, eggs, and oat milk saved safely on device. Third sentence wishes you a wonderful and productive afternoon!"
        let chunks = OnDeviceVoiceEngine.splitSpeechChunks(longParagraph, maxChunkChars: 140)
        XCTAssertGreaterThanOrEqual(chunks.count, 2)
        XCTAssertTrue(chunks.allSatisfy { $0.count <= 140 })

        // Short sentence stays 1 single chunk (zero extra requests).
        XCTAssertEqual(OnDeviceVoiceEngine.splitSpeechChunks("Hello from Sonic.").count, 1)

        var endedCount = 0
        let endedExp = expectation(description: "Multi-chunk playback emits playbackEnded once after final chunk")
        engine.onEvent = { name, _ in
            if name == "playbackEnded" {
                endedCount += 1
                endedExp.fulfill()
            }
        }
        let pid = engine.synthesizeLocal(requestId: "req-chunked-1", text: longParagraph, replace: true)
        engine.play(playbackId: pid, replace: true)
        await fulfillment(of: [endedExp], timeout: 5.0)

        XCTAssertEqual(endedCount, 1)
        XCTAssertGreaterThanOrEqual(mockNeural.recordedTexts().count, 2)
        XCTAssertEqual(engine.lastPlaybackBackend, "local_neural")
    }

    @MainActor
    func testSileroVadIntegrationVoiceQualityStatusAndSttNoSpeechRearmPolicy() {
        // 1. WAV encoding & 48 kHz -> 16 kHz resampling utilities
        let wav = LocalNeuralAudioCodec.encodeWav(pcmFloat32: [0.0, 0.5, -0.5, 0.25], sampleRate: 24_000)
        XCTAssertTrue(OnDeviceVoiceEngine.isValidWavData(wav))
        let pcm48k = (0..<1536).map { i in sin(Float(i) * 0.05) }
        let pcm16k = LocalNeuralAudioCodec.resampleMono(samples: pcm48k, from: 48_000, to: 16_000)
        XCTAssertEqual(pcm16k.count, 512)

        // 2. VoiceActivityMonitor neural VAD gating (Silero VAD v5 overrides noisy non-speech spikes)
        let monitor = VoiceActivityMonitor()
        // Loud mechanical noise spike (RMS 0.09) with low Silero speech prob (0.04) -> NOT speech!
        let noiseSpike = monitor.recordBuffer(rms: 0.09, neuralSpeechProbability: 0.04, at: 10.0)
        XCTAssertFalse(noiseSpike.isSpeechActive)
        XCTAssertFalse(noiseSpike.speechJustStarted)

        // Quiet human voice (RMS 0.010) with high Silero speech prob (0.82) -> SPEECH DETECTED!
        let quietVoice = monitor.recordBuffer(rms: 0.010, neuralSpeechProbability: 0.82, at: 10.1)
        XCTAssertTrue(quietVoice.isSpeechActive)
        XCTAssertTrue(quietVoice.speechJustStarted)

        // Hysteresis keeps speech active at prob 0.42
        let holdVoice = monitor.recordBuffer(rms: 0.012, neuralSpeechProbability: 0.42, at: 10.2)
        XCTAssertTrue(holdVoice.isSpeechActive)

        // Drops below 0.35 -> speech ends cleanly
        let endVoice = monitor.recordBuffer(rms: 0.005, neuralSpeechProbability: 0.12, at: 10.3)
        XCTAssertFalse(endVoice.isSpeechActive)
        XCTAssertTrue(endVoice.speechJustEnded)
        XCTAssertEqual(monitor.snapshot(at: 10.3).lastNeuralSpeechProbability ?? -1, 0.12, accuracy: 0.001)

        // 3. Registered Silero VAD + activeVoiceQuality exposed in config & localSpeechStatusDetails
        let mockVad = MockSileroVADProvider(isReady: true, fixedProbability: 0.91)
        OnDeviceVoiceEngine.registerLocalNeuralVAD(mockVad)

        let engine = OnDeviceVoiceEngine(
            urlSession: VoiceDspMockURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: VoiceTestSecretStore()
        )
        let details = engine.localSpeechStatusDetails(ttsOnly: true)
        XCTAssertEqual(details["vadEngine"] as? String, "silero-vad-v5")
        XCTAssertEqual(details["highFidelityPlayback"] as? Bool, true)
        let quality = details["activeVoiceQuality"] as? String ?? ""
        XCTAssertTrue(["premium", "enhanced", "compact"].contains(quality), "Unexpected activeVoiceQuality: \(quality)")

        XCTAssertEqual(OnDeviceVoiceEngine.voiceQualityLabel(for: .premium), "premium")
        XCTAssertEqual(OnDeviceVoiceEngine.voiceQualityLabel(for: .enhanced), "enhanced")
        XCTAssertEqual(OnDeviceVoiceEngine.voiceQualityLabel(for: .default), "compact")

        // 4. STT error 1110 / 203 zero-stutter in-place re-arm timing policy
        XCTAssertTrue(OnDeviceVoiceEngine.isRecoverableNoSpeechError(NSError(domain: "kAFAssistantErrorDomain", code: 1110)))
        XCTAssertTrue(OnDeviceVoiceEngine.isRecoverableNoSpeechError(NSError(domain: "kAFAssistantErrorDomain", code: 203)))
        XCTAssertFalse(OnDeviceVoiceEngine.isRecoverableNoSpeechError(NSError(domain: "kAFAssistantErrorDomain", code: 401)))
        // Normal silence timeout (> 0.5s since prior rearm) swaps in 20 ms instead of 150 ms stutter!
        XCTAssertEqual(OnDeviceVoiceEngine.rearmDebounceNanoseconds(elapsedSinceLastRearm: 2.0), 20_000_000)
        // Rapid consecutive failures gently back off to 120 ms.
        XCTAssertEqual(OnDeviceVoiceEngine.rearmDebounceNanoseconds(elapsedSinceLastRearm: 0.1), 120_000_000)
    }
}

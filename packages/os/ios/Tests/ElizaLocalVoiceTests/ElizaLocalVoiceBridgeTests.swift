@testable import ElizaLocalVoice
@testable import ElizaOSBridges
import Foundation
import XCTest

private final class TestSimpleProgressRecorder: @unchecked Sendable {
    private let lock = NSLock()
    private var updates: [(Double, String)] = []

    func record(_ progress: Double, _ statusText: String) {
        lock.lock()
        updates.append((progress, statusText))
        lock.unlock()
    }

    func snapshot() -> [(Double, String)] {
        lock.lock()
        defer { lock.unlock() }
        return updates
    }
}

private actor TestProgressRecorder {
    private var events: [ElizaLocalVoiceDownloadProgress] = []

    func record(_ event: ElizaLocalVoiceDownloadProgress) {
        events.append(event)
    }

    func snapshot() -> [ElizaLocalVoiceDownloadProgress] {
        events
    }
}

@MainActor
private final class TestWavCaptureBox {
    var backend: String?
    var wavData: Data?
}

final class ElizaLocalVoiceBridgeTests: XCTestCase {
    private static let sharedCacheDir = URL(fileURLWithPath: "/tmp/eliza-voice-test-cache", isDirectory: true)

    private var defaultsSuiteName: String!
    private var originalPreferredProvider: String = VoiceProviderKind.auto.rawValue

    override func setUp() async throws {
        try await super.setUp()
        defaultsSuiteName = "ai.elizaos.tests.localvoicebridge.\(UUID().uuidString)"
        originalPreferredProvider = await MainActor.run {
            OnDeviceVoiceEngine.clearLocalNeuralProviders()
            OnDeviceVoiceEngine.shared.stopPlayback(requestId: nil)
            return OnDeviceVoiceEngine.shared.getVoiceConfig().preferredProvider
        }
    }

    override func tearDown() async throws {
        let restoredProvider = originalPreferredProvider
        await MainActor.run {
            OnDeviceVoiceEngine.shared.stopPlayback(requestId: nil)
            OnDeviceVoiceEngine.shared.onEvent = nil
            OnDeviceVoiceEngine.shared.onWavSynthesizedForTesting = nil
            OnDeviceVoiceEngine.clearLocalNeuralProviders()
            _ = try? OnDeviceVoiceEngine.shared.saveVoiceConfig(preferredProvider: restoredProvider)
        }
        if let suite = defaultsSuiteName {
            UserDefaults.standard.removePersistentDomain(forName: suite)
        }
        defaultsSuiteName = nil
        try await super.tearDown()
    }

    // MARK: - Helper WAV Verification

    private func assertValid24kHzNonZeroWav(_ wavData: Data, file: StaticString = #filePath, line: UInt = #line) -> [Float] {
        XCTAssertGreaterThan(wavData.count, 44 + 4_800, "WAV payload should contain >100 ms of 24 kHz PCM", file: file, line: line)
        XCTAssertTrue(OnDeviceVoiceEngine.isValidWavData(wavData), "WAV must satisfy OnDeviceVoiceEngine.isValidWavData", file: file, line: line)
        XCTAssertEqual(String(decoding: wavData[0..<4], as: UTF8.self), "RIFF", file: file, line: line)
        XCTAssertEqual(String(decoding: wavData[8..<12], as: UTF8.self), "WAVE", file: file, line: line)
        XCTAssertEqual(String(decoding: wavData[12..<16], as: UTF8.self), "fmt ", file: file, line: line)
        XCTAssertEqual(String(decoding: wavData[36..<40], as: UTF8.self), "data", file: file, line: line)

        let audioFormat = wavData.subdata(in: 20..<22).withUnsafeBytes { $0.load(as: UInt16.self).littleEndian }
        let channels = wavData.subdata(in: 22..<24).withUnsafeBytes { $0.load(as: UInt16.self).littleEndian }
        let sampleRate = wavData.subdata(in: 24..<28).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
        let bitsPerSample = wavData.subdata(in: 34..<36).withUnsafeBytes { $0.load(as: UInt16.self).littleEndian }
        let dataByteCount = wavData.subdata(in: 40..<44).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }

        XCTAssertEqual(audioFormat, 1, "Expected PCM format (1)", file: file, line: line)
        XCTAssertEqual(channels, 1, "Expected mono audio", file: file, line: line)
        XCTAssertEqual(sampleRate, 24_000, "Expected 24 kHz wideband neural TTS output", file: file, line: line)
        XCTAssertEqual(bitsPerSample, 16, "Expected 16-bit signed PCM WAV", file: file, line: line)
        XCTAssertEqual(Int(dataByteCount), wavData.count - 44, "WAV data chunk length mismatch", file: file, line: line)

        let sampleCount = Int(dataByteCount) / 2
        var samples = [Float](repeating: 0, count: sampleCount)
        var sumSquares: Double = 0
        var peak: Float = 0
        wavData.subdata(in: 44..<wavData.count).withUnsafeBytes { raw in
            let int16Buf = raw.bindMemory(to: Int16.self)
            for i in 0..<sampleCount {
                let s = Float(Int16(littleEndian: int16Buf[i])) / 32_768.0
                samples[i] = s
                sumSquares += Double(s) * Double(s)
                peak = max(peak, abs(s))
            }
        }
        let rms = Float(sqrt(sumSquares / Double(max(1, sampleCount))))
        XCTAssertGreaterThan(rms, 0.03, "Expected non-zero speech energy (rms=\(rms))", file: file, line: line)
        XCTAssertLessThan(rms, 0.5, "Expected bounded non-clipped speech energy (rms=\(rms))", file: file, line: line)
        XCTAssertGreaterThan(peak, 0.2, "Expected clear speech amplitude peak (peak=\(peak))", file: file, line: line)
        return samples
    }

    // MARK: - 1. End-to-End Kokoro TTS + Silero VAD Registration & OnDeviceVoiceEngine Routing

    func testManagerRegistersLiveKokoroAndSileroVadAndRoutesThroughOnDeviceVoiceEngine() async throws {
        #if !ELIZA_VOICE_LINKED
        throw XCTSkip("ElizaVoice.xcframework is not linked")
        #endif

        let manager = ElizaLocalVoiceManager(
            baseDirectory: Self.sharedCacheDir,
            defaultsSuiteName: defaultsSuiteName
        )

        // 1. Download/verify full voice pack (Kokoro-82M + Misaki EN-US + af_heart + Silero VAD v5)
        // using the primary (@Sendable (Double, String) -> Void)? callback API for AlphaWebViewController.
        let simpleProgress = TestSimpleProgressRecorder()
        let snapshot = try await manager.downloadVoicePack(voiceId: "af_heart") { progress, statusText in
            simpleProgress.record(progress, statusText)
        }

        XCTAssertTrue(snapshot.available)
        XCTAssertTrue(snapshot.installed)
        XCTAssertFalse(snapshot.downloading)
        XCTAssertEqual(snapshot.progress, 1.0, accuracy: 0.001)
        XCTAssertEqual(snapshot.activeEngine, "kokoro")
        XCTAssertEqual(snapshot.activeVoiceId, "af_heart")
        XCTAssertTrue(snapshot.sileroVadInstalled)
        XCTAssertGreaterThan(snapshot.totalInstalledBytes, 170_000_000)
        XCTAssertEqual(snapshot.bundleSizeBytes, ElizaLocalVoiceManager.defaultBundleSizeBytes)
        XCTAssertGreaterThanOrEqual(snapshot.voices.count, 7)
        XCTAssertTrue(snapshot.voices.first(where: { $0.id == "af_heart" })?.downloaded == true)

        let simpleUpdates = simpleProgress.snapshot()
        XCTAssertFalse(simpleUpdates.isEmpty)
        XCTAssertEqual(simpleUpdates.last?.0 ?? 0, 1.0, accuracy: 0.001)
        XCTAssertEqual(simpleUpdates.last?.1, "Ready (Kokoro-82M)")

        // Also verify the structured PackProgressHandler overload resolves cleanly without ambiguity.
        let progressRecorder = TestProgressRecorder()
        _ = try await manager.downloadVoicePack(voiceId: "af_heart") { event in
            await progressRecorder.record(event)
        }
        let capturedProgress = await progressRecorder.snapshot()
        XCTAssertFalse(capturedProgress.isEmpty)
        XCTAssertEqual(capturedProgress.last?.progress ?? 0, 1.0, accuracy: 0.001)
        XCTAssertEqual(capturedProgress.last?.state, .completed)

        // Verify JSON contract keys & JSONSerialization validity for AlphaWebViewController.swift.
        let json = await manager.statusJSON()
        XCTAssertTrue(JSONSerialization.isValidJSONObject(json), "statusJSON() must be JSONSerialization-valid")
        XCTAssertEqual(json["available"] as? Bool, true)
        XCTAssertEqual(json["installed"] as? Bool, true)
        XCTAssertEqual(json["downloading"] as? Bool, false)
        XCTAssertEqual(json["progress"] as? Double ?? -1, 1.0, accuracy: 0.001)
        XCTAssertEqual(json["activeEngine"] as? String, "kokoro")
        XCTAssertEqual(json["activeVoiceId"] as? String, "af_heart")
        XCTAssertEqual(json["sileroVadInstalled"] as? Bool, true)
        XCTAssertNotNil(json["statusText"] as? String)
        XCTAssertGreaterThan(json["totalInstalledBytes"] as? Int64 ?? 0, 170_000_000)
        XCTAssertEqual(json["bundleSizeBytes"] as? Int64, ElizaLocalVoiceManager.defaultBundleSizeBytes)
        let jsonVoices = try XCTUnwrap(json["voices"] as? [[String: Any]])
        let heartVoice = try XCTUnwrap(jsonVoices.first { ($0["id"] as? String) == "af_heart" })
        XCTAssertNotNil(heartVoice["label"] as? String)
        XCTAssertEqual(heartVoice["downloaded"] as? Bool, true)
        XCTAssertEqual(heartVoice["sizeBytes"] as? Int64, 522_240)

        // 2. Verify BOTH adapters are live and registered with OnDeviceVoiceEngine.shared.
        let registeredTts = try XCTUnwrap(OnDeviceVoiceEngine.registeredLocalNeuralTTS())
        XCTAssertEqual(registeredTts.engineIdentifier, "kokoro-82m")
        XCTAssertTrue(registeredTts.isReady)
        XCTAssertEqual(registeredTts.status().sampleRateHz, 24_000)
        XCTAssertEqual(registeredTts.status().activeVoiceId, "af_heart")

        let registeredVad = try XCTUnwrap(OnDeviceVoiceEngine.registeredLocalNeuralVAD())
        XCTAssertEqual(registeredVad.engineIdentifier, "silero-vad-v5")
        XCTAssertTrue(registeredVad.isReady)

        // 3. Verify OnDeviceVoiceEngine.shared routes BOTH "auto" AND "local_neural" through Kokoro-82M!
        var synthesizedSpeechPcm24k: [Float] = []
        for preferredMode in ["auto", "local_neural"] {
            let endedExp = expectation(description: "OnDeviceVoiceEngine.shared finishes Kokoro playback in \(preferredMode) mode")
            let captureBox = await MainActor.run { TestWavCaptureBox() }

            await MainActor.run {
                let engine = OnDeviceVoiceEngine.shared
                _ = try? engine.saveVoiceConfig(preferredProvider: preferredMode)
                let cfg = engine.getVoiceConfig()
                XCTAssertEqual(cfg.provider, "local_neural", "Mode \(preferredMode) must resolve to local_neural")
                XCTAssertTrue(cfg.localNeuralAvailable)
                XCTAssertTrue(cfg.localNeuralDownloaded)
                XCTAssertEqual(cfg.localNeuralEngine, "kokoro-82m")
                XCTAssertEqual(cfg.vadEngine, "silero-vad-v5")

                engine.onWavSynthesizedForTesting = { backend, wavData in
                    captureBox.backend = backend
                    captureBox.wavData = wavData
                }
                engine.onEvent = { name, _ in
                    if name == "playbackEnded" {
                        endedExp.fulfill()
                    }
                }
                let pid = engine.synthesizeLocal(
                    requestId: "req-e2e-\(preferredMode)",
                    text: "Hi, I'm Alpha. Everything is ready.",
                    replace: true
                )
                engine.play(playbackId: pid, replace: true)
            }

            await fulfillment(of: [endedExp], timeout: 30.0)

            let (lastBackend, capturedBackend, capturedWav) = await MainActor.run {
                (OnDeviceVoiceEngine.shared.lastPlaybackBackend, captureBox.backend, captureBox.wavData)
            }
            XCTAssertEqual(capturedBackend, "local_neural", "Expected local_neural synthesis in \(preferredMode) mode")
            XCTAssertEqual(lastBackend, "local_neural", "Expected OnDeviceVoiceEngine to play via local_neural in \(preferredMode) mode")

            let wav = try XCTUnwrap(capturedWav, "Expected live 24 kHz WAV bytes from Kokoro in \(preferredMode) mode")
            synthesizedSpeechPcm24k = assertValid24kHzNonZeroWav(wav)
        }

        // 4. Verify live registered Silero VAD v5 adapter scores the synthesized Kokoro speech > 0.70 and silence < 0.15!
        let speech16k = LocalNeuralAudioCodec.resampleMono(
            samples: synthesizedSpeechPcm24k,
            from: 24_000,
            to: 16_000
        )
        registeredVad.resetState()
        let speechProb = registeredVad.speechProbability(pcm16k: speech16k)
        XCTAssertGreaterThan(speechProb, 0.70, "Registered Silero VAD v5 must detect Kokoro speech (got \(speechProb))")

        registeredVad.resetState()
        let silenceProb = registeredVad.speechProbability(pcm16k: [Float](repeating: 0, count: 512))
        XCTAssertLessThan(silenceProb, 0.15, "Registered Silero VAD v5 must reject silence (got \(silenceProb))")

        // 5. Verify selectVoice hot-swaps voice, persists in UserDefaults, and previewVoice plays live wideband audio!
        let selectedSnap = try await manager.selectVoice(voiceId: "af_bella")
        XCTAssertEqual(selectedSnap.activeVoiceId, "af_bella")
        XCTAssertEqual(selectedSnap.activeEngine, "kokoro")
        let persistedDefaults = UserDefaults(suiteName: defaultsSuiteName)
        XCTAssertEqual(
            persistedDefaults?.string(forKey: ElizaLocalVoiceManager.selectedVoiceDefaultsKey),
            "af_bella"
        )
        let afterSelectCfg = await MainActor.run { OnDeviceVoiceEngine.shared.getVoiceConfig() }
        XCTAssertEqual(afterSelectCfg.provider, "local_neural")
        XCTAssertEqual(afterSelectCfg.voiceId, "af_bella")

        let previewExp = expectation(description: "previewVoice plays live wideband sample through OnDeviceVoiceEngine.shared")
        let previewCapture = await MainActor.run { TestWavCaptureBox() }
        await MainActor.run {
            OnDeviceVoiceEngine.shared.onWavSynthesizedForTesting = { backend, wav in
                previewCapture.backend = backend
                previewCapture.wavData = wav
            }
            OnDeviceVoiceEngine.shared.onEvent = { name, _ in
                if name == "playbackEnded" {
                    previewExp.fulfill()
                }
            }
        }
        let previewPlaybackId = try await manager.previewVoice(voiceId: "af_bella", text: "Preview ready.")
        XCTAssertFalse(previewPlaybackId.isEmpty)
        await fulfillment(of: [previewExp], timeout: 30.0)
        let previewWav = await MainActor.run { previewCapture.wavData }
        _ = assertValid24kHzNonZeroWav(try XCTUnwrap(previewWav))

        // 6. Verify fresh manager instance bootstraps cleanly from disk and respects persisted voice selection.
        await manager.unloadEngines()
        XCTAssertNil(OnDeviceVoiceEngine.registeredLocalNeuralTTS())
        XCTAssertNil(OnDeviceVoiceEngine.registeredLocalNeuralVAD())

        let freshManager = ElizaLocalVoiceManager(
            baseDirectory: Self.sharedCacheDir,
            defaultsSuiteName: defaultsSuiteName
        )
        let beforeBootstrap = await freshManager.status()
        XCTAssertTrue(beforeBootstrap.installed)
        XCTAssertEqual(beforeBootstrap.activeEngine, "none")

        let afterBootstrap = await freshManager.bootstrapIfInstalled()
        XCTAssertTrue(afterBootstrap.installed)
        XCTAssertEqual(afterBootstrap.activeEngine, "kokoro")
        XCTAssertEqual(afterBootstrap.activeVoiceId, "af_bella")
        XCTAssertTrue(afterBootstrap.sileroVadInstalled)
        XCTAssertNotNil(OnDeviceVoiceEngine.registeredLocalNeuralTTS())
        XCTAssertNotNil(OnDeviceVoiceEngine.registeredLocalNeuralVAD())

        await freshManager.unloadEngines()
    }

    // MARK: - 2. Delete Voice Pack Unloads, Unregisters, and Removes Files Cleanly

    func testDeleteVoicePackUnloadsUnregistersAndDeletesIsolatedStore() async throws {
        #if !ELIZA_VOICE_LINKED
        throw XCTSkip("ElizaVoice.xcframework is not linked")
        #endif

        let fm = FileManager.default
        let isolatedDir = fm.temporaryDirectory
            .appendingPathComponent("eliza-local-voice-delete-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? fm.removeItem(at: isolatedDir) }

        // Ensure shared cache is populated, then copy (instant APFS CoW clone) to an isolated directory.
        let seedStore = LocalVoiceModelStore(baseDirectory: Self.sharedCacheDir)
        _ = try await seedStore.ensureSileroVad()
        _ = try await seedStore.ensureKokoroBundle(voiceId: "af_heart")
        try fm.copyItem(at: Self.sharedCacheDir, to: isolatedDir)

        let manager = ElizaLocalVoiceManager(
            baseDirectory: isolatedDir,
            defaultsSuiteName: defaultsSuiteName
        )

        let booted = await manager.bootstrapIfInstalled()
        XCTAssertTrue(booted.installed)
        XCTAssertEqual(booted.activeEngine, "kokoro")
        XCTAssertTrue(booted.sileroVadInstalled)
        XCTAssertNotNil(OnDeviceVoiceEngine.registeredLocalNeuralTTS())
        XCTAssertNotNil(OnDeviceVoiceEngine.registeredLocalNeuralVAD())

        await MainActor.run {
            _ = try? OnDeviceVoiceEngine.shared.saveVoiceConfig(preferredProvider: "local_neural")
        }

        let deleted = try await manager.deleteVoicePack()
        XCTAssertTrue(deleted.available)
        XCTAssertFalse(deleted.installed)
        XCTAssertFalse(deleted.downloading)
        XCTAssertEqual(deleted.progress, 0.0, accuracy: 0.001)
        XCTAssertEqual(deleted.activeEngine, "none")
        XCTAssertFalse(deleted.sileroVadInstalled)
        XCTAssertEqual(deleted.totalInstalledBytes, 0)
        XCTAssertTrue(deleted.voices.allSatisfy { !$0.downloaded })
        XCTAssertFalse(fm.fileExists(atPath: isolatedDir.path))
        XCTAssertNil(OnDeviceVoiceEngine.registeredLocalNeuralTTS())
        XCTAssertNil(OnDeviceVoiceEngine.registeredLocalNeuralVAD())

        let postDeleteConfig = await MainActor.run { OnDeviceVoiceEngine.shared.getVoiceConfig() }
        XCTAssertEqual(postDeleteConfig.preferredProvider, "auto")
        XCTAssertFalse(postDeleteConfig.localNeuralAvailable)
        XCTAssertEqual(postDeleteConfig.vadEngine, "rms")
    }

    // MARK: - 3. Empty Store Status, Bootstrap No-Op, and Validation / Overload Resolution

    func testEmptyStoreStatusJsonAndValidationPaths() async throws {
        let fm = FileManager.default
        let emptyDir = fm.temporaryDirectory
            .appendingPathComponent("eliza-local-voice-empty-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? fm.removeItem(at: emptyDir) }

        let manager = ElizaLocalVoiceManager(
            baseDirectory: emptyDir,
            defaultsSuiteName: defaultsSuiteName
        )

        let booted = await manager.bootstrapIfInstalled()
        XCTAssertFalse(booted.installed)
        XCTAssertFalse(booted.downloading)
        XCTAssertEqual(booted.progress, 0.0, accuracy: 0.001)
        XCTAssertEqual(booted.activeEngine, "none")
        XCTAssertEqual(booted.activeVoiceId, LocalVoiceCatalog.defaultVoiceId)
        XCTAssertFalse(booted.sileroVadInstalled)
        XCTAssertEqual(booted.totalInstalledBytes, 0)
        XCTAssertEqual(booted.bundleSizeBytes, ElizaLocalVoiceManager.defaultBundleSizeBytes)
        XCTAssertNil(OnDeviceVoiceEngine.registeredLocalNeuralTTS())
        XCTAssertNil(OnDeviceVoiceEngine.registeredLocalNeuralVAD())

        let json = await manager.statusJSON()
        XCTAssertTrue(JSONSerialization.isValidJSONObject(json))
        XCTAssertEqual(json["installed"] as? Bool, false)
        XCTAssertEqual(json["activeEngine"] as? String, "none")
        XCTAssertEqual(json["sileroVadInstalled"] as? Bool, false)
        XCTAssertEqual(json["totalInstalledBytes"] as? Int64, 0)

        // Verify default-argument downloadVoicePack(voiceId:) resolves unambiguously without onProgress.
        do {
            _ = try await manager.downloadVoicePack(voiceId: "nonexistent_voice_id")
            XCTFail("Expected unknownVoicePreset error")
        } catch let error as LocalVoiceModelStoreError {
            XCTAssertEqual(error, .unknownVoicePreset("nonexistent_voice_id"))
        } catch let error as LocalNeuralTtsError where error == .nativeLibraryNotLinked {
            // Acceptable only when native xcframework is unlinked.
            XCTAssertFalse(LocalNeuralTtsEngine.isNativeBackendLinked)
        }

        do {
            _ = try await manager.selectVoice(voiceId: "nonexistent_voice_id")
            XCTFail("Expected unknownVoicePreset error")
        } catch let error as LocalVoiceModelStoreError {
            XCTAssertEqual(error, .unknownVoicePreset("nonexistent_voice_id"))
        }

        do {
            _ = try await manager.previewVoice(voiceId: "af_heart", text: "   ")
            XCTFail("Expected emptyInput error")
        } catch let error as LocalNeuralTtsError {
            XCTAssertTrue(error == .emptyInput || error == .nativeLibraryNotLinked)
        }
    }


    func testVadFramesForScoringPadsAndKeepsTailFrame() {
        let samples = (0..<10).map { Float($0) }
        let frames = SileroVadProviderAdapter.framesForScoring(samples, window: 4)
        XCTAssertEqual(frames.count, 3)
        XCTAssertEqual(frames[0], [0, 1, 2, 3])
        XCTAssertEqual(frames[1], [4, 5, 6, 7])
        XCTAssertEqual(frames[2], [8, 9, 0, 0])
        XCTAssertEqual(SileroVadProviderAdapter.framesForScoring([], window: 4).count, 0)
    }
}

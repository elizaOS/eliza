import CryptoKit
import ElizaLocalInference
import ElizaLocalVoice
import Foundation
import XCTest

final class ElizaLocalVoiceTests: XCTestCase {
    private static let testPhrase = "Hello! I'm Alpha. Your 3 minute tea timer is set."
    private static let sharedCacheDir = URL(fileURLWithPath: "/tmp/eliza-voice-test-cache", isDirectory: true)
    private static let sampleWavTarget: URL? = ProcessInfo.processInfo.environment["ELIZA_VOICE_TEST_WAV_OUT"]
        .flatMap { $0.isEmpty ? nil : URL(fileURLWithPath: $0) }

    // MARK: - Unit & Linker Coexistence Tests

    func testCatalogPinsAndZeroGplLicenses() {
        let hexSet = CharacterSet(charactersIn: "0123456789abcdef")

        for asset in LocalVoiceCatalog.allAssets {
            XCTAssertEqual(asset.sha256.count, 64, "SHA-256 must be 64 lowercase hex chars for \(asset.id)")
            XCTAssertTrue(
                asset.sha256.unicodeScalars.allSatisfy { hexSet.contains($0) },
                "SHA-256 must be lowercase hex for \(asset.id)"
            )
            XCTAssertGreaterThan(asset.sizeBytes, 0, "Expected positive sizeBytes for \(asset.id)")
            XCTAssertTrue(
                asset.license == "Apache-2.0" || asset.license == "MIT",
                "Unexpected non-permissive license '\(asset.license)' on \(asset.id)"
            )
            if let url = asset.url {
                XCTAssertFalse(
                    url.absoluteString.contains("/resolve/main/"),
                    "URL for \(asset.id) must be commit-pinned, not /resolve/main/"
                )
                XCTAssertTrue(
                    url.absoluteString.contains(asset.revision),
                    "URL for \(asset.id) must contain pinned revision \(asset.revision)"
                )
            }
        }

        XCTAssertEqual(LocalVoiceCatalog.compiledMisakiLexiconSHA256.count, 64)
        XCTAssertEqual(LocalVoiceCatalog.compiledMisakiLexiconSizeBytes, 12_947_790)
        XCTAssertNotNil(LocalVoiceCatalog.kokoroVoice(id: "af_heart"))
        XCTAssertNotNil(LocalVoiceCatalog.kokoroVoice(id: "af_bella"))
        XCTAssertNotNil(LocalVoiceCatalog.kokoroVoice(id: "am_puck"))
    }

    func testNativeVoiceAndLlamaLinkCleanlyTogetherWithZeroEspeak() {
        #if ELIZA_VOICE_LINKED
        XCTAssertTrue(LocalNeuralTtsEngine.isNativeBackendLinked)
        XCTAssertTrue(SileroVadEngine.isNativeBackendLinked)
        XCTAssertFalse(LocalNeuralTtsEngine.isEspeakLinked, "GPL eSpeak-NG must NEVER be linked")
        XCTAssertEqual(SileroVadEngine.activeBackend, "native-cpu")
        // Verify ElizaLocalInference (ElizaLlama.xcframework) coexists cleanly in the same linked binary.
        XCTAssertTrue(LlamaMetalEngine.isNativeEngineLinked)
        let llamaCaps = LlamaMetalEngine.backendCapabilities()
        XCTAssertTrue(llamaCaps.nativeEngineLinked)
        XCTAssertTrue(llamaCaps.supportsGPUOffload)
        #else
        XCTFail("Expected ELIZA_VOICE_LINKED when Artifacts/ElizaVoice.xcframework and ElizaLlama.xcframework are built")
        #endif
    }

    func testMisakiLexiconCompilerDeterministicBinaryLayout() throws {
        let goldJson = Data("""
        {
          "alpha": "ˈælfə",
          "hello": "həlˈO",
          "read": { "DEFAULT": "ɹˈid", "VBD": "ɹˈɛd", "None": null }
        }
        """.utf8)
        let silverJson = Data("""
        {
          "timer": "tˈIməɹ",
          "Tea": "tˈi"
        }
        """.utf8)

        let compiledA = try MisakiLexiconCompiler.compile(
            goldData: goldJson,
            silverData: silverJson,
            expectedOutputSHA256: nil
        )
        let compiledB = try MisakiLexiconCompiler.compile(
            goldData: goldJson,
            silverData: silverJson,
            expectedOutputSHA256: nil
        )
        XCTAssertEqual(compiledA, compiledB, "Compiled MISAKILX binary must be deterministic")
        XCTAssertGreaterThan(compiledA.count, 128)
        XCTAssertEqual(String(decoding: compiledA.prefix(8), as: UTF8.self), "MISAKILX")

        let version = compiledA.subdata(in: 8..<12).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
        let flags = compiledA.subdata(in: 12..<16).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
        let goldCount = compiledA.subdata(in: 16..<20).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
        let silverCount = compiledA.subdata(in: 20..<24).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
        let totalSize = compiledA.subdata(in: 112..<116).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }

        XCTAssertEqual(version, 1)
        XCTAssertEqual(flags, 0)
        // grow_dictionary duplicates lowercase<->Capitalized for 2+ char keys:
        // alpha/Alpha, hello/Hello, read/Read => 6 gold; timer/Timer, Tea/tea => 4 silver.
        XCTAssertEqual(goldCount, 6)
        XCTAssertEqual(silverCount, 4)
        XCTAssertEqual(Int(totalSize), compiledA.count)

        XCTAssertThrowsError(
            try MisakiLexiconCompiler.compile(
                goldData: goldJson,
                silverData: silverJson,
                expectedOutputSHA256: String(repeating: "0", count: 64)
            )
        ) { error in
            guard case MisakiLexiconCompileError.checksumMismatch = error else {
                XCTFail("Expected checksumMismatch, got \(error)")
                return
            }
        }
    }

    func testWavEncoderAndAudioMetrics() {
        let samples: [Float] = [0.0, 0.5, -0.5, 1.5, -1.5, Float.nan]
        let result = LocalTtsSynthesisResult(
            samples: samples,
            sampleRate: 24_000,
            engine: .kokoro,
            voiceId: "af_heart",
            elapsedSeconds: 0.001
        )
        XCTAssertEqual(result.sampleRate, 24_000)
        XCTAssertEqual(result.peak, 1.5, accuracy: 1e-5)
        XCTAssertGreaterThan(result.rms, 0.5)

        let wav = result.encodeWAV()
        XCTAssertEqual(wav.count, 44 + samples.count * 2)
        XCTAssertEqual(String(decoding: wav[0..<4], as: UTF8.self), "RIFF")
        XCTAssertEqual(String(decoding: wav[8..<12], as: UTF8.self), "WAVE")
        XCTAssertEqual(String(decoding: wav[12..<16], as: UTF8.self), "fmt ")
        XCTAssertEqual(String(decoding: wav[36..<40], as: UTF8.self), "data")

        let wavSampleRate = wav.subdata(in: 24..<28).withUnsafeBytes { $0.load(as: UInt32.self).littleEndian }
        XCTAssertEqual(wavSampleRate, 24_000)
    }

    func testModelStoreSha256Verification() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("eliza-voice-unit-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let fileURL = tmpDir.appendingPathComponent("sample.bin")
        let payload = Data("eliza-local-voice-checksum-test".utf8)
        try payload.write(to: fileURL)
        let digest = SHA256.hash(data: payload).map { String(format: "%02x", $0) }.joined()

        XCTAssertNoThrow(
            try LocalVoiceModelStore.verifyFile(
                at: fileURL,
                assetId: "sample",
                expectedSHA256: digest,
                expectedSizeBytes: Int64(payload.count)
            )
        )

        XCTAssertThrowsError(
            try LocalVoiceModelStore.verifyFile(
                at: fileURL,
                assetId: "sample",
                expectedSHA256: String(repeating: "a", count: 64),
                expectedSizeBytes: Int64(payload.count)
            )
        ) { error in
            guard case LocalVoiceModelStoreError.checksumMismatch = error else {
                XCTFail("Expected checksumMismatch, got \(error)")
                return
            }
        }

        XCTAssertThrowsError(
            try LocalVoiceModelStore.verifyFile(
                at: fileURL,
                assetId: "sample",
                expectedSHA256: digest,
                expectedSizeBytes: Int64(payload.count + 1)
            )
        ) { error in
            guard case LocalVoiceModelStoreError.fileSizeMismatch = error else {
                XCTFail("Expected fileSizeMismatch, got \(error)")
                return
            }
        }
    }

    func testEngineValidationAndErrorPaths() async {
        let tts = LocalNeuralTtsEngine()
        do {
            _ = try await tts.synthesize("Hello")
            XCTFail("Expected notLoaded error")
        } catch let error as LocalNeuralTtsError {
            XCTAssertEqual(error, .notLoaded)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        do {
            _ = try await tts.synthesize("   ")
            XCTFail("Expected emptyInput error")
        } catch let error as LocalNeuralTtsError {
            XCTAssertEqual(error, .emptyInput)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        let vad = SileroVadEngine()
        do {
            _ = try await vad.speechProbability(pcm16kFrame: [Float](repeating: 0, count: 256))
            XCTFail("Expected invalidFrameLength error")
        } catch let error as SileroVadError {
            XCTAssertEqual(error, .invalidFrameLength(expected: 512, actual: 256))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        do {
            _ = try await vad.speechProbability(pcm16kFrame: [Float](repeating: 0, count: 512))
            XCTFail("Expected notLoaded error")
        } catch let error as SileroVadError {
            XCTAssertEqual(error, .notLoaded)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }

    // MARK: - Live Apple Silicon Neural Synthesis & Silero VAD v5 Proof

    func testLiveNeuralTtsAndSileroVadOnAppleSilicon() async throws {
        #if !ELIZA_VOICE_LINKED
        throw XCTSkip("ElizaVoice.xcframework is not linked")
        #endif

        let store = LocalVoiceModelStore(baseDirectory: Self.sharedCacheDir)

        // 1. Download & SHA-256 verify Silero VAD v5 (620 KB, MIT).
        let vadURL = try await store.ensureSileroVad()
        XCTAssertTrue(FileManager.default.fileExists(atPath: vadURL.path))

        // 2. Download & SHA-256 verify Kokoro-82M v1.0 + af_heart + compile exact pinned misaki-en-us.lex (0 GPL!).
        let bundle = try await store.ensureKokoroBundle(voiceId: "af_heart")
        XCTAssertTrue(FileManager.default.fileExists(atPath: bundle.modelURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: bundle.lexiconURL.path))
        try LocalVoiceModelStore.verifyFile(
            at: bundle.lexiconURL,
            assetId: "misaki-en-us.lex",
            expectedSHA256: LocalVoiceCatalog.compiledMisakiLexiconSHA256,
            expectedSizeBytes: LocalVoiceCatalog.compiledMisakiLexiconSizeBytes
        )

        // 3. Load Kokoro-82M via AUTO GGUF architecture detection.
        let tts = LocalNeuralTtsEngine()
        let loadStart = CFAbsoluteTimeGetCurrent()
        try await tts.load(
            modelURL: bundle.modelURL,
            voicePathOrName: bundle.voicePathOrName,
            lexiconURL: bundle.lexiconURL,
            engine: .auto,
            voiceId: bundle.voiceId
        )
        let loadElapsedMs = (CFAbsoluteTimeGetCurrent() - loadStart) * 1000.0
        let activeEngine = await tts.activeEngine
        let activeSampleRate = await tts.sampleRate
        XCTAssertEqual(activeEngine, .kokoro)
        XCTAssertEqual(activeSampleRate, 24_000)

        // 4. Verify real Apache-2.0 Misaki G2P phonemization (including number "3" -> "three").
        let phonemes = try await tts.phonemize(Self.testPhrase)
        XCTAssertFalse(phonemes.isEmpty)
        XCTAssertFalse(phonemes.contains("3"), "Misaki G2P must verbalize '3', got: \(phonemes)")

        // 5. Run live neural speech synthesis on Apple Silicon (Accelerate AMX BLAS).
        let result = try await tts.synthesize(Self.testPhrase, speed: 1.0)
        print(
            String(
                format: "[ElizaLocalVoice LIVE] engine=%@ voice=%@ loadMs=%.1f synthMs=%.1f duration=%.3fs RTF=%.3f rms=%.4f peak=%.4f samples=%d phonemes=%@",
                result.engine.rawValue,
                result.voiceId,
                loadElapsedMs,
                result.elapsedSeconds * 1000.0,
                result.audioDurationSeconds,
                result.realTimeFactor,
                result.rms,
                result.peak,
                result.samples.count,
                phonemes.replacingOccurrences(of: "\n", with: " | ")
            )
        )

        XCTAssertEqual(result.sampleRate, 24_000)
        XCTAssertGreaterThan(result.audioDurationSeconds, 1.5, "Synthesized speech should exceed 1.5s")
        XCTAssertGreaterThan(result.rms, 0.03, "Synthesized speech RMS must be > 0.03")
        XCTAssertLessThan(result.rms, 0.5, "Synthesized speech RMS must remain well-bounded (no vocoder blow-up)")
        XCTAssertGreaterThan(result.peak, 0.2, "Synthesized speech peak must be > 0.2")
        XCTAssertLessThanOrEqual(result.peak, 1.2, "Synthesized speech peak must remain normalized")
        #if targetEnvironment(simulator)
        XCTAssertLessThan(result.realTimeFactor, 5.0, "iOS Simulator software-CPU TTS RTF must stay bounded (< 5.0)")
        #else
        XCTAssertLessThan(result.realTimeFactor, 0.5, "Apple Silicon Accelerate TTS RTF must be < 0.5")
        #endif

        // 6. Verify provably real 24 kHz WAV sample encoding (optionally save when ELIZA_VOICE_TEST_WAV_OUT is set).
        let wavData = result.encodeWAV()
        XCTAssertEqual(wavData.count, 44 + result.samples.count * 2)
        if let sampleWavTarget = Self.sampleWavTarget {
            try FileManager.default.createDirectory(
                at: sampleWavTarget.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try wavData.write(to: sampleWavTarget, options: .atomic)
            XCTAssertTrue(FileManager.default.fileExists(atPath: sampleWavTarget.path))
            print("[ElizaLocalVoice LIVE] Saved 24 kHz WAV sample (\(wavData.count) B) -> \(sampleWavTarget.path)")
        }

        // 7. Run REAL Silero VAD v5 on synthesized speech PCM vs pure silence.
        let vad = SileroVadEngine()
        try await vad.load(modelURL: vadURL)

        let speechAnalysis = try await vad.analyze(
            pcm: result.samples,
            sampleRate: result.sampleRate,
            threshold: 0.5,
            resetBefore: true
        )
        let silencePCM = [Float](repeating: 0.0, count: 16_000)
        let silenceAnalysis = try await vad.analyze(
            pcm: silencePCM,
            sampleRate: 16_000,
            threshold: 0.5,
            resetBefore: true
        )

        print(
            String(
                format: "[ElizaLocalVoice VAD] backend=%@ speechMax=%.4f speechMean=%.4f activeFrames=%d/%d silenceMax=%.4f silenceMean=%.4f",
                SileroVadEngine.activeBackend,
                speechAnalysis.maxProbability,
                speechAnalysis.meanProbability,
                speechAnalysis.activeFrameCount,
                speechAnalysis.frameProbabilities.count,
                silenceAnalysis.maxProbability,
                silenceAnalysis.meanProbability
            )
        )

        XCTAssertGreaterThan(speechAnalysis.frameProbabilities.count, 40)
        XCTAssertGreaterThan(
            speechAnalysis.maxProbability,
            0.70,
            "Silero VAD v5 must score synthesized neural speech > 0.70"
        )
        XCTAssertGreaterThan(
            speechAnalysis.activeFrameCount,
            10,
            "Synthesized speech should trigger multiple active VAD frames"
        )
        XCTAssertLessThan(
            silenceAnalysis.maxProbability,
            0.15,
            "Silero VAD v5 must score pure silence < 0.15"
        )

        // 8. Verify hot-swapping voice preset without reloading 155 MiB model weights (including odd phoneme lengths).
        if let bellaAsset = LocalVoiceCatalog.kokoroVoice(id: "af_bella")?.asset {
            let bellaURL = try await store.ensureAsset(bellaAsset)
            try await tts.setVoice(voicePathOrName: bellaURL.path, voiceId: "af_bella")
            let warmResult = try await tts.synthesize("Timer ready.", speed: 1.0)
            XCTAssertEqual(warmResult.voiceId, "af_bella")
            XCTAssertEqual(warmResult.sampleRate, 24_000)
            XCTAssertGreaterThan(warmResult.rms, 0.03)
            XCTAssertLessThan(warmResult.rms, 0.5, "Odd-length style row must not blow up vocoder amplitude")
            XCTAssertGreaterThan(warmResult.peak, 0.2)
            XCTAssertLessThanOrEqual(warmResult.peak, 1.2)
            print(
                String(
                    format: "[ElizaLocalVoice HOTSWAP] voice=%@ synthMs=%.1f duration=%.3fs RTF=%.3f rms=%.4f peak=%.4f",
                    warmResult.voiceId,
                    warmResult.elapsedSeconds * 1000.0,
                    warmResult.audioDurationSeconds,
                    warmResult.realTimeFactor,
                    warmResult.rms,
                    warmResult.peak
                )
            )
        }

        await vad.unload()
        await tts.unload()
    }

    func testOptionalLiveParadee8mSynthesisIfStaged() async throws {
        #if !ELIZA_VOICE_LINKED
        throw XCTSkip("ElizaVoice.xcframework is not linked")
        #endif

        let paradeeURL = LocalVoiceCatalog.fileURL(
            for: LocalVoiceCatalog.paradee8mV12,
            baseDirectory: Self.sharedCacheDir
        )
        guard FileManager.default.fileExists(atPath: paradeeURL.path) else {
            throw XCTSkip("Optional Paradee-8M v1.2 GGUF not staged at \(paradeeURL.path)")
        }

        let store = LocalVoiceModelStore(baseDirectory: Self.sharedCacheDir)
        let lexURL = try await store.ensureMisakiLexicon()
        let vadURL = try await store.ensureSileroVad()

        let tts = LocalNeuralTtsEngine()
        try await tts.load(
            modelURL: paradeeURL,
            voicePathOrName: "af_heart",
            lexiconURL: lexURL,
            engine: .auto,
            voiceId: "paradee:af_heart"
        )
        let activeEngine = await tts.activeEngine
        XCTAssertEqual(activeEngine, .paradee)

        let result = try await tts.synthesize(Self.testPhrase, speed: 1.0)
        print(
            String(
                format: "[ElizaLocalVoice PARADEE-8M] voice=%@ synthMs=%.1f duration=%.3fs RTF=%.3f rms=%.4f peak=%.4f",
                result.voiceId,
                result.elapsedSeconds * 1000.0,
                result.audioDurationSeconds,
                result.realTimeFactor,
                result.rms,
                result.peak
            )
        )
        XCTAssertEqual(result.sampleRate, 24_000)
        XCTAssertGreaterThan(result.audioDurationSeconds, 1.5)
        XCTAssertGreaterThan(result.rms, 0.03)
        XCTAssertGreaterThan(result.peak, 0.2)
        #if targetEnvironment(simulator)
        XCTAssertLessThan(result.realTimeFactor, 5.0)
        #else
        XCTAssertLessThan(result.realTimeFactor, 0.5)
        #endif

        let vad = SileroVadEngine()
        try await vad.load(modelURL: vadURL)
        let speechAnalysis = try await vad.analyze(pcm: result.samples, sampleRate: result.sampleRate)
        XCTAssertGreaterThan(speechAnalysis.maxProbability, 0.70)
    }
}

import AVFoundation
import Foundation
import XCTest
@testable import ElizaOSBridges

final class NativeIosUpgradesTests: XCTestCase {
    private var tempDirectory: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        let base = FileManager.default.temporaryDirectory
            .appendingPathComponent("ElizaNativeIosUpgradesTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        tempDirectory = base
    }

    override func tearDownWithError() throws {
        if let tempDirectory {
            try? FileManager.default.removeItem(at: tempDirectory)
        }
        tempDirectory = nil
        try super.tearDownWithError()
    }

    // MARK: - NativeAgentStoreBridge Tests

    func testAgentStoreCRUDOverwriteAndRemove() {
        let dbURL = tempDirectory.appendingPathComponent("crud.sqlite3")
        let store = NativeAgentStoreBridge(databasePath: dbURL)

        XCTAssertNil(store.get(key: "missing"))
        XCTAssertTrue(store.set(key: "agent:name", value: "Alpha"))
        XCTAssertEqual(store.get(key: "agent:name"), "Alpha")

        // Atomic overwrite
        XCTAssertTrue(store.set(key: "agent:name", value: "Eliza"))
        XCTAssertEqual(store.get(key: "agent:name"), "Eliza")
        XCTAssertEqual(store.listKeys(prefix: "agent:"), ["agent:name"])

        // Empty string value is distinct from nil
        XCTAssertTrue(store.set(key: "agent:empty", value: ""))
        XCTAssertEqual(store.get(key: "agent:empty"), "")

        // Remove
        XCTAssertTrue(store.remove(key: "agent:name"))
        XCTAssertNil(store.get(key: "agent:name"))
        XCTAssertTrue(store.remove(key: "never-existed"))
        XCTAssertEqual(store.listKeys(), ["agent:empty"])

        // WAL journaling enabled
        XCTAssertEqual(store.currentJournalMode(), "wal")
    }

    func testAgentStorePrefixListingIsExactCaseSensitiveAndWildcardSafe() {
        let dbURL = tempDirectory.appendingPathComponent("prefix.sqlite3")
        let store = NativeAgentStoreBridge(databasePath: dbURL)

        XCTAssertTrue(store.set(key: "notes_1", value: "a"))
        XCTAssertTrue(store.set(key: "notes_2", value: "b"))
        XCTAssertTrue(store.set(key: "notesX3", value: "c"))
        XCTAssertTrue(store.set(key: "NOTES_4", value: "d"))
        XCTAssertTrue(store.set(key: "100%_real", value: "e"))
        XCTAssertTrue(store.set(key: "1000_fake", value: "f"))

        // Underscore and percent must be treated literally (not SQL LIKE wildcards) and case-sensitively.
        XCTAssertEqual(store.listKeys(prefix: "notes_"), ["notes_1", "notes_2"])
        XCTAssertEqual(store.listKeys(prefix: "100%_"), ["100%_real"])
        XCTAssertEqual(store.listKeys(prefix: "NOTES_"), ["NOTES_4"])
        XCTAssertEqual(store.listKeys(prefix: "nonexistent:"), [])
        XCTAssertEqual(
            store.listKeys(prefix: ""),
            ["100%_real", "1000_fake", "NOTES_4", "notesX3", "notes_1", "notes_2"]
        )
    }

    func testAgentStorePersistsAcrossReopenAndHandlesUTF8AndLargeJSON() throws {
        let dbURL = tempDirectory.appendingPathComponent("nested/dir/persist.sqlite3")

        let utf8Value = "Hello 🌍 café — 東京 — \"quotes\" & \nnewlines — 🚀✨"
        let largeItems = (0..<1500).map { idx in
            [
                "id": "mem-\(idx)",
                "role": idx % 2 == 0 ? "user" : "assistant",
                "text": "Structured memory payload entry #\(idx) with unicode 🧠 and café details.",
                "timestamp": "\(1_764_550_000_000 + idx)",
            ]
        }
        let jsonData = try JSONSerialization.data(withJSONObject: largeItems, options: [.sortedKeys])
        let largeJSON = try XCTUnwrap(String(data: jsonData, encoding: .utf8))
        XCTAssertGreaterThan(largeJSON.utf8.count, 150_000)

        do {
            let store1 = NativeAgentStoreBridge(databasePath: dbURL)
            XCTAssertTrue(store1.set(key: "utf8:greeting", value: utf8Value))
            XCTAssertTrue(store1.set(key: "state:memories", value: largeJSON))
            store1.close()
        }

        // Reopen brand-new instance pointing at the same SQLite file on disk.
        let store2 = NativeAgentStoreBridge(databasePath: dbURL)
        XCTAssertEqual(store2.get(key: "utf8:greeting"), utf8Value)
        XCTAssertEqual(store2.get(key: "state:memories"), largeJSON)
        XCTAssertEqual(store2.listKeys(), ["state:memories", "utf8:greeting"])
        store2.close()
    }

    func testAgentStoreThreadSafetyUnderConcurrentAccess() {
        let dbURL = tempDirectory.appendingPathComponent("concurrent.sqlite3")
        let store = NativeAgentStoreBridge(databasePath: dbURL)

        DispatchQueue.concurrentPerform(iterations: 40) { idx in
            let key = "thread:key:\(idx)"
            let value = "payload-\(idx)"
            XCTAssertTrue(store.set(key: key, value: value))
            XCTAssertEqual(store.get(key: key), value)
        }

        let keys = store.listKeys(prefix: "thread:key:")
        XCTAssertEqual(keys.count, 40)
    }

    // MARK: - OnDeviceVoiceEngine Neural Voice Ranking Tests

    func testVoiceRankingPrefersPremiumOverEnhancedOverDefault() {
        let candidates = [
            VoiceCandidate(identifier: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: .default),
            VoiceCandidate(identifier: "com.apple.voice.enhanced.en-US.Ava", name: "Ava (Enhanced)", language: "en-US", quality: .enhanced),
            VoiceCandidate(identifier: "com.apple.voice.premium.en-US.Zoe", name: "Zoe (Premium)", language: "en-US", quality: .premium),
        ]

        let ranked = OnDeviceVoiceEngine.rankVoiceCandidates(candidates, preferredLocaleIdentifier: "en_US")
        XCTAssertEqual(ranked.map(\.identifier), [
            "com.apple.voice.premium.en-US.Zoe",
            "com.apple.voice.enhanced.en-US.Ava",
            "com.apple.voice.compact.en-US.Samantha",
        ])
    }

    func testVoiceRankingPrefersNaturalVoicesAndExactLocaleAndAvoidsNovelty() {
        let candidates = [
            VoiceCandidate(identifier: "com.apple.speech.synthesis.voice.Zarvox", name: "Zarvox", language: "en-US", quality: .default),
            VoiceCandidate(identifier: "com.apple.speech.synthesis.voice.Albert", name: "Albert", language: "en-US", quality: .default),
            VoiceCandidate(identifier: "com.apple.voice.enhanced.en-GB.Daniel", name: "Daniel (Enhanced)", language: "en-GB", quality: .enhanced),
            VoiceCandidate(identifier: "com.apple.voice.enhanced.en-US.Fred", name: "Fred (Enhanced)", language: "en-US", quality: .enhanced),
            VoiceCandidate(identifier: "com.apple.voice.enhanced.en-US.Nicky", name: "Nicky (Enhanced)", language: "en-US", quality: .enhanced),
            VoiceCandidate(identifier: "com.apple.voice.enhanced.en-US.Zoe", name: "Zoe (Enhanced)", language: "en-US", quality: .enhanced),
        ]

        let bestUS = OnDeviceVoiceEngine.selectBestVoiceCandidate(from: candidates, preferredLocaleIdentifier: "en-US")
        XCTAssertEqual(bestUS?.identifier, "com.apple.voice.enhanced.en-US.Zoe")

        // When only default voices exist, natural Samantha beats novelty Zarvox/Albert.
        let defaultOnly = [
            VoiceCandidate(identifier: "com.apple.speech.synthesis.voice.Zarvox", name: "Zarvox", language: "en-US", quality: .default),
            VoiceCandidate(identifier: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: .default),
            VoiceCandidate(identifier: "com.apple.speech.synthesis.voice.Albert", name: "Albert", language: "en-US", quality: .default),
        ]
        let bestDefault = OnDeviceVoiceEngine.selectBestVoiceCandidate(from: defaultOnly, preferredLocaleIdentifier: "en_US")
        XCTAssertEqual(bestDefault?.identifier, "com.apple.voice.compact.en-US.Samantha")

        // Unknown user locale falls back cleanly to en-US best voice.
        let fallbackBest = OnDeviceVoiceEngine.selectBestVoiceCandidate(from: candidates, preferredLocaleIdentifier: "xx_ZZ")
        XCTAssertEqual(fallbackBest?.identifier, "com.apple.voice.enhanced.en-US.Zoe")
    }

    // MARK: - OnDeviceVoiceEngine RMS VAD, Adaptive Endpointing & Barge-In Tests

    func testComputeBufferRMSHandlesSilenceToneNaNAndPCMBuffer() throws {
        XCTAssertEqual(OnDeviceVoiceEngine.computeBufferRMS(samples: []), 0, accuracy: 0.0001)
        XCTAssertEqual(OnDeviceVoiceEngine.computeBufferRMS(samples: [0, 0, 0, 0]), 0, accuracy: 0.0001)
        XCTAssertEqual(OnDeviceVoiceEngine.computeBufferRMS(samples: [0.5, -0.5, 0.5, -0.5]), 0.5, accuracy: 0.0001)

        // NaN and Inf samples are ignored safely without poisoning RMS.
        XCTAssertEqual(
            OnDeviceVoiceEngine.computeBufferRMS(samples: [.nan, 0.25, .infinity, -0.25]),
            0.25,
            accuracy: 0.0001
        )

        // AVAudioPCMBuffer float channel RMS
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 16_000, channels: 1))
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 256))
        buffer.frameLength = 256
        let channel = try XCTUnwrap(buffer.floatChannelData?[0])
        for i in 0..<256 {
            channel[i] = (i % 2 == 0) ? 0.2 : -0.2
        }
        XCTAssertEqual(OnDeviceVoiceEngine.computeBufferRMS(buffer: buffer), 0.2, accuracy: 0.0001)
    }

    func testVoiceActivityMonitorAndAdaptiveEndpointing() {
        let monitor = VoiceActivityMonitor()

        // Quiet background frames
        let t0 = monitor.recordBuffer(rms: 0.005, at: 100.0)
        XCTAssertFalse(t0.isSpeechActive)
        XCTAssertFalse(t0.speechJustStarted)

        // Before transcript arrives, endpoint waits patiently (~2.2s).
        let beforeSpeechDelay = OnDeviceVoiceEngine.adaptiveEndpointDelay(
            hasNonEmptyTranscript: false,
            transcript: "",
            isSpeechCurrentlyActive: false,
            secondsSinceLastSpeechActivity: nil,
            transcriptStableSeconds: 0
        )
        XCTAssertEqual(beforeSpeechDelay, OnDeviceVoiceEngine.initialWaitBeforeSpeechDelay, accuracy: 0.001)

        // Speech starts when energy crosses adaptive threshold.
        let t1 = monitor.recordBuffer(rms: 0.06, at: 100.1)
        XCTAssertTrue(t1.isSpeechActive)
        XCTAssertTrue(t1.speechJustStarted)
        XCTAssertFalse(t1.speechJustEnded)

        // Active speech holds comfortably so we don't chop mid-sentence.
        let activeDelay = OnDeviceVoiceEngine.adaptiveEndpointDelay(
            hasNonEmptyTranscript: true,
            transcript: "Set a timer for five",
            isSpeechCurrentlyActive: true,
            secondsSinceLastSpeechActivity: 0.0,
            transcriptStableSeconds: 0.1
        )
        XCTAssertEqual(activeDelay, OnDeviceVoiceEngine.activeSpeechHoldDelay, accuracy: 0.001)

        // Speech ends -> transition fires once.
        let t2 = monitor.recordBuffer(rms: 0.004, at: 100.5)
        XCTAssertFalse(t2.isSpeechActive)
        XCTAssertTrue(t2.speechJustEnded)

        // Right after speech ends with a stabilized multi-word transcript -> crisp 0.85s delay.
        let snapImmediate = monitor.snapshot(at: 100.5)
        let immediatePostSpeechDelay = OnDeviceVoiceEngine.adaptiveEndpointDelay(
            hasNonEmptyTranscript: true,
            transcript: "Set a timer for five minutes",
            isSpeechCurrentlyActive: snapImmediate.isSpeechActive,
            secondsSinceLastSpeechActivity: 0.0,
            transcriptStableSeconds: 0.3
        )
        XCTAssertEqual(immediatePostSpeechDelay, 0.85, accuracy: 0.001)

        // After 0.30s of post-speech silence, remaining delay tightens smoothly (0.85 - 0.30 = 0.55s).
        let tightenedDelay = OnDeviceVoiceEngine.adaptiveEndpointDelay(
            hasNonEmptyTranscript: true,
            transcript: "Set a timer for five minutes",
            isSpeechCurrentlyActive: false,
            secondsSinceLastSpeechActivity: 0.30,
            transcriptStableSeconds: 0.35
        )
        XCTAssertEqual(tightenedDelay, 0.55, accuracy: 0.001)

        // Never drops below the safe 0.35s floor for final ASR token correction.
        let flooredDelay = OnDeviceVoiceEngine.adaptiveEndpointDelay(
            hasNonEmptyTranscript: true,
            transcript: "Set a timer for five minutes.",
            isSpeechCurrentlyActive: false,
            secondsSinceLastSpeechActivity: 1.5,
            transcriptStableSeconds: 1.0
        )
        XCTAssertEqual(flooredDelay, OnDeviceVoiceEngine.minimumCommitFloorDelay, accuracy: 0.001)
    }

    func testFullDuplexBargeInDecisionRequiresEnergyAndNonEchoTranscript() {
        let spoken = OnDeviceVoiceEngine.normalizeEchoWords("Here is your weather forecast for San Francisco today.")
        let spokenSet = Set(spoken.words)

        // Genuine user interruption over TTS with strong RMS energy -> triggers barge-in.
        XCTAssertTrue(
            OnDeviceVoiceEngine.shouldTriggerFullDuplexBargeIn(
                transcript: "wait stop",
                lastSpokenNormalized: spoken.normalized,
                lastSpokenWords: spokenSet,
                recentPeakRms: 0.08,
                consecutiveBargeInFrames: 3,
                bargeInThresholdRms: 0.038,
                secondsSinceBargeInEnergy: 0.1,
                alreadyTriggered: false
            )
        )

        // Low RMS energy (ambient hum) -> rejected.
        XCTAssertFalse(
            OnDeviceVoiceEngine.shouldTriggerFullDuplexBargeIn(
                transcript: "wait stop",
                lastSpokenNormalized: spoken.normalized,
                lastSpokenWords: spokenSet,
                recentPeakRms: 0.012,
                consecutiveBargeInFrames: 3,
                bargeInThresholdRms: 0.038,
                secondsSinceBargeInEnergy: 0.1,
                alreadyTriggered: false
            )
        )

        // Residual leaked echo words from Alpha's current speech -> rejected even with high RMS.
        XCTAssertFalse(
            OnDeviceVoiceEngine.shouldTriggerFullDuplexBargeIn(
                transcript: "weather forecast",
                lastSpokenNormalized: spoken.normalized,
                lastSpokenWords: spokenSet,
                recentPeakRms: 0.09,
                consecutiveBargeInFrames: 4,
                bargeInThresholdRms: 0.038,
                secondsSinceBargeInEnergy: 0.05,
                alreadyTriggered: false
            )
        )

        // Duplicate barge-in in same turn -> rejected.
        XCTAssertFalse(
            OnDeviceVoiceEngine.shouldTriggerFullDuplexBargeIn(
                transcript: "actually check my notes",
                lastSpokenNormalized: spoken.normalized,
                lastSpokenWords: spokenSet,
                recentPeakRms: 0.09,
                consecutiveBargeInFrames: 4,
                bargeInThresholdRms: 0.038,
                secondsSinceBargeInEnergy: 0.05,
                alreadyTriggered: true
            )
        )
    }

    @MainActor
    func testDefaultVoiceCapabilityReportsHonestIdleState() {
        let cap = OnDeviceVoiceEngine.shared.voiceCapability
        XCTAssertFalse(cap.echoCancelled)
        XCTAssertFalse(cap.fullDuplexBargeIn)
        XCTAssertFalse(cap.hardwareVoiceProcessing)
    }

    // MARK: - NativeNotificationScheduler & NativeCalendarBridge Validation Tests

    func testNotificationSchedulerRejectsPastInvalidAndEmptyPayloads() async {
        let nowMs: Double = 1_764_550_000_000

        // Past timestamp
        XCTAssertNil(
            NativeNotificationScheduler.validateScheduleRequest(
                id: "timer-1",
                title: "Timer Done",
                body: "Pasta is ready",
                fireAtMs: nowMs - 1_000,
                nowMs: nowMs
            )
        )

        // Exact current timestamp (must be strictly > now)
        XCTAssertNil(
            NativeNotificationScheduler.validateScheduleRequest(
                id: "timer-1",
                title: "Timer Done",
                body: "Now",
                fireAtMs: nowMs,
                nowMs: nowMs
            )
        )

        // Non-finite, zero, negative, and absurdly distant timestamps
        XCTAssertNil(
            NativeNotificationScheduler.validateScheduleRequest(
                id: "timer-nan",
                title: "Timer",
                body: "Body",
                fireAtMs: .nan,
                nowMs: nowMs
            )
        )
        XCTAssertNil(
            NativeNotificationScheduler.validateScheduleRequest(
                id: "timer-inf",
                title: "Timer",
                body: "Body",
                fireAtMs: .infinity,
                nowMs: nowMs
            )
        )
        XCTAssertNil(
            NativeNotificationScheduler.validateScheduleRequest(
                id: "timer-zero",
                title: "Timer",
                body: "Body",
                fireAtMs: 0,
                nowMs: nowMs
            )
        )
        XCTAssertNil(
            NativeNotificationScheduler.validateScheduleRequest(
                id: "timer-huge",
                title: "Timer",
                body: "Body",
                fireAtMs: nowMs + 1_000_000_000_000_000,
                nowMs: nowMs
            )
        )

        // Empty ID or empty title+body
        XCTAssertNil(
            NativeNotificationScheduler.validateScheduleRequest(
                id: "   ",
                title: "Timer",
                body: "Body",
                fireAtMs: nowMs + 60_000,
                nowMs: nowMs
            )
        )
        XCTAssertNil(
            NativeNotificationScheduler.validateScheduleRequest(
                id: "timer-empty",
                title: " ",
                body: "\n",
                fireAtMs: nowMs + 60_000,
                nowMs: nowMs
            )
        )

        // Valid future payload passes and trims fields cleanly.
        let valid = NativeNotificationScheduler.validateScheduleRequest(
            id: " alarm-morning ",
            title: " Wake Up ",
            body: " 7:00 AM Alarm ",
            fireAtMs: nowMs + 45_000,
            nowMs: nowMs
        )
        XCTAssertEqual(
            valid,
            ValidatedNotificationRequest(
                id: "alarm-morning",
                title: "Wake Up",
                body: "7:00 AM Alarm",
                delaySeconds: 45.0
            )
        )

        // Empty title with non-empty body defaults cleanly to "Alpha".
        let bodyOnly = NativeNotificationScheduler.validateScheduleRequest(
            id: "rem-1",
            title: "",
            body: "Call dentist",
            fireAtMs: nowMs + 10_000,
            nowMs: nowMs
        )
        XCTAssertEqual(bodyOnly?.title, "Alpha")
        XCTAssertEqual(bodyOnly?.body, "Call dentist")

        // Async scheduler rejects past timestamps and empty IDs cleanly without crashing.
        let pastResult = await NativeNotificationScheduler.shared.scheduleNotification(
            id: "past-timer",
            title: "Expired",
            body: "Already passed",
            fireAtMs: Date().timeIntervalSince1970 * 1000.0 - 5_000
        )
        XCTAssertFalse(pastResult)

        let emptyCancel = await NativeNotificationScheduler.shared.cancelNotification(id: "   ")
        XCTAssertFalse(emptyCancel)
    }

    func testCalendarBridgeValidationAndSerialization() async {
        let startMs: Double = 1_764_550_000_000
        let endMs: Double = startMs + 3_600_000

        XCTAssertNotNil(
            NativeCalendarBridge.validateEventTimeRange(
                startMs: startMs,
                endMs: endMs,
                requirePositiveDuration: true
            )
        )
        XCTAssertNil(
            NativeCalendarBridge.validateEventTimeRange(
                startMs: endMs,
                endMs: startMs,
                requirePositiveDuration: false
            )
        )
        XCTAssertNil(
            NativeCalendarBridge.validateEventTimeRange(
                startMs: startMs,
                endMs: startMs,
                requirePositiveDuration: true
            )
        )
        XCTAssertNil(
            NativeCalendarBridge.validateEventTimeRange(
                startMs: .nan,
                endMs: endMs,
                requirePositiveDuration: false
            )
        )

        let serialized = NativeCalendarBridge.serializeEvent(
            id: "evt-123",
            title: "Design Sync",
            startDate: Date(timeIntervalSince1970: startMs / 1000.0),
            endDate: Date(timeIntervalSince1970: endMs / 1000.0),
            location: "Room 4B",
            notes: "   ",
            isAllDay: false
        )
        XCTAssertEqual(serialized?["id"] as? String, "evt-123")
        XCTAssertEqual(serialized?["title"] as? String, "Design Sync")
        XCTAssertEqual(serialized?["startMs"] as? Int64, Int64(startMs))
        XCTAssertEqual(serialized?["endMs"] as? Int64, Int64(endMs))
        XCTAssertEqual(serialized?["allDay"] as? Bool, false)
        XCTAssertEqual(serialized?["location"] as? String, "Room 4B")
        XCTAssertNil(serialized?["notes"])

        // Invalid inputs fail cleanly without touching EventKit permissions or crashing.
        let missingTitle = await NativeCalendarBridge.shared.createEvent(
            title: "  ",
            startMs: startMs,
            endMs: endMs
        )
        XCTAssertFalse(missingTitle.ok)
        XCTAssertEqual(missingTitle.error, "missing-title")

        let invalidRange = await NativeCalendarBridge.shared.createEvent(
            title: "Backwards Meeting",
            startMs: endMs,
            endMs: startMs
        )
        XCTAssertFalse(invalidRange.ok)
        XCTAssertEqual(invalidRange.error, "invalid-time-range")

        let invalidList = await NativeCalendarBridge.shared.listEvents(
            startMs: endMs,
            endMs: startMs
        )
        XCTAssertFalse(invalidList.available)
        XCTAssertTrue(invalidList.events.isEmpty)
    }
}

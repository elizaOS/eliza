import Foundation
import XCTest
@testable import ElizaOSBridges

final class OnDeviceVoiceEngineTests: XCTestCase {
    func testShortFollowUpAfterOpeningNotesIsNeverDroppedAsSelfEcho() {
        let spoken = OnDeviceVoiceEngine.normalizeEchoWords("Opening Notes.")
        let spokenSet = Set(spoken.words)

        // Short 2-word user follow-up immediately after TTS must NOT be dropped.
        XCTAssertFalse(
            OnDeviceVoiceEngine.isLikelySelfEcho(
                transcript: "open notes",
                lastSpokenNormalized: spoken.normalized,
                lastSpokenWords: spokenSet,
                elapsedSeconds: 0.4
            )
        )
        XCTAssertFalse(
            OnDeviceVoiceEngine.isLikelySelfEcho(
                transcript: "notes please",
                lastSpokenNormalized: spoken.normalized,
                lastSpokenWords: spokenSet,
                elapsedSeconds: 0.6
            )
        )
    }

    func testLongExactOrHighOverlapEchoWithinWindowIsDropped() {
        let spoken = OnDeviceVoiceEngine.normalizeEchoWords("Here is your weather forecast for San Francisco today.")
        let spokenSet = Set(spoken.words)

        // Exact substring >= 12 chars within 1.8s window -> dropped
        XCTAssertTrue(
            OnDeviceVoiceEngine.isLikelySelfEcho(
                transcript: "weather forecast",
                lastSpokenNormalized: spoken.normalized,
                lastSpokenWords: spokenSet,
                elapsedSeconds: 0.9
            )
        )

        // >= 3 words with >= 65% word overlap within 1.8s window -> dropped
        XCTAssertTrue(
            OnDeviceVoiceEngine.isLikelySelfEcho(
                transcript: "your weather forecast today",
                lastSpokenNormalized: spoken.normalized,
                lastSpokenWords: spokenSet,
                elapsedSeconds: 1.5
            )
        )

        // Outside the narrowed 1.8s window -> NOT dropped
        XCTAssertFalse(
            OnDeviceVoiceEngine.isLikelySelfEcho(
                transcript: "your weather forecast for San Francisco today",
                lastSpokenNormalized: spoken.normalized,
                lastSpokenWords: spokenSet,
                elapsedSeconds: 1.85
            )
        )
    }

    @MainActor
    func testStopPlaybackScopedToRequestIdDoesNotDropOtherPreparedRequests() {
        let engine = OnDeviceVoiceEngine.shared
        var stoppedIds: [String] = []
        engine.onEvent = { event, payload in
            if event == "playbackStopped", let reqId = payload["requestId"] as? String {
                stoppedIds.append(reqId)
            }
        }
        defer {
            engine.stopPlayback(requestId: nil)
            engine.onEvent = nil
        }

        _ = engine.synthesizeLocal(requestId: "req-a", text: "First sentence.", replace: true)
        _ = engine.synthesizeLocal(requestId: "req-b", text: "Second sentence.", replace: false)

        engine.stopPlayback(requestId: "req-a")
        XCTAssertEqual(stoppedIds, ["req-a"])

        // Stopping nil clears the remaining req-b
        engine.stopPlayback(requestId: nil)
        XCTAssertEqual(stoppedIds, ["req-a", "req-b"])
    }

    func testOpenAiTtsModelIdKeepsNewerModelInsteadOfRetiringDefault() {
        XCTAssertTrue(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("gpt-4o-mini-tts"))
        XCTAssertTrue(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("tts-1"))
        XCTAssertTrue(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("tts-1-hd"))
        XCTAssertTrue(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("gpt-4o-mini-tts-2025-12-15"))
        XCTAssertTrue(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("gpt-5-tts"))
        XCTAssertTrue(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("gpt-5-tts-2026-01-01"))
        XCTAssertTrue(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("tts-2"))
        XCTAssertFalse(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("gpt-realtime-2.1-mini"))
        XCTAssertFalse(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("gpt-realtime-tts"))
        XCTAssertFalse(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("tts-"))
        XCTAssertFalse(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("gpt-ttsfoo"))
        XCTAssertFalse(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("gpt-4o"))
        XCTAssertFalse(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel(""))
        XCTAssertFalse(OnDeviceVoiceEngine.looksLikeOpenAiTtsModel("not-a-model"))

        XCTAssertEqual(OnDeviceVoiceEngine.resolveOpenAiModelId("gpt-5-tts"), "gpt-5-tts")
        XCTAssertEqual(OnDeviceVoiceEngine.resolveOpenAiModelId("  tts-2  "), "tts-2")
        XCTAssertEqual(OnDeviceVoiceEngine.resolveOpenAiModelId(""), OnDeviceVoiceEngine.defaultOpenAiTtsModelId)
        XCTAssertEqual(OnDeviceVoiceEngine.resolveOpenAiModelId("gpt-realtime-2.1-mini"), OnDeviceVoiceEngine.defaultOpenAiTtsModelId)
        XCTAssertEqual(OnDeviceVoiceEngine.resolveOpenAiModelId("gpt-realtime-tts"), OnDeviceVoiceEngine.defaultOpenAiTtsModelId)
        XCTAssertEqual(OnDeviceVoiceEngine.resolveOpenAiModelId("tts-"), OnDeviceVoiceEngine.defaultOpenAiTtsModelId)
        XCTAssertEqual(OnDeviceVoiceEngine.resolveOpenAiModelId("not-a-model"), OnDeviceVoiceEngine.defaultOpenAiTtsModelId)
    }
}

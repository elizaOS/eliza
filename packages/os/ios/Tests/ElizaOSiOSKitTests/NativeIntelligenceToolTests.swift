import Foundation
import XCTest
@testable import ElizaMemoryGraphCore

final class NativeIntelligenceToolTests: XCTestCase {
    private let sampleTools: [IntelligenceToolDefinition] = [
        IntelligenceToolDefinition(
            name: "VIEWS",
            description: "Switch active app screen",
            parameters: [
                "type": "object",
                "properties": ["viewId": ["type": "string"]],
                "required": ["viewId"],
            ]
        ),
        IntelligenceToolDefinition(
            name: "NOTES_CREATE",
            description: "Create a new note",
            parameters: [
                "type": "object",
                "properties": [
                    "title": ["type": "string"],
                    "body": ["type": "string"],
                ],
                "required": ["title", "body"],
            ]
        ),
        IntelligenceToolDefinition(
            name: "MEMORY_GRAPH_SEARCH",
            description: "Search private on-device screenshots and memories",
            parameters: [
                "type": "object",
                "properties": [
                    "query": ["type": "string"],
                    "limit": ["type": "integer"],
                ],
                "required": ["query"],
            ]
        ),
    ]

    override func tearDown() {
        SemanticVectorEngine.clearExternalEmbedder()
        SemanticVectorEngine.clearAsyncExternalEmbedder()
        super.tearDown()
    }

    // MARK: - 1. OnDeviceIntelligence Tool-Call Parsing

    func testToolCallParsingStandardToolCallsJSON() {
        let raw = """
        {
          "tool_calls": [
            {"name": "NOTES_CREATE", "arguments": {"title": "Groceries", "body": "Milk and eggs"}},
            {"name": "views", "arguments": {"viewId": "notes"}}
          ]
        }
        """
        let parsed = OnDeviceIntelligence.parseToolCallResponse(raw, allowedTools: sampleTools)
        XCTAssertFalse(parsed.needsRetry)
        XCTAssertEqual(parsed.finishReason, "tool_calls")
        XCTAssertEqual(parsed.text, "")
        XCTAssertEqual(parsed.toolCalls.count, 2)

        XCTAssertEqual(parsed.toolCalls[0].name, "NOTES_CREATE")
        let noteArgs = parsed.toolCalls[0].decodedArguments()
        XCTAssertEqual(noteArgs["title"] as? String, "Groceries")
        XCTAssertEqual(noteArgs["body"] as? String, "Milk and eggs")

        // Case-insensitive tool name canonicalization.
        XCTAssertEqual(parsed.toolCalls[1].name, "VIEWS")
        XCTAssertEqual(parsed.toolCalls[1].decodedArguments()["viewId"] as? String, "notes")

        // CamelCase `toolCalls` + stringified `argumentsJSON`.
        let camelRaw = #"{"toolCalls":[{"id":"custom_1","name":"MEMORY_GRAPH_SEARCH","argumentsJSON":"{\"query\":\"ramen\",\"limit\":5}"}]}"#
        let camelParsed = OnDeviceIntelligence.parseToolCallResponse(camelRaw, allowedTools: sampleTools)
        XCTAssertFalse(camelParsed.needsRetry)
        XCTAssertEqual(camelParsed.toolCalls.count, 1)
        XCTAssertEqual(camelParsed.toolCalls[0].id, "custom_1")
        XCTAssertEqual(camelParsed.toolCalls[0].name, "MEMORY_GRAPH_SEARCH")
        XCTAssertEqual(camelParsed.toolCalls[0].decodedArguments()["query"] as? String, "ramen")
        XCTAssertEqual(camelParsed.toolCalls[0].decodedArguments()["limit"] as? Int, 5)
    }

    func testToolCallParsingFencedJSONAndXMLBlocks() {
        let fenced = """
        ```json
        {
          "tool_calls": [
            {"name": "MEMORY_GRAPH_SEARCH", "arguments": {"query": "zara receipt"}}
          ]
        }
        ```
        """
        let parsedFenced = OnDeviceIntelligence.parseToolCallResponse(fenced, allowedTools: sampleTools)
        XCTAssertFalse(parsedFenced.needsRetry)
        XCTAssertEqual(parsedFenced.finishReason, "tool_calls")
        XCTAssertEqual(parsedFenced.text, "")
        XCTAssertEqual(parsedFenced.toolCalls.count, 1)
        XCTAssertEqual(parsedFenced.toolCalls[0].name, "MEMORY_GRAPH_SEARCH")
        XCTAssertEqual(parsedFenced.toolCalls[0].decodedArguments()["query"] as? String, "zara receipt")

        let fencedReply = """
        ```json
        {"tool_calls": [], "reply": "You spent $189.00 at Zara last week."}
        ```
        """
        let parsedFencedReply = OnDeviceIntelligence.parseToolCallResponse(fencedReply, allowedTools: sampleTools)
        XCTAssertFalse(parsedFencedReply.needsRetry)
        XCTAssertEqual(parsedFencedReply.finishReason, "stop")
        XCTAssertTrue(parsedFencedReply.toolCalls.isEmpty)
        XCTAssertEqual(parsedFencedReply.text, "You spent $189.00 at Zara last week.")

        let xmlWrapped = #"<tool_call>{"name":"VIEWS","arguments":{"viewId":"clock"}}</tool_call>"#
        let parsedXml = OnDeviceIntelligence.parseToolCallResponse(xmlWrapped, allowedTools: sampleTools)
        XCTAssertFalse(parsedXml.needsRetry)
        XCTAssertEqual(parsedXml.finishReason, "tool_calls")
        XCTAssertEqual(parsedXml.text, "")
        XCTAssertEqual(parsedXml.toolCalls.count, 1)
        XCTAssertEqual(parsedXml.toolCalls[0].name, "VIEWS")
        XCTAssertEqual(parsedXml.toolCalls[0].decodedArguments()["viewId"] as? String, "clock")
    }

    func testToolCallParsingPlainTextReplyAndReplyEnvelope() {
        let plain = "I've added Milk and Eggs to your Groceries note. Anything else?"
        let parsedPlain = OnDeviceIntelligence.parseToolCallResponse(plain, allowedTools: sampleTools)
        XCTAssertFalse(parsedPlain.needsRetry)
        XCTAssertEqual(parsedPlain.finishReason, "stop")
        XCTAssertTrue(parsedPlain.toolCalls.isEmpty)
        XCTAssertEqual(parsedPlain.text, plain)

        let envelope = #"{"reply":"Your 5-minute timer is running now."}"#
        let parsedEnv = OnDeviceIntelligence.parseToolCallResponse(envelope, allowedTools: sampleTools)
        XCTAssertFalse(parsedEnv.needsRetry)
        XCTAssertEqual(parsedEnv.finishReason, "stop")
        XCTAssertTrue(parsedEnv.toolCalls.isEmpty)
        XCTAssertEqual(parsedEnv.text, "Your 5-minute timer is running now.")
        XCTAssertFalse(parsedEnv.text.contains("{"))
    }

    func testToolCallParsingInvalidJSONRecoveryAndZeroRawJSONLeak() {
        // 1. Trailing commas + unquoted keys recover cleanly.
        let unquoted = #"{tool_calls: [{name: "VIEWS", arguments: {viewId: "photos",},},]}"#
        let recoveredUnquoted = OnDeviceIntelligence.parseToolCallResponse(unquoted, allowedTools: sampleTools)
        XCTAssertFalse(recoveredUnquoted.needsRetry)
        XCTAssertEqual(recoveredUnquoted.finishReason, "tool_calls")
        XCTAssertEqual(recoveredUnquoted.toolCalls.count, 1)
        XCTAssertEqual(recoveredUnquoted.toolCalls[0].name, "VIEWS")
        XCTAssertEqual(recoveredUnquoted.toolCalls[0].decodedArguments()["viewId"] as? String, "photos")

        // 2. Single-quoted JSON recovers cleanly without breaking apostrophes in double-quoted strings.
        let singleQuoted = "{'tool_calls': [{'name': 'NOTES_CREATE', 'arguments': {'title': 'Groceries', 'body': 'Oat milk'}}]}"
        let recoveredSingle = OnDeviceIntelligence.parseToolCallResponse(singleQuoted, allowedTools: sampleTools)
        XCTAssertFalse(recoveredSingle.needsRetry)
        XCTAssertEqual(recoveredSingle.toolCalls.count, 1)
        XCTAssertEqual(recoveredSingle.toolCalls[0].name, "NOTES_CREATE")
        XCTAssertEqual(recoveredSingle.toolCalls[0].decodedArguments()["body"] as? String, "Oat milk")

        // 3. Truncated closing braces/brackets recover cleanly.
        let truncated = #"{"tool_calls": [{"name": "NOTES_CREATE", "arguments": {"title": "Todo", "body": "Call Mom"}"#
        let recoveredTruncated = OnDeviceIntelligence.parseToolCallResponse(truncated, allowedTools: sampleTools)
        XCTAssertFalse(recoveredTruncated.needsRetry)
        XCTAssertEqual(recoveredTruncated.toolCalls.count, 1)
        XCTAssertEqual(recoveredTruncated.toolCalls[0].name, "NOTES_CREATE")
        XCTAssertEqual(recoveredTruncated.toolCalls[0].decodedArguments()["title"] as? String, "Todo")

        // 4. Unrecoverable malformed JSON triggers retry and NEVER leaks raw JSON into text.
        let broken = #"{"tool_calls": [{"name": "NOTES_CREATE", "arguments": "#
        let parsedBroken = OnDeviceIntelligence.parseToolCallResponse(broken, allowedTools: sampleTools)
        XCTAssertTrue(parsedBroken.needsRetry)
        XCTAssertEqual(parsedBroken.finishReason, "invalid_json")
        XCTAssertTrue(parsedBroken.toolCalls.isEmpty)
        XCTAssertEqual(parsedBroken.text, "")

        // 5. Hallucinated/disallowed tool name is rejected with zero raw JSON leaked.
        let disallowed = #"{"tool_calls": [{"name": "RUN_SHELL_COMMAND", "arguments": {"cmd": "rm -rf /"}}]}"#
        let parsedDisallowed = OnDeviceIntelligence.parseToolCallResponse(disallowed, allowedTools: sampleTools)
        XCTAssertTrue(parsedDisallowed.needsRetry)
        XCTAssertEqual(parsedDisallowed.finishReason, "invalid_json")
        XCTAssertTrue(parsedDisallowed.toolCalls.isEmpty)
        XCTAssertEqual(parsedDisallowed.text, "")

        // 6. Broken JSON inside prose never leaks raw JSON.
        let embeddedBroken = #"Sure, calling tool: {"tool_calls": [{"name": "VIEWS", "arguments": [bad"#
        let parsedEmbeddedBroken = OnDeviceIntelligence.parseToolCallResponse(embeddedBroken, allowedTools: sampleTools)
        XCTAssertTrue(parsedEmbeddedBroken.needsRetry)
        XCTAssertEqual(parsedEmbeddedBroken.text, "")
        XCTAssertTrue(parsedEmbeddedBroken.toolCalls.isEmpty)
    }

    func testGuidedTurnValidationPromptFormattingAndErrorClassification() async {
        // Guided draft returns valid tool call.
        let validDraft = OnDeviceIntelligence.validateGuidedToolTurn(
            rawToolCalls: [(name: "notes_create", argumentsJSON: #"{"title":"Trip","body":"Book Kyoto hotel"}"#)],
            reply: "Calling tool...",
            allowedTools: sampleTools
        )
        XCTAssertFalse(validDraft.needsRetry)
        XCTAssertEqual(validDraft.finishReason, "tool_calls")
        XCTAssertEqual(validDraft.text, "")
        XCTAssertEqual(validDraft.toolCalls.count, 1)
        XCTAssertEqual(validDraft.toolCalls[0].name, "NOTES_CREATE")

        // Guided draft where model put JSON tool call into `reply` instead of `toolCalls`.
        let misplacedDraft = OnDeviceIntelligence.validateGuidedToolTurn(
            rawToolCalls: [],
            reply: #"{"tool_calls":[{"name":"VIEWS","arguments":{"viewId":"calendar"}}]}"#,
            allowedTools: sampleTools
        )
        XCTAssertFalse(misplacedDraft.needsRetry)
        XCTAssertEqual(misplacedDraft.finishReason, "tool_calls")
        XCTAssertEqual(misplacedDraft.text, "")
        XCTAssertEqual(misplacedDraft.toolCalls.first?.name, "VIEWS")

        // Guided draft with malformed arguments triggers retry cleanly.
        let malformedDraft = OnDeviceIntelligence.validateGuidedToolTurn(
            rawToolCalls: [(name: "VIEWS", argumentsJSON: "{not valid")],
            reply: "",
            allowedTools: sampleTools
        )
        XCTAssertTrue(malformedDraft.needsRetry)
        XCTAssertEqual(malformedDraft.finishReason, "invalid_json")
        XCTAssertEqual(malformedDraft.text, "")

        // Prompt building includes multi-step tool results cleanly.
        let conversation = [
            IntelligenceChatMessage(role: "user", content: "Create a groceries note and open notes"),
            IntelligenceChatMessage(
                role: "assistant",
                content: "",
                toolCalls: [IntelligenceToolCall(id: "c1", name: "NOTES_CREATE", argumentsJSON: #"{"body":"Milk","title":"Groceries"}"#)]
            ),
            IntelligenceChatMessage(role: "tool", content: #"{"ok":true,"id":"note-7"}"#, name: "NOTES_CREATE"),
        ]
        let formattedPrompt = OnDeviceIntelligence.buildToolConversationPrompt(messages: conversation)
        XCTAssertTrue(formattedPrompt.contains("User: Create a groceries note and open notes"))
        XCTAssertTrue(formattedPrompt.contains("Assistant called tool NOTES_CREATE"))
        XCTAssertTrue(formattedPrompt.contains("Tool result (NOTES_CREATE): {\"ok\":true,\"id\":\"note-7\"}"))

        // Error classification.
        XCTAssertEqual(OnDeviceIntelligence.classifyFoundationModelError(CancellationError()), "aborted")
        let guardrailErr = NSError(domain: "FoundationModels", code: 1, userInfo: [NSLocalizedDescriptionKey: "Guardrail violation triggered"])
        XCTAssertEqual(OnDeviceIntelligence.classifyFoundationModelError(guardrailErr), "guardrail")
        let ctxErr = NSError(domain: "FoundationModels", code: 2, userInfo: [NSLocalizedDescriptionKey: "Exceeded context window size"])
        XCTAssertEqual(OnDeviceIntelligence.classifyFoundationModelError(ctxErr), "context_limit")

        // Empty message list returns clean empty response.
        let emptyResp = await OnDeviceIntelligence.generateWithTools(systemPrompt: "sys", messages: [], tools: sampleTools)
        XCTAssertEqual(emptyResp.finishReason, "empty")
        XCTAssertTrue(emptyResp.toolCalls.isEmpty)
        XCTAssertEqual(emptyResp.text, "")

        if !OnDeviceIntelligence.appleIntelligenceAvailable {
            let unavailable = await OnDeviceIntelligence.generateWithTools(
                systemPrompt: "You are Alpha.",
                messages: [IntelligenceChatMessage(role: "user", content: "Open notes")],
                tools: sampleTools,
                temperature: 0.0
            )
            XCTAssertFalse(unavailable.available)
            XCTAssertEqual(unavailable.finishReason, "unavailable")
            XCTAssertEqual(unavailable.text, "")
            XCTAssertTrue(unavailable.toolCalls.isEmpty)
        }
    }

    // MARK: - 2. SemanticVectorEngine Pluggable BGE-Small Embedder & Dimension-Mismatch Safety

    func testSemanticVectorEngineExternalBGESmallOverrideAndFallback() async throws {
        // Register a mock 384-d BGE-small synchronous embedder.
        SemanticVectorEngine.registerExternalEmbedder(label: "bge-small-en-v1.5 (384-d)") { text in
            if text.contains("FORCE_FALLBACK") {
                return nil
            }
            var vec = [Float](repeating: 0, count: 384)
            for (idx, byte) in text.utf8.enumerated() {
                vec[idx % 384] += Float(byte)
            }
            return vec
        }

        XCTAssertTrue(SemanticVectorEngine.hasExternalEmbedder)
        XCTAssertTrue(SemanticVectorEngine.isAvailable)
        XCTAssertEqual(SemanticVectorEngine.modeLabel, "bge-small-en-v1.5 (384-d)")

        let embedded = try XCTUnwrap(SemanticVectorEngine.embed(text: "ramen palo alto receipt"))
        XCTAssertEqual(SemanticVectorEngine.embeddingDimension(of: embedded), 384)
        XCTAssertEqual(embedded.count, 384 * MemoryLayout<Float>.size)

        // Verify unit L2 normalization.
        let unpacked = SemanticVectorEngine.unpackFloat32(embedded)
        XCTAssertEqual(unpacked.count, 384)
        let normSq = unpacked.reduce(Float(0)) { $0 + ($1 * $1) }
        XCTAssertEqual(normSq, 1.0, accuracy: 1e-4)

        // OnDeviceIntelligence.embedText uses the registered BGE-small hook automatically.
        let doubles = OnDeviceIntelligence.embedText("ramen palo alto receipt")
        XCTAssertEqual(doubles.count, 384)

        // When external embedder returns nil, falls back cleanly without crashing.
        _ = SemanticVectorEngine.embed(text: "FORCE_FALLBACK coffee shop")

        // Register an async 384-d embedder and verify `embedAsync` & `embedTextAsync` prefer it.
        SemanticVectorEngine.registerAsyncExternalEmbedder(label: "bge-small-async") { _ in
            var vec = [Float](repeating: 0, count: 384)
            vec[0] = 3.0
            vec[1] = 4.0
            return vec
        }
        let rawAsyncData = await SemanticVectorEngine.embedAsync(text: "async semantic query")
        let asyncData = try XCTUnwrap(rawAsyncData)
        XCTAssertEqual(SemanticVectorEngine.embeddingDimension(of: asyncData), 384)
        let asyncFloats = SemanticVectorEngine.unpackFloat32(asyncData)
        XCTAssertEqual(asyncFloats[0], 0.6, accuracy: 1e-5)
        XCTAssertEqual(asyncFloats[1], 0.8, accuracy: 1e-5)

        let asyncDoubles = await OnDeviceIntelligence.embedTextAsync("async semantic query")
        XCTAssertEqual(asyncDoubles.count, 384)
        XCTAssertEqual(asyncDoubles[0], 0.6, accuracy: 1e-5)

        // Clearing restores default NLEmbedding / FTS5 mode cleanly.
        SemanticVectorEngine.clearExternalEmbedder()
        SemanticVectorEngine.clearAsyncExternalEmbedder()
        XCTAssertFalse(SemanticVectorEngine.hasExternalEmbedder)
        XCTAssertNotEqual(SemanticVectorEngine.modeLabel, "bge-small-en-v1.5 (384-d)")
    }

    func testSemanticVectorEngineDimensionMismatchCosineSafety() throws {
        // Legacy 512-d Apple NLEmbedding vs new 384-d BGE-small vector.
        var raw512 = [Float](repeating: 0, count: 512)
        raw512[0] = 1.0
        var raw384A = [Float](repeating: 0, count: 384)
        raw384A[0] = 1.0
        var raw384B = [Float](repeating: 0, count: 384)
        raw384B[1] = 1.0

        let vec512 = try XCTUnwrap(SemanticVectorEngine.packNormalizedFloat32(raw512))
        let vec384A = try XCTUnwrap(SemanticVectorEngine.packNormalizedFloat32(raw384A))
        let vec384B = try XCTUnwrap(SemanticVectorEngine.packNormalizedFloat32(raw384B))

        // Mismatched dimensions safely return 0 (no crash, no garbage dot product).
        XCTAssertEqual(SemanticVectorEngine.cosineSimilarity(vec512, vec384A), 0.0)
        XCTAssertEqual(SemanticVectorEngine.cosineSimilarity(vec384A, vec512), 0.0)

        // Matching 384-d vectors compute accurate cosine similarity.
        XCTAssertEqual(SemanticVectorEngine.cosineSimilarity(vec384A, vec384A), 1.0, accuracy: 1e-5)
        XCTAssertEqual(SemanticVectorEngine.cosineSimilarity(vec384A, vec384B), 0.0, accuracy: 1e-5)

        // Un-normalized vectors with identical direction still produce cosine 1.0.
        let unnormalizedA = [Float(2.0), Float(0.0), Float(0.0)].withUnsafeBytes { Data($0) }
        let unnormalizedB = [Float(5.0), Float(0.0), Float(0.0)].withUnsafeBytes { Data($0) }
        XCTAssertEqual(SemanticVectorEngine.cosineSimilarity(unnormalizedA, unnormalizedB), 1.0, accuracy: 1e-5)

        // Unaligned / corrupt / zero / NaN vectors are handled safely.
        let unaligned = Data([0x01, 0x02, 0x03])
        XCTAssertEqual(SemanticVectorEngine.cosineSimilarity(unaligned, unaligned), 0.0)
        XCTAssertEqual(SemanticVectorEngine.embeddingDimension(of: unaligned), 0)
        XCTAssertTrue(SemanticVectorEngine.unpackFloat32(unaligned).isEmpty)
        XCTAssertNil(SemanticVectorEngine.packNormalizedFloat32([0, 0, 0]))
        XCTAssertNil(SemanticVectorEngine.packNormalizedFloat32([.nan, 1.0]))
    }
}

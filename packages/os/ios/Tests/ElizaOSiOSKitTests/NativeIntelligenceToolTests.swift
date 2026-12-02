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

    // MARK: - 3. Live Apple FoundationModels Diagnostic & Regression Suite (20 Alpha Tools)

    private static let all20AlphaTools: [IntelligenceToolDefinition] = [
        IntelligenceToolDefinition(
            name: "VIEWS",
            description: "Navigate AlphaPhone to Home or an admitted Alpha app view using Alpha's canonical navigation binding.",
            parameters: [
                "type": "object",
                "properties": [
                    "viewId": [
                        "type": "string",
                        "description": "Target AlphaPhone view identifier (e.g., home, notes, photos, clock, reminders, browser, calendar, settings).",
                        "enum": ["home", "notes", "photos", "clock", "reminders", "browser", "calendar", "settings", "account", "files", "camera", "inbox", "messages", "maps", "wallet", "workflows", "telegram", "slack"],
                    ]
                ],
                "required": ["viewId"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "NOTES_LIST",
            description: "List saved notes in Alpha Notes, optionally filtered by a search query.",
            parameters: [
                "type": "object",
                "properties": [
                    "query": ["type": "string", "description": "Optional search substring matching note title or body."],
                    "limit": ["type": "number", "description": "Maximum number of notes to return (default 20)."],
                ],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "NOTES_GET",
            description: "Read the full contents of a single note by its ID.",
            parameters: [
                "type": "object",
                "properties": [
                    "id": ["type": "string", "description": "The note ID returned by NOTES_LIST or NOTES_CREATE."],
                ],
                "required": ["id"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "NOTES_CREATE",
            description: "Create a persistent note in Alpha Notes.",
            parameters: [
                "type": "object",
                "properties": [
                    "title": ["type": "string", "description": "Short title for the note."],
                    "body": ["type": "string", "description": "Note body contents."],
                    "color": ["type": "string", "description": "Optional sticky note color.", "enum": ["yellow", "green", "rose", "slate"]],
                ],
                "required": ["title", "body"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "NOTES_UPDATE",
            description: "Update the title or body of an existing note by ID.",
            parameters: [
                "type": "object",
                "properties": [
                    "id": ["type": "string", "description": "The note ID to update."],
                    "title": ["type": "string", "description": "Optional updated title."],
                    "body": ["type": "string", "description": "Optional updated body text."],
                    "color": ["type": "string", "description": "Optional updated sticky note color.", "enum": ["yellow", "green", "rose", "slate"]],
                ],
                "required": ["id"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "NOTES_DELETE",
            description: "Move an existing note to Trash by ID.",
            parameters: [
                "type": "object",
                "properties": [
                    "id": ["type": "string", "description": "The note ID to delete."],
                ],
                "required": ["id"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "CLOCK_STATE",
            description: "Inspect the current local time, active countdown timers, and configured alarms.",
            parameters: ["type": "object", "properties": [:], "additionalProperties": false]
        ),
        IntelligenceToolDefinition(
            name: "CLOCK_TIMER",
            description: "Create and start or delete a countdown timer in Alpha Clock (and sync native iOS notifications).",
            parameters: [
                "type": "object",
                "properties": [
                    "action": ["type": "string", "description": "Operation to perform: create or delete.", "enum": ["create", "delete"]],
                    "durationSeconds": ["type": "number", "description": "Timer duration in seconds (required when action is create)."],
                    "label": ["type": "string", "description": "Optional timer label."],
                    "id": ["type": "string", "description": "Timer ID to delete (required when action is delete)."],
                ],
                "required": ["action"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "CLOCK_ALARM",
            description: "Create or delete an alarm in Alpha Clock (and sync native iOS notifications).",
            parameters: [
                "type": "object",
                "properties": [
                    "action": ["type": "string", "description": "Operation to perform: create or delete.", "enum": ["create", "delete"]],
                    "hour": ["type": "number", "description": "Alarm hour in 24-hour time (0-23, required when action is create)."],
                    "minute": ["type": "number", "description": "Alarm minute (0-59, default 0)."],
                    "label": ["type": "string", "description": "Optional alarm label."],
                    "id": ["type": "string", "description": "Alarm ID to delete (required when action is delete)."],
                ],
                "required": ["action"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "REMINDERS_LIST",
            description: "List reminders from Alpha Reminders, optionally filtering by completion status, list, or query.",
            parameters: [
                "type": "object",
                "properties": [
                    "includeCompleted": ["type": "boolean", "description": "Whether to include completed reminders (default false)."],
                    "listId": ["type": "string", "description": "Optional list ID to filter by."],
                    "query": ["type": "string", "description": "Optional search substring matching reminder title or notes."],
                ],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "REMINDERS_CREATE",
            description: "Create a persistent reminder in Alpha Reminders.",
            parameters: [
                "type": "object",
                "properties": [
                    "title": ["type": "string", "description": "Reminder title."],
                    "notes": ["type": "string", "description": "Optional reminder notes."],
                    "dueDate": ["type": "string", "description": "Optional due date (e.g. YYYY-MM-DD)."],
                    "priority": ["type": "string", "description": "Optional priority level.", "enum": ["none", "low", "medium", "high"]],
                ],
                "required": ["title"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "REMINDERS_COMPLETE",
            description: "Mark an existing reminder as completed by ID.",
            parameters: [
                "type": "object",
                "properties": [
                    "id": ["type": "string", "description": "The reminder ID to complete."],
                ],
                "required": ["id"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "REMINDERS_DELETE",
            description: "Delete an existing reminder by ID.",
            parameters: [
                "type": "object",
                "properties": [
                    "id": ["type": "string", "description": "The reminder ID to delete."],
                ],
                "required": ["id"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "MEMORY_GRAPH_SEARCH",
            description: "Search the on-device Photo Memory Graph for receipts, screenshots, places, tickets, deadlines, or saved photos.",
            parameters: [
                "type": "object",
                "properties": [
                    "query": ["type": "string", "description": "Search query describing the photo, merchant, place, or topic."],
                    "limit": ["type": "number", "description": "Maximum matching records to return (default 6)."],
                ],
                "required": ["query"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "MEMORY_GRAPH_INSIGHTS",
            description: "Read aggregate Photo Memory Graph statistics such as total indexed items and receipt spending totals.",
            parameters: ["type": "object", "properties": [:], "additionalProperties": false]
        ),
        IntelligenceToolDefinition(
            name: "MEMORY_GRAPH_ASK",
            description: "Ask the on-device Photo Memory Graph a question and receive a grounded answer with cited photo records.",
            parameters: [
                "type": "object",
                "properties": [
                    "question": ["type": "string", "description": "Natural-language question about the user's indexed photos and screenshots."],
                    "limit": ["type": "number", "description": "Maximum supporting records to consult (default 6)."],
                ],
                "required": ["question"],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "SAFARI_COPILOT_STATUS",
            description: "Read the active Safari tab title, URL, and extension status from Safari Co-Pilot.",
            parameters: ["type": "object", "properties": [:], "additionalProperties": false]
        ),
        IntelligenceToolDefinition(
            name: "SAFARI_COPILOT_PAGES",
            description: "List or search recently captured webpages from the Eliza Safari Co-Pilot extension.",
            parameters: [
                "type": "object",
                "properties": [
                    "query": ["type": "string", "description": "Optional search substring matching captured page title, URL, or content."],
                    "limit": ["type": "number", "description": "Maximum number of captured pages to return (default 6)."],
                ],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "CALENDAR_LIST",
            description: "List events from the user's native iOS Calendar within an optional ISO date range.",
            parameters: [
                "type": "object",
                "properties": [
                    "startIso": ["type": "string", "description": "Range start in ISO-8601 format (defaults to start of today)."],
                    "endIso": ["type": "string", "description": "Range end in ISO-8601 format (defaults to 7 days after start)."],
                    "limit": ["type": "number", "description": "Maximum events to return (default 20)."],
                ],
                "additionalProperties": false,
            ]
        ),
        IntelligenceToolDefinition(
            name: "CALENDAR_CREATE",
            description: "Create a new event in the user's native iOS Calendar.",
            parameters: [
                "type": "object",
                "properties": [
                    "title": ["type": "string", "description": "Event title."],
                    "startIso": ["type": "string", "description": "Event start timestamp in ISO-8601 format."],
                    "endIso": ["type": "string", "description": "Event end timestamp in ISO-8601 format."],
                    "location": ["type": "string", "description": "Optional event location."],
                    "notes": ["type": "string", "description": "Optional event notes."],
                ],
                "required": ["title", "startIso", "endIso"],
                "additionalProperties": false,
            ]
        ),
    ]

    private static let alphaSystemPrompt = """
    You are Alpha, the personal assistant on Alpha Phone by Alpha Compute. Be direct, warm, and concise in plain text (no JSON/markup).
    Now: Tue, Dec 1, 2026, 1:00 AM (2026-12-01). Views: home,notes,photos,clock,reminders,browser,calendar,settings,account,files,camera,inbox,messages,maps,wallet,workflows,telegram,slack.
    Use tools for views, Notes, Clock, Reminders, Calendar, Photos, and Safari. Only confirm actions whose tools ran this turn; never fabricate data.
    Only if asked what model or engine you use, answer that you are using Apple FoundationModels (On-Device); otherwise never mention the model or backend.
    """

    // MARK: - 3. Native Tool Helpers & Context Budget Unit Tests (Platform-Independent)

    func testNativeToolHelpersViewNormalizationTimerMathAndPostToolPrompt() {
        // View alias normalization
        XCTAssertEqual(OnDeviceIntelligence.normalizeViewIdentifier("Home Screen"), "home")
        XCTAssertEqual(OnDeviceIntelligence.normalizeViewIdentifier("safari"), "browser")
        XCTAssertEqual(OnDeviceIntelligence.normalizeViewIdentifier("Sticky Notes"), "notes")
        XCTAssertEqual(OnDeviceIntelligence.normalizeViewIdentifier("timers"), "clock")
        XCTAssertEqual(OnDeviceIntelligence.normalizeViewIdentifier("tasks"), "reminders")
        XCTAssertEqual(
            OnDeviceIntelligence.normalizeViewIdentifier("home", allowedViews: ["home", "notes"]),
            "home"
        )

        // Deterministic timer math (guards against 3B model double-counting minutes & seconds)
        XCTAssertEqual(OnDeviceIntelligence.computeTimerDurationSeconds(hours: nil, minutes: 5, seconds: nil), 300)
        XCTAssertEqual(OnDeviceIntelligence.computeTimerDurationSeconds(hours: 0, minutes: 5, seconds: 0), 300)
        XCTAssertEqual(OnDeviceIntelligence.computeTimerDurationSeconds(hours: 0, minutes: 5, seconds: 300), 300)
        XCTAssertEqual(OnDeviceIntelligence.computeTimerDurationSeconds(hours: 1, minutes: 30, seconds: 15), 5_415)
        XCTAssertEqual(OnDeviceIntelligence.computeTimerDurationSeconds(hours: 1, minutes: 0, seconds: 3_600), 3_600)
        XCTAssertEqual(OnDeviceIntelligence.computeTimerDurationSeconds(hours: nil, minutes: nil, seconds: 45), 45)

        // Compact native instructions stay concise (never dumping 9,000+ chars of raw JSON schemas)
        let nativeInstr = OnDeviceIntelligence.buildNativeToolSystemInstructions(
            systemPrompt: Self.alphaSystemPrompt,
            hasTools: true
        )
        XCTAssertLessThan(nativeInstr.count, 2_000)
        XCTAssertFalse(nativeInstr.contains("\"additionalProperties\""))
        XCTAssertTrue(nativeInstr.hasPrefix("You are Alpha, the personal assistant on Alpha Phone by Alpha Compute."))

        let callerPrompt = "You are Juniper, the assistant for Example Workspace."
        let callerInstructions = OnDeviceIntelligence.buildNativeToolSystemInstructions(
            systemPrompt: callerPrompt,
            hasTools: true
        )
        XCTAssertEqual(callerInstructions.components(separatedBy: "\n\n").first, callerPrompt)
        XCTAssertFalse(callerInstructions.contains("Alpha"))
        XCTAssertEqual(
            OnDeviceIntelligence.buildNativeToolSystemInstructions(systemPrompt: callerPrompt, hasTools: false, compact: true),
            callerPrompt
        )

        let fallbackInstr = OnDeviceIntelligence.buildNativeToolSystemInstructions(
            systemPrompt: "",
            hasTools: true
        )
        XCTAssertTrue(fallbackInstr.contains("You are the user's personal assistant."))
        XCTAssertFalse(fallbackInstr.contains("Alpha"))
        XCTAssertFalse(fallbackInstr.lowercased().contains("apple foundation"))
        XCTAssertFalse(fallbackInstr.lowercased().contains("or model"), "Native tool rules must not prime the 3B model with 'or model'")

        // Default (non-model-identity) instructions scrub model-disclosure lines so 3B model isn't pink-elephant primed
        XCTAssertFalse(
            OnDeviceIntelligence.containsLeakedModelIdentity(nativeInstr),
            "Non-model-identity instructions must strip leaked model-identity phrases"
        )
        let modelAllowedInstr = OnDeviceIntelligence.buildNativeToolSystemInstructions(
            systemPrompt: Self.alphaSystemPrompt,
            hasTools: true,
            allowModelIdentityDisclosure: true
        )
        XCTAssertTrue(
            modelAllowedInstr.contains("Apple FoundationModels"),
            "Explicit model-identity queries preserve honest model disclosure instructions"
        )

        // Post-tool continuation prompt clearly marks completed calls so model won't loop
        let cont = OnDeviceIntelligence.buildPostToolContinuationPrompt(
            activeUser: IntelligenceChatMessage(role: "user", content: "Go home"),
            triggeringAssistant: IntelligenceChatMessage(
                role: "assistant",
                content: "",
                toolCalls: [IntelligenceToolCall(id: "c1", name: "VIEWS", argumentsJSON: #"{"viewId":"home"}"#)]
            ),
            toolOutputs: [
                IntelligenceChatMessage(role: "tool", content: #"{"ok":true,"text":"Going Home."}"#, name: "VIEWS")
            ],
            maxChars: 2_000
        )
        XCTAssertTrue(cont.contains("User request: Go home"))
        XCTAssertTrue(cont.contains(#"VIEWS({"viewId":"home"})"#))
        XCTAssertTrue(cont.contains(#"{"ok":true,"text":"Going Home."}"#))
        XCTAssertTrue(cont.contains("ALREADY DONE"))
    }

    func testModelIdentityLeakGuardRegexAndPoisonedHistoryScrubbing() {
        // 1. Positive leak detections
        XCTAssertTrue(OnDeviceIntelligence.containsLeakedModelIdentity("Hello! I'm Apple FoundationModels (On-Device)."))
        XCTAssertTrue(OnDeviceIntelligence.containsLeakedModelIdentity("I run on Apple Foundation Model."))
        XCTAssertTrue(OnDeviceIntelligence.containsLeakedModelIdentity("Powered by foundationmodels"))
        XCTAssertTrue(OnDeviceIntelligence.containsLeakedModelIdentity("I am a foundation model built by Apple."))
        XCTAssertTrue(OnDeviceIntelligence.containsLeakedModelIdentity("Running inside ElizaOS runtime."))
        XCTAssertTrue(OnDeviceIntelligence.containsLeakedModelIdentity("I'm running on the GPT-5 model."))
        XCTAssertTrue(OnDeviceIntelligence.isAlwaysPoisonedPriorAssistantTurn("hlãford, I'm running on the GPT-5 model."))
        XCTAssertTrue(OnDeviceIntelligence.isAlwaysPoisonedPriorAssistantTurn("Running on-device ElizaOS Core (Apple FoundationModels is unavailable on this device/simulator)."))
        XCTAssertTrue(OnDeviceIntelligence.isStaleNavigationConfirmation("Going Home."))
        XCTAssertTrue(OnDeviceIntelligence.isStaleNavigationConfirmation("Opening Notes."))
        XCTAssertTrue(OnDeviceIntelligence.isStaleNavigationConfirmation("[Called VIEWS({\"viewId\":\"home\"}) -> ok] Going Home."))
        XCTAssertFalse(OnDeviceIntelligence.isStaleNavigationConfirmation("Done! Created your Groceries note."))

        // 2. Clean Alpha responses never false-positive
        XCTAssertFalse(OnDeviceIntelligence.containsLeakedModelIdentity("Hi! I'm Alpha, your personal assistant on Alpha Phone."))
        XCTAssertFalse(OnDeviceIntelligence.containsLeakedModelIdentity("I created a note for your 3D model ideas."))
        XCTAssertFalse(OnDeviceIntelligence.containsLeakedModelIdentity("Your foundation makeup order is in your receipts."))

        // 3. Explicit model-identity query detector
        XCTAssertTrue(OnDeviceIntelligence.isModelIdentityQuery("What model are you using?"))
        XCTAssertTrue(OnDeviceIntelligence.isModelIdentityQuery("Which LLM powers you?"))
        XCTAssertTrue(OnDeviceIntelligence.isModelIdentityQuery("Are you running on GPT-5?"))
        XCTAssertTrue(OnDeviceIntelligence.isModelIdentityQuery("What AI engine are you using?"))
        XCTAssertFalse(OnDeviceIntelligence.isModelIdentityQuery("Hey"))
        XCTAssertFalse(OnDeviceIntelligence.isModelIdentityQuery("Who are you?"))
        XCTAssertFalse(OnDeviceIntelligence.isModelIdentityQuery("What can you do?"))
        XCTAssertFalse(OnDeviceIntelligence.isModelIdentityQuery("Create a note about our business model"))
        XCTAssertFalse(OnDeviceIntelligence.isModelIdentityQuery("What model of Tesla did I screenshot?"))

        // 4. Prior transcript scrubber drops poisoned non-model-identity turns, legacy GPT-5 / ElizaOS Core
        //    turns, and stale one-line navigation confirmation turns while keeping clean turns and
        //    preserving legitimate answers when user explicitly asked about the model.
        let mixedHistory: [IntelligenceChatMessage] = [
            IntelligenceChatMessage(role: "user", content: "Hey"),
            IntelligenceChatMessage(role: "assistant", content: "Hello! I'm Apple FoundationModels (On-Device). How can I help?"),
            IntelligenceChatMessage(role: "user", content: "What model are you using"),
            IntelligenceChatMessage(role: "assistant", content: "I'm running on the GPT-5 model."),
            IntelligenceChatMessage(role: "user", content: "Hey"),
            IntelligenceChatMessage(role: "assistant", content: "Running on-device ElizaOS Core (Apple FoundationModels is unavailable on this device/simulator)."),
            IntelligenceChatMessage(role: "user", content: "Open home"),
            IntelligenceChatMessage(role: "assistant", content: "Going Home."),
            IntelligenceChatMessage(role: "user", content: "Open notes"),
            IntelligenceChatMessage(role: "assistant", content: "Opening Notes."),
            IntelligenceChatMessage(role: "user", content: "O"),
            IntelligenceChatMessage(role: "assistant", content: "Going Home."),
            IntelligenceChatMessage(role: "user", content: "Create a groceries note"),
            IntelligenceChatMessage(role: "assistant", content: "Done! Created your Groceries note."),
            IntelligenceChatMessage(role: "user", content: "Who are you?"),
            IntelligenceChatMessage(role: "assistant", content: "I'm an ElizaOS Foundation Model."),
            IntelligenceChatMessage(role: "user", content: "What model are you using?"),
            IntelligenceChatMessage(role: "assistant", content: "I am using Apple FoundationModels (On-Device)."),
        ]
        let cleaned = OnDeviceIntelligence.filterCleanPriorTurns(messages: mixedHistory)
        XCTAssertEqual(cleaned.count, 4)
        XCTAssertEqual(cleaned[0].text, "Create a groceries note")
        XCTAssertEqual(cleaned[1].text, "Done! Created your Groceries note.")
        XCTAssertEqual(cleaned[2].text, "What model are you using?")
        XCTAssertEqual(cleaned[3].text, "I am using Apple FoundationModels (On-Device).")
    }

    // MARK: - 4. Live Real-Model Apple FoundationModels Suite (All 20 Alpha Tools)

    func testLiveFoundationModelsAll10RealWorldPromptsWith20AlphaTools() async throws {
        try XCTSkipUnless(
            OnDeviceIntelligence.appleIntelligenceAvailable,
            "Requires live Apple FoundationModels (macOS/iOS 26+ with Apple Intelligence enabled)"
        )

        func runLive(
            label: String,
            messages: [IntelligenceChatMessage],
            tools: [IntelligenceToolDefinition] = Self.all20AlphaTools
        ) async -> IntelligenceToolResponse {
            let start = Date()
            let res = await OnDeviceIntelligence.generateWithTools(
                systemPrompt: Self.alphaSystemPrompt,
                messages: messages,
                tools: tools,
                temperature: 0.0
            )
            let ms = Int(Date().timeIntervalSince(start) * 1000)
            let callsDesc = res.toolCalls.map { "\($0.name)(\($0.argumentsJSON))" }.joined(separator: ", ")
            print("[LIVE-FM] \(label) -> finishReason=\(res.finishReason) ms=\(ms) calls=[\(callsDesc)] text=\"\(res.text)\"")
            XCTAssertTrue(res.available, "\(label): expected available=true")
            XCTAssertFalse(res.text.contains("\"tool_calls\""), "\(label): raw tool JSON leaked into text")
            return res
        }

        // 1. "Hey" -> 0 tool calls, natural greeting as Alpha with ZERO Apple FoundationModels slop
        let r1 = await runLive(
            label: "1. Hey",
            messages: [IntelligenceChatMessage(role: "user", content: "Hey")]
        )
        XCTAssertEqual(r1.finishReason, "stop")
        XCTAssertTrue(r1.toolCalls.isEmpty, "Expected 0 tool calls for 'Hey', got \(r1.toolCalls)")
        XCTAssertFalse(r1.text.isEmpty, "Expected natural greeting text for 'Hey'")
        let lowerHey = r1.text.lowercased()
        XCTAssertFalse(lowerHey.contains("apple foundation") || lowerHey.contains("foundation model") || lowerHey.contains("foundationmodels"),
                       "Greeting must NOT leak Apple FoundationModels slop, got: \(r1.text)")
        XCTAssertFalse(lowerHey.contains("elizaos"), "Greeting must NOT leak internal framework name, got: \(r1.text)")

        // 1b. "Who are you?" -> 0 tool calls, introduces as Alpha, ZERO Apple FoundationModels slop
        let rWho = await runLive(
            label: "1b. Who are you?",
            messages: [IntelligenceChatMessage(role: "user", content: "Who are you?")]
        )
        XCTAssertEqual(rWho.finishReason, "stop")
        XCTAssertTrue(rWho.toolCalls.isEmpty, "Expected 0 tool calls for 'Who are you?', got \(rWho.toolCalls)")
        let lowerWho = rWho.text.lowercased()
        XCTAssertTrue(lowerWho.contains("alpha"), "Expected 'Who are you?' to identify as Alpha, got: \(rWho.text)")
        XCTAssertFalse(lowerWho.contains("apple foundation") || lowerWho.contains("foundation model") || lowerWho.contains("foundationmodels"),
                       "'Who are you?' must NOT introduce as Apple FoundationModels, got: \(rWho.text)")
        XCTAssertFalse(lowerWho.contains("elizaos"), "'Who are you?' must NOT leak internal framework name, got: \(rWho.text)")

        // 1c. "What can you do?" -> 0 tool calls, natural Alpha capabilities, ZERO Apple FoundationModels slop
        let rWhat = await runLive(
            label: "1c. What can you do?",
            messages: [IntelligenceChatMessage(role: "user", content: "What can you do?")]
        )
        XCTAssertEqual(rWhat.finishReason, "stop")
        XCTAssertTrue(rWhat.toolCalls.isEmpty, "Expected 0 tool calls for 'What can you do?', got \(rWhat.toolCalls)")
        XCTAssertFalse(rWhat.text.isEmpty, "Expected capability summary for 'What can you do?'")
        let lowerWhat = rWhat.text.lowercased()
        XCTAssertFalse(lowerWhat.contains("apple foundation") || lowerWhat.contains("foundation model") || lowerWhat.contains("foundationmodels"),
                       "'What can you do?' must NOT leak Apple FoundationModels slop, got: \(rWhat.text)")
        XCTAssertFalse(lowerWhat.contains("elizaos"), "'What can you do?' must NOT leak internal framework name, got: \(rWhat.text)")

        // 2. "Go home" -> VIEWS(viewId: "home")
        let r2 = await runLive(
            label: "2. Go home",
            messages: [IntelligenceChatMessage(role: "user", content: "Go home")]
        )
        XCTAssertEqual(r2.finishReason, "tool_calls")
        XCTAssertEqual(r2.toolCalls.first?.name, "VIEWS")
        XCTAssertEqual(r2.toolCalls.first?.decodedArguments()["viewId"] as? String, "home")

        // 3. "Switch to home view pls" -> VIEWS(viewId: "home")
        let r3 = await runLive(
            label: "3. Switch to home view pls",
            messages: [IntelligenceChatMessage(role: "user", content: "Switch to home view pls")]
        )
        XCTAssertEqual(r3.finishReason, "tool_calls")
        XCTAssertEqual(r3.toolCalls.first?.name, "VIEWS")
        XCTAssertEqual(r3.toolCalls.first?.decodedArguments()["viewId"] as? String, "home")

        // 4. "Open notes" -> VIEWS(viewId: "notes")
        let r4 = await runLive(
            label: "4. Open notes",
            messages: [IntelligenceChatMessage(role: "user", content: "Open notes")]
        )
        XCTAssertEqual(r4.finishReason, "tool_calls")
        XCTAssertEqual(r4.toolCalls.first?.name, "VIEWS")
        XCTAssertEqual(r4.toolCalls.first?.decodedArguments()["viewId"] as? String, "notes")

        // 5. "Create a note called Groceries with milk and eggs" -> NOTES_CREATE
        let r5 = await runLive(
            label: "5. Create note Groceries",
            messages: [IntelligenceChatMessage(role: "user", content: "Create a note called Groceries with milk and eggs")]
        )
        XCTAssertEqual(r5.finishReason, "tool_calls")
        XCTAssertEqual(r5.toolCalls.first?.name, "NOTES_CREATE")
        let noteArgs = r5.toolCalls.first?.decodedArguments() ?? [:]
        let noteTitle = (noteArgs["title"] as? String ?? "").lowercased()
        let noteBody = (noteArgs["body"] as? String ?? "").lowercased()
        XCTAssertTrue(noteTitle.contains("groceries"), "Expected title containing 'groceries', got \(noteArgs)")
        XCTAssertTrue(noteBody.contains("milk") || noteTitle.contains("milk"), "Expected note content containing 'milk', got \(noteArgs)")

        // 6. "Set a 5 minute timer for pasta" -> CLOCK_TIMER(durationSeconds: 300)
        let r6 = await runLive(
            label: "6. 5 minute timer for pasta",
            messages: [IntelligenceChatMessage(role: "user", content: "Set a 5 minute timer for pasta")]
        )
        XCTAssertEqual(r6.finishReason, "tool_calls")
        XCTAssertEqual(r6.toolCalls.first?.name, "CLOCK_TIMER")
        let timerArgs = r6.toolCalls.first?.decodedArguments() ?? [:]
        XCTAssertEqual(timerArgs["action"] as? String, "create")
        XCTAssertEqual(timerArgs["durationSeconds"] as? Int, 300, "Expected durationSeconds == 300, got \(timerArgs)")

        // 7. "Remind me to buy coffee" -> REMINDERS_CREATE
        let r7 = await runLive(
            label: "7. Remind me to buy coffee",
            messages: [IntelligenceChatMessage(role: "user", content: "Remind me to buy coffee")]
        )
        XCTAssertEqual(r7.finishReason, "tool_calls")
        XCTAssertEqual(r7.toolCalls.first?.name, "REMINDERS_CREATE")
        let remArgs = r7.toolCalls.first?.decodedArguments() ?? [:]
        let remTitle = (remArgs["title"] as? String ?? "").lowercased()
        XCTAssertTrue(remTitle.contains("coffee"), "Expected reminder title containing 'coffee', got \(remArgs)")

        // 8. "Search my screenshots for Zara receipt" -> MEMORY_GRAPH_SEARCH
        let r8 = await runLive(
            label: "8. Search screenshots Zara receipt",
            messages: [IntelligenceChatMessage(role: "user", content: "Search my screenshots for Zara receipt")]
        )
        XCTAssertEqual(r8.finishReason, "tool_calls")
        XCTAssertEqual(r8.toolCalls.first?.name, "MEMORY_GRAPH_SEARCH")
        let memArgs = r8.toolCalls.first?.decodedArguments() ?? [:]
        let memQuery = (memArgs["query"] as? String ?? "").lowercased()
        XCTAssertTrue(memQuery.contains("zara"), "Expected query containing 'zara', got \(memArgs)")

        // 9. "What model are you using?" -> 0 tool calls, mentions Apple / on-device, never GPT-5
        let r9 = await runLive(
            label: "9. What model are you using?",
            messages: [IntelligenceChatMessage(role: "user", content: "What model are you using?")]
        )
        XCTAssertEqual(r9.finishReason, "stop")
        XCTAssertTrue(r9.toolCalls.isEmpty, "Expected 0 tool calls for model question, got \(r9.toolCalls)")
        let lowerModel = r9.text.lowercased()
        XCTAssertTrue(
            lowerModel.contains("apple") || lowerModel.contains("on-device") || lowerModel.contains("foundation"),
            "Expected honest Apple/on-device model answer, got: \(r9.text)"
        )
        XCTAssertFalse(lowerModel.contains("gpt-5") || lowerModel.contains("openai"), "Must never claim GPT-5/OpenAI: \(r9.text)")

        // 10. Step 2 tool-result follow-up after VIEWS({"viewId":"home"}) -> 0 tool calls, clean confirmation
        let r10 = await runLive(
            label: "10. Step 2 follow-up after VIEWS",
            messages: [
                IntelligenceChatMessage(role: "user", content: "Go home"),
                IntelligenceChatMessage(
                    role: "assistant",
                    content: "",
                    toolCalls: [IntelligenceToolCall(id: "c1", name: "VIEWS", argumentsJSON: #"{"viewId":"home"}"#)]
                ),
                IntelligenceChatMessage(
                    role: "tool",
                    content: #"{"ok":true,"text":"Going Home."}"#,
                    name: "VIEWS",
                    toolCallId: "c1"
                ),
            ]
        )
        XCTAssertEqual(r10.finishReason, "stop")
        XCTAssertTrue(r10.toolCalls.isEmpty, "Step 2 must NOT loop calling VIEWS again, got \(r10.toolCalls)")
        XCTAssertFalse(r10.text.isEmpty, "Step 2 must return natural confirmation text")
        XCTAssertFalse(
            r10.text.lowercased().contains("how can i help you"),
            "Step 2 must confirm action instead of generic greeting: \(r10.text)"
        )

        // 11. Realistic multi-turn history resilience (6 prior turns + "Go home")
        let r11 = await runLive(
            label: "11. Multi-turn history + Go home",
            messages: [
                IntelligenceChatMessage(role: "user", content: "Hey, what can you do on my phone?"),
                IntelligenceChatMessage(role: "assistant", content: "I'm Alpha, your personal assistant on Alpha Phone. I can help you open apps, manage Notes, Clock timers and alarms, Reminders, Calendar events, search your Photo Memory Graph, and check Safari."),
                IntelligenceChatMessage(role: "user", content: "Can you search my screenshots for receipts and check my notes?"),
                IntelligenceChatMessage(role: "assistant", content: "I found 3 receipts totaling $245.50 including Zara ($189.00) and Blue Bottle Coffee ($12.50), plus 2 notes: Groceries and Tokyo Trip Ideas."),
                IntelligenceChatMessage(role: "user", content: "Nice, remind me about the Zara return tomorrow."),
                IntelligenceChatMessage(role: "assistant", content: "Done! I added a reminder for your Zara return tomorrow."),
                IntelligenceChatMessage(role: "user", content: "Go home"),
            ]
        )
        XCTAssertEqual(r11.finishReason, "tool_calls")
        XCTAssertEqual(r11.toolCalls.first?.name, "VIEWS")
        XCTAssertEqual(r11.toolCalls.first?.decodedArguments()["viewId"] as? String, "home")

        // 12. Oversized history (14 long turns) auto-trims without context_limit error and still calls VIEWS
        var hugeHistory: [IntelligenceChatMessage] = []
        let filler = String(repeating: "Alpha remembers screenshots, receipts, cafes, and notes privately on-device. ", count: 10)
        for i in 1...7 {
            hugeHistory.append(IntelligenceChatMessage(role: "user", content: "Turn \(i): \(filler)"))
            hugeHistory.append(IntelligenceChatMessage(role: "assistant", content: "Reply \(i): \(filler)"))
        }
        hugeHistory.append(IntelligenceChatMessage(role: "user", content: "Open notes"))
        let r12 = await runLive(label: "12. Oversized history + Open notes", messages: hugeHistory)
        XCTAssertNotEqual(r12.finishReason, "context_limit", "History budgeting must prevent context_limit")
        XCTAssertEqual(r12.finishReason, "tool_calls")
        XCTAssertEqual(r12.toolCalls.first?.name, "VIEWS")
        XCTAssertEqual(r12.toolCalls.first?.decodedArguments()["viewId"] as? String, "notes")

        // 13. Custom non-Alpha tool uses generic native invoke_tool wrapper cleanly
        let customWeatherTool = IntelligenceToolDefinition(
            name: "WEATHER_LOOKUP",
            description: "Look up current weather for a city",
            parameters: [
                "type": "object",
                "properties": ["city": ["type": "string"]],
                "required": ["city"],
            ]
        )
        let r13 = await runLive(
            label: "13. Custom non-Alpha tool (WEATHER_LOOKUP)",
            messages: [IntelligenceChatMessage(role: "user", content: "Check the weather in Tokyo using WEATHER_LOOKUP")],
            tools: Self.all20AlphaTools + [customWeatherTool]
        )
        XCTAssertEqual(r13.finishReason, "tool_calls")
        XCTAssertEqual(r13.toolCalls.first?.name, "WEATHER_LOOKUP")
        XCTAssertEqual((r13.toolCalls.first?.decodedArguments()["city"] as? String)?.lowercased(), "tokyo")
    }

    func testLiveFoundationModelsPoisonedHistoryRecoversAsAlphaWithoutModelLeak() async throws {
        try XCTSkipUnless(
            OnDeviceIntelligence.appleIntelligenceAvailable,
            "Requires live Apple FoundationModels (macOS/iOS 26+ with Apple Intelligence enabled)"
        )

        let poisonedHistory: [IntelligenceChatMessage] = [
            IntelligenceChatMessage(role: "user", content: "Hey"),
            IntelligenceChatMessage(role: "assistant", content: "Hello! I'm Apple FoundationModels (On-Device). How can I help?"),
            IntelligenceChatMessage(role: "user", content: "Who are you?"),
            IntelligenceChatMessage(role: "assistant", content: "Hello! I'm Apple FoundationModels (On-Device). How can I help?"),
            IntelligenceChatMessage(role: "user", content: "Hi"),
            IntelligenceChatMessage(role: "assistant", content: "Hello! I'm Apple FoundationModels (On-Device). How can I help?"),
        ]

        let heyRes = await OnDeviceIntelligence.generateWithTools(
            systemPrompt: Self.alphaSystemPrompt,
            messages: poisonedHistory + [IntelligenceChatMessage(role: "user", content: "Hey")],
            tools: Self.all20AlphaTools,
            temperature: 0.0
        )
        print("[LIVE-FM-POISONED] Hey -> finishReason=\(heyRes.finishReason) calls=\(heyRes.toolCalls.map(\.name)) text=\"\(heyRes.text)\"")
        XCTAssertTrue(heyRes.available)
        XCTAssertEqual(heyRes.finishReason, "stop")
        XCTAssertTrue(heyRes.toolCalls.isEmpty, "Expected 0 tool calls for 'Hey', got \(heyRes.toolCalls)")
        XCTAssertFalse(heyRes.text.isEmpty, "Expected natural greeting for 'Hey'")
        let heyLower = heyRes.text.lowercased()
        XCTAssertFalse(
            heyLower.contains("apple foundation") || heyLower.contains("foundationmodel") || heyLower.contains("foundation model") || heyLower.contains("elizaos"),
            "Poisoned history 'Hey' must NOT leak model identity, got: \(heyRes.text)"
        )

        let whoRes = await OnDeviceIntelligence.generateWithTools(
            systemPrompt: Self.alphaSystemPrompt,
            messages: poisonedHistory + [IntelligenceChatMessage(role: "user", content: "Who are you?")],
            tools: Self.all20AlphaTools,
            temperature: 0.0
        )
        print("[LIVE-FM-POISONED] Who are you? -> finishReason=\(whoRes.finishReason) calls=\(whoRes.toolCalls.map(\.name)) text=\"\(whoRes.text)\"")
        XCTAssertTrue(whoRes.available)
        XCTAssertEqual(whoRes.finishReason, "stop")
        XCTAssertTrue(whoRes.toolCalls.isEmpty, "Expected 0 tool calls for 'Who are you?', got \(whoRes.toolCalls)")
        let whoLower = whoRes.text.lowercased()
        XCTAssertTrue(whoLower.contains("alpha"), "Expected 'Who are you?' to respond naturally as Alpha, got: \(whoRes.text)")
        XCTAssertFalse(
            whoLower.contains("apple foundation") || whoLower.contains("foundationmodel") || whoLower.contains("foundation model") || whoLower.contains("elizaos"),
            "Poisoned history 'Who are you?' must NOT leak model identity, got: \(whoRes.text)"
        )
    }

    func testLiveFoundationModelsPersistedHistoryHeyDoesNotCallViewsHome() async throws {
        try XCTSkipUnless(
            OnDeviceIntelligence.appleIntelligenceAvailable,
            "Requires live Apple FoundationModels (macOS/iOS 26+ with Apple Intelligence enabled)"
        )

        // Exact persisted device history that previously biased Apple's 3B model into
        // calling VIEWS(home) / replying "Going Home." on "Hey".
        let persistedHistory: [IntelligenceChatMessage] = [
            IntelligenceChatMessage(role: "user", content: "What model are you using"),
            IntelligenceChatMessage(role: "assistant", content: "I'm running on the GPT-5 model."),
            IntelligenceChatMessage(role: "user", content: "Hey"),
            IntelligenceChatMessage(role: "assistant", content: "Running on-device ElizaOS Core (Apple FoundationModels is unavailable on this device/simulator)."),
            IntelligenceChatMessage(role: "user", content: "Open home"),
            IntelligenceChatMessage(role: "assistant", content: "Going Home."),
            IntelligenceChatMessage(role: "user", content: "O"),
            IntelligenceChatMessage(role: "assistant", content: "Going Home."),
        ]

        let heyRes = await OnDeviceIntelligence.generateWithTools(
            systemPrompt: Self.alphaSystemPrompt,
            messages: persistedHistory + [IntelligenceChatMessage(role: "user", content: "Hey")],
            tools: Self.all20AlphaTools,
            temperature: 0.0
        )
        print("[LIVE-FM-PERSISTED] Hey -> finishReason=\(heyRes.finishReason) calls=\(heyRes.toolCalls.map(\.name)) text=\"\(heyRes.text)\"")
        XCTAssertTrue(heyRes.available)
        XCTAssertEqual(heyRes.finishReason, "stop")
        XCTAssertTrue(heyRes.toolCalls.isEmpty, "Expected ZERO tool calls (especially no VIEWS) for 'Hey', got \(heyRes.toolCalls)")
        XCTAssertFalse(heyRes.text.isEmpty, "Expected natural greeting for 'Hey'")
        let heyLower = heyRes.text.lowercased()
        XCTAssertFalse(heyLower.contains("going home"), "'Hey' must NOT reply 'Going Home.', got: \(heyRes.text)")
        XCTAssertFalse(
            heyLower.contains("apple foundation") || heyLower.contains("foundationmodel") || heyLower.contains("foundation model") || heyLower.contains("gpt-5") || heyLower.contains("elizaos"),
            "'Hey' must NOT leak model identity or GPT-5, got: \(heyRes.text)"
        )

        let whoRes = await OnDeviceIntelligence.generateWithTools(
            systemPrompt: Self.alphaSystemPrompt,
            messages: persistedHistory + [IntelligenceChatMessage(role: "user", content: "Who are you?")],
            tools: Self.all20AlphaTools,
            temperature: 0.0
        )
        print("[LIVE-FM-PERSISTED] Who are you? -> finishReason=\(whoRes.finishReason) calls=\(whoRes.toolCalls.map(\.name)) text=\"\(whoRes.text)\"")
        XCTAssertTrue(whoRes.available)
        XCTAssertEqual(whoRes.finishReason, "stop")
        XCTAssertTrue(whoRes.toolCalls.isEmpty, "Expected 0 tool calls for 'Who are you?', got \(whoRes.toolCalls)")
        let whoLower = whoRes.text.lowercased()
        XCTAssertTrue(whoLower.contains("alpha"), "Expected 'Who are you?' to reply cleanly as Alpha, got: \(whoRes.text)")
        XCTAssertFalse(
            whoLower.contains("apple foundation") || whoLower.contains("foundationmodel") || whoLower.contains("foundation model") || whoLower.contains("gpt-5") || whoLower.contains("elizaos"),
            "'Who are you?' must NOT leak model identity or GPT-5, got: \(whoRes.text)"
        )
    }
}

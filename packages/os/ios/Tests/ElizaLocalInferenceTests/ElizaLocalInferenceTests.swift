import CryptoKit
import Foundation
import XCTest
@testable import ElizaLocalInference

#if canImport(ElizaLlama)
import ElizaLlama
#endif

private final class MockDownloadURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    private static var payloads: [URL: Data] = [:]
    private static var recordedRangeHeaders: [String] = []

    static func register(url: URL, data: Data) {
        lock.lock()
        payloads[url] = data
        recordedRangeHeaders.removeAll()
        lock.unlock()
    }

    static func clear() {
        lock.lock()
        payloads.removeAll()
        recordedRangeHeaders.removeAll()
        lock.unlock()
    }

    static func rangeHeaders() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return recordedRangeHeaders
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        guard let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }

        MockDownloadURLProtocol.lock.lock()
        let fullData = MockDownloadURLProtocol.payloads[url]
        if let rangeHeader = request.value(forHTTPHeaderField: "Range") {
            MockDownloadURLProtocol.recordedRangeHeaders.append(rangeHeader)
        }
        MockDownloadURLProtocol.lock.unlock()

        guard let fullData else {
            let response = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocolDidFinishLoading(self)
            return
        }

        if let rangeHeader = request.value(forHTTPHeaderField: "Range"),
           rangeHeader.hasPrefix("bytes="),
           rangeHeader.hasSuffix("-") {
            let startStr = String(rangeHeader.dropFirst("bytes=".count).dropLast())
            if let offset = Int(startStr), offset >= 0, offset < fullData.count {
                let slice = fullData.subdata(in: offset..<fullData.count)
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: 206,
                    httpVersion: "HTTP/1.1",
                    headerFields: [
                        "Content-Length": "\(slice.count)",
                        "Content-Range": "bytes \(offset)-\(fullData.count - 1)/\(fullData.count)",
                    ]
                )!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: slice)
                client?.urlProtocolDidFinishLoading(self)
                return
            }
        }

        let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Length": "\(fullData.count)"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: fullData)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class ElizaLocalInferenceTests: XCTestCase {
    private var tempDir: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("eliza-local-inference-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        MockDownloadURLProtocol.clear()
        if let tempDir {
            try? FileManager.default.removeItem(at: tempDir)
        }
        try super.tearDownWithError()
    }

    // MARK: - 1. Catalog Integrity & Hardware Fit

    func testPinnedCatalogMatchesCrossPlatformManifest() {
        XCTAssertEqual(LocalLlmCatalog.entries.count, 6)
        XCTAssertEqual(LocalLlmCatalog.defaultModelId, "gemma-4-e2b-it-q4")
        XCTAssertEqual(LocalLlmCatalog.defaultEmbeddingId, "bge-small-en-v1.5")
        XCTAssertEqual(LocalLlmCatalog.defaultPiiRouterId, "bert-tiny-pii-router")
        XCTAssertEqual(LocalLlmCatalog.defaultPiiDetectorId, "nym-pii-multilingual-small")

        let expectedPins: [(id: String, sha256: String, size: Int64, family: LocalModelFamily, role: LocalModelRole)] = [
            (
                "gemma-4-e2b-it-q4",
                "8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52",
                2_841_481_184,
                .gemma4,
                .chat
            ),
            (
                "qwen3.5-4b-q4",
                "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
                2_740_937_888,
                .qwen35,
                .chat
            ),
            (
                "gemma-4-e4b-it-q2xl",
                "cc92186419be169e992a1df01978828a0d4cf3a5962379ff403c8d55f6faff78",
                3_757_419_648,
                .gemma4,
                .chat
            ),
            (
                "bge-small-en-v1.5",
                "f0b2fef971e8366438bfd2d9aefea1b0115919389448806d290237f638bae999",
                67_308_128,
                .embedding,
                .embedding
            ),
            (
                "bert-tiny-pii-router",
                "906d9bc01a8928f158e0ef8779365e759723368aaa867580e6291f1af22fa294",
                12_933_824,
                .bert,
                .piiRouter
            ),
            (
                "nym-pii-multilingual-small",
                "047dca00892e3aff00ccc500095ab6c95d1f42f94da8a40300862bf4abd7ccf9",
                154_836_832,
                .modernBert,
                .piiDetector
            ),
        ]

        for expected in expectedPins {
            guard let entry = LocalLlmCatalog.entry(id: expected.id) else {
                XCTFail("Missing catalog entry \(expected.id)")
                continue
            }
            XCTAssertEqual(entry.sha256, expected.sha256)
            XCTAssertEqual(entry.sha256.count, 64)
            XCTAssertEqual(entry.sizeBytes, expected.size)
            XCTAssertEqual(entry.family, expected.family)
            XCTAssertEqual(entry.role, expected.role)
            XCTAssertEqual(entry.url.scheme, "https")
        }

        // Verify Gemma 4 E2B companion artifacts (MTP drafter + vision mmproj).
        let gemma2b = LocalLlmCatalog.defaultChatModel
        XCTAssertEqual(gemma2b.optionalArtifacts.count, 2)
        XCTAssertEqual(gemma2b.optionalArtifacts[0].role, "mtp")
        XCTAssertEqual(
            gemma2b.optionalArtifacts[0].sha256,
            "718d3a44057924d5840c65a0aeedf7929366adeeda92a2006955ccabaf645ef4"
        )
        XCTAssertEqual(gemma2b.optionalArtifacts[1].role, "vision")
        XCTAssertEqual(
            gemma2b.optionalArtifacts[1].sha256,
            "042cc2561806cd3b5cb5efb25cab76911e3100c43cc09d854904f921924b1429"
        )
    }

    func testDeviceFitRamTiersAndDiskChecks() {
        let gemma2b = LocalLlmCatalog.entry(id: "gemma-4-e2b-it-q4")!
        let gemma4b = LocalLlmCatalog.entry(id: "gemma-4-e4b-it-q2xl")!
        let bge = LocalLlmCatalog.entry(id: "bge-small-en-v1.5")!

        // Constrained 6 GB device: fits Gemma 4 E2B at 4096 ctx, rejects E4B.
        let fit6GB = LocalLlmCatalog.deviceFit(for: gemma2b, totalRamMb: 6_144, freeDiskMb: 10_000)
        XCTAssertTrue(fit6GB.fits)
        XCTAssertEqual(fit6GB.ramTier, .constrained)
        XCTAssertEqual(fit6GB.recommendedContextTokens, 4_096)

        let fitE4B6GB = LocalLlmCatalog.deviceFit(for: gemma4b, totalRamMb: 6_144, freeDiskMb: 10_000)
        XCTAssertFalse(fitE4B6GB.fits)
        XCTAssertFalse(fitE4B6GB.fitsRam)
        XCTAssertTrue(fitE4B6GB.fitsDisk)

        // Standard 8 GB device: 8192 ctx.
        let fit8GB = LocalLlmCatalog.deviceFit(for: gemma2b, totalRamMb: 8_192, freeDiskMb: 10_000)
        XCTAssertTrue(fit8GB.fits)
        XCTAssertEqual(fit8GB.ramTier, .standard)
        XCTAssertEqual(fit8GB.recommendedContextTokens, 8_192)

        // High 16 GB device: 16384 ctx for chat, 512 ctx preserved for embedding.
        let fit16GB = LocalLlmCatalog.deviceFit(for: gemma2b, totalRamMb: 16_384, freeDiskMb: 50_000)
        XCTAssertEqual(fit16GB.ramTier, .high)
        XCTAssertEqual(fit16GB.recommendedContextTokens, 16_384)

        let fitBge = LocalLlmCatalog.deviceFit(for: bge, totalRamMb: 16_384, freeDiskMb: 50_000)
        XCTAssertTrue(fitBge.fits)
        XCTAssertEqual(fitBge.recommendedContextTokens, 512)

        // Insufficient disk check.
        let lowDisk = LocalLlmCatalog.deviceFit(for: gemma2b, totalRamMb: 16_384, freeDiskMb: 1_000)
        XCTAssertFalse(lowDisk.fits)
        XCTAssertTrue(lowDisk.fitsRam)
        XCTAssertFalse(lowDisk.fitsDisk)

        // Host RAM & storage root sanity check.
        XCTAssertGreaterThan(LocalLlmCatalog.physicalMemoryMb(), 0)
        XCTAssertTrue(LocalLlmCatalog.defaultModelsDirectory().path.hasSuffix("ElizaLocalModels"))
    }

    // MARK: - 2. Streaming SHA-256 & Resumable Downloader

    func testStreamingSHA256VerificationAndMismatchRejection() throws {
        let sampleURL = tempDir.appendingPathComponent("sample.gguf")
        let payload = Data("eliza-apple-metal-gguf-payload-v1".utf8)
        try payload.write(to: sampleURL)

        let expectedHash = SHA256.hash(data: payload).map { String(format: "%02x", $0) }.joined()
        let computed = try LocalModelDownloader.computeSHA256(fileURL: sampleURL, chunkSize: 8)
        XCTAssertEqual(computed, expectedHash)

        XCTAssertNoThrow(
            try LocalModelDownloader.verifyFile(
                at: sampleURL,
                expectedSHA256: expectedHash,
                expectedSizeBytes: Int64(payload.count)
            )
        )

        XCTAssertThrowsError(
            try LocalModelDownloader.verifyFile(
                at: sampleURL,
                expectedSHA256: String(repeating: "0", count: 64),
                expectedSizeBytes: Int64(payload.count)
            )
        ) { error in
            guard case LocalModelDownloadError.checksumMismatch = error else {
                XCTFail("Expected checksumMismatch, got \(error)")
                return
            }
        }

        XCTAssertThrowsError(
            try LocalModelDownloader.verifyFile(
                at: sampleURL,
                expectedSHA256: expectedHash,
                expectedSizeBytes: Int64(payload.count + 1)
            )
        ) { error in
            guard case LocalModelDownloadError.fileSizeMismatch = error else {
                XCTFail("Expected fileSizeMismatch, got \(error)")
                return
            }
        }
    }

    func testResumableDownloadAndSHA256Promotion() async throws {
        let mockPayload = Data((0..<4096).map { UInt8($0 & 0xFF) })
        let expectedHash = SHA256.hash(data: mockPayload).map { String(format: "%02x", $0) }.joined()
        let mockURL = URL(string: "https://mock.eliza.local/test-model.gguf")!
        MockDownloadURLProtocol.register(url: mockURL, data: mockPayload)

        let entry = LocalLlmCatalogEntry(
            id: "test-mock-model",
            displayName: "Mock Model",
            family: .gemma4,
            role: .chat,
            license: "Apache-2.0",
            repo: "eliza/mock",
            fileName: "mock.gguf",
            url: mockURL,
            sizeBytes: Int64(mockPayload.count),
            sha256: expectedHash,
            minRamMb: 512,
            contextLength: 2048,
            recommended: false,
            optionalArtifacts: [],
            description: "Unit test fixture"
        )

        // Pre-seed the first 1024 bytes into `.partial` to exercise HTTP Range resume.
        let partialURL = LocalLlmCatalog.partialFileURL(for: entry, baseDirectory: tempDir)
        try FileManager.default.createDirectory(
            at: partialURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try mockPayload.prefix(1024).write(to: partialURL)

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockDownloadURLProtocol.self]
        let session = URLSession(configuration: config)
        let downloader = LocalModelDownloader(baseDirectory: tempDir, session: session)

        final class ProgressCollector: @unchecked Sendable {
            private let lock = NSLock()
            var states: [LocalDownloadState] = []
            func append(_ state: LocalDownloadState) {
                lock.lock()
                states.append(state)
                lock.unlock()
            }
        }
        let collector = ProgressCollector()

        let finalURL = try await downloader.download(entry: entry, enforceDiskCheck: false) { progress in
            collector.append(progress.state)
        }

        XCTAssertTrue(FileManager.default.fileExists(atPath: finalURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: partialURL.path))
        XCTAssertEqual(try Data(contentsOf: finalURL), mockPayload)
        XCTAssertEqual(MockDownloadURLProtocol.rangeHeaders(), ["bytes=1024-"])
        XCTAssertTrue(collector.states.contains(.verifying))
        XCTAssertEqual(collector.states.last, .completed)
    }

    // MARK: - 3. Gemma 4 & Qwen 3.5 Chat Template & Tool-Call Parsing

    func testGemma4PromptFormattingAndToolCallParsing() {
        let tool = LocalToolSpec(
            name: "search_memory",
            description: "Search personal memories",
            parameters: [
                "type": "object",
                "properties": ["query": ["type": "string"]],
            ]
        )
        let messages = [
            LocalChatMessage(role: "system", content: "You are Alpha."),
            LocalChatMessage(role: "user", content: "Find my ramen receipt"),
        ]

        let prompt = LocalChatTemplate.formatPrompt(
            familyOrModelId: "gemma-4-e2b-it-q4",
            messages: messages,
            tools: [tool]
        )
        XCTAssertTrue(prompt.contains("<start_of_turn>system\nYou are Alpha."))
        XCTAssertTrue(prompt.contains("<|tool_declaration>declaration:search_memory"))
        XCTAssertTrue(prompt.contains("<start_of_turn>user\nFind my ramen receipt<end_of_turn>"))
        XCTAssertTrue(prompt.hasSuffix("<start_of_turn>model\n"))
        XCTAssertEqual(LocalChatTemplate.stopSequences(for: "gemma-4-e2b-it-q4"), ["<end_of_turn>", "<eos>"])

        // Wrapped Gemma 4 tool call with thought block + Gemma special quotes + unquoted keys.
        let rawWrapped = """
        <|thought|>Let me search the user's receipts first.<|thought|>
        <|tool_call>call:search_memory{query:<|"|>ramen receipt<|"|>,limit:5}<tool_call|>
        <end_of_turn>trailing garbage
        """
        let parsedWrapped = LocalChatTemplate.parseOutput(
            familyOrModelId: "gemma-4-e2b-it-q4",
            rawOutput: rawWrapped,
            promptTokens: 42,
            completionTokens: 18
        )
        XCTAssertEqual(parsedWrapped.text, "")
        XCTAssertEqual(parsedWrapped.finishReason, "tool_calls")
        XCTAssertEqual(parsedWrapped.usage, LocalTokenUsage(promptTokens: 42, completionTokens: 18, totalTokens: 60))
        XCTAssertEqual(parsedWrapped.toolCalls.count, 1)
        XCTAssertEqual(parsedWrapped.toolCalls[0].name, "search_memory")
        let args = parsedWrapped.toolCalls[0].decodedArguments()
        XCTAssertEqual(args["query"] as? String, "ramen receipt")
        XCTAssertEqual(args["limit"] as? Int, 5)

        // Direct Gemma 4 call syntax `<|call:name{...}|>`.
        let rawDirect = #"Checking now. <|call:get_weather{"city":"Tokyo"}|>"#
        let parsedDirect = LocalChatTemplate.parseOutput(familyOrModelId: "gemma4", rawOutput: rawDirect)
        XCTAssertEqual(parsedDirect.text, "Checking now.")
        XCTAssertEqual(parsedDirect.toolCalls.count, 1)
        XCTAssertEqual(parsedDirect.toolCalls[0].name, "get_weather")
        XCTAssertEqual(parsedDirect.toolCalls[0].decodedArguments()["city"] as? String, "Tokyo")
    }

    func testQwen35PromptFormattingThinkStrippingAndToolCallParsing() {
        let tool = LocalToolSpec(
            name: "get_receipt_spending",
            description: "Sum receipts",
            parameters: ["type": "object", "properties": ["merchant": ["type": "string"]]]
        )
        let prompt = LocalChatTemplate.formatPrompt(
            familyOrModelId: "qwen3.5-4b-q4",
            messages: [
                LocalChatMessage(role: "system", content: "Be concise."),
                LocalChatMessage(role: "user", content: "How much at Zara?"),
            ],
            tools: [tool]
        )
        XCTAssertTrue(prompt.contains("<|im_start|>system\nBe concise."))
        XCTAssertTrue(prompt.contains("# Tools\n<tools>"))
        XCTAssertTrue(prompt.contains("<|im_start|>user\nHow much at Zara?<|im_end|>"))
        XCTAssertTrue(prompt.hasSuffix("<|im_start|>assistant\n"))
        XCTAssertEqual(LocalChatTemplate.stopSequences(for: "qwen3.5-4b-q4"), ["<|im_end|>", "<|endoftext|>"])

        // Qwen JSON <tool_call> + <think> block.
        let rawJsonCall = """
        <think>The user wants Zara spending. Call get_receipt_spending.</think>
        <tool_call>
        {"name": "get_receipt_spending", "arguments": {"merchant": "Zara"}}
        </tool_call><|im_end|>
        """
        let parsedJson = LocalChatTemplate.parseOutput(familyOrModelId: "qwen3.5-4b-q4", rawOutput: rawJsonCall)
        XCTAssertEqual(parsedJson.text, "")
        XCTAssertEqual(parsedJson.finishReason, "tool_calls")
        XCTAssertEqual(parsedJson.toolCalls.count, 1)
        XCTAssertEqual(parsedJson.toolCalls[0].name, "get_receipt_spending")
        XCTAssertEqual(parsedJson.toolCalls[0].decodedArguments()["merchant"] as? String, "Zara")

        // Qwen XML <function=...> + <parameter=...> with typed primitives.
        let rawXmlCall = """
        <think>Need two parameters.</think>
        Sure, checking now.
        <tool_call>
        <function=set_alarm>
        <parameter=hour>7</parameter>
        <parameter=enabled>true</parameter>
        <parameter=label>
        Morning Run
        </parameter>
        </function>
        </tool_call>
        """
        let parsedXml = LocalChatTemplate.parseOutput(familyOrModelId: "qwen35", rawOutput: rawXmlCall)
        XCTAssertEqual(parsedXml.text, "Sure, checking now.")
        XCTAssertEqual(parsedXml.toolCalls.count, 1)
        XCTAssertEqual(parsedXml.toolCalls[0].name, "set_alarm")
        let xmlArgs = parsedXml.toolCalls[0].decodedArguments()
        XCTAssertEqual(xmlArgs["hour"] as? Int, 7)
        XCTAssertEqual(xmlArgs["enabled"] as? Bool, true)
        XCTAssertEqual(xmlArgs["label"] as? String, "Morning Run")

        // Allowed tool allowlist rejects unlisted tool calls.
        let filtered = LocalChatTemplate.parseOutput(
            familyOrModelId: "qwen35",
            rawOutput: rawJsonCall,
            allowedToolNames: ["different_tool"]
        )
        XCTAssertTrue(filtered.toolCalls.isEmpty)
        XCTAssertEqual(filtered.finishReason, "stop")
    }

    // MARK: - 4. Real ElizaLlama.xcframework Metal C API Linkage & Backend Smoke Test

    func testElizaLlamaXCFrameworkBackendInitAndMetalCapabilities() {
        let caps = LlamaMetalEngine.backendCapabilities()
        #if canImport(ElizaLlama)
        XCTAssertTrue(LlamaMetalEngine.isNativeEngineLinked)
        XCTAssertTrue(caps.nativeEngineLinked)
        XCTAssertGreaterThanOrEqual(caps.maxDevices, 1, "Expected at least one ggml compute device")
        XCTAssertTrue(caps.supportsGPUOffload, "Expected Apple Metal GPU offload support in ElizaLlama.xcframework")
        XCTAssertFalse(caps.engineVersion.isEmpty)
        XCTAssertFalse(caps.systemInfo.isEmpty)

        // Direct C-API smoke test matching llama.h symbols.
        llama_backend_init()
        XCTAssertGreaterThanOrEqual(llama_max_devices(), 1)
        XCTAssertTrue(llama_supports_gpu_offload())
        #else
        XCTAssertFalse(LlamaMetalEngine.isNativeEngineLinked)
        XCTAssertFalse(caps.nativeEngineLinked)
        #endif
    }

    @MainActor
    func testCoordinatorStatusCatalogAndLifecycleGuards() async {
        let coordinator = LocalInferenceCoordinator(baseDirectory: tempDir)
        let status = coordinator.status()
        XCTAssertEqual(status.engineLinked, LlamaMetalEngine.isNativeEngineLinked)
        XCTAssertEqual(status.activeStatus, "idle")
        XCTAssertNil(status.activeModelId)
        XCTAssertGreaterThan(status.deviceRamMb, 0)

        let snapshot = coordinator.catalog()
        XCTAssertEqual(snapshot.models.count, 4)
        XCTAssertEqual(snapshot.defaultModelId, "gemma-4-e2b-it-q4")

        // Activating an uninstalled model fails cleanly.
        do {
            _ = try await coordinator.activate(modelId: "gemma-4-e2b-it-q4")
            XCTFail("Expected modelNotInstalled error")
        } catch let err as LocalInferenceCoordinatorError {
            XCTAssertEqual(err, .modelNotInstalled("gemma-4-e2b-it-q4"))
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        // Generating without an active model fails cleanly.
        do {
            _ = try await coordinator.generateStream(systemPrompt: "sys", prompt: "hi")
            XCTFail("Expected noActiveModel error")
        } catch let err as LocalInferenceCoordinatorError {
            XCTAssertEqual(err, .noActiveModel)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }

        await coordinator.abort(streamId: "non-existent")
        await coordinator.unload()
        XCTAssertEqual(coordinator.status().activeStatus, "idle")
    }

    // MARK: - 5. Multi-Step Tool Role Formatting (Qwen 3.5 & Gemma 4)

    func testMultiStepToolRoleFormattingForQwen35AndGemma4() {
        let tools = [
            LocalToolSpec(
                name: "NOTES_CREATE",
                description: "Create a note",
                parameters: [
                    "type": "object",
                    "properties": ["title": ["type": "string"], "body": ["type": "string"]],
                ]
            ),
            LocalToolSpec(
                name: "VIEWS",
                description: "Open a view",
                parameters: [
                    "type": "object",
                    "properties": ["viewId": ["type": "string"]],
                ]
            ),
        ]

        let messages = [
            LocalChatMessage(role: "system", content: "You are Alpha."),
            LocalChatMessage(role: "user", content: "Save a Groceries note with Milk and open Notes"),
            LocalChatMessage(
                role: "assistant",
                content: "",
                toolCalls: [
                    LocalToolCall(id: "c1", name: "NOTES_CREATE", argumentsJSON: #"{"body":"Milk","title":"Groceries"}"#),
                    LocalToolCall(id: "c2", name: "VIEWS", argumentsJSON: #"{"viewId":"notes"}"#),
                ]
            ),
            LocalChatMessage(role: "tool", content: #"{"ok":true,"id":"note-1"}"#, name: "NOTES_CREATE", toolCallId: "c1"),
            LocalChatMessage(role: "tool", content: #"{"ok":true,"viewId":"notes"}"#, name: "VIEWS", toolCallId: "c2"),
        ]

        // Gemma 4 multi-step tool chaining groups consecutive tool responses in one user turn.
        let gemmaPrompt = LocalChatTemplate.formatPrompt(
            familyOrModelId: "gemma-4-e2b-it-q4",
            messages: messages,
            tools: tools
        )
        XCTAssertTrue(gemmaPrompt.contains(#"<start_of_turn>model\n<|tool_call>call:NOTES_CREATE{"body":"Milk","title":"Groceries"}<tool_call|><|tool_call>call:VIEWS{"viewId":"notes"}<tool_call|><end_of_turn>"#.replacingOccurrences(of: "\\n", with: "\n")))
        XCTAssertTrue(gemmaPrompt.contains("<start_of_turn>user\n<|tool_response>response:NOTES_CREATE{result:"))
        XCTAssertTrue(gemmaPrompt.contains("\n<|tool_response>response:VIEWS{result:"))
        XCTAssertEqual(gemmaPrompt.components(separatedBy: "<start_of_turn>user\n").count - 1, 2)
        XCTAssertTrue(gemmaPrompt.hasSuffix("<start_of_turn>model\n"))

        // Qwen 3.5 multi-step tool chaining groups consecutive tool responses into one `<|im_start|>user` turn with tool names.
        let qwenPrompt = LocalChatTemplate.formatPrompt(
            familyOrModelId: "qwen3.5-4b-q4",
            messages: messages,
            tools: tools
        )
        XCTAssertTrue(qwenPrompt.contains("<|im_start|>assistant\n<tool_call>\n{\"name\":\"NOTES_CREATE\",\"arguments\":{\"body\":\"Milk\",\"title\":\"Groceries\"}}\n</tool_call>\n<tool_call>\n{\"name\":\"VIEWS\",\"arguments\":{\"viewId\":\"notes\"}}\n</tool_call><|im_end|>"))
        XCTAssertTrue(qwenPrompt.contains("<|im_start|>user\n<tool_response>\n{\"name\":\"NOTES_CREATE\",\"content\":{\"ok\":true,\"id\":\"note-1\"}}\n</tool_response>\n<tool_response>\n{\"name\":\"VIEWS\",\"content\":{\"ok\":true,\"viewId\":\"notes\"}}\n</tool_response><|im_end|>"))
        XCTAssertEqual(qwenPrompt.components(separatedBy: "<|im_start|>user\n").count - 1, 2)
        XCTAssertTrue(qwenPrompt.hasSuffix("<|im_start|>assistant\n"))

        // Qwen tool result without name preserves raw content directly.
        let unnamedQwenPrompt = LocalChatTemplate.formatPrompt(
            familyOrModelId: "qwen35",
            messages: [
                LocalChatMessage(role: "user", content: "Check clock"),
                LocalChatMessage(role: "tool", content: "2 active timers"),
            ],
            tools: tools
        )
        XCTAssertTrue(unnamedQwenPrompt.contains("<|im_start|>user\n<tool_response>\n2 active timers\n</tool_response><|im_end|>"))
    }

    // MARK: - 6. Concurrent Dual-Slot Chat + Embedding Coordinator & Greedy Sampling

    func testGreedySamplingTemperatureHandling() {
        XCTAssertTrue(LlamaMetalEngine.shouldUseGreedySampling(temperature: 0.0))
        XCTAssertTrue(LlamaMetalEngine.shouldUseGreedySampling(temperature: -0.25))
        XCTAssertTrue(LlamaMetalEngine.shouldUseGreedySampling(temperature: 0.005))
        XCTAssertTrue(LlamaMetalEngine.shouldUseGreedySampling(temperature: .nan))
        XCTAssertFalse(LlamaMetalEngine.shouldUseGreedySampling(temperature: 0.2))
        XCTAssertFalse(LlamaMetalEngine.shouldUseGreedySampling(temperature: 0.8))
    }

    @MainActor
    func testCoordinatorIndependentChatAndEmbeddingSlotsDoNotClobberEachOther() async throws {
        actor MockInferenceBackend: LocalInferenceBackend {
            var loaded: LoadedLlamaModelInfo?
            var loadHistory: [String] = []
            var unloadCount: Int = 0
            var lastTemperature: Double?
            var embedCallCount: Int = 0
            var cannedRawOutput: String = ""
            var cannedEmbedding: [Float] = []

            init(cannedRawOutput: String = "", cannedEmbedding: [Float] = []) {
                self.cannedRawOutput = cannedRawOutput
                self.cannedEmbedding = cannedEmbedding
            }

            func currentModel() -> LoadedLlamaModelInfo? { loaded }

            func loadModel(
                path: String,
                modelId: String,
                family: LocalModelFamily,
                role: LocalModelRole,
                contextLength: Int,
                gpuLayers: Int32?
            ) throws -> LoadedLlamaModelInfo {
                let info = LoadedLlamaModelInfo(
                    modelId: modelId,
                    filePath: path,
                    family: family,
                    role: role,
                    contextLength: contextLength,
                    gpuLayers: gpuLayers ?? 99,
                    embeddingDimensions: role == .embedding ? 384 : 2048
                )
                loaded = info
                loadHistory.append(modelId)
                return info
            }

            func unload() {
                unloadCount += 1
                loaded = nil
            }

            func generateStream(
                prompt: String,
                stopSequences: [String],
                maxTokens: Int,
                temperature: Double,
                topP: Double,
                topK: Int,
                abortFlag: LlamaAbortFlag?,
                onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)?
            ) async throws -> LlamaRawGenerationResult {
                guard loaded != nil else { throw LlamaMetalEngineError.modelNotLoaded }
                lastTemperature = temperature
                if !cannedRawOutput.isEmpty {
                    await onDelta?(cannedRawOutput, cannedRawOutput)
                }
                return LlamaRawGenerationResult(
                    rawText: cannedRawOutput,
                    promptTokens: 32,
                    completionTokens: 12,
                    aborted: false,
                    stoppedBySequence: false
                )
            }

            func embed(text: String) throws -> [Float] {
                guard loaded != nil else { throw LlamaMetalEngineError.modelNotLoaded }
                embedCallCount += 1
                return LlamaMetalEngine.l2Normalize(cannedEmbedding)
            }

            func metrics() -> (loads: [String], unloads: Int, lastTemp: Double?, embeds: Int) {
                (loadHistory, unloadCount, lastTemperature, embedCallCount)
            }
        }

        // Pre-stage local GGUF placeholders for chat models + bge-small-en-v1.5 + PII detector.
        for modelId in ["qwen3.5-4b-q4", "gemma-4-e2b-it-q4", "bge-small-en-v1.5", "nym-pii-multilingual-small"] {
            let entry = try XCTUnwrap(LocalLlmCatalog.entry(id: modelId))
            let fileURL = LocalLlmCatalog.modelFileURL(for: entry, baseDirectory: tempDir)
            try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("gguf-fixture-\(modelId)".utf8).write(to: fileURL)
        }

        var unit384 = [Float](repeating: 0, count: 384)
        unit384[0] = 3.0
        unit384[1] = 4.0

        let chatBackend = MockInferenceBackend(
            cannedRawOutput: #"<tool_call>{"name":"VIEWS","arguments":{"viewId":"notes"}}</tool_call>"#
        )
        let embedBackend = MockInferenceBackend(cannedEmbedding: unit384)
        let piiBackend = MockInferenceBackend()

        let coordinator = LocalInferenceCoordinator(
            baseDirectory: tempDir,
            chatBackend: chatBackend,
            embeddingBackend: embedBackend,
            piiBackend: piiBackend
        )

        // 1. Activate chat model Qwen 3.5 4B.
        _ = try await coordinator.activate(modelId: "qwen3.5-4b-q4", verifyChecksum: false)
        XCTAssertEqual(coordinator.activeModelId, "qwen3.5-4b-q4")
        XCTAssertNil(coordinator.activeEmbeddingModelId)
        XCTAssertEqual(coordinator.status().activeModelId, "qwen3.5-4b-q4")
        XCTAssertNil(coordinator.status().activeEmbeddingModelId)
        XCTAssertEqual(coordinator.catalog().activeModelId, "qwen3.5-4b-q4")
        XCTAssertNil(coordinator.catalog().activeEmbeddingModelId)

        // 2. Activate bge-small-en-v1.5 — MUST NOT unload Qwen 3.5 4B!
        _ = try await coordinator.activate(modelId: "bge-small-en-v1.5", verifyChecksum: false)
        XCTAssertEqual(coordinator.activeModelId, "qwen3.5-4b-q4")
        XCTAssertEqual(coordinator.activeEmbeddingModelId, "bge-small-en-v1.5")
        let dualStatus = coordinator.status()
        XCTAssertEqual(dualStatus.activeModelId, "qwen3.5-4b-q4")
        XCTAssertEqual(dualStatus.activeEmbeddingModelId, "bge-small-en-v1.5")
        XCTAssertEqual(dualStatus.loadedEmbeddingModelId, "bge-small-en-v1.5")
        XCTAssertEqual(dualStatus.activeEmbeddingStatus, "ready")
        let dualCatalog = coordinator.catalog()
        XCTAssertEqual(dualCatalog.activeModelId, "qwen3.5-4b-q4")
        XCTAssertEqual(dualCatalog.activeEmbeddingModelId, "bge-small-en-v1.5")
        let chatMetricsAfterEmbedLoad = await chatBackend.metrics()
        XCTAssertEqual(chatMetricsAfterEmbedLoad.unloads, 0)

        // 3. Greedy temperature 0 tool-call generation uses chatBackend without disturbing embedding slot.
        let completion = try await coordinator.generateStream(
            messages: [LocalChatMessage(role: "user", content: "Open notes")],
            tools: [LocalToolSpec(name: "VIEWS", description: "Open view", parameters: ["type": "object"])],
            temperature: 0.0
        )
        XCTAssertEqual(completion.finishReason, "tool_calls")
        XCTAssertEqual(completion.toolCalls.first?.name, "VIEWS")
        XCTAssertEqual(coordinator.activeEmbeddingModelId, "bge-small-en-v1.5")
        let chatMetricsAfterGen = await chatBackend.metrics()
        XCTAssertEqual(chatMetricsAfterGen.lastTemp, 0.0)

        // 4. Switching chat model to Gemma 4 E2B keeps bge-small-en-v1.5 resident!
        _ = try await coordinator.activate(modelId: "gemma-4-e2b-it-q4", verifyChecksum: false)
        XCTAssertEqual(coordinator.activeModelId, "gemma-4-e2b-it-q4")
        XCTAssertEqual(coordinator.activeEmbeddingModelId, "bge-small-en-v1.5")
        let embedMetricsAfterChatSwitch = await embedBackend.metrics()
        XCTAssertEqual(embedMetricsAfterChatSwitch.unloads, 0)

        // 5. embed(text:) routes to embeddingBackend and returns 384-d L2-normalized vector.
        let vec = try await coordinator.embed(text: "find my ramen receipts")
        XCTAssertEqual(vec.count, 384)
        XCTAssertEqual(vec[0], 0.6, accuracy: 1e-5)
        XCTAssertEqual(vec[1], 0.8, accuracy: 1e-5)

        // 6. unloadChat() leaves bge-small-en-v1.5 warm; unloadEmbedding() + embed() auto-loads bge-small from disk!
        await coordinator.unloadChat()
        XCTAssertNil(coordinator.activeModelId)
        XCTAssertEqual(coordinator.activeEmbeddingModelId, "bge-small-en-v1.5")

        await coordinator.unloadEmbedding()
        XCTAssertNil(coordinator.activeEmbeddingModelId)

        let autoLoadedVec = try await coordinator.embed(text: "auto load bge small")
        XCTAssertEqual(autoLoadedVec.count, 384)
        XCTAssertEqual(coordinator.activeEmbeddingModelId, "bge-small-en-v1.5")
        XCTAssertEqual(coordinator.status().activeEmbeddingModelId, "bge-small-en-v1.5")

        // 7. Deleting bge-small unloads ONLY the embedding slot, leaving active chat model untouched.
        _ = try await coordinator.activate(modelId: "qwen3.5-4b-q4", verifyChecksum: false)
        try await coordinator.delete(modelId: "bge-small-en-v1.5")
        XCTAssertEqual(coordinator.activeModelId, "qwen3.5-4b-q4")
        XCTAssertNil(coordinator.activeEmbeddingModelId)

        // 8. PII slot loads and unloads independently without disturbing active chat model.
        XCTAssertNil(coordinator.activePiiModelId)
        let piiWarmed = await coordinator.ensurePiiModelLoaded(verifyChecksum: false)
        XCTAssertTrue(piiWarmed)
        XCTAssertEqual(coordinator.activePiiModelId, "nym-pii-multilingual-small")
        XCTAssertEqual(coordinator.activeModelId, "qwen3.5-4b-q4")
        await coordinator.unloadPii()
        XCTAssertNil(coordinator.activePiiModelId)
        XCTAssertEqual(coordinator.activeModelId, "qwen3.5-4b-q4")
        let piiMetrics = await piiBackend.metrics()
        XCTAssertEqual(piiMetrics.loads, ["nym-pii-multilingual-small"])
        XCTAssertEqual(piiMetrics.unloads, 1)
    }
}

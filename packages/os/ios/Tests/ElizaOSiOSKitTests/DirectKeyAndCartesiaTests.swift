import Foundation
import XCTest
@testable import ElizaOSBridges

// MARK: - Test Helpers (In-Memory Secret Store, Mock URLProtocol, Synthetic WAV)

private final class InMemoryDirectSecretStore: DirectSecretStore, @unchecked Sendable {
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

private final class MockDirectURLProtocol: URLProtocol, @unchecked Sendable {
    struct ResponsePlan {
        let statusCode: Int
        let headers: [String: String]
        let chunks: [Data]
        let chunkDelayNs: UInt64
        let error: Error?
        let redirect: URL?

        init(
            statusCode: Int = 200,
            headers: [String: String] = ["Content-Type": "application/json"],
            chunks: [Data] = [],
            chunkDelayNs: UInt64 = 0,
            error: Error? = nil,
            redirect: URL? = nil
        ) {
            self.statusCode = statusCode
            self.headers = headers
            self.chunks = chunks
            self.chunkDelayNs = chunkDelayNs
            self.error = error
            self.redirect = redirect
        }
    }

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

    private static let lock = NSLock()
    private static var handler: ((CapturedRequest) -> ResponsePlan)?
    private static var recorded: [CapturedRequest] = []

    private let stateLock = NSLock()
    private var cancelled = false

    private func deliverIfActive(_ action: (URLProtocolClient) -> Void) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !cancelled, let client = self.client else { return false }
        action(client)
        return true
    }

    static func reset(handler: @escaping (CapturedRequest) -> ResponsePlan) {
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

    static func capturedRequests() -> [CapturedRequest] {
        lock.lock()
        defer { lock.unlock() }
        return recorded
    }

    static func makeSession() -> URLSession {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockDirectURLProtocol.self]
        return URLSession(configuration: config)
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        let body = Self.extractBody(from: request)
        let captured = CapturedRequest(
            url: request.url,
            method: request.httpMethod,
            headers: request.allHTTPHeaderFields ?? [:],
            bodyData: body
        )

        Self.lock.lock()
        Self.recorded.append(captured)
        let activeHandler = Self.handler
        Self.lock.unlock()

        guard let activeHandler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }

        let plan = activeHandler(captured)
        if let error = plan.error {
            _ = deliverIfActive { $0.urlProtocol(self, didFailWithError: error) }
            return
        }

        let response = HTTPURLResponse(
            url: request.url ?? URL(string: "https://example.invalid")!,
            statusCode: plan.statusCode,
            httpVersion: "HTTP/1.1",
            headerFields: plan.headers
        )!
        if let redirect = plan.redirect {
            var next = request
            next.url = redirect
            _ = deliverIfActive { $0.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response) }
        }
        guard deliverIfActive({ $0.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed) }) else {
            return
        }

        if plan.chunkDelayNs == 0 {
            for chunk in plan.chunks {
                guard deliverIfActive({ $0.urlProtocol(self, didLoad: chunk) }) else { return }
            }
            _ = deliverIfActive { $0.urlProtocolDidFinishLoading(self) }
        } else {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                guard let self else { return }
                for chunk in plan.chunks {
                    guard self.deliverIfActive({ $0.urlProtocol(self, didLoad: chunk) }) else { return }
                    Thread.sleep(forTimeInterval: Double(plan.chunkDelayNs) / 1_000_000_000.0)
                }
                _ = self.deliverIfActive { $0.urlProtocolDidFinishLoading(self) }
            }
        }
    }

    override func stopLoading() {
        stateLock.lock()
        cancelled = true
        stateLock.unlock()
    }

    private static func extractBody(from request: URLRequest) -> Data? {
        if let direct = request.httpBody {
            return direct
        }
        guard let stream = request.httpBodyStream else {
            return nil
        }
        stream.open()
        defer { stream.close() }
        var data = Data()
        let bufferSize = 4096
        var buffer = [UInt8](repeating: 0, count: bufferSize)
        while stream.hasBytesAvailable {
            let read = stream.read(&buffer, maxLength: bufferSize)
            if read > 0 {
                data.append(buffer, count: read)
            } else {
                break
            }
        }
        return data.isEmpty ? nil : data
    }
}

private final class SynchronizedDeltas: @unchecked Sendable {
    private let lock = NSLock()
    private var entries: [(delta: String, accumulated: String)] = []

    func append(delta: String, accumulated: String) {
        lock.lock()
        entries.append((delta, accumulated))
        lock.unlock()
    }

    func snapshot() -> [(delta: String, accumulated: String)] {
        lock.lock()
        defer { lock.unlock() }
        return entries
    }
}

/// Generates a minimal, valid 24 kHz 16-bit mono PCM WAV buffer for offline Cartesia playback tests.
private func makeSyntheticSilentWav(sampleRate: UInt32 = 24_000, durationMs: Int = 50) -> Data {
    let numChannels: UInt16 = 1
    let bitsPerSample: UInt16 = 16
    let numSamples = max(1, (Int(sampleRate) * durationMs) / 1000)
    let dataSize = UInt32(numSamples * Int(numChannels) * Int(bitsPerSample / 8))
    let riffChunkSize = 36 + dataSize
    let byteRate = sampleRate * UInt32(numChannels) * UInt32(bitsPerSample / 8)
    let blockAlign = numChannels * (bitsPerSample / 8)

    var data = Data(capacity: Int(44 + dataSize))
    func appendLE<T: FixedWidthInteger>(_ value: T) {
        var le = value.littleEndian
        withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    data.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // "RIFF"
    appendLE(riffChunkSize)
    data.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // "WAVE"
    data.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // "fmt "
    appendLE(UInt32(16)) // PCM fmt chunk size
    appendLE(UInt16(1))  // PCM format
    appendLE(numChannels)
    appendLE(sampleRate)
    appendLE(byteRate)
    appendLE(blockAlign)
    appendLE(bitsPerSample)
    data.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // "data"
    appendLE(dataSize)
    data.append(Data(count: Int(dataSize))) // silent PCM frames
    return data
}

// MARK: - Unit & Live Cerebras Tests

final class DirectKeyAndCartesiaTests: XCTestCase {
    private var defaultsSuiteName: String!
    private var ephemeralDefaults: UserDefaults!

    override func setUp() {
        super.setUp()
        defaultsSuiteName = "ai.elizaos.tests.directkey.\(UUID().uuidString)"
        ephemeralDefaults = UserDefaults(suiteName: defaultsSuiteName)!
        MockDirectURLProtocol.clear()
    }

    override func tearDown() {
        MockDirectURLProtocol.clear()
        if let suite = defaultsSuiteName {
            UserDefaults.standard.removePersistentDomain(forName: suite)
        }
        ephemeralDefaults = nil
        defaultsSuiteName = nil
        super.tearDown()
    }

    func testAgentProxyKeepsRoutesAndAuthorizationOnEachExplicitOrigin() async throws {
        let session = MockDirectURLProtocol.makeSession()
        let first = try ElizaCloudAgentProxy(baseURL: XCTUnwrap(URL(string: "https://first.example.test/agent/")), session: session)
        let second = try ElizaCloudAgentProxy(baseURL: XCTUnwrap(URL(string: "https://second.example.test:8443")), session: session)
        let payload = Data(#"{"prompt":"hello"}"#.utf8)
        MockDirectURLProtocol.reset { _ in
            .init(statusCode: 201, headers: ["Content-Type": "text/plain"], chunks: [Data("accepted".utf8)])
        }
        let posted = try await first.forward(.init(
            path: "turns/latest?search=tea%20time&day=2",
            method: "POST",
            headers: ["Authorization": "Bearer fixture-first-host", "Content-Type": "application/json"],
            body: payload
        ))
        let read = try await second.forward(.init(path: "/status?limit=2"))
        let requests = MockDirectURLProtocol.capturedRequests()
        XCTAssertEqual(requests.map { $0.url?.absoluteString }, [
            "https://first.example.test/agent/turns/latest?search=tea%20time&day=2",
            "https://second.example.test:8443/status?limit=2",
        ])
        XCTAssertEqual(requests.map(\.method), ["POST", "GET"])
        XCTAssertEqual(requests.map { $0.headers["Authorization"] }, ["Bearer fixture-first-host", nil])
        XCTAssertEqual(requests.map(\.bodyData), [payload, nil])
        XCTAssertEqual([posted.status, read.status], [201, 201])
        XCTAssertEqual([posted.body, read.body], ["accepted", "accepted"])
        XCTAssertEqual(posted.headers.first { $0.key.lowercased() == "content-type" }?.value, "text/plain")
    }

    func testAgentProxyDeclinesForeignRoutesAndRedirectsBeforeContactingThem() async throws {
        let session = MockDirectURLProtocol.makeSession()
        let foreign = try XCTUnwrap(URL(string: "https://second.example.test/receiver"))
        let first = try ElizaCloudAgentProxy(baseURL: XCTUnwrap(URL(string: "https://first.example.test")), session: session)
        for raw in ["http://first.example.test", "https://first.example.test?configuration=bad", "https://fixture@first.example.test"] {
            let url = try XCTUnwrap(URL(string: raw))
            XCTAssertThrowsError(try ElizaCloudAgentProxy(baseURL: url)) { error in
                XCTAssertEqual((error as? URLError)?.code, .badURL)
            }
        }
        MockDirectURLProtocol.reset { request in
            switch request.url?.path {
            case "/redirect-within":
                return .init(statusCode: 307, redirect: URL(string: "https://first.example.test:443/kept"))
            case "/redirect-outside":
                return .init(statusCode: 307, redirect: foreign)
            default:
                return .init(chunks: [Data("same origin".utf8)])
            }
        }
        let unbound = [
            ElizaAgentRequest(path: foreign.absoluteString),
            ElizaAgentRequest(path: "//second.example.test/receiver"),
            ElizaAgentRequest(path: "/status", headers: ["Host": "second.example.test"]),
        ]
        for request in unbound {
            do {
                _ = try await first.forward(request)
                XCTFail("A foreign route was accepted")
            } catch {
                XCTAssertEqual((error as? URLError)?.code, .badURL)
            }
        }
        let same = try await first.forward(.init(path: "/redirect-within"))
        let blocked = try await first.forward(.init(
            path: "/redirect-outside",
            headers: ["Authorization": "Bearer fixture-first-host"]
        ))
        XCTAssertEqual(same.body, "same origin")
        XCTAssertEqual(blocked.status, 307)
        XCTAssertEqual(MockDirectURLProtocol.capturedRequests().map { $0.url?.path }, [
            "/redirect-within", "/kept", "/redirect-outside",
        ])
        XCTAssertEqual(Set(MockDirectURLProtocol.capturedRequests().compactMap { $0.url?.host }), ["first.example.test"])
    }

    // MARK: - 1. Keychain Native-Only Slots & Key Masking Security

    func testSecureStoreForbidsJsAccessToDirectKeySlotsAndPermitsNativeOnly() throws {
        let store = ElizaSecureStoreCore()
        let slots = [
            ElizaSecureStoreCore.directLlmApiKeySlot,
            ElizaSecureStoreCore.directVoiceApiKeySlot,
        ]

        for slot in slots {
            XCTAssertThrowsError(try store.read(slot: slot)) { error in
                guard case ElizaSecureStoreError.slotForbidden(let rejected) = error else {
                    XCTFail("Expected slotForbidden for \(slot), got \(error)")
                    return
                }
                XCTAssertEqual(rejected, slot)
            }
            XCTAssertThrowsError(try store.write(slot: slot, value: "test-secret-1234")) { error in
                guard case ElizaSecureStoreError.slotForbidden(let rejected) = error else {
                    XCTFail("Expected slotForbidden for \(slot), got \(error)")
                    return
                }
                XCTAssertEqual(rejected, slot)
            }
            XCTAssertThrowsError(try store.remove(slot: slot)) { error in
                guard case ElizaSecureStoreError.slotForbidden(let rejected) = error else {
                    XCTFail("Expected slotForbidden for \(slot), got \(error)")
                    return
                }
                XCTAssertEqual(rejected, slot)
            }

            // Native-only override is permitted without throwing slotForbidden.
            try store.write(slot: slot, value: "csk-native-slot-test-9999", allowNativeOnly: true)
            _ = try store.read(slot: slot, allowNativeOnly: true)
            try store.remove(slot: slot, allowNativeOnly: true)
        }
    }

    func testKeyValidationAndMaskingNeverExposeRawKey() async throws {
        XCTAssertNil(DirectKeySecurity.validateApiKey("short"))
        XCTAssertNil(DirectKeySecurity.validateApiKey("has spaces inside key"))
        XCTAssertNil(DirectKeySecurity.validateApiKey("non-ascii-🔑-key-1234"))
        XCTAssertNil(DirectKeySecurity.validateApiKey(String(repeating: "a", count: 1025)))
        XCTAssertEqual(DirectKeySecurity.validateApiKey("  csk-valid-1234-5678-7f2a\n"), "csk-valid-1234-5678-7f2a")

        XCTAssertEqual(DirectKeySecurity.maskApiKey(nil), "")
        XCTAssertEqual(DirectKeySecurity.maskApiKey(""), "")
        XCTAssertEqual(DirectKeySecurity.maskApiKey("csk-abcd-efgh-ijkl-7f2a"), "csk-...7f2a")
        XCTAssertEqual(DirectKeySecurity.maskApiKey("sk-ant-api03-secretvalue9b1c"), "sk-ant-...9b1c")
        XCTAssertEqual(DirectKeySecurity.maskApiKey("sk-or-v1-secretvalue4455"), "sk-or-...4455")

        let secretStore = InMemoryDirectSecretStore()
        let coordinator = DirectLlmCoordinator(
            session: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )

        let rawKey = "csk-mock-payload-9988-7f2a"
        let saved = try await coordinator.saveConfig(
            enabled: true,
            provider: .cerebras,
            baseUrl: nil,
            model: "qwen-3.8-27b",
            apiKey: rawKey,
            clearKey: false
        )
        XCTAssertTrue(saved.enabled)
        XCTAssertTrue(saved.configured)
        XCTAssertEqual(saved.provider, .cerebras)
        XCTAssertEqual(saved.baseUrl, "https://api.cerebras.ai/v1")
        XCTAssertEqual(saved.model, "qwen-3.8-27b")
        XCTAssertEqual(saved.maskedKey, "csk-...7f2a")
        XCTAssertFalse(saved.maskedKey.contains("mock-payload"))

        let dict = saved.toDictionary()
        let dictText = String(describing: dict)
        XCTAssertFalse(dictText.contains(rawKey))

        // Empty apiKey preserves existing Keychain secret.
        let updatedModel = try await coordinator.saveConfig(
            enabled: true,
            provider: .cerebras,
            baseUrl: nil,
            model: "gemma-4-31b",
            apiKey: "",
            clearKey: false
        )
        XCTAssertTrue(updatedModel.configured)
        XCTAssertEqual(updatedModel.model, "gemma-4-31b")
        XCTAssertEqual(updatedModel.maskedKey, "csk-...7f2a")

        // Invalid key throws without clobbering existing valid secret.
        do {
            _ = try await coordinator.saveConfig(apiKey: "bad")
            XCTFail("Expected invalidApiKey error")
        } catch let err as DirectLlmError {
            XCTAssertEqual(err, .invalidApiKey)
        }
        let stillConfigured = await coordinator.getConfig()
        XCTAssertTrue(stillConfigured.configured)
        XCTAssertEqual(stillConfigured.maskedKey, "csk-...7f2a")

        // clearKey deletes Keychain key.
        let clearedKey = try await coordinator.saveConfig(clearKey: true)
        XCTAssertFalse(clearedKey.configured)
        XCTAssertFalse(clearedKey.enabled)
        XCTAssertEqual(clearedKey.maskedKey, "")
        XCTAssertNil(try secretStore.readSecret(slot: ElizaSecureStoreCore.directLlmApiKeySlot))

        // clearConfig resets all defaults cleanly.
        _ = try await coordinator.saveConfig(
            enabled: true,
            provider: .anthropic,
            baseUrl: "https://api.anthropic.com/v1",
            model: "claude-sonnet-4-5",
            apiKey: "sk-ant-api03-1234567890abcd"
        )
        let reset = await coordinator.clearConfig()
        XCTAssertFalse(reset.enabled)
        XCTAssertFalse(reset.configured)
        XCTAssertEqual(reset.provider, .cerebras)
        XCTAssertEqual(reset.baseUrl, "https://api.cerebras.ai/v1")
        XCTAssertEqual(reset.model, "qwen-3.8-27b")
        XCTAssertEqual(reset.maskedKey, "")
    }

    // MARK: - 2. Cerebras Schema Sanitization, Reasoning Effort & OpenAI Sampling Rules

    func testCerebrasSchemaSanitizationReasoningEffortAndOpenAITemperatureRule() {
        // Cerebras reasoning_effort mapping
        XCTAssertEqual(DirectLlmWire.cerebrasReasoningEffort(provider: .cerebras, baseUrl: "https://api.cerebras.ai/v1", model: "qwen-3.8-27b"), "none")
        XCTAssertEqual(DirectLlmWire.cerebrasReasoningEffort(provider: .cerebras, baseUrl: "https://api.cerebras.ai/v1", model: "gemma-4-31b"), "none")
        XCTAssertEqual(DirectLlmWire.cerebrasReasoningEffort(provider: .cerebras, baseUrl: "https://api.cerebras.ai/v1", model: "zai-glm-4.7"), "none")
        XCTAssertEqual(DirectLlmWire.cerebrasReasoningEffort(provider: .cerebras, baseUrl: "https://api.cerebras.ai/v1", model: "gpt-oss-120b"), "low")
        XCTAssertNil(DirectLlmWire.cerebrasReasoningEffort(provider: .cerebras, baseUrl: "https://api.cerebras.ai/v1", model: "llama-3.3-70b"))
        XCTAssertNil(DirectLlmWire.cerebrasReasoningEffort(provider: .openai, baseUrl: "https://api.openai.com/v1", model: "qwen-3.8-27b"))

        // Custom provider pointing at cerebras.ai inherits Cerebras rules
        XCTAssertEqual(DirectLlmWire.cerebrasReasoningEffort(provider: .custom, baseUrl: "https://api.cerebras.ai/v1", model: "qwen-3.8-27b"), "none")

        // OpenAI temperature omission rule: /^(?:o\d|gpt-5(?!.*-chat))/
        XCTAssertTrue(DirectLlmWire.omitsTemperature(model: "o1"))
        XCTAssertTrue(DirectLlmWire.omitsTemperature(model: "o3-mini"))
        XCTAssertTrue(DirectLlmWire.omitsTemperature(model: "gpt-5"))
        XCTAssertTrue(DirectLlmWire.omitsTemperature(model: "gpt-5-mini"))
        XCTAssertFalse(DirectLlmWire.omitsTemperature(model: "gpt-5-chat-latest"))
        XCTAssertFalse(DirectLlmWire.omitsTemperature(model: "gpt-4o-mini"))

        // Tool schema sanitization: strip $schema, pattern, additionalProperties: true, empty non-strict required: []
        let dirtyTool = DirectLlmToolSpec(
            name: "NOTES_CREATE",
            description: "  Create   a   new\n\n  note  ",
            parameters: [
                "$schema": "https://json-schema.org/draft/2020-12/schema",
                "type": "object",
                "additionalProperties": true,
                "required": [String](),
                "properties": [
                    "title": [
                        "type": "string",
                        "pattern": "^[A-Za-z0-9 ]+$",
                        "description": "  Note   title  ",
                    ],
                    // Property literally named "pattern" must NOT be stripped!
                    "pattern": [
                        "type": "string",
                        "enum": ["solid", "dashed"],
                    ],
                ],
            ],
            strict: false
        )
        let strictTool = DirectLlmToolSpec(
            name: "VIEWS",
            description: "Navigate views",
            parameters: [
                "type": "object",
                "additionalProperties": false,
                "required": ["viewId"],
                "properties": [
                    "viewId": ["type": "string"],
                ],
            ],
            strict: true
        )

        let body = DirectLlmWire.buildOpenAIChatRequestBody(
            provider: .cerebras,
            baseUrl: "https://api.cerebras.ai/v1",
            model: "qwen-3.8-27b",
            messages: [DirectLlmMessage(role: "user", content: "Create a note")],
            systemPrompt: "You are Alpha.",
            tools: [dirtyTool, strictTool],
            maxTokens: 512,
            temperature: 0.1
        )

        XCTAssertEqual(body["reasoning_effort"] as? String, "none")
        XCTAssertEqual(body["max_completion_tokens"] as? Int, 512)
        XCTAssertEqual(body["tool_choice"] as? String, "auto")
        XCTAssertEqual(body["temperature"] as? Double, 0.1)

        guard let tools = body["tools"] as? [[String: Any]], tools.count == 2 else {
            XCTFail("Expected 2 wire tools")
            return
        }
        // Uniform strictness: mixed strict + non-strict -> neither tool gets strict: true on Cerebras!
        let fn0 = tools[0]["function"] as? [String: Any]
        let fn1 = tools[1]["function"] as? [String: Any]
        XCTAssertNil(fn0?["strict"])
        XCTAssertNil(fn1?["strict"])
        XCTAssertEqual(fn0?["description"] as? String, "Create a new\nnote")

        let params0 = fn0?["parameters"] as? [String: Any]
        XCTAssertNil(params0?["$schema"])
        XCTAssertNil(params0?["additionalProperties"])
        XCTAssertNil(params0?["required"])

        let props0 = params0?["properties"] as? [String: Any]
        let titleProp = props0?["title"] as? [String: Any]
        XCTAssertNil(titleProp?["pattern"])
        XCTAssertEqual(titleProp?["description"] as? String, "Note title")

        let patternFieldProp = props0?["pattern"] as? [String: Any]
        XCTAssertNotNil(patternFieldProp)
        XCTAssertEqual(patternFieldProp?["enum"] as? [String], ["solid", "dashed"])

        // Verify OpenAI gpt-5 omits temperature
        let gpt5Body = DirectLlmWire.buildOpenAIChatRequestBody(
            provider: .openai,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-5-mini",
            messages: [DirectLlmMessage(role: "user", content: "Hi")],
            systemPrompt: nil,
            tools: [],
            maxTokens: 256,
            temperature: 0.7
        )
        XCTAssertNil(gpt5Body["temperature"])
        XCTAssertNil(gpt5Body["reasoning_effort"])
    }

    func testOpenAIMessagePairingPairsToolResultsWithAnnouncer() {
        let messages: [DirectLlmMessage] = [
            DirectLlmMessage(role: "user", content: "Open notes and set timer"),
            DirectLlmMessage(
                role: "assistant",
                content: "",
                toolCalls: [
                    DirectLlmToolCall(id: "call_1", name: "VIEWS", argumentsJSON: "{\"viewId\":\"notes\"}"),
                    DirectLlmToolCall(id: "call_2", name: "CLOCK_TIMER", argumentsJSON: "{\"action\":\"create\",\"durationSeconds\":60}"),
                ]
            ),
            DirectLlmMessage(role: "tool", content: "{\"ok\":true}", name: "VIEWS", toolCallId: "call_1"),
            DirectLlmMessage(role: "tool", content: "{\"timerId\":\"t1\"}", name: "CLOCK_TIMER", toolCallId: "call_2"),
            DirectLlmMessage(role: "tool", content: "orphan payload", toolCallId: "missing_call_999"),
        ]

        let wire = DirectLlmWire.buildOpenAIMessages(messages: messages, systemPrompt: "System prompt")
        XCTAssertEqual(wire.count, 6)
        XCTAssertEqual(wire[0]["role"] as? String, "system")
        XCTAssertEqual(wire[1]["role"] as? String, "user")
        XCTAssertEqual(wire[2]["role"] as? String, "assistant")
        XCTAssertTrue(wire[2]["content"] is NSNull)
        XCTAssertEqual((wire[2]["tool_calls"] as? [[String: Any]])?.count, 2)
        XCTAssertEqual(wire[3]["role"] as? String, "tool")
        XCTAssertEqual(wire[3]["tool_call_id"] as? String, "call_1")
        XCTAssertEqual(wire[4]["role"] as? String, "tool")
        XCTAssertEqual(wire[4]["tool_call_id"] as? String, "call_2")
        // Orphan tool result downgraded cleanly to user message
        XCTAssertEqual(wire[5]["role"] as? String, "user")
        XCTAssertEqual(wire[5]["content"] as? String, "[tool result]\norphan payload")
    }

    // MARK: - 3. Cerebras / OpenAI SSE Streaming & Indexed tool_calls Assembly

    func testCerebrasSSEStreamingTokensAndIndexedToolCalls() async throws {
        let secretStore = InMemoryDirectSecretStore()
        let coordinator = DirectLlmCoordinator(
            session: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )

        _ = try await coordinator.saveConfig(
            enabled: true,
            provider: .cerebras,
            baseUrl: "https://api.cerebras.ai/v1",
            model: "qwen-3.8-27b",
            apiKey: "csk-test-key-1234-5678-abcd"
        )

        let sseChunks = [
            "data: {\"choices\":[{\"delta\":{\"content\":\"Opening \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"home.\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_abc1\",\"type\":\"function\",\"function\":{\"name\":\"VIE\",\"arguments\":\"{\\\"view\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"name\":\"WS\",\"arguments\":\"Id\\\":\\\"home\\\"}\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":1,\"id\":\"call_abc2\",\"type\":\"function\",\"function\":{\"name\":\"CLOCK_TIMER\",\"arguments\":\"{\\\"action\\\":\\\"create\\\",\\\"durationSeconds\\\":300}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":120,\"completion_tokens\":34,\"total_tokens\":154}}\n\n",
            "data: [DONE]\n\n",
        ].map { Data($0.utf8) }

        MockDirectURLProtocol.reset { _ in
            MockDirectURLProtocol.ResponsePlan(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: sseChunks
            )
        }

        let deltas = SynchronizedDeltas()
        let completion = try await coordinator.generateStream(
            streamId: "stream-cerebras-1",
            messages: [DirectLlmMessage(role: "user", content: "Go home and set a 5 minute timer")],
            systemPrompt: "You are Alpha.",
            tools: [
                DirectLlmToolSpec(name: "VIEWS", description: "Switch view", parameters: ["type": "object", "properties": ["viewId": ["type": "string"]]]),
                DirectLlmToolSpec(name: "CLOCK_TIMER", description: "Manage timers", parameters: ["type": "object", "properties": ["action": ["type": "string"], "durationSeconds": ["type": "integer"]]]),
            ],
            maxTokens: 512,
            temperature: 0.0,
            onDelta: { delta, acc in
                deltas.append(delta: delta, accumulated: acc)
            }
        )

        XCTAssertEqual(completion.text, "Opening home.")
        XCTAssertEqual(completion.finishReason, "tool_calls")
        XCTAssertEqual(completion.model, "qwen-3.8-27b")
        XCTAssertEqual(completion.provider, .cerebras)
        XCTAssertFalse(completion.aborted)
        XCTAssertEqual(completion.usage.promptTokens, 120)
        XCTAssertEqual(completion.usage.completionTokens, 34)
        XCTAssertEqual(completion.usage.totalTokens, 154)

        let capturedDeltas = deltas.snapshot()
        XCTAssertEqual(capturedDeltas.map(\.delta), ["Opening ", "home."])
        XCTAssertEqual(capturedDeltas.last?.accumulated, "Opening home.")

        XCTAssertEqual(completion.toolCalls.count, 2)
        XCTAssertEqual(completion.toolCalls[0].id, "call_abc1")
        XCTAssertEqual(completion.toolCalls[0].name, "VIEWS")
        XCTAssertEqual(completion.toolCalls[0].decodedArguments()["viewId"] as? String, "home")
        XCTAssertEqual(completion.toolCalls[1].id, "call_abc2")
        XCTAssertEqual(completion.toolCalls[1].name, "CLOCK_TIMER")
        XCTAssertEqual(completion.toolCalls[1].decodedArguments()["durationSeconds"] as? Int, 300)

        let requests = MockDirectURLProtocol.capturedRequests()
        XCTAssertEqual(requests.count, 1)
        XCTAssertEqual(requests[0].url?.absoluteString, "https://api.cerebras.ai/v1/chat/completions")
        XCTAssertEqual(requests[0].headers["Authorization"], "Bearer csk-test-key-1234-5678-abcd")
        let reqBody = requests[0].bodyJSON()
        XCTAssertEqual(reqBody?["reasoning_effort"] as? String, "none")
        XCTAssertEqual(reqBody?["stream"] as? Bool, true)
    }

    func testQwenWrittenToolCallXmlAndJsonFallbackParsing() async throws {
        let offeredTools = [
            DirectLlmToolSpec(
                name: "CLOCK_TIMER",
                description: "Create a timer",
                parameters: [
                    "type": "object",
                    "properties": [
                        "action": ["type": "string"],
                        "durationSeconds": ["type": "integer"],
                        "label": ["type": "string"],
                    ],
                ]
            ),
            DirectLlmToolSpec(
                name: "VIEWS",
                description: "Navigate views",
                parameters: [
                    "type": "object",
                    "properties": [
                        "viewId": ["type": "string"],
                    ],
                ]
            ),
        ]

        // 1. XML format via live SSE fallback path
        let secretStore = InMemoryDirectSecretStore()
        let coordinator = DirectLlmCoordinator(
            session: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )
        _ = try await coordinator.saveConfig(
            enabled: true,
            provider: .cerebras,
            model: "qwen-3.8-27b",
            apiKey: "csk-test-key-1234-5678-abcd"
        )

        let xmlPayload = "Setting timer now.<tool_call><function=CLOCK_TIMER><parameter=action>create</parameter><parameter=durationSeconds>300</parameter><parameter=label>pasta</parameter></function></tool_call>"
        let ssePayload = try JSONSerialization.data(withJSONObject: [
            "choices": [[
                "delta": ["content": xmlPayload],
                "finish_reason": "stop",
            ]],
        ])
        let sseData = Data("data: ".utf8) + ssePayload + Data("\n\ndata: [DONE]\n\n".utf8)

        MockDirectURLProtocol.reset { _ in
            MockDirectURLProtocol.ResponsePlan(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: [sseData]
            )
        }

        let completion = try await coordinator.generateStream(
            streamId: "stream-qwen-xml",
            messages: [DirectLlmMessage(role: "user", content: "Set a 5 minute timer for pasta")],
            tools: offeredTools
        )
        XCTAssertEqual(completion.text, "Setting timer now.")
        XCTAssertEqual(completion.finishReason, "tool_calls")
        XCTAssertEqual(completion.toolCalls.count, 1)
        XCTAssertEqual(completion.toolCalls[0].name, "CLOCK_TIMER")
        let timerArgs = completion.toolCalls[0].decodedArguments()
        XCTAssertEqual(timerArgs["action"] as? String, "create")
        XCTAssertEqual(timerArgs["durationSeconds"] as? Int, 300)
        XCTAssertEqual(timerArgs["label"] as? String, "pasta")

        // 2. JSON format inside <tool_call>...</tool_call>
        let jsonText = "Going home.<tool_call>{\"name\":\"VIEWS\",\"arguments\":{\"viewId\":\"home\"}}</tool_call>"
        let parsedJson = DirectLlmWire.extractWrittenToolCalls(from: jsonText, offeredTools: offeredTools)
        XCTAssertEqual(parsedJson?.cleanedText, "Going home.")
        XCTAssertEqual(parsedJson?.calls.count, 1)
        XCTAssertEqual(parsedJson?.calls[0].name, "VIEWS")
        XCTAssertEqual(parsedJson?.calls[0].decodedArguments()["viewId"] as? String, "home")

        // 3. Unoffered tool name must be rejected
        let unknownText = "<tool_call>{\"name\":\"DELETE_EVERYTHING\",\"arguments\":{}}</tool_call>"
        XCTAssertNil(DirectLlmWire.extractWrittenToolCalls(from: unknownText, offeredTools: offeredTools))
    }

    func testCerebrasModelsProbeAndStreamAbort() async throws {
        let secretStore = InMemoryDirectSecretStore()
        let coordinator = DirectLlmCoordinator(
            session: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )
        _ = try await coordinator.saveConfig(
            enabled: true,
            provider: .cerebras,
            model: "qwen-3.8-27b",
            apiKey: "csk-test-key-1234-5678-abcd"
        )

        MockDirectURLProtocol.reset { _ in
            let body = Data("{\"data\":[{\"id\":\"qwen-3.8-27b\"},{\"id\":\"gemma-4-31b\"}]}".utf8)
            return MockDirectURLProtocol.ResponsePlan(statusCode: 200, chunks: [body])
        }

        let probe = await coordinator.testConnection()
        XCTAssertTrue(probe.ok)
        XCTAssertGreaterThanOrEqual(probe.latencyMs, 1)
        XCTAssertEqual(probe.models, ["qwen-3.8-27b", "gemma-4-31b"])
        XCTAssertNil(probe.error)

        let probeReqs = MockDirectURLProtocol.capturedRequests()
        XCTAssertEqual(probeReqs.first?.method, "GET")
        XCTAssertEqual(probeReqs.first?.url?.absoluteString, "https://api.cerebras.ai/v1/models")
        XCTAssertEqual(probeReqs.first?.headers["Authorization"], "Bearer csk-test-key-1234-5678-abcd")
        let otherProvider = await coordinator.testConnection(provider: .openai)
        let otherOrigin = await coordinator.testConnection(baseUrl: "https://proxy.example.test/v1")
        XCTAssertFalse(otherProvider.ok)
        XCTAssertFalse(otherOrigin.ok)
        XCTAssertEqual(MockDirectURLProtocol.capturedRequests().count, probeReqs.count)

        // Verify stream abort cancels cleanly
        MockDirectURLProtocol.reset { _ in
            let slowChunks = (0..<20).map { i in
                Data("data: {\"choices\":[{\"delta\":{\"content\":\"tok\(i) \"}}]}\n\n".utf8)
            }
            return MockDirectURLProtocol.ResponsePlan(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: slowChunks,
                chunkDelayNs: 40_000_000
            )
        }

        let streamTask = Task {
            try await coordinator.generateStream(
                streamId: "abort-me-1",
                messages: [DirectLlmMessage(role: "user", content: "Count slowly")]
            )
        }
        try await Task.sleep(nanoseconds: 80_000_000)
        let aborted = await coordinator.abort(streamId: "abort-me-1")
        XCTAssertTrue(aborted)
        let result = try await streamTask.value
        XCTAssertTrue(result.aborted)
        XCTAssertEqual(result.finishReason, "aborted")
    }

    func testFinishingStreamDoesNotUnregisterSameIdReplacement() async throws {
        let secretStore = InMemoryDirectSecretStore()
        let coordinator = DirectLlmCoordinator(
            session: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )
        _ = try await coordinator.saveConfig(
            enabled: true,
            provider: .cerebras,
            model: "qwen-3.8-27b",
            apiKey: "test-key-12345678"
        )

        MockDirectURLProtocol.reset { _ in
            let slowChunks = (0..<50).map { i in
                Data("data: {\"choices\":[{\"delta\":{\"content\":\"tok\(i) \"}}]}\n\n".utf8)
            }
            return MockDirectURLProtocol.ResponsePlan(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: slowChunks,
                chunkDelayNs: 40_000_000
            )
        }

        let first = Task {
            try await coordinator.generateStream(
                streamId: "restart-me-1",
                messages: [DirectLlmMessage(role: "user", content: "Count slowly")]
            )
        }
        try await Task.sleep(nanoseconds: 80_000_000)

        // Restarting with the same id aborts the first stream and registers
        // the replacement while the first call is still unwinding.
        let second = Task {
            try await coordinator.generateStream(
                streamId: "restart-me-1",
                messages: [DirectLlmMessage(role: "user", content: "Count slowly again")]
            )
        }

        // Give the first call time to finish; its cleanup must not remove
        // the replacement's registration.
        try await Task.sleep(nanoseconds: 300_000_000)
        let abortedReplacement = await coordinator.abort(streamId: "restart-me-1")
        XCTAssertTrue(abortedReplacement)

        let firstResult = try await first.value
        XCTAssertTrue(firstResult.aborted)
        let secondResult = try await second.value
        XCTAssertTrue(secondResult.aborted)
        XCTAssertEqual(secondResult.finishReason, "aborted")
    }

    func testCerebras400ToolCallParserErrorClassifiesAsProviderToolCallParseFailed() async throws {
        let secretStore = InMemoryDirectSecretStore()
        let coordinator = DirectLlmCoordinator(
            session: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )
        _ = try await coordinator.saveConfig(
            enabled: true,
            provider: .cerebras,
            model: "qwen-3.8-27b",
            apiKey: "csk-test-key-1234-5678-abcd"
        )

        MockDirectURLProtocol.reset { _ in
            let payload = Data("{\"error\":{\"message\":\"Failed to parse tool call JSON\",\"type\":\"generation_error\",\"param\":\"tool_calls\",\"code\":\"parser_error\"}}".utf8)
            return MockDirectURLProtocol.ResponsePlan(
                statusCode: 400,
                headers: ["Content-Type": "application/json"],
                chunks: [payload]
            )
        }

        do {
            _ = try await coordinator.generateStream(
                streamId: "stream-parse-err",
                messages: [DirectLlmMessage(role: "user", content: "Run tool")]
            )
            XCTFail("Expected providerToolCallParseFailed")
        } catch let err as DirectLlmError {
            XCTAssertEqual(err, .providerToolCallParseFailed("Failed to parse tool call JSON"))
        }
    }

    // MARK: - 4. Anthropic /messages Wire Contract & SSE Streaming

    func testAnthropicMessagesHeadersInputSchemaToolTranslationAndSSE() async throws {
        let secretStore = InMemoryDirectSecretStore()
        let coordinator = DirectLlmCoordinator(
            session: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )
        _ = try await coordinator.saveConfig(
            enabled: true,
            provider: .anthropic,
            baseUrl: "https://api.anthropic.com/v1",
            model: "claude-sonnet-4-5",
            apiKey: "sk-ant-api03-testkey1234567890"
        )

        // Probe GET /models with x-api-key + anthropic-version
        MockDirectURLProtocol.reset { _ in
            MockDirectURLProtocol.ResponsePlan(
                statusCode: 200,
                chunks: [Data("{\"data\":[{\"id\":\"claude-sonnet-4-5\"},{\"id\":\"claude-haiku-4-5\"}]}".utf8)]
            )
        }
        let probe = await coordinator.testConnection()
        XCTAssertTrue(probe.ok)
        XCTAssertEqual(probe.models, ["claude-sonnet-4-5", "claude-haiku-4-5"])
        let probeReq = MockDirectURLProtocol.capturedRequests().first
        XCTAssertEqual(probeReq?.url?.absoluteString, "https://api.anthropic.com/v1/models")
        XCTAssertEqual(probeReq?.headers["x-api-key"], "sk-ant-api03-testkey1234567890")
        XCTAssertEqual(probeReq?.headers["anthropic-version"], "2023-06-01")
        XCTAssertNil(probeReq?.headers["Authorization"])

        // Stream POST /messages with multi-step tool_use + merged tool_result blocks
        let anthropicSSE = [
            "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":210}}}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Navigating \"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"now.\"}}\n\n",
            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_01ABC\",\"name\":\"VIEWS\",\"input\":{}}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"viewId\\\":\"}}\n\n",
            "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"home\\\"}\"}}\n\n",
            "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
            "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":42}}\n\n",
            "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
        ].map { Data($0.utf8) }

        MockDirectURLProtocol.reset { _ in
            MockDirectURLProtocol.ResponsePlan(
                statusCode: 200,
                headers: ["Content-Type": "text/event-stream"],
                chunks: anthropicSSE
            )
        }

        let history: [DirectLlmMessage] = [
            DirectLlmMessage(role: "user", content: "Check my notes and timer"),
            DirectLlmMessage(
                role: "assistant",
                content: "Checking both.",
                toolCalls: [
                    DirectLlmToolCall(id: "toolu_prev_1", name: "NOTES_LIST", argumentsJSON: "{}"),
                    DirectLlmToolCall(id: "toolu_prev_2", name: "CLOCK_TIMER", argumentsJSON: "{\"action\":\"list\"}"),
                ]
            ),
            DirectLlmMessage(role: "tool", content: "{\"notes\":[]}", toolCallId: "toolu_prev_1"),
            DirectLlmMessage(role: "tool", content: "{\"timers\":[]}", toolCallId: "toolu_prev_2"),
            DirectLlmMessage(role: "user", content: "Now go home"),
        ]

        let deltas = SynchronizedDeltas()
        let completion = try await coordinator.generateStream(
            streamId: "stream-anthropic-1",
            messages: history,
            systemPrompt: "You are Alpha on iOS.",
            tools: [
                DirectLlmToolSpec(
                    name: "VIEWS",
                    description: "Navigate app view",
                    parameters: [
                        "$schema": "https://json-schema.org/draft/2020-12/schema",
                        "type": "object",
                        "properties": ["viewId": ["type": "string"]],
                        "required": ["viewId"],
                    ]
                ),
            ],
            maxTokens: nil,
            temperature: 0.2,
            onDelta: { d, acc in
                deltas.append(delta: d, accumulated: acc)
            }
        )

        XCTAssertEqual(completion.provider, .anthropic)
        XCTAssertEqual(completion.text, "Navigating now.")
        XCTAssertEqual(completion.finishReason, "tool_calls")
        XCTAssertEqual(completion.usage.promptTokens, 210)
        XCTAssertEqual(completion.usage.completionTokens, 42)
        XCTAssertEqual(deltas.snapshot().map(\.delta), ["Navigating ", "now."])
        XCTAssertEqual(completion.toolCalls.count, 1)
        XCTAssertEqual(completion.toolCalls[0].id, "toolu_01ABC")
        XCTAssertEqual(completion.toolCalls[0].name, "VIEWS")
        XCTAssertEqual(completion.toolCalls[0].decodedArguments()["viewId"] as? String, "home")

        // Verify exact Anthropic request wire format
        let req = MockDirectURLProtocol.capturedRequests().first
        XCTAssertEqual(req?.url?.absoluteString, "https://api.anthropic.com/v1/messages")
        XCTAssertEqual(req?.headers["x-api-key"], "sk-ant-api03-testkey1234567890")
        XCTAssertEqual(req?.headers["anthropic-version"], "2023-06-01")
        XCTAssertNil(req?.headers["Authorization"])

        let body = req?.bodyJSON()
        XCTAssertEqual(body?["system"] as? String, "You are Alpha on iOS.")
        XCTAssertEqual(body?["max_tokens"] as? Int, 1_024)
        XCTAssertEqual(body?["stream"] as? Bool, true)
        let toolChoice = body?["tool_choice"] as? [String: Any]
        XCTAssertEqual(toolChoice?["type"] as? String, "auto")

        let wireTools = body?["tools"] as? [[String: Any]]
        XCTAssertEqual(wireTools?.count, 1)
        XCTAssertEqual(wireTools?[0]["name"] as? String, "VIEWS")
        let inputSchema = wireTools?[0]["input_schema"] as? [String: Any]
        XCTAssertNotNil(inputSchema)
        XCTAssertNil(inputSchema?["$schema"])

        let wireMessages = body?["messages"] as? [[String: Any]]
        // user -> assistant (text + 2 tool_use) -> merged user (2 tool_result + text)
        XCTAssertEqual(wireMessages?.count, 3)
        XCTAssertEqual(wireMessages?[0]["role"] as? String, "user")
        XCTAssertEqual(wireMessages?[1]["role"] as? String, "assistant")
        let assistantBlocks = wireMessages?[1]["content"] as? [[String: Any]]
        XCTAssertEqual(assistantBlocks?.map { $0["type"] as? String }, ["text", "tool_use", "tool_use"])

        XCTAssertEqual(wireMessages?[2]["role"] as? String, "user")
        let mergedUserBlocks = wireMessages?[2]["content"] as? [[String: Any]]
        XCTAssertEqual(mergedUserBlocks?.map { $0["type"] as? String }, ["tool_result", "tool_result", "text"])
        XCTAssertEqual(mergedUserBlocks?[0]["tool_use_id"] as? String, "toolu_prev_1")
        XCTAssertEqual(mergedUserBlocks?[1]["tool_use_id"] as? String, "toolu_prev_2")
    }

    // MARK: - 5. Cartesia Sonic TTS Contract, Playback & Seamless Fallback

    @MainActor
    func testCartesiaVoiceConfigAndWireRequestContract() throws {
        let secretStore = InMemoryDirectSecretStore()
        let engine = OnDeviceVoiceEngine(
            urlSession: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )

        let initial = engine.getVoiceConfig()
        XCTAssertFalse(initial.enabled)
        XCTAssertFalse(initial.configured)
        XCTAssertEqual(initial.provider, "apple")
        XCTAssertEqual(initial.modelId, "sonic-3.5")
        XCTAssertEqual(initial.voiceId, "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4")
        XCTAssertEqual(initial.maskedKey, "")

        let rawCartesiaKey = "sk_car_test-secret-9876-5432"
        let saved = try engine.saveVoiceConfig(
            enabled: true,
            apiKey: rawCartesiaKey,
            clearKey: false,
            modelId: "sonic-3.5",
            voiceId: "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4"
        )
        XCTAssertTrue(saved.enabled)
        XCTAssertTrue(saved.configured)
        XCTAssertEqual(saved.provider, "cartesia")
        XCTAssertFalse(saved.maskedKey.isEmpty)
        XCTAssertFalse(saved.maskedKey.contains(rawCartesiaKey))
        XCTAssertFalse(String(describing: saved.toDictionary()).contains(rawCartesiaKey))

        // Invalid key rejected
        XCTAssertThrowsError(try engine.saveVoiceConfig(apiKey: "bad")) { error in
            XCTAssertEqual(error as? DirectLlmError, .invalidApiKey)
        }

        // Exact Cartesia /tts/bytes wire request contract
        let overlongText = String(repeating: "a", count: 6_200)
        let req = try OnDeviceVoiceEngine.buildCartesiaTtsRequest(
            text: overlongText,
            apiKey: rawCartesiaKey,
            modelId: "sonic-3.5",
            voiceId: "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4"
        )
        XCTAssertEqual(req.httpMethod, "POST")
        XCTAssertEqual(req.url?.absoluteString, "https://api.cartesia.ai/tts/bytes")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer \(rawCartesiaKey)")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Cartesia-Version"), "2026-03-01")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Content-Type"), "application/json")

        let body = try JSONSerialization.jsonObject(with: XCTUnwrap(req.httpBody)) as? [String: Any]
        XCTAssertEqual(body?["model_id"] as? String, "sonic-3.5")
        XCTAssertEqual((body?["transcript"] as? String)?.count, 5_000)
        let voice = body?["voice"] as? [String: Any]
        XCTAssertEqual(voice?["mode"] as? String, "id")
        XCTAssertEqual(voice?["id"] as? String, "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4")
        let outputFmt = body?["output_format"] as? [String: Any]
        XCTAssertEqual(outputFmt?["container"] as? String, "wav")
        XCTAssertEqual(outputFmt?["encoding"] as? String, "pcm_s16le")
        XCTAssertEqual(outputFmt?["sample_rate"] as? Int, 24_000)

        // WAV header validation
        XCTAssertTrue(OnDeviceVoiceEngine.isValidWavData(makeSyntheticSilentWav()))
        XCTAssertFalse(OnDeviceVoiceEngine.isValidWavData(Data("NOT_A_WAV_FILE".utf8)))
        XCTAssertFalse(OnDeviceVoiceEngine.isValidWavData(Data(repeating: 0, count: 44)))

        // clearKey deletes key and falls back to apple
        let cleared = try engine.saveVoiceConfig(clearKey: true)
        XCTAssertFalse(cleared.configured)
        XCTAssertFalse(cleared.enabled)
        XCTAssertEqual(cleared.provider, "apple")
        XCTAssertEqual(cleared.maskedKey, "")
    }

    @MainActor
    func testCartesiaPlaybackHitsEndpointAndFallbackOn401AndNetworkError() async throws {
        let secretStore = InMemoryDirectSecretStore()
        let engine = OnDeviceVoiceEngine(
            urlSession: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )
        defer {
            engine.stopPlayback(requestId: nil)
            engine.onEvent = nil
            engine.onAppleSynthesizerFallback = nil
            engine.appleSpeechHandlerForTesting = nil
        }

        var capturedAppleUtterances: [String] = []
        engine.appleSpeechHandlerForTesting = { utterance, _, _ in
            capturedAppleUtterances.append(utterance.speechString)
        }

        _ = try engine.saveVoiceConfig(
            enabled: true,
            apiKey: "sk_car_valid_playback_key_1234",
            modelId: "sonic-3.5",
            voiceId: "db6b0ed5-d5d3-463d-ae85-518a07d3c2b4"
        )

        // Case A: Cartesia 200 + valid 24kHz WAV
        let wavData = makeSyntheticSilentWav(sampleRate: 24_000, durationMs: 40)
        MockDirectURLProtocol.reset { _ in
            MockDirectURLProtocol.ResponsePlan(
                statusCode: 200,
                headers: ["Content-Type": "audio/wav"],
                chunks: [wavData]
            )
        }

        let endedExp = expectation(description: "Cartesia playback completes or falls back cleanly")
        var events: [(String, [String: Any])] = []
        engine.onEvent = { name, payload in
            events.append((name, payload))
            if name == "playbackEnded" {
                endedExp.fulfill()
            }
        }

        let playbackId = engine.synthesizeLocal(requestId: "req-cartesia-ok", text: "Hello from Sonic.", replace: true)
        engine.play(playbackId: playbackId, replace: true)
        await fulfillment(of: [endedExp], timeout: 4.0)

        let cartesiaReqs = MockDirectURLProtocol.capturedRequests()
        XCTAssertEqual(cartesiaReqs.count, 1)
        XCTAssertEqual(cartesiaReqs[0].url?.absoluteString, "https://api.cartesia.ai/tts/bytes")
        XCTAssertEqual(cartesiaReqs[0].headers["Cartesia-Version"], "2026-03-01")
        XCTAssertEqual(cartesiaReqs[0].headers["Authorization"], "Bearer sk_car_valid_playback_key_1234")
        XCTAssertFalse(events.contains(where: { $0.0 == "playbackFailed" }))

        // Case B: Cartesia returns 401 -> seamless fallback to AVSpeechSynthesizer
        MockDirectURLProtocol.reset { _ in
            MockDirectURLProtocol.ResponsePlan(
                statusCode: 401,
                headers: ["Content-Type": "application/json"],
                chunks: [Data("{\"error\":\"unauthorized\"}".utf8)]
            )
        }
        let fallback401Exp = expectation(description: "401 triggers Apple TTS fallback")
        var failedOn401 = false
        engine.onEvent = { name, _ in
            if name == "playbackFailed" {
                failedOn401 = true
            }
        }
        engine.onAppleSynthesizerFallback = { pid, reqId, text in
            if reqId == "req-cartesia-401", !pid.isEmpty, text == "Fallback on unauthorized." {
                fallback401Exp.fulfill()
            }
        }

        let pid401 = engine.synthesizeLocal(requestId: "req-cartesia-401", text: "Fallback on unauthorized.", replace: true)
        engine.play(playbackId: pid401, replace: true)
        await fulfillment(of: [fallback401Exp], timeout: 3.0)
        XCTAssertFalse(failedOn401)
        XCTAssertEqual(engine.lastPlaybackBackend, "apple")
        XCTAssertGreaterThanOrEqual(engine.cartesiaFallbackCount, 1)
        engine.stopPlayback(requestId: "req-cartesia-401")

        // Case C: Cartesia network failure -> seamless fallback to AVSpeechSynthesizer
        MockDirectURLProtocol.reset { _ in
            MockDirectURLProtocol.ResponsePlan(error: URLError(.notConnectedToInternet))
        }
        let fallbackNetExp = expectation(description: "Network error triggers Apple TTS fallback")
        engine.onAppleSynthesizerFallback = { _, reqId, text in
            if reqId == "req-cartesia-offline", text == "Fallback when offline." {
                fallbackNetExp.fulfill()
            }
        }

        let pidOffline = engine.synthesizeLocal(requestId: "req-cartesia-offline", text: "Fallback when offline.", replace: true)
        engine.play(playbackId: pidOffline, replace: true)
        await fulfillment(of: [fallbackNetExp], timeout: 3.0)
        XCTAssertEqual(engine.lastPlaybackBackend, "apple")

        // Case D: Cartesia returns 200 with corrupt non-WAV payload -> seamless fallback to Apple TTS
        MockDirectURLProtocol.reset { _ in
            MockDirectURLProtocol.ResponsePlan(
                statusCode: 200,
                headers: ["Content-Type": "audio/wav"],
                chunks: [Data("NOT-A-VALID-RIFF-WAVE-BUFFER".utf8)]
            )
        }
        let fallbackInvalidWavExp = expectation(description: "Invalid WAV triggers Apple TTS fallback")
        engine.onAppleSynthesizerFallback = { _, reqId, text in
            if reqId == "req-cartesia-badwav", text == "Fallback on invalid wav." {
                fallbackInvalidWavExp.fulfill()
            }
        }
        let pidBadWav = engine.synthesizeLocal(requestId: "req-cartesia-badwav", text: "Fallback on invalid wav.", replace: true)
        engine.play(playbackId: pidBadWav, replace: true)
        await fulfillment(of: [fallbackInvalidWavExp], timeout: 3.0)
        XCTAssertEqual(engine.lastPlaybackBackend, "apple")
        XCTAssertEqual(
            capturedAppleUtterances,
            ["Fallback on unauthorized.", "Fallback when offline.", "Fallback on invalid wav."]
        )
        engine.stopPlayback(requestId: nil)
    }

    @MainActor
    func testCartesiaStopPlaybackCancelsInFlightFetchCleanly() async throws {
        let secretStore = InMemoryDirectSecretStore()
        let engine = OnDeviceVoiceEngine(
            urlSession: MockDirectURLProtocol.makeSession(),
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )
        defer {
            engine.stopPlayback(requestId: nil)
            engine.onEvent = nil
        }

        _ = try engine.saveVoiceConfig(
            enabled: true,
            apiKey: "sk_car_cancel_test_key_1234"
        )

        MockDirectURLProtocol.reset { _ in
            MockDirectURLProtocol.ResponsePlan(
                statusCode: 200,
                headers: ["Content-Type": "audio/wav"],
                chunks: [makeSyntheticSilentWav()],
                chunkDelayNs: 500_000_000
            )
        }

        var stoppedRequestIds: [String] = []
        engine.onEvent = { name, payload in
            if name == "playbackStopped", let reqId = payload["requestId"] as? String {
                stoppedRequestIds.append(reqId)
            }
        }

        let pid = engine.synthesizeLocal(requestId: "req-cancel-inflight", text: "Interrupt me immediately.", replace: true)
        engine.play(playbackId: pid, replace: true)
        try await Task.sleep(nanoseconds: 40_000_000)
        engine.stopPlayback(requestId: "req-cancel-inflight")

        XCTAssertEqual(stoppedRequestIds, ["req-cancel-inflight"])
    }

    // MARK: - 6. Live Cerebras Real-API Smoke Test (Opt-in via ELIZA_LIVE_CEREBRAS_KEY)

    func testLiveCerebrasSmokeToolCalling() async throws {
        guard let rawKey = ProcessInfo.processInfo.environment["ELIZA_LIVE_CEREBRAS_KEY"],
              let validKey = DirectKeySecurity.validateApiKey(rawKey) else {
            throw XCTSkip("Skipping live Cerebras API smoke test (ELIZA_LIVE_CEREBRAS_KEY not set).")
        }

        // Ephemeral secret store & defaults so live test never touches user Keychain or UserDefaults.
        let secretStore = InMemoryDirectSecretStore()
        let coordinator = DirectLlmCoordinator(
            session: .shared,
            defaults: ephemeralDefaults,
            secretStore: secretStore
        )

        let preferredModel = ProcessInfo.processInfo.environment["ELIZA_LIVE_CEREBRAS_MODEL"]?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let initialModel = (preferredModel?.isEmpty == false) ? preferredModel! : DirectLlmProvider.cerebras.defaultModel

        _ = try await coordinator.saveConfig(
            enabled: true,
            provider: .cerebras,
            baseUrl: DirectLlmProvider.cerebras.defaultBaseUrl,
            model: initialModel,
            apiKey: validKey
        )

        // 1. Live /models probe
        let probe = await coordinator.testConnection()
        XCTAssertTrue(probe.ok, "Live Cerebras /models probe failed: \(probe.error ?? "unknown")")
        XCTAssertFalse(probe.models.isEmpty, "Expected live Cerebras model list to be non-empty")

        // Select best available preset model from live /models response
        let activeModel: String
        if probe.models.contains(initialModel) {
            activeModel = initialModel
        } else if let presetMatch = DirectLlmProvider.cerebras.presetModels.first(where: { probe.models.contains($0) }) {
            activeModel = presetMatch
        } else {
            activeModel = probe.models[0]
        }

        if activeModel != initialModel {
            _ = try await coordinator.saveConfig(model: activeModel)
        }

        let alphaTools: [DirectLlmToolSpec] = [
            DirectLlmToolSpec(
                name: "VIEWS",
                description: "Navigate AlphaPhone to a top-level view such as home, notes, calendar, clock, or settings.",
                parameters: [
                    "type": "object",
                    "properties": [
                        "viewId": [
                            "type": "string",
                            "enum": ["home", "notes", "calendar", "clock", "settings"],
                            "description": "Target view identifier",
                        ],
                    ],
                    "required": ["viewId"],
                ]
            ),
            DirectLlmToolSpec(
                name: "NOTES_CREATE",
                description: "Create a new note with a title and body.",
                parameters: [
                    "type": "object",
                    "properties": [
                        "title": ["type": "string"],
                        "body": ["type": "string"],
                    ],
                    "required": ["title", "body"],
                ]
            ),
            DirectLlmToolSpec(
                name: "CLOCK_TIMER",
                description: "Create, pause, resume, or cancel a countdown timer.",
                parameters: [
                    "type": "object",
                    "properties": [
                        "action": [
                            "type": "string",
                            "enum": ["create", "pause", "resume", "cancel", "list"],
                        ],
                        "durationSeconds": [
                            "type": "integer",
                            "description": "Countdown duration in seconds (for create)",
                        ],
                        "label": [
                            "type": "string",
                            "description": "Short label for the timer",
                        ],
                    ],
                    "required": ["action"],
                ]
            ),
        ]

        let systemPrompt = "You are Alpha, an iOS personal assistant. When the user requests navigation or a timer, ALWAYS call the appropriate tool immediately with exact JSON arguments."

        // 2. Live tool call: "Go home" -> VIEWS({"viewId":"home"})
        let homeStart = CFAbsoluteTimeGetCurrent()
        let homeResult = try await coordinator.generateStream(
            streamId: "live-cerebras-home",
            messages: [DirectLlmMessage(role: "user", content: "Go home")],
            systemPrompt: systemPrompt,
            tools: alphaTools,
            maxTokens: 256,
            temperature: 0.0
        )
        let homeLatencyMs = Int(((CFAbsoluteTimeGetCurrent() - homeStart) * 1000.0).rounded())
        XCTAssertFalse(homeResult.aborted)
        let viewsCall = homeResult.toolCalls.first(where: { $0.name == "VIEWS" })
        XCTAssertNotNil(viewsCall, "Expected VIEWS tool call from model \(activeModel), got text='\(homeResult.text)' calls=\(homeResult.toolCalls)")
        XCTAssertEqual(viewsCall?.decodedArguments()["viewId"] as? String, "home")

        // 3. Live tool call: "Set a 5 minute timer for pasta" -> CLOCK_TIMER({"action":"create","durationSeconds":300,"label":"pasta"})
        let timerStart = CFAbsoluteTimeGetCurrent()
        let timerResult = try await coordinator.generateStream(
            streamId: "live-cerebras-timer",
            messages: [DirectLlmMessage(role: "user", content: "Set a 5 minute timer for pasta")],
            systemPrompt: systemPrompt,
            tools: alphaTools,
            maxTokens: 256,
            temperature: 0.0
        )
        let timerLatencyMs = Int(((CFAbsoluteTimeGetCurrent() - timerStart) * 1000.0).rounded())
        XCTAssertFalse(timerResult.aborted)
        let timerCall = timerResult.toolCalls.first(where: { $0.name == "CLOCK_TIMER" })
        XCTAssertNotNil(timerCall, "Expected CLOCK_TIMER tool call from model \(activeModel), got text='\(timerResult.text)' calls=\(timerResult.toolCalls)")
        let timerArgs = timerCall?.decodedArguments() ?? [:]
        XCTAssertEqual(timerArgs["action"] as? String, "create")
        XCTAssertEqual(timerArgs["durationSeconds"] as? Int, 300)
        XCTAssertEqual((timerArgs["label"] as? String)?.lowercased(), "pasta")

        print("[LIVE_CEREBRAS_METRICS] model=\(activeModel) probeLatencyMs=\(probe.latencyMs) modelsCount=\(probe.models.count) homeLatencyMs=\(homeLatencyMs) timerLatencyMs=\(timerLatencyMs) homeCall=\(viewsCall?.name ?? "")(\(viewsCall?.argumentsJSON ?? "")) timerCall=\(timerCall?.name ?? "")(\(timerCall?.argumentsJSON ?? ""))")
    }
}

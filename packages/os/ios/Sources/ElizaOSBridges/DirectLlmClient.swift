import Foundation
import ElizaMemoryGraphCore

// MARK: - Keychain Secret Store Abstraction & Key Security

/// Minimal native-only secret store abstraction backed in production by `ElizaSecureStoreCore` Keychain slots.
public protocol DirectSecretStore: Sendable {
    func readSecret(slot: String) throws -> String?
    func writeSecret(_ value: String, slot: String) throws
    func removeSecret(slot: String) throws
}

/// Production Keychain-backed secret store that enforces `allowNativeOnly: true` on `ElizaSecureStoreCore`.
public struct KeychainDirectSecretStore: DirectSecretStore {
    private let store: ElizaSecureStoreCore

    public init(store: ElizaSecureStoreCore = .shared) {
        self.store = store
    }

    public func readSecret(slot: String) throws -> String? {
        try store.read(slot: slot, allowNativeOnly: true)
    }

    public func writeSecret(_ value: String, slot: String) throws {
        try store.write(slot: slot, value: value, allowNativeOnly: true)
    }

    public func removeSecret(slot: String) throws {
        try store.remove(slot: slot, allowNativeOnly: true)
    }
}

/// API key validation and safe display redaction. Raw keys are never logged or returned to JS.
public enum DirectKeySecurity {
    public static let minKeyLength = 8
    public static let maxKeyLength = 1024

    /// Validates an API key as printable non-whitespace ASCII (`[\x21-\x7e]{8,1024}`) after trimming outer whitespace.
    public static func validateApiKey(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= minKeyLength, trimmed.count <= maxKeyLength else {
            return nil
        }
        for scalar in trimmed.unicodeScalars {
            guard scalar.value >= 0x21 && scalar.value <= 0x7E else {
                return nil
            }
        }
        return trimmed
    }

    /// Produces a non-reversible masked display string such as `"csk-...7f2a"` (or `""` when unconfigured).
    public static func maskApiKey(_ raw: String?) -> String {
        guard let raw else { return "" }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        guard trimmed.count > minKeyLength else {
            return "****"
        }

        let knownPrefixes = ["sk-ant-", "sk-proj-", "sk-or-", "csk-", "sk-"]
        for prefix in knownPrefixes {
            if trimmed.hasPrefix(prefix), trimmed.count >= prefix.count + 8 {
                return "\(prefix)...\(trimmed.suffix(4))"
            }
        }
        if trimmed.count >= 12 {
            return "\(trimmed.prefix(4))...\(trimmed.suffix(4))"
        }
        return "\(trimmed.prefix(2))...\(trimmed.suffix(2))"
    }
}

struct NativeDirectKey<Binding: Codable>: Codable {
    let version: Int
    let binding: Binding
    let key: String

    init(binding: Binding, key: String) {
        self.version = 1
        self.binding = binding
        self.key = key
    }

    static func read(from store: DirectSecretStore, slot: String) -> Self? {
        guard let raw = try? store.readSecret(slot: slot),
              let record = try? JSONDecoder().decode(Self.self, from: Data(raw.utf8)),
              record.version == 1,
              DirectKeySecurity.validateApiKey(record.key) == record.key else {
            return nil
        }
        return record
    }

    func write(to store: DirectSecretStore, slot: String) throws {
        let data = try JSONEncoder().encode(self)
        try store.writeSecret(String(decoding: data, as: UTF8.self), slot: slot)
    }
}

private struct DirectLlmKeyBinding: Codable, Equatable {
    let provider: DirectLlmProvider
    let scheme: String
    let host: String
    let port: Int

    init?(provider: DirectLlmProvider, baseUrl: String) {
        guard let url = DirectLlmWire.validateBaseUrl(baseUrl),
              let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else {
            return nil
        }
        self.provider = provider
        self.scheme = scheme
        self.host = host
        self.port = url.port ?? (scheme == "https" ? 443 : 80)
    }
}

// MARK: - Provider & Data Models

public enum DirectLlmProvider: String, Codable, Sendable, CaseIterable, Equatable {
    case cerebras
    case openai
    case openrouter
    case anthropic
    case custom

    public var defaultBaseUrl: String {
        switch self {
        case .cerebras: return "https://api.cerebras.ai/v1"
        case .openai: return "https://api.openai.com/v1"
        case .openrouter: return "https://openrouter.ai/api/v1"
        case .anthropic: return "https://api.anthropic.com/v1"
        case .custom: return ""
        }
    }

    public var defaultModel: String {
        switch self {
        case .cerebras: return "qwen-3.8-27b"
        case .openai: return "gpt-4o-mini"
        case .openrouter: return "qwen/qwen3-32b"
        case .anthropic: return "claude-sonnet-4-5"
        case .custom: return ""
        }
    }

    public var presetModels: [String] {
        switch self {
        case .cerebras: return ["qwen-3.8-27b", "gemma-4-31b", "gpt-oss-120b", "zai-glm-4.7"]
        case .openai: return ["gpt-4o-mini", "gpt-4o", "gpt-5-mini"]
        case .openrouter: return ["qwen/qwen3-32b", "openai/gpt-4o-mini", "anthropic/claude-sonnet-4-5"]
        case .anthropic: return ["claude-sonnet-4-5", "claude-haiku-4-5"]
        case .custom: return []
        }
    }

    public var displayName: String {
        switch self {
        case .cerebras: return "Cerebras"
        case .openai: return "OpenAI"
        case .openrouter: return "OpenRouter"
        case .anthropic: return "Anthropic"
        case .custom: return "Custom"
        }
    }

    public static func parse(_ raw: String?) -> DirectLlmProvider? {
        guard let raw else { return nil }
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return DirectLlmProvider(rawValue: normalized)
    }
}

public struct DirectLlmConfigSnapshot: Codable, Sendable, Equatable {
    public let enabled: Bool
    public let configured: Bool
    public let provider: DirectLlmProvider
    public let baseUrl: String
    public let model: String
    public let maskedKey: String

    public init(
        enabled: Bool,
        configured: Bool,
        provider: DirectLlmProvider,
        baseUrl: String,
        model: String,
        maskedKey: String
    ) {
        self.enabled = enabled
        self.configured = configured
        self.provider = provider
        self.baseUrl = baseUrl
        self.model = model
        self.maskedKey = maskedKey
    }

    public func toDictionary() -> [String: Any] {
        [
            "enabled": enabled,
            "configured": configured,
            "provider": provider.rawValue,
            "baseUrl": baseUrl,
            "model": model,
            "maskedKey": maskedKey,
        ]
    }
}

public struct DirectLlmProbeResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let latencyMs: Int
    public let models: [String]
    public let error: String?

    public init(ok: Bool, latencyMs: Int, models: [String], error: String? = nil) {
        self.ok = ok
        self.latencyMs = max(0, latencyMs)
        self.models = models
        self.error = error
    }

    public func toDictionary() -> [String: Any] {
        var result: [String: Any] = [
            "ok": ok,
            "latencyMs": latencyMs,
            "models": models,
        ]
        if let error {
            result["error"] = error
        }
        return result
    }
}

public struct DirectLlmToolCall: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    public let argumentsJSON: String

    public init(id: String, name: String, argumentsJSON: String) {
        self.id = id
        self.name = name
        self.argumentsJSON = argumentsJSON
    }

    public func decodedArguments() -> [String: Any] {
        guard let data = argumentsJSON.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return [:]
        }
        return obj
    }

    public func toDictionary() -> [String: Any] {
        [
            "id": id,
            "name": name,
            "argumentsJSON": argumentsJSON,
            "arguments": decodedArguments(),
        ]
    }
}

public struct DirectLlmMessage: Codable, Sendable, Equatable {
    public let role: String
    public let content: String
    public let name: String?
    public let toolCallId: String?
    public let toolCalls: [DirectLlmToolCall]

    public init(
        role: String,
        content: String,
        name: String? = nil,
        toolCallId: String? = nil,
        toolCalls: [DirectLlmToolCall] = []
    ) {
        self.role = role
        self.content = content
        self.name = name
        self.toolCallId = toolCallId
        self.toolCalls = toolCalls
    }

    public static func fromDictionaries(_ rawMessages: [[String: Any]]) -> [DirectLlmMessage] {
        var messages: [DirectLlmMessage] = []
        messages.reserveCapacity(rawMessages.count)
        for item in rawMessages {
            let role = (item["role"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "user"
            let content = (item["content"] as? String) ?? ""
            let rawName = (item["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let name = (rawName?.isEmpty == false) ? rawName : nil
            let rawToolCallId = (item["toolCallId"] as? String ?? item["tool_call_id"] as? String)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let toolCallId = (rawToolCallId?.isEmpty == false) ? rawToolCallId : nil

            var calls: [DirectLlmToolCall] = []
            let rawCalls = (item["toolCalls"] as? [[String: Any]]) ?? (item["tool_calls"] as? [[String: Any]]) ?? []
            for call in rawCalls {
                let fnObj = (call["function"] as? [String: Any]) ?? call
                guard let callName = (fnObj["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !callName.isEmpty else {
                    continue
                }
                let rawCallId = (call["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                let callId = (rawCallId?.isEmpty == false) ? rawCallId! : "call_\(UUID().uuidString.prefix(8).lowercased())"
                let argsJSON: String
                if let jsonStr = fnObj["argumentsJSON"] as? String {
                    argsJSON = jsonStr
                } else if let jsonStr = fnObj["arguments"] as? String {
                    argsJSON = jsonStr
                } else if let argsDict = fnObj["arguments"] as? [String: Any] {
                    argsJSON = DirectLlmWire.serializeJSONObject(argsDict)
                } else {
                    argsJSON = "{}"
                }
                calls.append(DirectLlmToolCall(id: callId, name: callName, argumentsJSON: argsJSON))
            }

            messages.append(
                DirectLlmMessage(
                    role: role,
                    content: content,
                    name: name,
                    toolCallId: toolCallId,
                    toolCalls: calls
                )
            )
        }
        return messages
    }
}

public struct DirectLlmToolSpec: Sendable, Equatable {
    public let name: String
    public let description: String
    public let parametersJSON: String
    public let strict: Bool

    public init(
        name: String,
        description: String = "",
        parametersJSON: String = "{}",
        strict: Bool = false
    ) {
        self.name = name
        self.description = description
        let trimmed = parametersJSON.trimmingCharacters(in: .whitespacesAndNewlines)
        self.parametersJSON = trimmed.isEmpty ? "{}" : trimmed
        self.strict = strict
    }

    public init(
        name: String,
        description: String = "",
        parameters: [String: Any],
        strict: Bool = false
    ) {
        self.name = name
        self.description = description
        self.parametersJSON = DirectLlmWire.serializeJSONObject(parameters)
        self.strict = strict
    }

    public static func fromDictionaries(_ rawTools: [[String: Any]]) -> [DirectLlmToolSpec] {
        var specs: [DirectLlmToolSpec] = []
        specs.reserveCapacity(rawTools.count)
        for item in rawTools {
            let fnObj = (item["function"] as? [String: Any]) ?? item
            guard let name = (fnObj["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !name.isEmpty else {
                continue
            }
            let description = (fnObj["description"] as? String) ?? ""
            let strict = (fnObj["strict"] as? Bool) ?? (item["strict"] as? Bool) ?? false
            if let paramsDict = (fnObj["parameters"] as? [String: Any]) ?? (fnObj["input_schema"] as? [String: Any]) {
                specs.append(DirectLlmToolSpec(name: name, description: description, parameters: paramsDict, strict: strict))
            } else if let paramsJSON = fnObj["parametersJSON"] as? String {
                specs.append(DirectLlmToolSpec(name: name, description: description, parametersJSON: paramsJSON, strict: strict))
            } else {
                specs.append(DirectLlmToolSpec(name: name, description: description, parametersJSON: "{}", strict: strict))
            }
        }
        return specs
    }
}

public struct DirectLlmTokenUsage: Codable, Sendable, Equatable {
    public let promptTokens: Int
    public let completionTokens: Int
    public let totalTokens: Int

    public init(promptTokens: Int = 0, completionTokens: Int = 0, totalTokens: Int? = nil) {
        let p = max(0, promptTokens)
        let c = max(0, completionTokens)
        self.promptTokens = p
        self.completionTokens = c
        self.totalTokens = totalTokens ?? (p + c)
    }

    public func toDictionary() -> [String: Any] {
        [
            "promptTokens": promptTokens,
            "completionTokens": completionTokens,
            "totalTokens": totalTokens,
        ]
    }
}

public struct DirectLlmCompletion: Codable, Sendable, Equatable {
    public let text: String
    public let toolCalls: [DirectLlmToolCall]
    public let finishReason: String
    public let model: String
    public let provider: DirectLlmProvider
    public let aborted: Bool
    public let usage: DirectLlmTokenUsage

    public init(
        text: String,
        toolCalls: [DirectLlmToolCall],
        finishReason: String,
        model: String,
        provider: DirectLlmProvider,
        aborted: Bool,
        usage: DirectLlmTokenUsage = DirectLlmTokenUsage()
    ) {
        self.text = text
        self.toolCalls = toolCalls
        self.finishReason = finishReason
        self.model = model
        self.provider = provider
        self.aborted = aborted
        self.usage = usage
    }

    public func toDictionary(streamId: String? = nil) -> [String: Any] {
        var dict: [String: Any] = [
            "text": text,
            "toolCalls": toolCalls.map { $0.toDictionary() },
            "finishReason": finishReason,
            "model": model,
            "modelId": model,
            "provider": provider.rawValue,
            "aborted": aborted,
            "usage": usage.toDictionary(),
        ]
        if let streamId {
            dict["streamId"] = streamId
            dict["id"] = streamId
        }
        return dict
    }
}

public enum DirectLlmError: Error, LocalizedError, Equatable, Sendable {
    case invalidApiKey
    case invalidBaseUrl(String)
    case notConfigured
    case httpError(statusCode: Int, message: String, code: String?)
    case providerToolCallParseFailed(String)
    case invalidResponse(String)

    public var errorDescription: String? {
        switch self {
        case .invalidApiKey:
            return "API key must be 8 to 1024 printable ASCII characters with no spaces."
        case .invalidBaseUrl(let value):
            return "Invalid provider base URL: \(value)"
        case .notConfigured:
            return "Direct-Key LLM is not configured with a valid provider, model, and API key."
        case .httpError(let statusCode, let message, _):
            return message.isEmpty ? "Provider request failed with HTTP \(statusCode)." : "HTTP \(statusCode): \(message)"
        case .providerToolCallParseFailed(let message):
            return message.isEmpty ? "Provider could not parse model tool call." : message
        case .invalidResponse(let message):
            return message
        }
    }
}

// MARK: - Wire Formatting, Sanitization & SSE Parsers

/// Pure deterministic wire-contract helpers for OpenAI-compatible (Cerebras, OpenAI, OpenRouter, Custom)
/// and Anthropic Messages APIs.
public enum DirectLlmWire {
    public static let anthropicVersion = "2023-06-01"
    public static let defaultAnthropicMaxTokens = 1_024

    private static let dataSchemaKeywords: Set<String> = ["enum", "const", "default", "examples"]
    private static let defaultTemperatureOnlyRegex = try! NSRegularExpression(
        pattern: #"^(?:o\d|gpt-5(?!.*-chat))"#,
        options: [.caseInsensitive]
    )
    private static let cerebrasPrefixRegex = try! NSRegularExpression(
        pattern: #"^(?:cerebras[:/]|openai/)"#,
        options: [.caseInsensitive]
    )
    private static let modelVariantSuffixRegex = try! NSRegularExpression(
        pattern: #":(?!free$).+$"#,
        options: [.caseInsensitive]
    )
    private static let writtenBlockRegex = try! NSRegularExpression(
        pattern: #"<tool_call>([\s\S]*?)</tool_call>"#,
        options: []
    )
    private static let writtenMarkerRegex = try! NSRegularExpression(
        pattern: #"<\s*/?\s*tool_call\b|<\s*function(?:=|_call\b)"#,
        options: [.caseInsensitive]
    )
    private static let writtenFunctionRegex = try! NSRegularExpression(
        pattern: #"^<function=([^>\s]+)>([\s\S]*?)</function>$"#,
        options: []
    )
    private static let writtenParameterRegex = try! NSRegularExpression(
        pattern: #"<parameter=([^>\s]+)>([\s\S]*?)</parameter>"#,
        options: []
    )

    public static func normalizeBaseUrl(_ raw: String) -> String {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        return trimmed
    }

    public static func validateBaseUrl(_ raw: String) -> URL? {
        let normalized = normalizeBaseUrl(raw)
        guard !normalized.isEmpty,
              let components = URLComponents(string: normalized),
              let scheme = components.scheme?.lowercased(),
              scheme == "https" || scheme == "http",
              let host = components.host,
              !host.isEmpty,
              // Userinfo would persist embedded credentials in defaults, and
              // a fragment is never sent to a server: reject both (an empty
              // trailing "#" is harmless). A query is legitimate (e.g. Azure
              // api-version) and is preserved by endpointUrl below.
              components.user == nil,
              components.password == nil,
              (components.fragment ?? "").isEmpty,
              let url = components.url else {
            return nil
        }
        return url
    }

    /// Appends an endpoint path to the base URL's path component and
    /// re-attaches any query, so query-bearing bases (Azure api-version)
    /// keep working instead of corrupting the appended path.
    public static func endpointUrl(baseUrl: String, path: String) -> URL? {
        guard var components = URLComponents(string: normalizeBaseUrl(baseUrl)) else {
            return nil
        }
        var basePath = components.path
        while basePath.hasSuffix("/") { basePath.removeLast() }
        components.path = basePath + path
        if (components.query ?? "").isEmpty { components.query = nil }
        components.fragment = nil
        return components.url
    }

    public static func isCerebrasEndpoint(provider: DirectLlmProvider, baseUrl: String) -> Bool {
        if provider == .cerebras {
            return true
        }
        guard let host = URLComponents(string: normalizeBaseUrl(baseUrl))?.host?.lowercased() else {
            return false
        }
        return host == "cerebras.ai" || host.hasSuffix(".cerebras.ai")
    }

    public static func normalizedModelId(_ model: String) -> String {
        var value = model.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let fullRange1 = NSRange(value.startIndex..<value.endIndex, in: value)
        value = cerebrasPrefixRegex.stringByReplacingMatches(in: value, range: fullRange1, withTemplate: "")
        let fullRange2 = NSRange(value.startIndex..<value.endIndex, in: value)
        value = modelVariantSuffixRegex.stringByReplacingMatches(in: value, range: fullRange2, withTemplate: "")
        return value
    }

    /// Upstream Cerebras reasoning effort mapping (`chat.vibe:640-646`):
    /// - `qwen-3.8-27b`, `gemma-4-31b`, `zai-glm-4.7` -> `"none"`
    /// - `gpt-oss-120b` -> `"low"`
    /// - all other models / non-Cerebras endpoints -> `nil` (omit)
    public static func cerebrasReasoningEffort(provider: DirectLlmProvider, baseUrl: String, model: String) -> String? {
        guard isCerebrasEndpoint(provider: provider, baseUrl: baseUrl) else {
            return nil
        }
        switch normalizedModelId(model) {
        case "qwen-3.8-27b", "gemma-4-31b", "zai-glm-4.7":
            return "none"
        case "gpt-oss-120b":
            return "low"
        default:
            return nil
        }
    }

    /// Upstream OpenAI default-temperature-only rule (`chat.vibe:648`): `/^(?:o\d|gpt-5(?!.*-chat))/`.
    public static func omitsTemperature(model: String) -> Bool {
        let normalized = normalizedModelId(model)
        let range = NSRange(normalized.startIndex..<normalized.endIndex, in: normalized)
        return defaultTemperatureOnlyRegex.firstMatch(in: normalized, range: range) != nil
    }

    public static func compactText(_ raw: String) -> String {
        let lines = raw
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
            .map { line -> String in
                var result = ""
                var prevSpace = false
                for ch in line {
                    if ch == " " || ch == "\t" {
                        if !prevSpace {
                            result.append(" ")
                            prevSpace = true
                        }
                    } else {
                        result.append(ch)
                        prevSpace = false
                    }
                }
                return result.trimmingCharacters(in: .whitespaces)
            }
        var collapsed: [String] = []
        for line in lines {
            if line.isEmpty {
                continue
            }
            collapsed.append(line)
        }
        return collapsed.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func serializeJSONObject(_ object: Any) -> String {
        guard JSONSerialization.isValidJSONObject(object),
              let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
              let string = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return string
    }

    private static func isJSONBoolean(_ value: Any) -> Bool {
        guard let number = value as? NSNumber else { return false }
        return CFGetTypeID(number) == CFBooleanGetTypeID()
    }

    /// Strips `$schema`, `pattern`, `additionalProperties: true`, and empty non-strict `required: []`
    /// while preserving `properties` keys and `enum`/`const`/`default`/`examples` data values.
    public static func sanitizeToolSchema(_ schema: Any, strict: Bool = false, inProperties: Bool = false) -> Any {
        if let array = schema as? [Any] {
            return array.map { sanitizeToolSchema($0, strict: strict, inProperties: false) }
        }
        guard let dict = schema as? [String: Any] else {
            return schema
        }
        if inProperties {
            var sanitizedProps: [String: Any] = [:]
            for (key, value) in dict {
                sanitizedProps[key] = sanitizeToolSchema(value, strict: strict, inProperties: false)
            }
            return sanitizedProps
        }
        var result: [String: Any] = [:]
        for (key, value) in dict {
            if key == "$schema", value is String {
                continue
            }
            if key == "pattern", value is String {
                continue
            }
            if key == "additionalProperties", isJSONBoolean(value), (value as? Bool) == true {
                continue
            }
            if !strict, key == "required", let arr = value as? [Any], arr.isEmpty {
                continue
            }
            if key == "description", let desc = value as? String {
                let compact = compactText(desc)
                if !compact.isEmpty {
                    result[key] = compact
                }
                continue
            }
            if key == "properties", let props = value as? [String: Any] {
                result[key] = sanitizeToolSchema(props, strict: strict, inProperties: true)
                continue
            }
            if dataSchemaKeywords.contains(key) {
                result[key] = value
            } else {
                result[key] = sanitizeToolSchema(value, strict: strict, inProperties: false)
            }
        }
        return result
    }

    private static func decodedParametersObject(from tool: DirectLlmToolSpec) -> [String: Any] {
        guard let data = tool.parametersJSON.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              !dict.isEmpty else {
            return ["type": "object", "properties": [String: Any]()]
        }
        var copy = dict
        if copy["type"] == nil {
            copy["type"] = "object"
        }
        if copy["properties"] == nil {
            copy["properties"] = [String: Any]()
        }
        return copy
    }

    public static func buildOpenAITools(
        _ tools: [DirectLlmToolSpec],
        uniformStrictness: Bool
    ) -> [[String: Any]] {
        guard !tools.isEmpty else { return [] }
        let strictSent = !uniformStrictness || tools.allSatisfy { $0.strict }
        return tools.map { tool in
            let strict = strictSent && tool.strict
            let sanitized = sanitizeToolSchema(decodedParametersObject(from: tool), strict: strict) as? [String: Any]
                ?? ["type": "object", "properties": [String: Any]()]
            var fn: [String: Any] = [
                "name": tool.name,
                "parameters": sanitized,
            ]
            let desc = compactText(tool.description)
            if !desc.isEmpty {
                fn["description"] = desc
            }
            if strict {
                fn["strict"] = true
            }
            return [
                "type": "function",
                "function": fn,
            ]
        }
    }

    public static func buildAnthropicTools(_ tools: [DirectLlmToolSpec]) -> [[String: Any]] {
        tools.map { tool in
            let sanitized = sanitizeToolSchema(decodedParametersObject(from: tool), strict: false) as? [String: Any]
                ?? ["type": "object", "properties": [String: Any]()]
            var entry: [String: Any] = [
                "name": tool.name,
                "input_schema": sanitized,
            ]
            let desc = compactText(tool.description)
            if !desc.isEmpty {
                entry["description"] = desc
            }
            return entry
        }
    }

    /// Pairs every `role: "tool"` response directly after its announcing `role: "assistant"` (`tool_calls`) message.
    /// Orphan tool results fall back to a user message so strict providers never reject the sequence.
    public static func buildOpenAIMessages(
        messages: [DirectLlmMessage],
        systemPrompt: String?
    ) -> [[String: Any]] {
        final class Node {
            var message: [String: Any]
            var responses: [[String: Any]] = []
            init(_ message: [String: Any]) {
                self.message = message
            }
        }

        var rawTurns: [[String: Any]] = []
        for message in messages {
            let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            switch role {
            case "system", "developer":
                rawTurns.append([
                    "role": "system",
                    "content": message.content,
                ])
            case "tool":
                var turn: [String: Any] = [
                    "role": "tool",
                    "tool_call_id": message.toolCallId ?? "",
                    "content": message.content,
                ]
                if let name = message.name, !name.isEmpty {
                    turn["name"] = name
                }
                rawTurns.append(turn)
            case "assistant":
                if !message.toolCalls.isEmpty {
                    let wireCalls: [[String: Any]] = message.toolCalls.map { call in
                        [
                            "id": call.id,
                            "type": "function",
                            "function": [
                                "name": call.name,
                                "arguments": call.argumentsJSON.isEmpty ? "{}" : call.argumentsJSON,
                            ],
                        ]
                    }
                    var turn: [String: Any] = [
                        "role": "assistant",
                        "tool_calls": wireCalls,
                    ]
                    turn["content"] = message.content.isEmpty ? NSNull() : message.content
                    rawTurns.append(turn)
                } else {
                    rawTurns.append([
                        "role": "assistant",
                        "content": message.content,
                    ])
                }
            default:
                var turn: [String: Any] = [
                    "role": "user",
                    "content": message.content,
                ]
                if let name = message.name, !name.isEmpty {
                    turn["name"] = name
                }
                rawTurns.append(turn)
            }
        }

        var nodes: [Node] = []
        var announcerByCallId: [String: Node] = [:]

        for turn in rawTurns {
            if (turn["role"] as? String) == "tool" {
                let callId = (turn["tool_call_id"] as? String) ?? ""
                if !callId.isEmpty, let owner = announcerByCallId[callId] {
                    owner.responses.append(turn)
                } else {
                    let text = (turn["content"] as? String) ?? ""
                    nodes.append(Node([
                        "role": "user",
                        "content": "[tool result]\n\(text)",
                    ]))
                }
                continue
            }
            let node = Node(turn)
            nodes.append(node)
            if let toolCalls = turn["tool_calls"] as? [[String: Any]] {
                for call in toolCalls {
                    if let id = call["id"] as? String, !id.isEmpty {
                        announcerByCallId[id] = node
                    }
                }
            }
        }

        var paired: [[String: Any]] = []
        for node in nodes {
            paired.append(node.message)
            paired.append(contentsOf: node.responses)
        }

        if let sys = systemPrompt?.trimmingCharacters(in: .whitespacesAndNewlines), !sys.isEmpty {
            let alreadyPresent = paired.contains {
                ($0["role"] as? String) == "system"
                    && (($0["content"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) == sys)
            }
            if !alreadyPresent {
                paired.insert(["role": "system", "content": sys], at: 0)
            }
        }
        return paired
    }

    /// Translates conversation messages into Anthropic top-level `system` + alternating `user`/`assistant`
    /// messages containing `text`, `tool_use`, and merged `tool_result` content blocks.
    public static func buildAnthropicConversation(
        messages: [DirectLlmMessage],
        systemPrompt: String?
    ) -> (system: String?, messages: [[String: Any]]) {
        var systemParts: [String] = []
        if let sys = systemPrompt?.trimmingCharacters(in: .whitespacesAndNewlines), !sys.isEmpty {
            systemParts.append(sys)
        }

        var wireMessages: [[String: Any]] = []

        func appendTurn(role: String, blocks: [[String: Any]]) {
            guard !blocks.isEmpty else { return }
            if let lastRole = wireMessages.last?["role"] as? String, lastRole == role {
                var existingBlocks = (wireMessages[wireMessages.count - 1]["content"] as? [[String: Any]]) ?? []
                existingBlocks.append(contentsOf: blocks)
                wireMessages[wireMessages.count - 1]["content"] = existingBlocks
            } else {
                wireMessages.append([
                    "role": role,
                    "content": blocks,
                ])
            }
        }

        for message in messages {
            let role = message.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            switch role {
            case "system", "developer":
                let trimmed = message.content.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty, !systemParts.contains(trimmed) {
                    systemParts.append(trimmed)
                }
            case "assistant":
                var blocks: [[String: Any]] = []
                if !message.content.isEmpty {
                    blocks.append([
                        "type": "text",
                        "text": message.content,
                    ])
                }
                for call in message.toolCalls {
                    blocks.append([
                        "type": "tool_use",
                        "id": call.id,
                        "name": call.name,
                        "input": call.decodedArguments(),
                    ])
                }
                if blocks.isEmpty {
                    blocks.append(["type": "text", "text": ""])
                }
                appendTurn(role: "assistant", blocks: blocks)
            case "tool":
                let toolUseId = message.toolCallId ?? ""
                let block: [String: Any] = [
                    "type": "tool_result",
                    "tool_use_id": toolUseId,
                    "content": message.content,
                ]
                appendTurn(role: "user", blocks: [block])
            default:
                let block: [String: Any] = [
                    "type": "text",
                    "text": message.content,
                ]
                appendTurn(role: "user", blocks: [block])
            }
        }

        let combinedSystem = systemParts.isEmpty ? nil : systemParts.joined(separator: "\n\n")
        return (system: combinedSystem, messages: wireMessages)
    }

    public static func buildOpenAIChatRequestBody(
        provider: DirectLlmProvider,
        baseUrl: String,
        model: String,
        messages: [DirectLlmMessage],
        systemPrompt: String?,
        tools: [DirectLlmToolSpec],
        maxTokens: Int?,
        temperature: Double?,
        stream: Bool = true
    ) -> [String: Any] {
        let isCerebras = isCerebrasEndpoint(provider: provider, baseUrl: baseUrl)
        var body: [String: Any] = [
            "model": model,
            "messages": buildOpenAIMessages(messages: messages, systemPrompt: systemPrompt),
            "stream": stream,
        ]
        if stream {
            body["stream_options"] = ["include_usage": true]
        }
        if let maxTokens, maxTokens > 0 {
            body["max_completion_tokens"] = maxTokens
        }
        if let effort = cerebrasReasoningEffort(provider: provider, baseUrl: baseUrl, model: model) {
            body["reasoning_effort"] = effort
        }
        if let temperature, temperature.isFinite, !omitsTemperature(model: model) {
            body["temperature"] = max(0.0, min(2.0, temperature))
        }
        if !tools.isEmpty {
            body["tools"] = buildOpenAITools(tools, uniformStrictness: isCerebras)
            body["tool_choice"] = "auto"
        }
        return body
    }

    public static func buildAnthropicMessagesRequestBody(
        model: String,
        messages: [DirectLlmMessage],
        systemPrompt: String?,
        tools: [DirectLlmToolSpec],
        maxTokens: Int?,
        temperature: Double?,
        stream: Bool = true
    ) -> [String: Any] {
        let conversation = buildAnthropicConversation(messages: messages, systemPrompt: systemPrompt)
        let resolvedMaxTokens = (maxTokens ?? defaultAnthropicMaxTokens) > 0
            ? (maxTokens ?? defaultAnthropicMaxTokens)
            : defaultAnthropicMaxTokens
        var body: [String: Any] = [
            "model": model,
            "messages": conversation.messages,
            "max_tokens": resolvedMaxTokens,
            "stream": stream,
        ]
        if let system = conversation.system {
            body["system"] = system
        }
        if let temperature, temperature.isFinite {
            body["temperature"] = max(0.0, min(1.0, temperature))
        }
        if !tools.isEmpty {
            body["tools"] = buildAnthropicTools(tools)
            body["tool_choice"] = ["type": "auto"]
        }
        return body
    }

    public static func buildChatURLRequest(
        provider: DirectLlmProvider,
        baseUrl: String,
        model: String,
        apiKey: String,
        messages: [DirectLlmMessage],
        systemPrompt: String?,
        tools: [DirectLlmToolSpec],
        maxTokens: Int?,
        temperature: Double?,
        stream: Bool = true
    ) throws -> URLRequest {
        guard validateBaseUrl(baseUrl) != nil else {
            throw DirectLlmError.invalidBaseUrl(baseUrl)
        }
        let normalizedBase = normalizeBaseUrl(baseUrl)
        let endpointPath = provider == .anthropic ? "/messages" : "/chat/completions"
        guard let url = endpointUrl(baseUrl: baseUrl, path: endpointPath) else {
            throw DirectLlmError.invalidBaseUrl(baseUrl)
        }

        let bodyDict: [String: Any]
        if provider == .anthropic {
            bodyDict = buildAnthropicMessagesRequestBody(
                model: model,
                messages: messages,
                systemPrompt: systemPrompt,
                tools: tools,
                maxTokens: maxTokens,
                temperature: temperature,
                stream: stream
            )
        } else {
            bodyDict = buildOpenAIChatRequestBody(
                provider: provider,
                baseUrl: normalizedBase,
                model: model,
                messages: messages,
                systemPrompt: systemPrompt,
                tools: tools,
                maxTokens: maxTokens,
                temperature: temperature,
                stream: stream
            )
        }

        let bodyData = try JSONSerialization.data(withJSONObject: bodyDict, options: [])
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = bodyData
        request.timeoutInterval = 60
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(stream ? "text/event-stream" : "application/json", forHTTPHeaderField: "Accept")
        if provider == .anthropic {
            request.setValue(apiKey, forHTTPHeaderField: "x-api-key")
            request.setValue(anthropicVersion, forHTTPHeaderField: "anthropic-version")
        } else {
            request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
            request.setValue(UUID().uuidString, forHTTPHeaderField: "idempotency-key")
        }
        return request
    }

    public static func buildModelsProbeRequest(
        provider: DirectLlmProvider,
        baseUrl: String,
        apiKey: String
    ) throws -> URLRequest {
        guard validateBaseUrl(baseUrl) != nil else {
            throw DirectLlmError.invalidBaseUrl(baseUrl)
        }
        guard let url = endpointUrl(baseUrl: baseUrl, path: "/models") else {
            throw DirectLlmError.invalidBaseUrl(baseUrl)
        }
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if provider == .anthropic {
            request.setValue(apiKey, forHTTPHeaderField: "x-api-key")
            request.setValue(anthropicVersion, forHTTPHeaderField: "anthropic-version")
        } else {
            request.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    /// Fallback parser for Qwen `<tool_call>` XML (`<function=NAME><parameter=K>V</parameter></function>`)
    /// and JSON (`{"name":"...","arguments":{...}}`) text blocks matching `chat.vibe:301-372`.
    public static func extractWrittenToolCalls(
        from text: String,
        offeredTools: [DirectLlmToolSpec]
    ) -> (cleanedText: String, calls: [DirectLlmToolCall])? {
        guard !offeredTools.isEmpty else { return nil }
        let fullRange = NSRange(text.startIndex..<text.endIndex, in: text)
        guard writtenMarkerRegex.firstMatch(in: text, range: fullRange) != nil else {
            return nil
        }

        let offeredByName: [String: DirectLlmToolSpec] = Dictionary(
            uniqueKeysWithValues: offeredTools.map { ($0.name, $0) }
        )
        let matches = writtenBlockRegex.matches(in: text, range: fullRange)
        guard !matches.isEmpty else { return nil }

        var parsedCalls: [DirectLlmToolCall] = []
        var remainder = text

        for match in matches.reversed() {
            guard let blockRange = Range(match.range(at: 0), in: remainder),
                  let innerRange = Range(match.range(at: 1), in: remainder) else {
                return nil
            }
            let body = String(remainder[innerRange]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard let call = parseSingleWrittenCall(body: body, offeredByName: offeredByName, index: parsedCalls.count) else {
                return nil
            }
            parsedCalls.append(call)
            remainder.removeSubrange(blockRange)
        }

        parsedCalls.reverse()
        // Re-index IDs in forward order for deterministic output
        let orderedCalls = parsedCalls.enumerated().map { idx, call in
            DirectLlmToolCall(id: "written_call_\(idx + 1)", name: call.name, argumentsJSON: call.argumentsJSON)
        }

        let remRange = NSRange(remainder.startIndex..<remainder.endIndex, in: remainder)
        if orderedCalls.isEmpty || writtenMarkerRegex.firstMatch(in: remainder, range: remRange) != nil {
            return nil
        }

        return (cleanedText: remainder.trimmingCharacters(in: .whitespacesAndNewlines), calls: orderedCalls)
    }

    private static func parseSingleWrittenCall(
        body: String,
        offeredByName: [String: DirectLlmToolSpec],
        index: Int
    ) -> DirectLlmToolCall? {
        let range = NSRange(body.startIndex..<body.endIndex, in: body)
        if let fnMatch = writtenFunctionRegex.firstMatch(in: body, range: range),
           let nameRange = Range(fnMatch.range(at: 1), in: body),
           let paramsRange = Range(fnMatch.range(at: 2), in: body) {
            let fnName = String(body[nameRange])
            guard let tool = offeredByName[fnName] else { return nil }
            let paramsBody = String(body[paramsRange])
            let pFullRange = NSRange(paramsBody.startIndex..<paramsBody.endIndex, in: paramsBody)
            let pMatches = writtenParameterRegex.matches(in: paramsBody, range: pFullRange)
            var args: [String: Any] = [:]
            var leftover = paramsBody
            for pMatch in pMatches.reversed() {
                guard let fullPRange = Range(pMatch.range(at: 0), in: leftover),
                      let keyRange = Range(pMatch.range(at: 1), in: leftover),
                      let valRange = Range(pMatch.range(at: 2), in: leftover) else {
                    return nil
                }
                let key = String(leftover[keyRange])
                let rawVal = String(leftover[valRange])
                args[key] = parseWrittenParameterValue(tool: tool, key: key, raw: rawVal)
                leftover.removeSubrange(fullPRange)
            }
            guard leftover.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                return nil
            }
            return DirectLlmToolCall(
                id: "written_call_\(index + 1)",
                name: tool.name,
                argumentsJSON: serializeJSONObject(args)
            )
        }

        // JSON form: {"name": "...", "arguments": {...}}
        guard let data = body.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let name = obj["name"] as? String,
              offeredByName[name] != nil else {
            return nil
        }
        let rawArgs = obj["arguments"] ?? [String: Any]()
        let argsDict: [String: Any]?
        if let dict = rawArgs as? [String: Any] {
            argsDict = dict
        } else if let jsonStr = rawArgs as? String,
                  let strData = jsonStr.data(using: .utf8),
                  let parsed = try? JSONSerialization.jsonObject(with: strData) as? [String: Any] {
            argsDict = parsed
        } else {
            argsDict = nil
        }
        guard let resolvedArgs = argsDict else { return nil }
        return DirectLlmToolCall(
            id: "written_call_\(index + 1)",
            name: name,
            argumentsJSON: serializeJSONObject(resolvedArgs)
        )
    }

    private static func parseWrittenParameterValue(tool: DirectLlmToolSpec, key: String, raw: String) -> Any {
        var value = raw
        if value.hasPrefix("\r\n") {
            value.removeFirst(2)
        } else if value.hasPrefix("\n") {
            value.removeFirst(1)
        }
        if value.hasSuffix("\r\n") {
            value.removeLast(2)
        } else if value.hasSuffix("\n") {
            value.removeLast(1)
        }

        if writtenParameterExpectsString(tool: tool, key: key) {
            return value
        }
        if let data = value.data(using: .utf8),
           let parsed = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) {
            return parsed
        }
        return value
    }

    private static func writtenParameterExpectsString(tool: DirectLlmToolSpec, key: String) -> Bool {
        guard let data = tool.parametersJSON.data(using: .utf8),
              let schema = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let properties = schema["properties"] as? [String: Any],
              let prop = properties[key] as? [String: Any],
              let typeValue = prop["type"] else {
            return true
        }
        if let strType = typeValue as? String {
            return strType == "string"
        }
        if let arrType = typeValue as? [String] {
            return arrType.contains("string")
        }
        return true
    }

    /// Maps Anthropic `stop_reason` to canonical OpenAI-style `finishReason`.
    public static func mapAnthropicStopReason(_ stopReason: String?) -> String {
        switch stopReason {
        case "tool_use": return "tool_calls"
        case "end_turn", "stop_sequence": return "stop"
        case "max_tokens": return "length"
        case let other? where !other.isEmpty: return other
        default: return "stop"
        }
    }

    public static func parseProviderError(statusCode: Int, data: Data) -> DirectLlmError {
        if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let errObj = (json["error"] as? [String: Any]) ?? json
            let message = (errObj["message"] as? String)
                ?? (json["error"] as? String)
                ?? ""
            let code = errObj["code"] as? String
            let type = errObj["type"] as? String
            let param = errObj["param"] as? String
            if statusCode == 400 && (code == "parser_error" || (type == "generation_error" && param == "tool_calls")) {
                return .providerToolCallParseFailed(message)
            }
            return .httpError(statusCode: statusCode, message: String(message.prefix(240)), code: code ?? type)
        }
        let fallback = String(data: data.prefix(240), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return .httpError(statusCode: statusCode, message: fallback, code: nil)
    }

    public static func parseModelsList(from data: Data) -> [String] {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = json["data"] as? [[String: Any]] else {
            return []
        }
        return list.compactMap { entry -> String? in
            guard let id = entry["id"] as? String, !id.isEmpty else { return nil }
            return id
        }
    }
}

// MARK: - Stream Abort Control

private final class DirectStreamAbortFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var aborted = false

    func markAborted() {
        lock.lock()
        aborted = true
        lock.unlock()
    }

    var isAborted: Bool {
        lock.lock()
        let val = aborted
        lock.unlock()
        return val
    }
}

// MARK: - DirectLlmCoordinator

/// Native Swift Direct-Key LLM coordinator supporting Cerebras, OpenAI, OpenRouter, Anthropic,
/// and custom OpenAI-compatible endpoints. Secrets live strictly in Keychain (`direct-llm-api-key`)
/// while non-secret preferences live in `UserDefaults`.
public actor DirectLlmCoordinator {
    public static let shared = DirectLlmCoordinator()

    private enum DefaultsKey {
        static let enabled = "eliza.directLlm.enabled"
        static let provider = "eliza.directLlm.provider"
        static let baseUrl = "eliza.directLlm.baseUrl"
        static let model = "eliza.directLlm.model"
    }

    private let session: URLSession
    private let defaults: UserDefaults
    private let secretStore: DirectSecretStore

    private struct ActiveStream {
        let abortFlag: DirectStreamAbortFlag
        let task: Task<DirectLlmCompletion, Error>
    }

    private var activeStreams: [String: ActiveStream] = [:]

    public init(
        session: URLSession = .shared,
        defaults: UserDefaults = AppGroupContainer.sharedDefaults,
        secretStore: DirectSecretStore = KeychainDirectSecretStore()
    ) {
        self.session = session
        self.defaults = defaults
        self.secretStore = secretStore
    }

    // MARK: - Configuration API

    public func getConfig() -> DirectLlmConfigSnapshot {
        let provider = DirectLlmProvider.parse(defaults.string(forKey: DefaultsKey.provider)) ?? .cerebras
        let storedBaseUrl = DirectLlmWire.normalizeBaseUrl(defaults.string(forKey: DefaultsKey.baseUrl) ?? "")
        let resolvedBaseUrl = storedBaseUrl.isEmpty ? provider.defaultBaseUrl : storedBaseUrl
        let storedModel = (defaults.string(forKey: DefaultsKey.model) ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedModel = storedModel.isEmpty ? provider.defaultModel : storedModel
        let enabled = defaults.bool(forKey: DefaultsKey.enabled)
        let rawKey = loadStoredApiKey(provider: provider, baseUrl: resolvedBaseUrl)
        let masked = DirectKeySecurity.maskApiKey(rawKey)
        let configured = rawKey != nil
            && DirectLlmWire.validateBaseUrl(resolvedBaseUrl) != nil
            && !resolvedModel.isEmpty

        return DirectLlmConfigSnapshot(
            enabled: enabled,
            configured: configured,
            provider: provider,
            baseUrl: resolvedBaseUrl,
            model: resolvedModel,
            maskedKey: masked
        )
    }

    @discardableResult
    public func saveConfig(
        enabled: Bool? = nil,
        provider: DirectLlmProvider? = nil,
        baseUrl: String? = nil,
        model: String? = nil,
        apiKey: String? = nil,
        clearKey: Bool = false
    ) throws -> DirectLlmConfigSnapshot {
        let previous = getConfig()
        let nextProvider = provider ?? previous.provider
        let providerChanged = nextProvider != previous.provider

        // Validate key BEFORE mutating any persisted state.
        var validatedNewKey: String?
        if !clearKey, let rawKey = apiKey {
            let trimmed = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                guard let valid = DirectKeySecurity.validateApiKey(trimmed) else {
                    throw DirectLlmError.invalidApiKey
                }
                validatedNewKey = valid
            }
        }

        // Resolve & validate baseUrl BEFORE mutating state.
        let nextBaseUrl: String
        if let baseUrl {
            let normalized = DirectLlmWire.normalizeBaseUrl(baseUrl)
            if normalized.isEmpty {
                nextBaseUrl = nextProvider.defaultBaseUrl
            } else {
                guard DirectLlmWire.validateBaseUrl(normalized) != nil else {
                    throw DirectLlmError.invalidBaseUrl(baseUrl)
                }
                nextBaseUrl = normalized
            }
        } else if providerChanged {
            nextBaseUrl = nextProvider.defaultBaseUrl
        } else {
            nextBaseUrl = previous.baseUrl.isEmpty ? nextProvider.defaultBaseUrl : previous.baseUrl
        }

        let nextModel: String
        if let model {
            let trimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
            nextModel = trimmed.isEmpty ? nextProvider.defaultModel : trimmed
        } else if providerChanged {
            nextModel = nextProvider.defaultModel
        } else {
            nextModel = previous.model.isEmpty ? nextProvider.defaultModel : previous.model
        }

        if clearKey {
            try secretStore.removeSecret(slot: ElizaSecureStoreCore.directLlmApiKeySlot)
        } else if let validatedNewKey {
            guard let binding = DirectLlmKeyBinding(provider: nextProvider, baseUrl: nextBaseUrl) else {
                throw DirectLlmError.invalidBaseUrl(nextBaseUrl)
            }
            try NativeDirectKey(binding: binding, key: validatedNewKey)
                .write(to: secretStore, slot: ElizaSecureStoreCore.directLlmApiKeySlot)
        }

        defaults.set(nextProvider.rawValue, forKey: DefaultsKey.provider)
        defaults.set(nextBaseUrl, forKey: DefaultsKey.baseUrl)
        defaults.set(nextModel, forKey: DefaultsKey.model)
        if let enabled {
            defaults.set(enabled, forKey: DefaultsKey.enabled)
        } else if clearKey {
            defaults.set(false, forKey: DefaultsKey.enabled)
        }

        let snapshot = getConfig()
        ElizaDiagnosticsLog.record(
            "DirectLlm saveConfig provider=\(snapshot.provider.rawValue) model=\(snapshot.model) enabled=\(snapshot.enabled) configured=\(snapshot.configured)"
        )
        return snapshot
    }

    @discardableResult
    public func clearConfig() -> DirectLlmConfigSnapshot {
        try? secretStore.removeSecret(slot: ElizaSecureStoreCore.directLlmApiKeySlot)
        defaults.set(false, forKey: DefaultsKey.enabled)
        defaults.set(DirectLlmProvider.cerebras.rawValue, forKey: DefaultsKey.provider)
        defaults.set(DirectLlmProvider.cerebras.defaultBaseUrl, forKey: DefaultsKey.baseUrl)
        defaults.set(DirectLlmProvider.cerebras.defaultModel, forKey: DefaultsKey.model)
        ElizaDiagnosticsLog.record("DirectLlm clearConfig completed")
        return getConfig()
    }

    // MARK: - Connection Probe

    public func testConnection(
        provider: DirectLlmProvider? = nil,
        baseUrl: String? = nil,
        model: String? = nil,
        apiKey: String? = nil
    ) async -> DirectLlmProbeResult {
        _ = model
        let saved = getConfig()
        let effectiveProvider = provider ?? saved.provider
        let providerChanged = effectiveProvider != saved.provider

        let effectiveBaseUrl: String
        if let baseUrl, !DirectLlmWire.normalizeBaseUrl(baseUrl).isEmpty {
            effectiveBaseUrl = DirectLlmWire.normalizeBaseUrl(baseUrl)
        } else if providerChanged {
            effectiveBaseUrl = effectiveProvider.defaultBaseUrl
        } else {
            effectiveBaseUrl = saved.baseUrl.isEmpty ? effectiveProvider.defaultBaseUrl : saved.baseUrl
        }

        let effectiveKey: String
        if let apiKey, !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            guard let valid = DirectKeySecurity.validateApiKey(apiKey) else {
                return DirectLlmProbeResult(
                    ok: false,
                    latencyMs: 0,
                    models: [],
                    error: DirectLlmError.invalidApiKey.localizedDescription
                )
            }
            effectiveKey = valid
        } else if let stored = loadStoredApiKey(provider: effectiveProvider, baseUrl: effectiveBaseUrl) {
            effectiveKey = stored
        } else {
            return DirectLlmProbeResult(
                ok: false,
                latencyMs: 0,
                models: [],
                error: "No API key configured."
            )
        }

        let request: URLRequest
        do {
            request = try DirectLlmWire.buildModelsProbeRequest(
                provider: effectiveProvider,
                baseUrl: effectiveBaseUrl,
                apiKey: effectiveKey
            )
        } catch {
            return DirectLlmProbeResult(
                ok: false,
                latencyMs: 0,
                models: [],
                error: error.localizedDescription
            )
        }

        let startedAt = CFAbsoluteTimeGetCurrent()
        do {
            let (data, response) = try await session.data(for: request)
            let latencyMs = max(1, Int(((CFAbsoluteTimeGetCurrent() - startedAt) * 1000.0).rounded()))
            guard let http = response as? HTTPURLResponse else {
                return DirectLlmProbeResult(
                    ok: false,
                    latencyMs: latencyMs,
                    models: [],
                    error: "Invalid HTTP response."
                )
            }
            guard (200..<300).contains(http.statusCode) else {
                let err = DirectLlmWire.parseProviderError(statusCode: http.statusCode, data: data)
                return DirectLlmProbeResult(
                    ok: false,
                    latencyMs: latencyMs,
                    models: [],
                    error: err.localizedDescription
                )
            }
            let models = DirectLlmWire.parseModelsList(from: data)
            ElizaDiagnosticsLog.record(
                "DirectLlm testConnection ok provider=\(effectiveProvider.rawValue) latencyMs=\(latencyMs) models=\(models.count)"
            )
            return DirectLlmProbeResult(ok: true, latencyMs: latencyMs, models: models, error: nil)
        } catch {
            let latencyMs = max(0, Int(((CFAbsoluteTimeGetCurrent() - startedAt) * 1000.0).rounded()))
            return DirectLlmProbeResult(
                ok: false,
                latencyMs: latencyMs,
                models: [],
                error: error.localizedDescription
            )
        }
    }

    // MARK: - Streaming Chat Completion

    public func generateStream(
        streamId: String = UUID().uuidString,
        messages: [DirectLlmMessage],
        systemPrompt: String? = nil,
        tools: [DirectLlmToolSpec] = [],
        maxTokens: Int? = nil,
        temperature: Double? = nil,
        onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)? = nil
    ) async throws -> DirectLlmCompletion {
        let config = getConfig()
        guard let apiKey = loadStoredApiKey(provider: config.provider, baseUrl: config.baseUrl),
              config.configured else {
            throw DirectLlmError.notConfigured
        }

        let request = try DirectLlmWire.buildChatURLRequest(
            provider: config.provider,
            baseUrl: config.baseUrl,
            model: config.model,
            apiKey: apiKey,
            messages: messages,
            systemPrompt: systemPrompt,
            tools: tools,
            maxTokens: maxTokens,
            temperature: temperature,
            stream: true
        )

        // Abort any pre-existing stream using the exact same streamId.
        if let existing = activeStreams.removeValue(forKey: streamId) {
            existing.abortFlag.markAborted()
            existing.task.cancel()
        }

        let abortFlag = DirectStreamAbortFlag()
        let sessionRef = self.session
        let provider = config.provider
        let model = config.model

        let streamTask = Task<DirectLlmCompletion, Error> {
            try await Self.executeStreamRequest(
                session: sessionRef,
                request: request,
                provider: provider,
                model: model,
                offeredTools: tools,
                abortFlag: abortFlag,
                onDelta: onDelta
            )
        }
        activeStreams[streamId] = ActiveStream(abortFlag: abortFlag, task: streamTask)
        defer { activeStreams.removeValue(forKey: streamId) }

        return try await withTaskCancellationHandler {
            try await streamTask.value
        } onCancel: {
            abortFlag.markAborted()
            streamTask.cancel()
        }
    }

    @discardableResult
    public func abort(streamId: String) -> Bool {
        guard let active = activeStreams.removeValue(forKey: streamId) else {
            return false
        }
        active.abortFlag.markAborted()
        active.task.cancel()
        return true
    }

    // MARK: - Private Helpers

    private func loadStoredApiKey(provider: DirectLlmProvider, baseUrl: String) -> String? {
        let record = NativeDirectKey<DirectLlmKeyBinding>.read(from: secretStore, slot: ElizaSecureStoreCore.directLlmApiKeySlot)
        guard let binding = DirectLlmKeyBinding(provider: provider, baseUrl: baseUrl), record?.binding == binding else {
            return nil
        }
        return record?.key
    }

    nonisolated static func openAiVoiceFallback(defaults: UserDefaults, secretStore: DirectSecretStore) -> String? {
        guard DirectLlmProvider.parse(defaults.string(forKey: DefaultsKey.provider)) == .openai else {
            return nil
        }
        let defaultUrl = DirectLlmProvider.openai.defaultBaseUrl
        let savedUrl = DirectLlmWire.normalizeBaseUrl(defaults.string(forKey: DefaultsKey.baseUrl) ?? "")
        let record = NativeDirectKey<DirectLlmKeyBinding>.read(from: secretStore, slot: ElizaSecureStoreCore.directLlmApiKeySlot)
        guard let official = DirectLlmKeyBinding(provider: .openai, baseUrl: defaultUrl),
              DirectLlmKeyBinding(provider: .openai, baseUrl: savedUrl.isEmpty ? defaultUrl : savedUrl) == official,
              record?.binding == official else {
            return nil
        }
        return record?.key
    }

    private static func executeStreamRequest(
        session: URLSession,
        request: URLRequest,
        provider: DirectLlmProvider,
        model: String,
        offeredTools: [DirectLlmToolSpec],
        abortFlag: DirectStreamAbortFlag,
        onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)?
    ) async throws -> DirectLlmCompletion {
        do {
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse else {
                throw DirectLlmError.invalidResponse("Missing HTTP response.")
            }
            guard (200..<300).contains(http.statusCode) else {
                var errorData = Data()
                for try await byte in bytes {
                    errorData.append(byte)
                    if errorData.count >= 16_384 {
                        break
                    }
                }
                throw DirectLlmWire.parseProviderError(statusCode: http.statusCode, data: errorData)
            }

            let contentType = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
            let isJsonFallback = contentType.contains("application/json") && !contentType.contains("text/event-stream")

            if isJsonFallback {
                var bodyData = Data()
                for try await byte in bytes {
                    if abortFlag.isAborted || Task.isCancelled {
                        return DirectLlmCompletion(
                            text: "",
                            toolCalls: [],
                            finishReason: "aborted",
                            model: model,
                            provider: provider,
                            aborted: true
                        )
                    }
                    bodyData.append(byte)
                }
                return try await parseNonStreamingResponse(
                    data: bodyData,
                    provider: provider,
                    model: model,
                    offeredTools: offeredTools,
                    onDelta: onDelta
                )
            }

            if provider == .anthropic {
                return try await consumeAnthropicSSE(
                    bytes: bytes,
                    model: model,
                    abortFlag: abortFlag,
                    onDelta: onDelta
                )
            } else {
                return try await consumeOpenAISSE(
                    bytes: bytes,
                    provider: provider,
                    model: model,
                    offeredTools: offeredTools,
                    abortFlag: abortFlag,
                    onDelta: onDelta
                )
            }
        } catch is CancellationError {
            return DirectLlmCompletion(
                text: "",
                toolCalls: [],
                finishReason: "aborted",
                model: model,
                provider: provider,
                aborted: true
            )
        } catch let urlError as URLError where urlError.code == .cancelled || abortFlag.isAborted {
            return DirectLlmCompletion(
                text: "",
                toolCalls: [],
                finishReason: "aborted",
                model: model,
                provider: provider,
                aborted: true
            )
        }
    }

    private static func consumeOpenAISSE(
        bytes: URLSession.AsyncBytes,
        provider: DirectLlmProvider,
        model: String,
        offeredTools: [DirectLlmToolSpec],
        abortFlag: DirectStreamAbortFlag,
        onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)?
    ) async throws -> DirectLlmCompletion {
        struct ToolCallAccumulator {
            var id: String = ""
            var name: String = ""
            var arguments: String = ""
        }

        var accumulatedText = ""
        var finishReason = "stop"
        var toolBuffers: [Int: ToolCallAccumulator] = [:]
        var usage = DirectLlmTokenUsage()
        var lineBuffer: [UInt8] = []
        lineBuffer.reserveCapacity(1024)
        var reachedDone = false

        func processLine(_ line: String) async -> Bool {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            guard trimmed.hasPrefix("data:") else { return false }
            var payload = String(trimmed.dropFirst(5))
            if payload.hasPrefix(" ") {
                payload.removeFirst()
            }
            payload = payload.trimmingCharacters(in: .whitespaces)
            guard !payload.isEmpty else { return false }
            if payload == "[DONE]" {
                return true
            }
            guard let data = payload.data(using: .utf8),
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return false
            }

            if let usageDict = json["usage"] as? [String: Any] {
                let p = (usageDict["prompt_tokens"] as? Int) ?? usage.promptTokens
                let c = (usageDict["completion_tokens"] as? Int) ?? usage.completionTokens
                let t = (usageDict["total_tokens"] as? Int) ?? (p + c)
                usage = DirectLlmTokenUsage(promptTokens: p, completionTokens: c, totalTokens: t)
            }

            if let choices = json["choices"] as? [[String: Any]], let first = choices.first {
                if let reason = first["finish_reason"] as? String, !reason.isEmpty {
                    finishReason = reason
                }
                if let delta = first["delta"] as? [String: Any] {
                    if let content = delta["content"] as? String, !content.isEmpty {
                        accumulatedText += content
                        await onDelta?(content, accumulatedText)
                    }
                    if let deltaToolCalls = delta["tool_calls"] as? [[String: Any]] {
                        for tc in deltaToolCalls {
                            let idx = (tc["index"] as? Int) ?? 0
                            var acc = toolBuffers[idx] ?? ToolCallAccumulator()
                            if let id = tc["id"] as? String, !id.isEmpty, acc.id.isEmpty {
                                acc.id = id
                            }
                            if let fn = tc["function"] as? [String: Any] {
                                if let namePart = fn["name"] as? String, !namePart.isEmpty {
                                    acc.name += namePart
                                }
                                if let argPart = fn["arguments"] as? String, !argPart.isEmpty {
                                    acc.arguments += argPart
                                }
                            }
                            toolBuffers[idx] = acc
                        }
                    }
                }
            }
            return false
        }

        do {
            for try await byte in bytes {
                if abortFlag.isAborted || Task.isCancelled {
                    return DirectLlmCompletion(
                        text: accumulatedText,
                        toolCalls: [],
                        finishReason: "aborted",
                        model: model,
                        provider: provider,
                        aborted: true,
                        usage: usage
                    )
                }
                if byte == 0x0A { // '\n'
                    if lineBuffer.last == 0x0D { // '\r'
                        lineBuffer.removeLast()
                    }
                    let line = String(decoding: lineBuffer, as: UTF8.self)
                    lineBuffer.removeAll(keepingCapacity: true)
                    if await processLine(line) {
                        reachedDone = true
                        break
                    }
                } else {
                    lineBuffer.append(byte)
                }
            }
        } catch is CancellationError {
            return DirectLlmCompletion(
                text: accumulatedText,
                toolCalls: [],
                finishReason: "aborted",
                model: model,
                provider: provider,
                aborted: true,
                usage: usage
            )
        } catch let urlError as URLError where urlError.code == .cancelled || abortFlag.isAborted {
            return DirectLlmCompletion(
                text: accumulatedText,
                toolCalls: [],
                finishReason: "aborted",
                model: model,
                provider: provider,
                aborted: true,
                usage: usage
            )
        }

        if !reachedDone, !lineBuffer.isEmpty {
            if lineBuffer.last == 0x0D {
                lineBuffer.removeLast()
            }
            let line = String(decoding: lineBuffer, as: UTF8.self)
            _ = await processLine(line)
        }

        var toolCalls: [DirectLlmToolCall] = toolBuffers.keys.sorted().compactMap { idx in
            guard let acc = toolBuffers[idx] else { return nil }
            let cleanName = acc.name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanName.isEmpty else { return nil }
            let callId = acc.id.isEmpty ? "call_\(idx + 1)" : acc.id
            let trimmedArgs = acc.arguments.trimmingCharacters(in: .whitespacesAndNewlines)
            let argsJSON = trimmedArgs.isEmpty ? "{}" : trimmedArgs
            return DirectLlmToolCall(id: callId, name: cleanName, argumentsJSON: argsJSON)
        }

        var finalText = accumulatedText
        if toolCalls.isEmpty,
           let written = DirectLlmWire.extractWrittenToolCalls(from: finalText, offeredTools: offeredTools) {
            finalText = written.cleanedText
            toolCalls = written.calls
            if finishReason == "stop" {
                finishReason = "tool_calls"
            }
        } else if !toolCalls.isEmpty && finishReason == "stop" {
            finishReason = "tool_calls"
        }

        return DirectLlmCompletion(
            text: finalText,
            toolCalls: toolCalls,
            finishReason: finishReason,
            model: model,
            provider: provider,
            aborted: abortFlag.isAborted,
            usage: usage
        )
    }

    private static func consumeAnthropicSSE(
        bytes: URLSession.AsyncBytes,
        model: String,
        abortFlag: DirectStreamAbortFlag,
        onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)?
    ) async throws -> DirectLlmCompletion {
        struct AnthropicToolAccumulator {
            var id: String
            var name: String
            var partialJSON: String
            var fallbackInput: [String: Any]
        }

        var accumulatedText = ""
        var finishReason = "stop"
        var toolBlocks: [Int: AnthropicToolAccumulator] = [:]
        var inputTokens = 0
        var outputTokens = 0
        var currentEventName = ""
        var lineBuffer: [UInt8] = []
        lineBuffer.reserveCapacity(1024)
        var reachedStop = false

        func processLine(_ line: String) async throws -> Bool {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty {
                currentEventName = ""
                return false
            }
            if trimmed.hasPrefix("event:") {
                var ev = String(trimmed.dropFirst(6))
                if ev.hasPrefix(" ") { ev.removeFirst() }
                currentEventName = ev.trimmingCharacters(in: .whitespaces)
                return false
            }
            guard trimmed.hasPrefix("data:") else { return false }
            var payload = String(trimmed.dropFirst(5))
            if payload.hasPrefix(" ") { payload.removeFirst() }
            payload = payload.trimmingCharacters(in: .whitespaces)
            guard !payload.isEmpty,
                  let data = payload.data(using: .utf8),
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                return false
            }

            let eventType = (json["type"] as? String) ?? currentEventName
            switch eventType {
            case "message_start":
                if let msg = json["message"] as? [String: Any],
                   let usageDict = msg["usage"] as? [String: Any],
                   let inp = usageDict["input_tokens"] as? Int {
                    inputTokens = inp
                }
            case "content_block_start":
                let index = (json["index"] as? Int) ?? 0
                if let block = json["content_block"] as? [String: Any],
                   (block["type"] as? String) == "tool_use" {
                    let id = (block["id"] as? String) ?? "toolu_\(index + 1)"
                    let name = (block["name"] as? String) ?? ""
                    let fallbackInput = (block["input"] as? [String: Any]) ?? [:]
                    toolBlocks[index] = AnthropicToolAccumulator(
                        id: id,
                        name: name,
                        partialJSON: "",
                        fallbackInput: fallbackInput
                    )
                }
            case "content_block_delta":
                let index = (json["index"] as? Int) ?? 0
                if let delta = json["delta"] as? [String: Any],
                   let deltaType = delta["type"] as? String {
                    if deltaType == "text_delta", let text = delta["text"] as? String, !text.isEmpty {
                        accumulatedText += text
                        await onDelta?(text, accumulatedText)
                    } else if deltaType == "input_json_delta", let partial = delta["partial_json"] as? String {
                        if var block = toolBlocks[index] {
                            block.partialJSON += partial
                            toolBlocks[index] = block
                        }
                    }
                }
            case "message_delta":
                if let delta = json["delta"] as? [String: Any],
                   let stopReason = delta["stop_reason"] as? String {
                    finishReason = DirectLlmWire.mapAnthropicStopReason(stopReason)
                }
                if let usageDict = json["usage"] as? [String: Any],
                   let out = usageDict["output_tokens"] as? Int {
                    outputTokens = out
                }
            case "message_stop":
                return true
            case "error":
                let errObj = (json["error"] as? [String: Any]) ?? json
                let msg = (errObj["message"] as? String) ?? "Anthropic stream error"
                let code = errObj["type"] as? String
                throw DirectLlmError.httpError(statusCode: 500, message: msg, code: code)
            default:
                break
            }
            return false
        }

        do {
            for try await byte in bytes {
                if abortFlag.isAborted || Task.isCancelled {
                    return DirectLlmCompletion(
                        text: accumulatedText,
                        toolCalls: [],
                        finishReason: "aborted",
                        model: model,
                        provider: .anthropic,
                        aborted: true,
                        usage: DirectLlmTokenUsage(promptTokens: inputTokens, completionTokens: outputTokens)
                    )
                }
                if byte == 0x0A {
                    if lineBuffer.last == 0x0D {
                        lineBuffer.removeLast()
                    }
                    let line = String(decoding: lineBuffer, as: UTF8.self)
                    lineBuffer.removeAll(keepingCapacity: true)
                    if try await processLine(line) {
                        reachedStop = true
                        break
                    }
                } else {
                    lineBuffer.append(byte)
                }
            }
        } catch is CancellationError {
            return DirectLlmCompletion(
                text: accumulatedText,
                toolCalls: [],
                finishReason: "aborted",
                model: model,
                provider: .anthropic,
                aborted: true,
                usage: DirectLlmTokenUsage(promptTokens: inputTokens, completionTokens: outputTokens)
            )
        } catch let urlError as URLError where urlError.code == .cancelled || abortFlag.isAborted {
            return DirectLlmCompletion(
                text: accumulatedText,
                toolCalls: [],
                finishReason: "aborted",
                model: model,
                provider: .anthropic,
                aborted: true,
                usage: DirectLlmTokenUsage(promptTokens: inputTokens, completionTokens: outputTokens)
            )
        }

        if !reachedStop, !lineBuffer.isEmpty {
            if lineBuffer.last == 0x0D {
                lineBuffer.removeLast()
            }
            let line = String(decoding: lineBuffer, as: UTF8.self)
            _ = try await processLine(line)
        }

        let toolCalls: [DirectLlmToolCall] = toolBlocks.keys.sorted().compactMap { idx in
            guard let block = toolBlocks[idx] else { return nil }
            let cleanName = block.name.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanName.isEmpty else { return nil }
            let trimmedJSON = block.partialJSON.trimmingCharacters(in: .whitespacesAndNewlines)
            let argsJSON: String
            if !trimmedJSON.isEmpty {
                argsJSON = trimmedJSON
            } else if !block.fallbackInput.isEmpty {
                argsJSON = DirectLlmWire.serializeJSONObject(block.fallbackInput)
            } else {
                argsJSON = "{}"
            }
            return DirectLlmToolCall(id: block.id, name: cleanName, argumentsJSON: argsJSON)
        }

        if !toolCalls.isEmpty && finishReason == "stop" {
            finishReason = "tool_calls"
        }

        return DirectLlmCompletion(
            text: accumulatedText,
            toolCalls: toolCalls,
            finishReason: finishReason,
            model: model,
            provider: .anthropic,
            aborted: abortFlag.isAborted,
            usage: DirectLlmTokenUsage(promptTokens: inputTokens, completionTokens: outputTokens)
        )
    }

    private static func parseNonStreamingResponse(
        data: Data,
        provider: DirectLlmProvider,
        model: String,
        offeredTools: [DirectLlmToolSpec],
        onDelta: (@Sendable (_ delta: String, _ accumulated: String) async -> Void)?
    ) async throws -> DirectLlmCompletion {
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw DirectLlmError.invalidResponse("Provider returned invalid JSON.")
        }

        if provider == .anthropic {
            var text = ""
            var toolCalls: [DirectLlmToolCall] = []
            if let blocks = json["content"] as? [[String: Any]] {
                for (idx, block) in blocks.enumerated() {
                    let type = block["type"] as? String
                    if type == "text", let chunk = block["text"] as? String {
                        text += chunk
                    } else if type == "tool_use", let name = block["name"] as? String, !name.isEmpty {
                        let id = (block["id"] as? String) ?? "toolu_\(idx + 1)"
                        let input = (block["input"] as? [String: Any]) ?? [:]
                        toolCalls.append(
                            DirectLlmToolCall(
                                id: id,
                                name: name,
                                argumentsJSON: DirectLlmWire.serializeJSONObject(input)
                            )
                        )
                    }
                }
            }
            if !text.isEmpty {
                await onDelta?(text, text)
            }
            let usageDict = json["usage"] as? [String: Any]
            let usage = DirectLlmTokenUsage(
                promptTokens: (usageDict?["input_tokens"] as? Int) ?? 0,
                completionTokens: (usageDict?["output_tokens"] as? Int) ?? 0
            )
            let finishReason = DirectLlmWire.mapAnthropicStopReason(json["stop_reason"] as? String)
            return DirectLlmCompletion(
                text: text,
                toolCalls: toolCalls,
                finishReason: !toolCalls.isEmpty && finishReason == "stop" ? "tool_calls" : finishReason,
                model: model,
                provider: .anthropic,
                aborted: false,
                usage: usage
            )
        }

        guard let choices = json["choices"] as? [[String: Any]],
              let first = choices.first,
              let message = first["message"] as? [String: Any] else {
            throw DirectLlmError.invalidResponse("Missing completion choices.")
        }

        var text = (message["content"] as? String) ?? ""
        if !text.isEmpty {
            await onDelta?(text, text)
        }
        var toolCalls: [DirectLlmToolCall] = []
        if let rawCalls = message["tool_calls"] as? [[String: Any]] {
            for (idx, call) in rawCalls.enumerated() {
                if let fn = call["function"] as? [String: Any],
                   let name = fn["name"] as? String, !name.isEmpty {
                    let id = (call["id"] as? String) ?? "call_\(idx + 1)"
                    let args = (fn["arguments"] as? String) ?? "{}"
                    toolCalls.append(DirectLlmToolCall(id: id, name: name, argumentsJSON: args))
                }
            }
        }
        var finishReason = (first["finish_reason"] as? String) ?? "stop"
        if toolCalls.isEmpty,
           let written = DirectLlmWire.extractWrittenToolCalls(from: text, offeredTools: offeredTools) {
            text = written.cleanedText
            toolCalls = written.calls
            if finishReason == "stop" {
                finishReason = "tool_calls"
            }
        }
        let usageDict = json["usage"] as? [String: Any]
        let usage = DirectLlmTokenUsage(
            promptTokens: (usageDict?["prompt_tokens"] as? Int) ?? 0,
            completionTokens: (usageDict?["completion_tokens"] as? Int) ?? 0,
            totalTokens: usageDict?["total_tokens"] as? Int
        )
        return DirectLlmCompletion(
            text: text,
            toolCalls: toolCalls,
            finishReason: !toolCalls.isEmpty && finishReason == "stop" ? "tool_calls" : finishReason,
            model: model,
            provider: provider,
            aborted: false,
            usage: usage
        )
    }
}

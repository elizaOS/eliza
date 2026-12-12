import Foundation

/// Single chat turn in an OpenAI/eliza-compatible conversation.
public struct LocalChatMessage: Codable, Sendable, Equatable {
    public let role: String
    public let content: String
    public let name: String?
    public let toolCallId: String?
    public let toolCalls: [LocalToolCall]

    public init(
        role: String,
        content: String,
        name: String? = nil,
        toolCallId: String? = nil,
        toolCalls: [LocalToolCall] = []
    ) {
        self.role = role
        self.content = content
        self.name = name
        self.toolCallId = toolCallId
        self.toolCalls = toolCalls
    }
}

/// Function tool specification offered to the local model.
public struct LocalToolSpec: Sendable, Equatable {
    public let name: String
    public let description: String
    /// Raw JSON object string describing the tool's JSON Schema parameters.
    public let parametersJSON: String

    public init(
        name: String,
        description: String = "",
        parametersJSON: String = "{}"
    ) {
        self.name = name
        self.description = description
        let trimmed = parametersJSON.trimmingCharacters(in: .whitespacesAndNewlines)
        self.parametersJSON = trimmed.isEmpty ? "{}" : trimmed
    }

    public init(
        name: String,
        description: String = "",
        parameters: [String: Any]
    ) {
        self.name = name
        self.description = description
        self.parametersJSON = LocalChatTemplate.serializeJSONObject(parameters)
    }
}

/// Structured tool invocation parsed from local model output.
public struct LocalToolCall: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    /// Canonical JSON object string representing the parsed tool arguments.
    public let argumentsJSON: String

    public init(id: String, name: String, argumentsJSON: String) {
        self.id = id
        self.name = name
        self.argumentsJSON = argumentsJSON
    }

    /// Decodes `argumentsJSON` into a Foundation JSON dictionary.
    public func decodedArguments() -> [String: Any] {
        guard let data = argumentsJSON.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return [:]
        }
        return obj
    }
}

/// Token usage accounting for a single local completion.
public struct LocalTokenUsage: Codable, Sendable, Equatable {
    public let promptTokens: Int
    public let completionTokens: Int
    public let totalTokens: Int

    public init(promptTokens: Int, completionTokens: Int, totalTokens: Int? = nil) {
        let p = max(0, promptTokens)
        let c = max(0, completionTokens)
        self.promptTokens = p
        self.completionTokens = c
        self.totalTokens = totalTokens ?? (p + c)
    }
}

/// Structured completion output parsed from raw Gemma 4 / Qwen 3.5 model text.
public struct LocalParsedCompletion: Codable, Sendable, Equatable {
    public let text: String
    public let toolCalls: [LocalToolCall]
    public let finishReason: String
    public let usage: LocalTokenUsage

    public init(
        text: String,
        toolCalls: [LocalToolCall],
        finishReason: String,
        usage: LocalTokenUsage
    ) {
        self.text = text
        self.toolCalls = toolCalls
        self.finishReason = finishReason
        self.usage = usage
    }
}

/// Pure-Swift prompt formatter and structured tool-call parser for Gemma 4 and Qwen 3.5 local GGUF models,
/// maintaining exact parity with AOSP `AlphaLocalChatTemplate` and `alpha/apps/agent/src/plugins/local-llm.ts`.
public enum LocalChatTemplate {
    private static let gemmaThoughtRegex = try! NSRegularExpression(
        pattern: #"<\|thought\|?>[\s\S]*?<\|?thought\|?>"#,
        options: []
    )
    private static let qwenThinkRegex = try! NSRegularExpression(
        pattern: #"<think>[\s\S]*?</think>"#,
        options: []
    )
    private static let gemmaWrappedCallRegex = try! NSRegularExpression(
        pattern: #"<\|tool_call>\s*call:([A-Za-z0-9_.-]+)(\{[\s\S]*?\})\s*<tool_call\|>"#,
        options: []
    )
    private static let gemmaDirectCallRegex = try! NSRegularExpression(
        pattern: #"<\|call:([A-Za-z0-9_.-]+)(\{[\s\S]*?\})\|>"#,
        options: []
    )
    private static let qwenToolBlockRegex = try! NSRegularExpression(
        pattern: #"<tool_call>([\s\S]*?)</tool_call>"#,
        options: []
    )
    private static let qwenFunctionBlockRegex = try! NSRegularExpression(
        pattern: #"^<function=([^>\s]+)>([\s\S]*?)</function>$"#,
        options: []
    )
    private static let qwenParameterRegex = try! NSRegularExpression(
        pattern: #"<parameter=([^>\s]+)>([\s\S]*?)</parameter>"#,
        options: []
    )
    private static let gemmaQuotedStringRegex = try! NSRegularExpression(
        pattern: #"<\|"\|>([\s\S]*?)<\|"\|>"#,
        options: []
    )
    private static let unquotedKeyRegex = try! NSRegularExpression(
        pattern: #"([{,]\s*)([A-Za-z_][A-Za-z0-9_-]*)\s*:"#,
        options: []
    )
    private static let numberRegex = try! NSRegularExpression(
        pattern: #"^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$"#,
        options: []
    )

    private static let allStopMarkers = ["<end_of_turn>", "<eos>", "<|im_end|>", "<|endoftext|>"]

    /// Returns the canonical chat model family (`.gemma4` or `.qwen35`) for a model id or family label.
    public static func normalizeFamily(_ familyOrModelId: String?) -> LocalModelFamily {
        guard let raw = familyOrModelId else { return .gemma4 }
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower.contains("qwen") {
            return .qwen35
        }
        return .gemma4
    }

    /// Returns textual stop markers for the given model family or model identifier.
    public static func stopSequences(for familyOrModelId: String?) -> [String] {
        switch normalizeFamily(familyOrModelId) {
        case .qwen35:
            return ["<|im_end|>", "<|endoftext|>"]
        case .gemma4, .embedding, .modernBert, .bert:
            return ["<end_of_turn>", "<eos>"]
        }
    }

    /// Formats a conversation and optional tool declarations into a prompt string for `familyOrModelId`.
    public static func formatPrompt(
        familyOrModelId: String?,
        messages: [LocalChatMessage],
        tools: [LocalToolSpec] = []
    ) -> String {
        switch normalizeFamily(familyOrModelId) {
        case .qwen35:
            return formatQwenPrompt(messages: messages, tools: tools)
        case .gemma4, .embedding, .modernBert, .bert:
            return formatGemma4Prompt(messages: messages, tools: tools)
        }
    }

    /// Convenience formatter for single system prompt + user prompt completions.
    public static func formatPrompt(
        familyOrModelId: String?,
        systemPrompt: String,
        prompt: String,
        tools: [LocalToolSpec] = []
    ) -> String {
        var messages: [LocalChatMessage] = []
        let trimmedSystem = systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedSystem.isEmpty {
            messages.append(LocalChatMessage(role: "system", content: trimmedSystem))
        }
        messages.append(LocalChatMessage(role: "user", content: prompt))
        return formatPrompt(familyOrModelId: familyOrModelId, messages: messages, tools: tools)
    }

    /// Parses raw model output into clean assistant text, structured tool calls, finish reason, and token usage.
    public static func parseOutput(
        familyOrModelId: String?,
        rawOutput: String,
        allowedToolNames: Set<String>? = nil,
        promptTokens: Int = 0,
        completionTokens: Int = 0
    ) -> LocalParsedCompletion {
        let family = normalizeFamily(familyOrModelId)
        var cleaned = stripStopMarkers(rawOutput)
        cleaned = replaceAll(gemmaThoughtRegex, in: cleaned, with: "")
        cleaned = replaceAll(qwenThinkRegex, in: cleaned, with: "")

        var calls: [LocalToolCall] = []
        let visibleText: String
        switch family {
        case .qwen35:
            visibleText = extractQwenCalls(cleaned, allowedToolNames: allowedToolNames, out: &calls)
        case .gemma4, .embedding, .modernBert, .bert:
            visibleText = extractGemmaCalls(cleaned, allowedToolNames: allowedToolNames, out: &calls)
        }

        let finishReason = calls.isEmpty ? "stop" : "tool_calls"
        let usage = LocalTokenUsage(promptTokens: promptTokens, completionTokens: completionTokens)
        return LocalParsedCompletion(
            text: visibleText.trimmingCharacters(in: .whitespacesAndNewlines),
            toolCalls: calls,
            finishReason: finishReason,
            usage: usage
        )
    }

    // MARK: - Prompt Formatting

    private static func formatGemma4Prompt(
        messages: [LocalChatMessage],
        tools: [LocalToolSpec]
    ) -> String {
        var systemParts: [String] = []
        var nonSystem: [LocalChatMessage] = []

        for msg in messages {
            let role = msg.role.lowercased()
            if role == "system" || role == "developer" {
                if !msg.content.isEmpty {
                    systemParts.append(msg.content)
                }
            } else {
                nonSystem.append(msg)
            }
        }

        if !tools.isEmpty {
            var toolSection = "Available tools:\n"
            for tool in tools {
                toolSection += "<|tool_declaration>declaration:\(tool.name){description:\(jsonQuote(tool.description)),parameters:\(tool.parametersJSON)}<tool_declaration|>\n"
            }
            toolSection += "When invoking a tool, emit <|tool_call>call:TOOL_NAME{...json_args...}<tool_call|>."
            systemParts.append(toolSection)
        }

        var out = ""
        let systemText = systemParts.joined(separator: "\n\n")
        if !systemText.isEmpty {
            out += "<start_of_turn>system\n\(systemText)<end_of_turn>\n"
        }

        var index = 0
        while index < nonSystem.count {
            let msg = nonSystem[index]
            let role = msg.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if role == "assistant" || role == "model" {
                out += "<start_of_turn>model\n"
                if !msg.content.isEmpty {
                    out += msg.content
                }
                if !msg.toolCalls.isEmpty {
                    if !msg.content.isEmpty && !msg.content.hasSuffix("\n") {
                        out += "\n"
                    }
                    for call in msg.toolCalls {
                        out += "<|tool_call>call:\(call.name)\(call.argumentsJSON)<tool_call|>"
                    }
                }
                out += "<end_of_turn>\n"
                index += 1
            } else if role == "tool" {
                // Group consecutive tool responses into one user turn to preserve Gemma 4 turn alternation.
                var blocks: [String] = []
                while index < nonSystem.count,
                      nonSystem[index].role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "tool" {
                    let toolMsg = nonSystem[index]
                    let rawName = toolMsg.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    let toolName = rawName.isEmpty ? "tool" : rawName
                    blocks.append("<|tool_response>response:\(toolName){result:\(jsonQuote(toolMsg.content))}<tool_response|>")
                    index += 1
                }
                out += "<start_of_turn>user\n\(blocks.joined(separator: "\n"))<end_of_turn>\n"
            } else {
                out += "<start_of_turn>user\n\(msg.content)<end_of_turn>\n"
                index += 1
            }
        }

        out += "<start_of_turn>model\n"
        return out
    }

    private static func formatQwenPrompt(
        messages: [LocalChatMessage],
        tools: [LocalToolSpec]
    ) -> String {
        var systemParts: [String] = []
        var nonSystem: [LocalChatMessage] = []

        for msg in messages {
            let role = msg.role.lowercased()
            if role == "system" || role == "developer" {
                if !msg.content.isEmpty {
                    systemParts.append(msg.content)
                }
            } else {
                nonSystem.append(msg)
            }
        }

        if !tools.isEmpty {
            var toolSection = "# Tools\n<tools>\n"
            for tool in tools {
                let paramsObj: Any
                if let data = tool.parametersJSON.data(using: .utf8),
                   let parsed = try? JSONSerialization.jsonObject(with: data) {
                    paramsObj = parsed
                } else {
                    paramsObj = [String: Any]()
                }
                let fnWrapper: [String: Any] = [
                    "type": "function",
                    "function": [
                        "name": tool.name,
                        "description": tool.description,
                        "parameters": paramsObj,
                    ],
                ]
                toolSection += serializeJSONObject(fnWrapper) + "\n"
            }
            toolSection += "</tools>\nFor each tool call return <tool_call>\n{\"name\": \"...\", \"arguments\": {...}}\n</tool_call>."
            systemParts.append(toolSection)
        }

        var out = ""
        let systemText = systemParts.joined(separator: "\n\n")
        if !systemText.isEmpty {
            out += "<|im_start|>system\n\(systemText)<|im_end|>\n"
        }

        var index = 0
        while index < nonSystem.count {
            let msg = nonSystem[index]
            let role = msg.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if role == "assistant" || role == "model" {
                out += "<|im_start|>assistant\n"
                if !msg.content.isEmpty {
                    out += msg.content
                }
                for (callIdx, call) in msg.toolCalls.enumerated() {
                    if !msg.content.isEmpty || callIdx > 0 {
                        out += "\n"
                    }
                    out += "<tool_call>\n{\"name\":\(jsonQuote(call.name)),\"arguments\":\(call.argumentsJSON)}\n</tool_call>"
                }
                out += "<|im_end|>\n"
                index += 1
            } else if role == "tool" {
                // Group consecutive tool results into a single Qwen `<|im_start|>user` turn with `<tool_response>` blocks.
                var blocks: [String] = []
                while index < nonSystem.count,
                      nonSystem[index].role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "tool" {
                    let toolMsg = nonSystem[index]
                    let body = formatQwenToolResponsePayload(name: toolMsg.name, content: toolMsg.content)
                    blocks.append("<tool_response>\n\(body)\n</tool_response>")
                    index += 1
                }
                out += "<|im_start|>user\n\(blocks.joined(separator: "\n"))<|im_end|>\n"
            } else {
                out += "<|im_start|>user\n\(msg.content)<|im_end|>\n"
                index += 1
            }
        }

        out += "<|im_start|>assistant\n"
        return out
    }

    private static func formatQwenToolResponsePayload(name: String?, content: String) -> String {
        let trimmedName = name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmedName.isEmpty else {
            return content
        }
        let trimmedContent = content.trimmingCharacters(in: .whitespacesAndNewlines)
        if let data = trimmedContent.data(using: .utf8),
           let parsed = try? JSONSerialization.jsonObject(with: data) {
            if let dict = parsed as? [String: Any],
               let existingName = dict["name"] as? String,
               !existingName.isEmpty {
                return trimmedContent
            }
            if parsed is [String: Any] || parsed is [Any] {
                return "{\"name\":\(jsonQuote(trimmedName)),\"content\":\(trimmedContent)}"
            }
        }
        return "{\"name\":\(jsonQuote(trimmedName)),\"content\":\(jsonQuote(content))}"
    }

    // MARK: - Tool-Call Parsing

    private static func acceptTool(_ name: String, allowed: Set<String>?) -> Bool {
        guard !name.isEmpty else { return false }
        guard let allowed, !allowed.isEmpty else { return true }
        return allowed.contains(name)
    }

    private static func stripStopMarkers(_ text: String) -> String {
        var out = text
        for marker in allStopMarkers {
            if let range = out.range(of: marker) {
                out = String(out[..<range.lowerBound])
            }
        }
        return out
    }

    private static func extractGemmaCalls(
        _ input: String,
        allowedToolNames: Set<String>?,
        out: inout [LocalToolCall]
    ) -> String {
        let afterWrapped = replaceGemmaMatches(
            pattern: gemmaWrappedCallRegex,
            in: input,
            allowedToolNames: allowedToolNames,
            out: &out
        )
        return replaceGemmaMatches(
            pattern: gemmaDirectCallRegex,
            in: afterWrapped,
            allowedToolNames: allowedToolNames,
            out: &out
        )
    }

    private static func replaceGemmaMatches(
        pattern: NSRegularExpression,
        in input: String,
        allowedToolNames: Set<String>?,
        out: inout [LocalToolCall]
    ) -> String {
        let ns = input as NSString
        let matches = pattern.matches(in: input, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return input }

        var result = ""
        var cursor = 0
        for match in matches {
            let fullRange = match.range(at: 0)
            if fullRange.location > cursor {
                result += ns.substring(with: NSRange(location: cursor, length: fullRange.location - cursor))
            }
            let fnName = ns.substring(with: match.range(at: 1))
            let rawArgs = ns.substring(with: match.range(at: 2))
            if acceptTool(fnName, allowed: allowedToolNames),
               let parsedArgs = parseGemmaArguments(rawArgs) {
                out.append(LocalToolCall(
                    id: "call_local_\(out.count + 1)",
                    name: fnName,
                    argumentsJSON: serializeJSONObject(parsedArgs)
                ))
            } else {
                result += ns.substring(with: fullRange)
            }
            cursor = fullRange.location + fullRange.length
        }
        if cursor < ns.length {
            result += ns.substring(from: cursor)
        }
        return result
    }

    private static func extractQwenCalls(
        _ input: String,
        allowedToolNames: Set<String>?,
        out: inout [LocalToolCall]
    ) -> String {
        let ns = input as NSString
        let matches = qwenToolBlockRegex.matches(in: input, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return input }

        var result = ""
        var cursor = 0
        for match in matches {
            let fullRange = match.range(at: 0)
            if fullRange.location > cursor {
                result += ns.substring(with: NSRange(location: cursor, length: fullRange.location - cursor))
            }
            let body = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            if let call = parseQwenCallBody(body, index: out.count + 1, allowedToolNames: allowedToolNames) {
                out.append(call)
            } else {
                result += ns.substring(with: fullRange)
            }
            cursor = fullRange.location + fullRange.length
        }
        if cursor < ns.length {
            result += ns.substring(from: cursor)
        }
        return result
    }

    private static func parseQwenCallBody(
        _ body: String,
        index: Int,
        allowedToolNames: Set<String>?
    ) -> LocalToolCall? {
        let ns = body as NSString
        if let fnMatch = qwenFunctionBlockRegex.firstMatch(in: body, range: NSRange(location: 0, length: ns.length)) {
            let name = ns.substring(with: fnMatch.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            guard acceptTool(name, allowed: allowedToolNames) else { return nil }
            let paramsText = ns.substring(with: fnMatch.range(at: 2))
            let paramsNS = paramsText as NSString
            let paramMatches = qwenParameterRegex.matches(in: paramsText, range: NSRange(location: 0, length: paramsNS.length))
            var args: [String: Any] = [:]
            for pMatch in paramMatches {
                let key = paramsNS.substring(with: pMatch.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
                var rawVal = paramsNS.substring(with: pMatch.range(at: 2))
                rawVal = stripSingleLeadingAndTrailingNewline(rawVal)
                args[key] = parsePrimitiveOrJSON(rawVal)
            }
            return LocalToolCall(
                id: "call_local_\(index)",
                name: name,
                argumentsJSON: serializeJSONObject(args)
            )
        }

        guard let parsed = parseJSONObject(body) else { return nil }
        let name = (parsed["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard acceptTool(name, allowed: allowedToolNames) else { return nil }

        let argsDict: [String: Any]
        if let dict = parsed["arguments"] as? [String: Any] {
            argsDict = dict
        } else if let str = parsed["arguments"] as? String {
            argsDict = parseJSONObject(str) ?? [:]
        } else {
            argsDict = [:]
        }

        return LocalToolCall(
            id: "call_local_\(index)",
            name: name,
            argumentsJSON: serializeJSONObject(argsDict)
        )
    }

    private static func parseGemmaArguments(_ raw: String) -> [String: Any]? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let direct = parseJSONObject(trimmed) {
            return direct
        }

        // Convert Gemma's <|"|>string<|"|> tokens to valid JSON strings.
        let ns = trimmed as NSString
        let quotedMatches = gemmaQuotedStringRegex.matches(in: trimmed, range: NSRange(location: 0, length: ns.length))
        var normalized = ""
        var cursor = 0
        for match in quotedMatches {
            let fullRange = match.range(at: 0)
            if fullRange.location > cursor {
                normalized += ns.substring(with: NSRange(location: cursor, length: fullRange.location - cursor))
            }
            let inner = ns.substring(with: match.range(at: 1))
            normalized += jsonQuote(inner)
            cursor = fullRange.location + fullRange.length
        }
        if cursor < ns.length {
            normalized += ns.substring(from: cursor)
        }

        // Quote unquoted keys such as `{city:"Tokyo",limit:5}` -> `{"city":"Tokyo","limit":5}`.
        let normNS = normalized as NSString
        let jsonified = unquotedKeyRegex.stringByReplacingMatches(
            in: normalized,
            range: NSRange(location: 0, length: normNS.length),
            withTemplate: "$1\"$2\":"
        )
        return parseJSONObject(jsonified)
    }

    private static func parseJSONObject(_ raw: String) -> [String: Any]? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return nil
        }
        return obj
    }

    private static func parsePrimitiveOrJSON(_ raw: String) -> Any {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return raw }
        if trimmed == "true" { return true }
        if trimmed == "false" { return false }
        if trimmed == "null" { return NSNull() }
        if (trimmed.hasPrefix("{") && trimmed.hasSuffix("}")) || (trimmed.hasPrefix("[") && trimmed.hasSuffix("]")) {
            if let data = trimmed.data(using: .utf8),
               let parsed = try? JSONSerialization.jsonObject(with: data) {
                return parsed
            }
            return raw
        }
        let ns = trimmed as NSString
        if numberRegex.firstMatch(in: trimmed, range: NSRange(location: 0, length: ns.length)) != nil {
            if trimmed.contains(".") {
                if let d = Double(trimmed), d.isFinite { return d }
            } else if let i = Int64(trimmed) {
                return i
            }
        }
        return raw
    }

    private static func stripSingleLeadingAndTrailingNewline(_ text: String) -> String {
        var out = text
        if out.hasPrefix("\r\n") {
            out.removeFirst(2)
        } else if out.hasPrefix("\n") {
            out.removeFirst(1)
        }
        if out.hasSuffix("\r\n") {
            out.removeLast(2)
        } else if out.hasSuffix("\n") {
            out.removeLast(1)
        }
        return out
    }

    private static func replaceAll(_ regex: NSRegularExpression, in input: String, with template: String) -> String {
        let ns = input as NSString
        return regex.stringByReplacingMatches(
            in: input,
            range: NSRange(location: 0, length: ns.length),
            withTemplate: template
        )
    }

    internal static func jsonQuote(_ value: String) -> String {
        if let data = try? JSONEncoder().encode(value),
           let encoded = String(data: data, encoding: .utf8) {
            return encoded
        }
        let escaped = value
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
            .replacingOccurrences(of: "\n", with: "\\n")
            .replacingOccurrences(of: "\r", with: "\\r")
            .replacingOccurrences(of: "\t", with: "\\t")
        return "\"\(escaped)\""
    }

    internal static func serializeJSONObject(_ dict: [String: Any]) -> String {
        guard JSONSerialization.isValidJSONObject(dict),
              let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return str
    }
}

import Foundation
import NaturalLanguage

#if canImport(FoundationModels)
import FoundationModels
#endif

public struct ExtractedMemorySignal: Sendable {
    public let kind: MemoryKind
    public let title: String
    public let summary: String
    public let placeName: String?
    public let merchant: String?
    public let amountText: String?
    public let deadlineAt: Date?
    public let url: String?
    public let tags: [String]
    public let entities: [MemoryEntity]
}

public struct ChatHistoryTurn: Sendable {
    public let role: String
    public let text: String

    public init(role: String, text: String) {
        self.role = role
        self.text = text
    }
}

/// Declarative tool schema passed into `OnDeviceIntelligence.generateWithTools(...)`.
public struct IntelligenceToolDefinition: Codable, Sendable, Equatable {
    public let name: String
    public let description: String
    /// Raw JSON Schema object string describing the tool's expected parameters.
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
        self.parametersJSON = OnDeviceIntelligence.canonicalJSONString(from: parameters)
    }
}

/// Structured tool invocation returned by `OnDeviceIntelligence.generateWithTools(...)`.
public struct IntelligenceToolCall: Codable, Sendable, Equatable {
    public let id: String
    public let name: String
    /// Canonical JSON object string representing the parsed tool arguments.
    public let argumentsJSON: String

    public init(
        id: String = UUID().uuidString,
        name: String,
        argumentsJSON: String = "{}"
    ) {
        self.id = id
        self.name = name
        let trimmed = argumentsJSON.trimmingCharacters(in: .whitespacesAndNewlines)
        self.argumentsJSON = trimmed.isEmpty ? "{}" : trimmed
    }

    /// Decodes `argumentsJSON` into a Foundation JSON dictionary.
    public func decodedArguments() -> [String: Any] {
        guard let data = argumentsJSON.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return [:]
        }
        return dict
    }
}

/// Conversation message turn passed into `OnDeviceIntelligence.generateWithTools(...)`.
public struct IntelligenceChatMessage: Codable, Sendable, Equatable {
    public let role: String
    public let content: String
    public let name: String?
    public let toolCallId: String?
    public let toolCalls: [IntelligenceToolCall]

    public init(
        role: String,
        content: String,
        name: String? = nil,
        toolCallId: String? = nil,
        toolCalls: [IntelligenceToolCall] = []
    ) {
        self.role = role
        self.content = content
        self.name = name
        self.toolCallId = toolCallId
        self.toolCalls = toolCalls
    }
}

/// Structured response returned by `OnDeviceIntelligence.generateWithTools(...)`.
public struct IntelligenceToolResponse: Codable, Sendable, Equatable {
    public let text: String
    public let toolCalls: [IntelligenceToolCall]
    public let engine: String
    public let available: Bool
    public let finishReason: String

    public init(
        text: String,
        toolCalls: [IntelligenceToolCall] = [],
        engine: String,
        available: Bool,
        finishReason: String
    ) {
        self.text = text
        self.toolCalls = toolCalls
        self.engine = engine
        self.available = available
        self.finishReason = finishReason
    }
}

private final class LockedRecordCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var ordered: [MemoryRecord] = []
    private var seen = Set<String>()

    init(initial: [MemoryRecord] = []) {
        add(initial)
    }

    func add(_ records: [MemoryRecord]) {
        lock.lock()
        for rec in records {
            if seen.insert(rec.id).inserted {
                ordered.append(rec)
            }
        }
        lock.unlock()
    }

    func snapshot(limit: Int = 10) -> [MemoryRecord] {
        lock.lock()
        defer { lock.unlock() }
        return Array(ordered.prefix(limit))
    }
}

#if canImport(FoundationModels)
@available(iOS 26.0, macOS 26.0, *)
@Generable
private struct EnrichedMemoryCard {
    @Guide(description: "Crisp human-friendly title under 64 characters, never status-bar chrome or timestamps")
    var title: String
    @Guide(description: "One crisp factual sentence under 140 characters summarizing the key detail, venue, price, or action")
    var summary: String
    @Guide(description: "One of: place, receipt, recipe, product, article, ticket, link, note")
    var kind: String
    @Guide(description: "Venue, restaurant, or city/neighborhood name if present, otherwise empty string")
    var placeName: String
    @Guide(description: "Store, brand, or merchant name if present, otherwise empty string")
    var merchant: String
}

@available(iOS 26.0, macOS 26.0, *)
@Generable
private struct FoundationToolCallDraft {
    @Guide(description: "Exact name of a declared tool to invoke")
    var name: String
    @Guide(description: "Compact valid JSON object string matching the tool parameters schema, e.g. {\"viewId\":\"notes\"}")
    var argumentsJSON: String
}

@available(iOS 26.0, macOS 26.0, *)
@Generable
private struct FoundationToolTurnDraft {
    @Guide(description: "Tool calls to invoke now. Leave empty when answering the user directly in plain text.")
    var toolCalls: [FoundationToolCallDraft]
    @Guide(description: "Natural conversational reply for the user when no tools are needed. Leave empty if calling tools.")
    var reply: String
}

@available(iOS 26.0, macOS 26.0, *)
private struct SearchMemoryGraphTool: Tool {
    let name = "search_memory_graph"
    let description = "Search the user's private on-device iPhone screenshots, photos, visual tags, and Safari pages using hybrid keyword + semantic search."
    let database: MemoryGraphDatabase
    let collector: LockedRecordCollector

    @Generable
    struct Arguments {
        @Guide(description: "Natural-language search query or topic (e.g. 'ramen palo alto', 'zara return', 'flight ticket', 'beach dog')")
        var query: String
        @Guide(description: "Optional kind filter: all, place, receipt, recipe, product, article, ticket, note")
        var kind: String
    }

    func call(arguments: Arguments) async throws -> String {
        let parsedKind = MemoryKind(rawValue: arguments.kind.lowercased().trimmingCharacters(in: .whitespacesAndNewlines))
        let hits = (try? await database.search(query: arguments.query, kind: parsedKind, limit: 8)) ?? []
        collector.add(hits)
        if hits.isEmpty {
            return "No matching records found for '\(arguments.query)'."
        }
        return OnDeviceIntelligence.formatRecordsForPrompt(hits)
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct ReceiptSpendingTool: Tool {
    let name = "get_receipt_spending"
    let description = "Calculate total spending and list saved receipts from screenshots and photos, optionally filtered by merchant or brand."
    let database: MemoryGraphDatabase
    let collector: LockedRecordCollector

    @Generable
    struct Arguments {
        @Guide(description: "Optional merchant/store filter (e.g. 'Zara', 'Uber', 'Amazon'), or empty string for all receipts")
        var merchant: String
    }

    func call(arguments: Arguments) async throws -> String {
        let filter = arguments.merchant.trimmingCharacters(in: .whitespacesAndNewlines)
        let summary = (try? await database.spendingSummary(merchantFilter: filter.isEmpty ? nil : filter))
            ?? SpendingSummaryReport(receiptCount: 0, totalAmount: 0, formattedTotal: "$0", topReceipts: [])
        if let rawReceipts = try? await database.list(kind: .receipt, limit: 8) {
            let filtered = filter.isEmpty ? rawReceipts : rawReceipts.filter {
                "\($0.title) \($0.merchant ?? "") \($0.summary)".localizedCaseInsensitiveContains(filter)
            }
            collector.add(filtered)
        }
        if summary.receiptCount == 0 {
            return filter.isEmpty ? "No receipts indexed yet." : "No receipts found matching '\(filter)'."
        }
        let lines = summary.topReceipts.prefix(8).map { item in
            let dateStr = DateFormatter.localizedString(from: item.date, dateStyle: .medium, timeStyle: .none)
            let amt = item.amountText ?? (item.amountValue > 0 ? SemanticVectorEngine.formatCurrency(item.amountValue) : "amount unlisted")
            return "- \(item.title) | \(amt) | \(dateStr)"
        }.joined(separator: "\n")
        return "Matched \(summary.receiptCount) receipt(s), total tracked spend: \(summary.formattedTotal)\n\(lines)"
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct UpcomingDeadlinesTool: Tool {
    let name = "get_upcoming_deadlines"
    let description = "List upcoming return windows, flights, boarding passes, reservations, and expiring deadlines."
    let database: MemoryGraphDatabase
    let collector: LockedRecordCollector

    @Generable
    struct Arguments {
        @Guide(description: "Number of days ahead to check, e.g. 30 or 60")
        var withinDays: Int
    }

    func call(arguments: Arguments) async throws -> String {
        let days = max(1, min(arguments.withinDays, 180))
        let rows = (try? await database.upcomingDeadlines(withinDays: days)) ?? []
        collector.add(rows)
        if rows.isEmpty {
            return "No upcoming deadlines or return windows in the next \(days) days."
        }
        return OnDeviceIntelligence.formatRecordsForPrompt(Array(rows.prefix(8)))
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct SavedPlacesTool: Tool {
    let name = "get_saved_places"
    let description = "List saved restaurants, cafes, hotels, travel spots, and geo-tagged locations from the user's screenshots and photos."
    let database: MemoryGraphDatabase
    let collector: LockedRecordCollector

    @Generable
    struct Arguments {
        @Guide(description: "Optional city, cuisine, or spot keyword filter, or empty string for recent saved spots")
        var query: String
    }

    func call(arguments: Arguments) async throws -> String {
        let q = arguments.query.trimmingCharacters(in: .whitespacesAndNewlines)
        let rows: [MemoryRecord]
        if q.isEmpty {
            rows = (try? await database.list(kind: .place, limit: 10)) ?? []
        } else {
            let searched = (try? await database.search(query: q, kind: .place, limit: 10)) ?? []
            rows = searched.isEmpty ? ((try? await database.search(query: q, limit: 8)) ?? []) : searched
        }
        collector.add(rows)
        if rows.isEmpty {
            return q.isEmpty ? "No saved places indexed yet." : "No saved places found matching '\(q)'."
        }
        return OnDeviceIntelligence.formatRecordsForPrompt(rows)
    }
}
#endif

public enum OnDeviceIntelligence {
    public static var appleIntelligenceAvailable: Bool {
        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *) {
            return SystemLanguageModel.default.isAvailable
        }
        #endif
        return false
    }

    public static var activeEngineLabel: String {
        let settings = AppGroupContainer.loadAISettings()
        switch settings.mode {
        case .onDevice:
            return appleIntelligenceAvailable
                ? "Apple FoundationModels (On-Device)"
                : "On-Device Vision + NLTagger ($0)"
        case .elizaCloud:
            return "Eliza / Alpha Cloud"
        case .customOpenAI:
            return "Custom API (\(settings.cloudModel))"
        }
    }

    public static func extract(
        text: String,
        titleHint: String? = nil,
        urlHint: String? = nil,
        capturedAt: Date = Date()
    ) async -> ExtractedMemorySignal {
        let heuristic = extractHeuristically(
            text: text,
            titleHint: titleHint,
            urlHint: urlHint,
            capturedAt: capturedAt
        )

        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *), SystemLanguageModel.default.isAvailable {
            let promptText = """
            Summarize this captured iPhone content in 1 crisp sentence (max 140 chars).
            Keep exact merchant, place name, price, or deadline if present.
            Title hint: \(heuristic.title)
            Content:
            \(String(text.prefix(1800)))
            """
            if let enhanced = try? await runAppleFoundationModel(
                instructions: "You extract crisp, factual one-line summaries for a private personal memory graph.",
                prompt: promptText
            ), !enhanced.isEmpty {
                return ExtractedMemorySignal(
                    kind: heuristic.kind,
                    title: heuristic.title,
                    summary: enhanced,
                    placeName: heuristic.placeName,
                    merchant: heuristic.merchant,
                    amountText: heuristic.amountText,
                    deadlineAt: heuristic.deadlineAt,
                    url: heuristic.url,
                    tags: heuristic.tags,
                    entities: heuristic.entities
                )
            }
        }
        #endif

        return heuristic
    }

    public static func analyzeWebPage(
        title: String,
        url: String,
        text: String,
        question: String?,
        relatedMemories: [MemoryRecord]
    ) async -> MemoryAnswer {
        let effectiveQuestion = (question?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap {
            $0.isEmpty ? nil : $0
        } ?? "Give a sharp BS-check and key takeaways for this page: hidden fees, hype vs facts, pricing, and how it connects to my saved memories."

        let memoryContext = relatedMemories.prefix(5).map { rec in
            "- [\(rec.source.label) | \(rec.kind.label)] \(rec.title): \(rec.summary)"
        }.joined(separator: "\n")

        let prompt = """
        Active Safari Page:
        Title: \(title)
        URL: \(url)
        Page Extract:
        \(String(text.prefix(3200)))

        Related Personal Memories:
        \(memoryContext.isEmpty ? "None found yet." : memoryContext)

        User Request: \(effectiveQuestion)
        """

        let systemInstructions = """
        You are a crisp, private iOS Safari co-pilot. Answer concisely with bullet points.
        Call out hidden fees, return/cancellation traps, prices, or relevant prior memories.
        Never invent facts not present in the page extract or memories.
        """

        if let response = await generateWithConfiguredEngine(instructions: systemInstructions, prompt: prompt) {
            return MemoryAnswer(answer: response.text, engineUsed: response.engine, citedRecords: relatedMemories)
        }

        let extracted = extractHeuristically(text: text, titleHint: title, urlHint: url, capturedAt: Date())
        var lines: [String] = []
        lines.append("Page type: \(extracted.kind.label) (\(URL(string: url)?.host ?? "Safari"))")
        if let price = extracted.amountText {
            lines.append("Detected price / total: \(price)")
        }
        if let deadline = extracted.deadlineAt {
            let formatted = DateFormatter.localizedString(from: deadline, dateStyle: .medium, timeStyle: .none)
            lines.append("Detected date / deadline: \(formatted)")
        }
        if let place = extracted.placeName {
            lines.append("Location mentioned: \(place)")
        }
        let flags = detectWatchOutFlags(in: text)
        if !flags.isEmpty {
            lines.append("Watch-outs: " + flags.joined(separator: "; "))
        }
        if !relatedMemories.isEmpty {
            let titles = relatedMemories.prefix(3).map(\.title).joined(separator: ", ")
            lines.append("Related in your Memory Graph: \(titles)")
        }
        lines.append("Summary: \(extracted.summary)")

        return MemoryAnswer(
            answer: lines.joined(separator: "\n"),
            engineUsed: "On-Device Deterministic Analyzer ($0)",
            citedRecords: relatedMemories
        )
    }

    internal static func formatRecordsForPrompt(_ records: [MemoryRecord]) -> String {
        records.prefix(8).map { rec in
            var parts = ["[\(rec.source.label) • \(rec.kind.label)] \(rec.title)"]
            if let place = rec.placeName { parts.append("Place: \(place)") }
            if let merchant = rec.merchant { parts.append("Merchant: \(merchant)") }
            if let amount = rec.amountText { parts.append("Amount: \(amount)") }
            if let deadline = rec.deadlineAt {
                parts.append("Deadline: \(DateFormatter.localizedString(from: deadline, dateStyle: .medium, timeStyle: .none))")
            }
            if let url = rec.url { parts.append("URL: \(url)") }
            parts.append("Detail: \(rec.summary)")
            return parts.joined(separator: " | ")
        }.joined(separator: "\n")
    }

    public static func askMemory(
        question: String,
        records: [MemoryRecord],
        database: MemoryGraphDatabase = .shared
    ) async -> MemoryAnswer {
        let trimmed = question.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        let collector = LockedRecordCollector(initial: records)

        var workingRecords = records
        if workingRecords.isEmpty, !trimmed.isEmpty {
            if let expanded = try? await database.search(query: trimmed, limit: 8), !expanded.isEmpty {
                workingRecords = expanded
                collector.add(expanded)
            }
        }

        let asksSpending = lower.contains("spend") || lower.contains("spent") || lower.contains("receipt") || lower.contains("total") || lower.contains("cost") || lower.contains("order")
        let asksDeadlines = lower.contains("return") || lower.contains("deadline") || lower.contains("expir") || lower.contains("flight") || lower.contains("due") || lower.contains("ticket")
        let asksPlaces = lower.contains("spot") || lower.contains("place") || lower.contains("restaurant") || lower.contains("ramen") || lower.contains("food") || lower.contains("coffee") || lower.contains("cafe") || lower.contains("dinner") || lower.contains("bar")

        var extraContextLines: [String] = []
        if asksSpending, let spend = try? await database.spendingSummary() {
            extraContextLines.append("Receipt spending overview: \(spend.receiptCount) receipts totaling \(spend.formattedTotal).")
            if workingRecords.isEmpty, let receipts = try? await database.list(kind: .receipt, limit: 6) {
                workingRecords = receipts
                collector.add(receipts)
            }
        }
        if asksDeadlines, let deadlines = try? await database.upcomingDeadlines(withinDays: 45), !deadlines.isEmpty {
            extraContextLines.append("Upcoming deadlines (\(deadlines.count)):\n\(formatRecordsForPrompt(Array(deadlines.prefix(5))))")
            collector.add(Array(deadlines.prefix(5)))
            if workingRecords.isEmpty { workingRecords = Array(deadlines.prefix(6)) }
        }
        if asksPlaces && workingRecords.isEmpty, let spots = try? await database.list(kind: .place, limit: 6), !spots.isEmpty {
            workingRecords = spots
            collector.add(spots)
        }

        let context = formatRecordsForPrompt(workingRecords)
        let extraBlock = extraContextLines.isEmpty ? "" : "\n\nAdditional Graph Facts:\n\(extraContextLines.joined(separator: "\n"))"
        let prompt = """
        Question: \(trimmed)

        Initial matching items from the user's private iPhone Memory Graph (Photos, Screenshots, Safari):
        \(context.isEmpty ? "No direct initial matches — use your tools to search the Memory Graph." : context)\(extraBlock)
        """

        let instructions = """
        You are the user's private on-device iPhone Photo & Memory Graph assistant.
        Use your Memory Graph tools whenever helpful to check receipts/spending, deadlines, saved places, or search by meaning.
        Cite exact titles, prices, places, and dates from tool results or context. Never invent facts not in the user's data. Be crisp and helpful.
        """

        let settings = AppGroupContainer.loadAISettings()
        if settings.mode == .onDevice {
            #if canImport(FoundationModels)
            if #available(iOS 26.0, macOS 26.0, *), SystemLanguageModel.default.isAvailable {
                let tools: [any Tool] = [
                    SearchMemoryGraphTool(database: database, collector: collector),
                    ReceiptSpendingTool(database: database, collector: collector),
                    UpcomingDeadlinesTool(database: database, collector: collector),
                    SavedPlacesTool(database: database, collector: collector),
                ]
                let session = LanguageModelSession(tools: tools, instructions: instructions)
                if let response = try? await session.respond(to: Prompt(prompt)) {
                    let answerText = response.content.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !answerText.isEmpty {
                        return MemoryAnswer(
                            answer: answerText,
                            engineUsed: "Apple Intelligence · Graph Tools",
                            citedRecords: collector.snapshot(limit: 8)
                        )
                    }
                }
            }
            #endif
        } else if !workingRecords.isEmpty,
                  let response = await generateWithConfiguredEngine(instructions: instructions, prompt: prompt) {
            return MemoryAnswer(answer: response.text, engineUsed: response.engine, citedRecords: collector.snapshot(limit: 8))
        }

        let finalCited = collector.snapshot(limit: 8)
        if finalCited.isEmpty {
            if asksSpending, let spend = try? await database.spendingSummary(), spend.receiptCount > 0 {
                return MemoryAnswer(
                    answer: "Tracked \(spend.receiptCount) receipts totaling \(spend.formattedTotal) across your library.",
                    engineUsed: "On-Device Hybrid Graph ($0)",
                    citedRecords: []
                )
            }
            return MemoryAnswer(
                answer: "No saved photos, screenshots, or Safari pages matched \"\(trimmed)\" yet. Try scanning more photos or asking about your receipts, spots, or deadlines.",
                engineUsed: activeEngineLabel,
                citedRecords: []
            )
        }

        let bullets = finalCited.prefix(5).map { rec in
            var meta: [String] = [rec.source.label]
            if let amount = rec.amountText { meta.append(amount) }
            if let place = rec.placeName { meta.append(place) }
            if let days = rec.daysUntilDeadline, days >= 0 {
                meta.append(days == 0 ? "due today" : "in \(days)d")
            }
            return "• \(rec.title) (\(meta.joined(separator: " · "))): \(rec.summary)"
        }.joined(separator: "\n")

        let header = asksSpending && !extraContextLines.isEmpty
            ? "\(extraContextLines[0])\n\(bullets)"
            : "Found \(finalCited.count) match\(finalCited.count == 1 ? "" : "es") on-device:\n\(bullets)"

        return MemoryAnswer(
            answer: header,
            engineUsed: "On-Device Hybrid Semantic + FTS5 ($0)",
            citedRecords: finalCited
        )
    }

    public static func streamAssistantReply(
        userMessage: String,
        history: [ChatHistoryTurn] = [],
        activeTabSummary: String? = nil,
        database: MemoryGraphDatabase = .shared,
        onDelta: @escaping @Sendable (_ delta: String, _ fullText: String) async -> Void
    ) async -> (fullText: String, engineUsed: String, citedRecords: [MemoryRecord]) {
        let trimmed = userMessage.trimmingCharacters(in: .whitespacesAndNewlines)
        let collector = LockedRecordCollector()

        let historyBlock = history.suffix(6).map { turn in
            let speaker = turn.role == "user" ? "User" : "Alpha"
            return "\(speaker): \(String(turn.text.prefix(400)))"
        }.joined(separator: "\n")

        let tabBlock = activeTabSummary.map { "\nCurrent Safari tab context:\n\($0)\n" } ?? ""
        let instructions = """
        You are Alpha, the user's sharp, private on-device iPhone AI assistant running locally on Apple Silicon.
        Be natural, concise, and genuinely helpful — whether the user is chatting normally, asking for writing/advice/ideas, or asking about their saved screenshots, photos, receipts, places, deadlines, or Safari tabs.
        You have tools to query the user's private on-device Memory Graph (screenshots, photos, receipts, places, deadlines). Call a tool whenever the user asks about something they saved, bought, visited, screenshotted, or browsed. Do NOT mention tools unless you actually found data.
        Keep voice-friendly clarity: short paragraphs, direct answers, no filler.
        """
        let prompt = """
        \(historyBlock.isEmpty ? "" : "Recent conversation:\n\(historyBlock)\n\n")\(tabBlock)User: \(trimmed)
        """

        let settings = AppGroupContainer.loadAISettings()
        if settings.mode == .onDevice {
            #if canImport(FoundationModels)
            if #available(iOS 26.0, macOS 26.0, *), SystemLanguageModel.default.isAvailable {
                let tools: [any Tool] = [
                    SearchMemoryGraphTool(database: database, collector: collector),
                    ReceiptSpendingTool(database: database, collector: collector),
                    UpcomingDeadlinesTool(database: database, collector: collector),
                    SavedPlacesTool(database: database, collector: collector),
                ]
                let session = LanguageModelSession(tools: tools, instructions: instructions)
                do {
                    var emitted = ""
                    let stream = session.streamResponse(to: Prompt(prompt))
                    for try await snapshot in stream {
                        let step = computeStreamDelta(emitted: emitted, cumulative: snapshot.content)
                        emitted = step.nextEmitted
                        if !step.delta.isEmpty {
                            await onDelta(step.delta, emitted)
                        }
                    }
                    let finalClean = emitted.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !finalClean.isEmpty {
                        return (finalClean, "Apple Intelligence (On-Device)", collector.snapshot(limit: 6))
                    }
                } catch {
                    ElizaDiagnosticsLog.record("FoundationModels stream error: \(error.localizedDescription)")
                }
            }
            #endif
        } else if let cloudReply = await generateWithConfiguredEngine(instructions: instructions, prompt: prompt) {
            await onDelta(cloudReply.text, cloudReply.text)
            return (cloudReply.text, cloudReply.engine, collector.snapshot(limit: 6))
        }

        // Clean fallback when Apple Intelligence is unavailable (e.g. Simulator or disabled in Settings)
        let matches = (try? await database.search(query: trimmed, limit: 6)) ?? []
        let ans = await askMemory(question: trimmed, records: matches, database: database)
        await onDelta(ans.answer, ans.answer)
        return (ans.answer, ans.engineUsed, ans.citedRecords)
    }

    /// Pure model-provider result returned to `@elizaos/core` (`TEXT_SMALL` / `TEXT_LARGE` handlers).
    /// Contains zero agent/persona logic — strictly on-device LLM inference.
    public struct ModelProviderResult: Sendable {
        public let text: String
        public let engine: String
        public let available: Bool
        public let finishReason: String

        public init(text: String, engine: String, available: Bool, finishReason: String) {
            self.text = text
            self.engine = engine
            self.available = available
            self.finishReason = finishReason
        }
    }

    /// Reports whether Apple FoundationModels on-device inference is currently available on this hardware.
    public static func modelAvailability() -> (available: Bool, engine: String, modelId: String) {
        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *), SystemLanguageModel.default.isAvailable {
            return (true, "Apple FoundationModels (On-Device)", "apple-foundation-models")
        }
        #endif
        return (false, "On-Device Deterministic Fallback", "apple-foundation-unavailable")
    }

    /// Pure stateless/streaming inference entry point for `@elizaos/core` model registration.
    /// Does NOT attach custom Swift personas, tools, or fake conversation state.
    public static func streamModelCompletion(
        systemPrompt: String,
        prompt: String,
        maxTokens: Int? = nil,
        temperature: Double? = nil,
        onDelta: @escaping @Sendable (String, String) async -> Void
    ) async -> ModelProviderResult {
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPrompt.isEmpty else {
            return ModelProviderResult(text: "", engine: activeEngineLabel, available: false, finishReason: "empty")
        }

        let trimmedSystem = systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *), SystemLanguageModel.default.isAvailable {
            let session: LanguageModelSession = trimmedSystem.isEmpty
                ? LanguageModelSession()
                : LanguageModelSession(instructions: trimmedSystem)
            var options = GenerationOptions()
            if let temperature {
                if temperature.isFinite && temperature <= 0.01 {
                    options.samplingMode = .greedy
                } else if temperature.isFinite {
                    options.temperature = max(0.0, min(2.0, temperature))
                }
            }
            if let maxTokens, maxTokens > 0 {
                options.maximumResponseTokens = maxTokens
            }
            do {
                var emitted = ""
                let stream = session.streamResponse(to: Prompt(trimmedPrompt), options: options)
                for try await snapshot in stream {
                    if Task.isCancelled {
                        return ModelProviderResult(
                            text: emitted,
                            engine: "Apple FoundationModels (On-Device)",
                            available: true,
                            finishReason: "aborted"
                        )
                    }
                    let step = computeStreamDelta(emitted: emitted, cumulative: snapshot.content)
                    emitted = step.nextEmitted
                    if !step.delta.isEmpty {
                        await onDelta(step.delta, emitted)
                    }
                }
                let finalClean = emitted.trimmingCharacters(in: .whitespacesAndNewlines)
                return ModelProviderResult(
                    text: finalClean,
                    engine: "Apple FoundationModels (On-Device)",
                    available: true,
                    finishReason: "stop"
                )
            } catch {
                let reason = classifyFoundationModelError(error)
                ElizaDiagnosticsLog.record("FoundationModels pure completion \(reason) (promptChars=\(trimmedPrompt.count)): \(error.localizedDescription)")
                return ModelProviderResult(
                    text: "",
                    engine: "Apple FoundationModels (On-Device)",
                    available: true,
                    finishReason: reason
                )
            }
        }
        #endif

        return ModelProviderResult(
            text: "",
            engine: "Apple FoundationModels (Unavailable)",
            available: false,
            finishReason: "unavailable"
        )
    }

    /// Multi-step tool-calling inference entry point backed by Apple `FoundationModels` (`iOS 26+` / `macOS 26+`).
    /// Uses guided `@Generable` output when tools are declared with automatic JSON-protocol retry and
    /// strict sanitization so raw tool JSON never leaks into conversational `text`.
    public static func generateWithTools(
        systemPrompt: String = "",
        messages: [IntelligenceChatMessage],
        tools: [IntelligenceToolDefinition] = [],
        maxTokens: Int? = nil,
        temperature: Double? = nil
    ) async -> IntelligenceToolResponse {
        let conversationPrompt = buildToolConversationPrompt(messages: messages)
        guard !conversationPrompt.isEmpty else {
            return IntelligenceToolResponse(
                text: "",
                toolCalls: [],
                engine: activeEngineLabel,
                available: appleIntelligenceAvailable,
                finishReason: "empty"
            )
        }

        let mergedSystem = mergeSystemPrompt(systemPrompt: systemPrompt, messages: messages)

        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *), SystemLanguageModel.default.isAvailable {
            let engineName = "Apple FoundationModels (On-Device)"
            var options = GenerationOptions()
            if let temperature {
                if temperature.isFinite && temperature <= 0.01 {
                    options.samplingMode = .greedy
                } else if temperature.isFinite {
                    options.temperature = max(0.0, min(2.0, temperature))
                }
            } else if !tools.isEmpty {
                // Default to deterministic greedy sampling during tool planning.
                options.samplingMode = .greedy
            }
            if let maxTokens, maxTokens > 0 {
                options.maximumResponseTokens = maxTokens
            }

            if tools.isEmpty {
                let session: LanguageModelSession = mergedSystem.isEmpty
                    ? LanguageModelSession()
                    : LanguageModelSession(instructions: mergedSystem)
                do {
                    if Task.isCancelled {
                        return IntelligenceToolResponse(text: "", toolCalls: [], engine: engineName, available: true, finishReason: "aborted")
                    }
                    let response = try await session.respond(to: Prompt(conversationPrompt), options: options)
                    let cleaned = response.content.trimmingCharacters(in: .whitespacesAndNewlines)
                    return IntelligenceToolResponse(
                        text: cleaned,
                        toolCalls: [],
                        engine: engineName,
                        available: true,
                        finishReason: "stop"
                    )
                } catch {
                    let reason = classifyFoundationModelError(error)
                    ElizaDiagnosticsLog.record("FoundationModels generateWithTools (no-tools) \(reason): \(error.localizedDescription)")
                    return IntelligenceToolResponse(text: "", toolCalls: [], engine: engineName, available: true, finishReason: reason)
                }
            }

            let guidedInstructions = buildGuidedToolSystemInstructions(systemPrompt: mergedSystem, tools: tools)
            let guidedSession = LanguageModelSession(instructions: guidedInstructions)
            var shouldRetryWithJSONProtocol = false

            do {
                if Task.isCancelled {
                    return IntelligenceToolResponse(text: "", toolCalls: [], engine: engineName, available: true, finishReason: "aborted")
                }
                let guidedResponse = try await guidedSession.respond(
                    to: Prompt(conversationPrompt),
                    generating: FoundationToolTurnDraft.self,
                    options: options
                )
                let draft = guidedResponse.content
                let rawPairs = draft.toolCalls.map { ($0.name, $0.argumentsJSON) }
                let validated = validateGuidedToolTurn(rawToolCalls: rawPairs, reply: draft.reply, allowedTools: tools)
                if !validated.needsRetry {
                    return IntelligenceToolResponse(
                        text: validated.text,
                        toolCalls: validated.toolCalls,
                        engine: engineName,
                        available: true,
                        finishReason: validated.finishReason
                    )
                }
                shouldRetryWithJSONProtocol = true
            } catch {
                let reason = classifyFoundationModelError(error)
                if reason == "guardrail" || reason == "context_limit" || reason == "rate_limited" || reason == "aborted" {
                    ElizaDiagnosticsLog.record("FoundationModels generateWithTools guided \(reason): \(error.localizedDescription)")
                    return IntelligenceToolResponse(text: "", toolCalls: [], engine: engineName, available: true, finishReason: reason)
                }
                ElizaDiagnosticsLog.record("FoundationModels generateWithTools guided fallback (\(reason)): \(error.localizedDescription)")
                shouldRetryWithJSONProtocol = true
            }

            if shouldRetryWithJSONProtocol {
                let jsonInstructions = buildToolSystemInstructions(systemPrompt: mergedSystem, tools: tools)
                var retryOptions = options
                retryOptions.samplingMode = .greedy
                retryOptions.temperature = nil

                var retryPrompt = conversationPrompt
                for attempt in 0..<2 {
                    if Task.isCancelled {
                        return IntelligenceToolResponse(text: "", toolCalls: [], engine: engineName, available: true, finishReason: "aborted")
                    }
                    let session = LanguageModelSession(instructions: jsonInstructions)
                    do {
                        let response = try await session.respond(to: Prompt(retryPrompt), options: retryOptions)
                        let parsed = parseToolCallResponse(response.content, allowedTools: tools)
                        if !parsed.needsRetry {
                            return IntelligenceToolResponse(
                                text: parsed.text,
                                toolCalls: parsed.toolCalls,
                                engine: engineName,
                                available: true,
                                finishReason: parsed.finishReason
                            )
                        }
                        if attempt == 0 {
                            let names = tools.map(\.name).joined(separator: ", ")
                            retryPrompt = """
                            \(conversationPrompt)

                            IMPORTANT: Your previous output had invalid tool JSON. Either return ONLY valid JSON matching {"tool_calls":[{"name":"TOOL_NAME","arguments":{...}}]} using only [\(names)], or answer directly in plain natural text with NO JSON.
                            """
                        }
                    } catch {
                        let reason = classifyFoundationModelError(error)
                        ElizaDiagnosticsLog.record("FoundationModels generateWithTools JSON retry \(attempt + 1) \(reason): \(error.localizedDescription)")
                        return IntelligenceToolResponse(text: "", toolCalls: [], engine: engineName, available: true, finishReason: reason)
                    }
                }

                return IntelligenceToolResponse(
                    text: "",
                    toolCalls: [],
                    engine: engineName,
                    available: true,
                    finishReason: "invalid_json"
                )
            }
        }
        #endif

        return IntelligenceToolResponse(
            text: "",
            toolCalls: [],
            engine: "Apple FoundationModels (Unavailable)",
            available: false,
            finishReason: "unavailable"
        )
    }

    /// Internal parsed result for tool-calling output validation and recovery.
    internal struct ParsedToolTurn: Sendable, Equatable {
        let text: String
        let toolCalls: [IntelligenceToolCall]
        let finishReason: String
        let needsRetry: Bool
    }

    internal static func classifyFoundationModelError(_ error: Error) -> String {
        if error is CancellationError {
            return "aborted"
        }
        #if canImport(FoundationModels)
        if #available(iOS 27.0, macOS 27.0, *) {
            if let lmErr = error as? LanguageModelError {
                switch lmErr {
                case .guardrailViolation, .refusal:
                    return "guardrail"
                case .contextSizeExceeded:
                    return "context_limit"
                case .rateLimited:
                    return "rate_limited"
                case .timeout:
                    return "timeout"
                case .unsupportedGenerationGuide, .unsupportedCapability, .unsupportedTranscriptContent, .unsupportedLanguageOrLocale:
                    return "unsupported"
                @unknown default:
                    break
                }
            }
        }
        #endif

        let combined = "\(error.localizedDescription) \(String(describing: error))".lowercased()
        if combined.contains("guardrail") || combined.contains("refusal") || combined.contains("safety") {
            return "guardrail"
        }
        if combined.contains("context") || combined.contains("token limit") || combined.contains("window") {
            return "context_limit"
        }
        if combined.contains("decoding") || combined.contains("parsing") || combined.contains("schema") {
            return "decoding_failure"
        }
        if combined.contains("rate") && combined.contains("limit") {
            return "rate_limited"
        }
        if combined.contains("timeout") || combined.contains("timed out") {
            return "timeout"
        }
        if combined.contains("cancel") || combined.contains("abort") {
            return "aborted"
        }
        return "error"
    }

    private static func mergeSystemPrompt(systemPrompt: String, messages: [IntelligenceChatMessage]) -> String {
        var parts: [String] = []
        let trimmedBase = systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedBase.isEmpty {
            parts.append(trimmedBase)
        }
        for msg in messages {
            let role = msg.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if role == "system" || role == "developer" {
                let text = msg.content.trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty && !parts.contains(text) {
                    parts.append(text)
                }
            }
        }
        return parts.joined(separator: "\n\n")
    }

    internal static func buildGuidedToolSystemInstructions(
        systemPrompt: String,
        tools: [IntelligenceToolDefinition]
    ) -> String {
        var sections: [String] = []
        if !systemPrompt.isEmpty {
            sections.append(systemPrompt)
        }
        if !tools.isEmpty {
            let toolLines = tools.map { tool -> String in
                let desc = tool.description.trimmingCharacters(in: .whitespacesAndNewlines)
                let params = compactJSONText(tool.parametersJSON)
                if desc.isEmpty {
                    return "- \(tool.name) | parameters: \(params)"
                }
                return "- \(tool.name): \(desc) | parameters: \(params)"
            }.joined(separator: "\n")
            sections.append("""
            Available tools:
            \(toolLines)

            Tool usage rules:
            - Populate `toolCalls` ONLY with exact declared tool names and valid JSON object `argumentsJSON` when an action or lookup is needed.
            - Never invent tool names or parameters outside the declared schemas.
            - When answering the user directly (or summarizing tool results), leave `toolCalls` empty and write a concise natural response in `reply` with NO raw JSON.
            """)
        }
        return sections.joined(separator: "\n\n")
    }

    internal static func buildToolSystemInstructions(
        systemPrompt: String,
        tools: [IntelligenceToolDefinition]
    ) -> String {
        var sections: [String] = []
        if !systemPrompt.isEmpty {
            sections.append(systemPrompt)
        }
        if !tools.isEmpty {
            let toolLines = tools.map { tool -> String in
                let desc = tool.description.trimmingCharacters(in: .whitespacesAndNewlines)
                let params = compactJSONText(tool.parametersJSON)
                if desc.isEmpty {
                    return "- \(tool.name) | parameters: \(params)"
                }
                return "- \(tool.name): \(desc) | parameters: \(params)"
            }.joined(separator: "\n")
            sections.append("""
            Available tools:
            \(toolLines)

            Response protocol:
            - If calling one or more tools, respond with ONLY valid JSON (no markdown fences, no commentary):
              {"tool_calls":[{"name":"TOOL_NAME","arguments":{...}}]}
            - Only use declared tool names and parameter keys matching their JSON schema.
            - If no tool is needed (or after tool results give you the answer), respond with plain natural text only and NEVER output raw JSON.
            """)
        }
        return sections.joined(separator: "\n\n")
    }

    internal static func buildToolConversationPrompt(messages: [IntelligenceChatMessage]) -> String {
        let nonSystem = messages.filter {
            let role = $0.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return role != "system" && role != "developer"
        }
        guard !nonSystem.isEmpty else { return "" }

        var lines: [String] = []
        for (idx, msg) in nonSystem.enumerated() {
            let role = msg.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let isRecent = idx >= max(0, nonSystem.count - 4)
            let maxChars = isRecent ? 2_400 : 800
            let content = truncatePreservingMeaning(msg.content.trimmingCharacters(in: .whitespacesAndNewlines), maxChars: maxChars)

            switch role {
            case "assistant", "model":
                var parts: [String] = []
                if !content.isEmpty {
                    parts.append("Assistant: \(content)")
                }
                for call in msg.toolCalls {
                    parts.append("Assistant called tool \(call.name) with \(call.argumentsJSON)")
                }
                if !parts.isEmpty {
                    lines.append(parts.joined(separator: "\n"))
                }
            case "tool":
                let toolName = (msg.name?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "tool"
                lines.append("Tool result (\(toolName)): \(content)")
            default:
                if !content.isEmpty {
                    lines.append("User: \(content)")
                }
            }
        }
        return lines.joined(separator: "\n\n")
    }

    internal static func validateGuidedToolTurn(
        rawToolCalls: [(name: String, argumentsJSON: String)],
        reply: String,
        allowedTools: [IntelligenceToolDefinition]
    ) -> ParsedToolTurn {
        let canonicalByLower = buildCanonicalToolMap(allowedTools)
        var validCalls: [IntelligenceToolCall] = []
        var hadMalformedDraftCall = false

        for item in rawToolCalls {
            let rawName = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
            if rawName.isEmpty { continue }
            guard let canonicalName = resolveCanonicalToolName(rawName, canonicalByLower: canonicalByLower, restrictToAllowed: !allowedTools.isEmpty) else {
                hadMalformedDraftCall = true
                continue
            }
            let rawArgs = item.argumentsJSON.trimmingCharacters(in: .whitespacesAndNewlines)
            if rawArgs.isEmpty {
                validCalls.append(IntelligenceToolCall(id: "call_fm_\(validCalls.count + 1)", name: canonicalName, argumentsJSON: "{}"))
            } else if let parsedDict = parseOrRepairJSONObject(rawArgs) {
                validCalls.append(IntelligenceToolCall(
                    id: "call_fm_\(validCalls.count + 1)",
                    name: canonicalName,
                    argumentsJSON: canonicalJSONString(from: parsedDict)
                ))
            } else {
                hadMalformedDraftCall = true
            }
        }

        if !validCalls.isEmpty {
            return ParsedToolTurn(text: "", toolCalls: validCalls, finishReason: "tool_calls", needsRetry: false)
        }

        let trimmedReply = reply.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedReply.isEmpty {
            let parsedReply = parseToolCallResponse(trimmedReply, allowedTools: allowedTools)
            if !parsedReply.toolCalls.isEmpty || (!parsedReply.needsRetry && !parsedReply.text.isEmpty) {
                return parsedReply
            }
            return ParsedToolTurn(text: "", toolCalls: [], finishReason: "invalid_json", needsRetry: true)
        }

        if hadMalformedDraftCall {
            return ParsedToolTurn(text: "", toolCalls: [], finishReason: "invalid_json", needsRetry: true)
        }
        return ParsedToolTurn(text: "", toolCalls: [], finishReason: "stop", needsRetry: false)
    }

    /// Parses raw FoundationModels text into structured tool calls or clean natural reply text.
    /// Supports direct JSON, markdown fenced JSON, `<tool_call>` blocks, embedded JSON objects,
    /// reply envelopes (`{"reply":"..."}`), and deterministic repair of mildly malformed JSON.
    /// Guarantees ZERO raw tool JSON is ever returned in `text`.
    internal static func parseToolCallResponse(
        _ rawOutput: String,
        allowedTools: [IntelligenceToolDefinition]
    ) -> ParsedToolTurn {
        let trimmed = rawOutput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            return ParsedToolTurn(text: "", toolCalls: [], finishReason: "stop", needsRetry: false)
        }

        let canonicalByLower = buildCanonicalToolMap(allowedTools)
        let restrictToAllowed = !allowedTools.isEmpty

        // 1. Check `<tool_call>...</tool_call>` blocks if emitted.
        let xmlResult = extractXMLToolCalls(from: trimmed, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed)
        if !xmlResult.calls.isEmpty {
            let safeProse = looksLikeRawJSONOrToolEnvelope(xmlResult.remainingText) ? "" : xmlResult.remainingText
            return ParsedToolTurn(text: safeProse, toolCalls: xmlResult.calls, finishReason: "tool_calls", needsRetry: false)
        }

        // 2. Check markdown fenced JSON blocks (```json ... ``` or ``` ... ```).
        if let fenced = extractFirstFencedBlock(from: trimmed) {
            if let envelope = decodeToolEnvelope(from: fenced.body, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed) {
                if !envelope.calls.isEmpty {
                    let safeProse = looksLikeRawJSONOrToolEnvelope(fenced.outsideText) ? "" : fenced.outsideText
                    return ParsedToolTurn(text: safeProse, toolCalls: envelope.calls, finishReason: "tool_calls", needsRetry: false)
                }
                if let replyText = envelope.reply, !replyText.isEmpty, !looksLikeRawJSONOrToolEnvelope(replyText) {
                    return ParsedToolTurn(text: replyText, toolCalls: [], finishReason: "stop", needsRetry: false)
                }
                return ParsedToolTurn(text: "", toolCalls: [], finishReason: "invalid_json", needsRetry: true)
            }
            if looksLikeRawJSONOrToolEnvelope(fenced.body) || fenced.language == "json" {
                return ParsedToolTurn(text: "", toolCalls: [], finishReason: "invalid_json", needsRetry: true)
            }
        }

        // 3. Direct top-level JSON object or array (with deterministic syntax repair).
        if trimmed.hasPrefix("{") || trimmed.hasPrefix("[") {
            if let envelope = decodeToolEnvelope(from: trimmed, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed) {
                if !envelope.calls.isEmpty {
                    return ParsedToolTurn(text: "", toolCalls: envelope.calls, finishReason: "tool_calls", needsRetry: false)
                }
                if let replyText = envelope.reply, !replyText.isEmpty, !looksLikeRawJSONOrToolEnvelope(replyText) {
                    return ParsedToolTurn(text: replyText, toolCalls: [], finishReason: "stop", needsRetry: false)
                }
                return ParsedToolTurn(text: "", toolCalls: [], finishReason: "invalid_json", needsRetry: true)
            }
            return ParsedToolTurn(text: "", toolCalls: [], finishReason: "invalid_json", needsRetry: true)
        }

        // 4. Embedded JSON object inside surrounding prose (e.g. `Sure: {"tool_calls":[...]}`).
        if let embedded = extractEmbeddedJSONObject(from: trimmed) {
            if let envelope = decodeToolEnvelope(from: embedded.jsonText, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed) {
                if !envelope.calls.isEmpty {
                    let safeProse = looksLikeRawJSONOrToolEnvelope(embedded.outsideText) ? "" : embedded.outsideText
                    return ParsedToolTurn(text: safeProse, toolCalls: envelope.calls, finishReason: "tool_calls", needsRetry: false)
                }
                if let replyText = envelope.reply, !replyText.isEmpty, !looksLikeRawJSONOrToolEnvelope(replyText) {
                    return ParsedToolTurn(text: replyText, toolCalls: [], finishReason: "stop", needsRetry: false)
                }
                return ParsedToolTurn(text: "", toolCalls: [], finishReason: "invalid_json", needsRetry: true)
            }
            let lowerJSON = embedded.jsonText.lowercased()
            if lowerJSON.contains("tool_calls") || lowerJSON.contains("toolcalls")
                || lowerJSON.contains("tool_call") || lowerJSON.contains("\"arguments\"") {
                return ParsedToolTurn(text: "", toolCalls: [], finishReason: "invalid_json", needsRetry: true)
            }
        }

        // 5. Never leak broken tool JSON fragments to the user.
        if looksLikeRawJSONOrToolEnvelope(trimmed) {
            return ParsedToolTurn(text: "", toolCalls: [], finishReason: "invalid_json", needsRetry: true)
        }

        return ParsedToolTurn(text: trimmed, toolCalls: [], finishReason: "stop", needsRetry: false)
    }

    private struct DecodedToolEnvelope {
        let calls: [IntelligenceToolCall]
        let reply: String?
    }

    private static func buildCanonicalToolMap(_ tools: [IntelligenceToolDefinition]) -> [String: String] {
        var map: [String: String] = [:]
        for tool in tools {
            let trimmed = tool.name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                map[trimmed.lowercased()] = trimmed
            }
        }
        return map
    }

    private static func resolveCanonicalToolName(
        _ rawName: String,
        canonicalByLower: [String: String],
        restrictToAllowed: Bool
    ) -> String? {
        let trimmed = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if !restrictToAllowed {
            return trimmed
        }
        return canonicalByLower[trimmed.lowercased()]
    }

    private static func decodeToolEnvelope(
        from raw: String,
        canonicalByLower: [String: String],
        restrictToAllowed: Bool
    ) -> DecodedToolEnvelope? {
        guard let parsed = parseOrRepairJSONValue(raw) else { return nil }

        if let arr = parsed as? [Any] {
            var calls: [IntelligenceToolCall] = []
            for entry in arr {
                if let dict = entry as? [String: Any],
                   let call = decodeSingleToolCall(dict, index: calls.count + 1, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed) {
                    calls.append(call)
                }
            }
            return DecodedToolEnvelope(calls: calls, reply: nil)
        }

        guard let dict = parsed as? [String: Any] else { return nil }

        var calls: [IntelligenceToolCall] = []
        let rawList = (dict["tool_calls"] as? [Any]) ?? (dict["toolCalls"] as? [Any])
        if let rawList {
            for entry in rawList {
                if let item = entry as? [String: Any],
                   let call = decodeSingleToolCall(item, index: calls.count + 1, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed) {
                    calls.append(call)
                }
            }
        } else if let single = (dict["tool_call"] as? [String: Any]) ?? (dict["toolCall"] as? [String: Any]) {
            if let call = decodeSingleToolCall(single, index: 1, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed) {
                calls.append(call)
            }
        } else if let directCall = decodeSingleToolCall(dict, index: 1, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed) {
            calls.append(directCall)
        }

        let replyCandidate = (dict["reply"] as? String)
            ?? (dict["text"] as? String)
            ?? (dict["response"] as? String)
            ?? (dict["message"] as? String)
            ?? (dict["content"] as? String)
        let cleanReply = replyCandidate?.trimmingCharacters(in: .whitespacesAndNewlines)

        // If the JSON object is unrelated to tool calling and has no reply/calls, return nil so callers don't treat arbitrary objects as valid.
        let hasToolKey = dict["tool_calls"] != nil || dict["toolCalls"] != nil || dict["tool_call"] != nil || dict["toolCall"] != nil
            || dict["name"] != nil || dict["tool"] != nil || dict["action"] != nil
        if calls.isEmpty && (cleanReply == nil || cleanReply!.isEmpty) && !hasToolKey {
            return nil
        }

        return DecodedToolEnvelope(calls: calls, reply: cleanReply)
    }

    private static func decodeSingleToolCall(
        _ raw: [String: Any],
        index: Int,
        canonicalByLower: [String: String],
        restrictToAllowed: Bool
    ) -> IntelligenceToolCall? {
        let fnObj = (raw["function"] as? [String: Any]) ?? raw
        let rawName = (fnObj["name"] as? String)
            ?? (fnObj["tool"] as? String)
            ?? (fnObj["action"] as? String)
            ?? ""
        guard let canonicalName = resolveCanonicalToolName(rawName, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed) else {
            return nil
        }

        let id = (raw["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let callId = (id?.isEmpty == false) ? id! : "call_fm_\(index)"

        let argsObj: [String: Any]
        if let dict = (fnObj["arguments"] as? [String: Any]) ?? (fnObj["parameters"] as? [String: Any]) ?? (fnObj["args"] as? [String: Any]) {
            argsObj = dict
        } else if let jsonStr = (fnObj["argumentsJSON"] as? String) ?? (fnObj["arguments"] as? String) ?? (fnObj["parameters"] as? String) {
            if jsonStr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                argsObj = [:]
            } else if let parsed = parseOrRepairJSONObject(jsonStr) {
                argsObj = parsed
            } else {
                return nil
            }
        } else {
            argsObj = [:]
        }

        return IntelligenceToolCall(
            id: callId,
            name: canonicalName,
            argumentsJSON: canonicalJSONString(from: argsObj)
        )
    }

    private static func extractXMLToolCalls(
        from text: String,
        canonicalByLower: [String: String],
        restrictToAllowed: Bool
    ) -> (calls: [IntelligenceToolCall], remainingText: String) {
        guard text.contains("<tool_call>"),
              let regex = try? NSRegularExpression(pattern: #"<tool_call>([\s\S]*?)</tool_call>"#, options: []) else {
            return ([], text)
        }
        let ns = text as NSString
        let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else { return ([], text) }

        var calls: [IntelligenceToolCall] = []
        var remaining = ""
        var cursor = 0
        for match in matches {
            let fullRange = match.range(at: 0)
            if fullRange.location > cursor {
                remaining += ns.substring(with: NSRange(location: cursor, length: fullRange.location - cursor))
            }
            let body = ns.substring(with: match.range(at: 1)).trimmingCharacters(in: .whitespacesAndNewlines)
            if let envelope = decodeToolEnvelope(from: body, canonicalByLower: canonicalByLower, restrictToAllowed: restrictToAllowed),
               !envelope.calls.isEmpty {
                for c in envelope.calls {
                    calls.append(IntelligenceToolCall(id: "call_fm_\(calls.count + 1)", name: c.name, argumentsJSON: c.argumentsJSON))
                }
            }
            cursor = fullRange.location + fullRange.length
        }
        if cursor < ns.length {
            remaining += ns.substring(from: cursor)
        }
        return (calls, remaining.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private static func extractFirstFencedBlock(from text: String) -> (language: String, body: String, outsideText: String)? {
        guard text.contains("```"),
              let regex = try? NSRegularExpression(pattern: #"```([A-Za-z0-9_-]*)\s*\n?([\s\S]*?)```"#, options: []) else {
            return nil
        }
        let ns = text as NSString
        guard let match = regex.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) else {
            return nil
        }
        let lang = ns.substring(with: match.range(at: 1)).lowercased()
        let body = ns.substring(with: match.range(at: 2)).trimmingCharacters(in: .whitespacesAndNewlines)
        let fullRange = match.range(at: 0)
        let before = ns.substring(to: fullRange.location)
        let after = ns.substring(from: fullRange.location + fullRange.length)
        let outside = "\(before) \(after)".trimmingCharacters(in: .whitespacesAndNewlines)
        return (lang, body, outside)
    }

    private static func extractEmbeddedJSONObject(from text: String) -> (jsonText: String, outsideText: String)? {
        guard let startIdx = text.firstIndex(of: "{") else { return nil }
        var depth = 0
        var inString = false
        var escaped = false
        var endIdx: String.Index?

        var idx = startIdx
        while idx < text.endIndex {
            let ch = text[idx]
            if inString {
                if escaped {
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "\"" {
                    inString = false
                }
            } else {
                if ch == "\"" {
                    inString = true
                } else if ch == "{" {
                    depth += 1
                } else if ch == "}" {
                    depth -= 1
                    if depth == 0 {
                        endIdx = idx
                        break
                    }
                }
            }
            idx = text.index(after: idx)
        }

        let jsonSlice: String
        let outside: String
        if let endIdx {
            let afterEnd = text.index(after: endIdx)
            jsonSlice = String(text[startIdx...endIdx])
            let before = String(text[..<startIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
            let after = String(text[afterEnd...]).trimmingCharacters(in: .whitespacesAndNewlines)
            outside = [before, after].filter { !$0.isEmpty }.joined(separator: " ")
        } else {
            // Unclosed JSON object at the end — pass to repair logic.
            jsonSlice = String(text[startIdx...])
            outside = String(text[..<startIdx]).trimmingCharacters(in: .whitespacesAndNewlines)
        }

        // Only treat as embedded tool envelope if it actually resembles tool/reply JSON.
        let lower = jsonSlice.lowercased()
        let looksLikeEnvelope = lower.contains("tool_calls") || lower.contains("toolcalls")
            || lower.contains("tool_call") || lower.contains("\"arguments\"")
            || lower.contains("\"reply\"") || lower.contains("\"name\"")
        guard looksLikeEnvelope else { return nil }
        return (jsonSlice, outside)
    }

    private static func looksLikeRawJSONOrToolEnvelope(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        if trimmed.hasPrefix("{") || trimmed.hasPrefix("[") || trimmed.hasPrefix("```") {
            return true
        }
        let lower = trimmed.lowercased()
        if lower.contains("\"tool_calls\"") || lower.contains("\"toolcalls\"")
            || lower.contains("\"argumentsjson\"") || lower.contains("<tool_call>")
            || lower.contains("<|tool_call>") {
            return true
        }
        return false
    }

    private static func parseOrRepairJSONObject(_ raw: String) -> [String: Any]? {
        parseOrRepairJSONValue(raw) as? [String: Any]
    }

    private static func parseOrRepairJSONValue(_ raw: String) -> Any? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if let direct = decodeRawJSON(trimmed) {
            return direct
        }

        var candidate = stripTrailingCommas(trimmed)
        if let parsed = decodeRawJSON(candidate) {
            return parsed
        }

        candidate = quoteUnquotedJSONKeys(candidate)
        if let parsed = decodeRawJSON(candidate) {
            return parsed
        }

        let singleQuotedFixed = convertSingleQuotedJSONStrings(candidate)
        if singleQuotedFixed != candidate {
            let cleanedSingle = stripTrailingCommas(quoteUnquotedJSONKeys(singleQuotedFixed))
            if let parsed = decodeRawJSON(cleanedSingle) {
                return parsed
            }
            candidate = cleanedSingle
        }

        let balanced = balanceTruncatedJSONDelimiters(candidate)
        if balanced != candidate, let parsed = decodeRawJSON(balanced) {
            return parsed
        }

        return nil
    }

    private static func decodeRawJSON(_ text: String) -> Any? {
        guard let data = text.data(using: .utf8) else { return nil }
        return try? JSONSerialization.jsonObject(with: data)
    }

    private static func stripTrailingCommas(_ text: String) -> String {
        guard let regex = try? NSRegularExpression(pattern: #",\s*([}\]])"#, options: []) else {
            return text
        }
        let ns = text as NSString
        return regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: ns.length), withTemplate: "$1")
    }

    private static func quoteUnquotedJSONKeys(_ text: String) -> String {
        guard let regex = try? NSRegularExpression(pattern: #"([{,]\s*)([A-Za-z_][A-Za-z0-9_-]*)\s*:"#, options: []) else {
            return text
        }
        let ns = text as NSString
        return regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: ns.length), withTemplate: "$1\"$2\":")
    }

    private static func convertSingleQuotedJSONStrings(_ text: String) -> String {
        guard text.contains("'") else { return text }
        var out = ""
        out.reserveCapacity(text.count + 8)
        var inDouble = false
        var inSingle = false
        var escaped = false

        for ch in text {
            if inDouble {
                out.append(ch)
                if escaped {
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "\"" {
                    inDouble = false
                }
            } else if inSingle {
                if escaped {
                    if ch == "'" {
                        out.append("'")
                    } else {
                        out.append("\\")
                        out.append(ch)
                    }
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "'" {
                    out.append("\"")
                    inSingle = false
                } else if ch == "\"" {
                    out.append("\\\"")
                } else {
                    out.append(ch)
                }
            } else {
                if ch == "\"" {
                    inDouble = true
                    out.append(ch)
                } else if ch == "'" {
                    inSingle = true
                    out.append("\"")
                } else {
                    out.append(ch)
                }
            }
        }
        return out
    }

    private static func balanceTruncatedJSONDelimiters(_ text: String) -> String {
        var stack: [Character] = []
        var inString = false
        var escaped = false

        for ch in text {
            if inString {
                if escaped {
                    escaped = false
                } else if ch == "\\" {
                    escaped = true
                } else if ch == "\"" {
                    inString = false
                }
                continue
            }
            switch ch {
            case "\"":
                inString = true
            case "{":
                stack.append("}")
            case "[":
                stack.append("]")
            case "}":
                if stack.last == "}" { stack.removeLast() }
            case "]":
                if stack.last == "]" { stack.removeLast() }
            default:
                break
            }
        }

        guard !inString, !stack.isEmpty else { return text }
        var repaired = stripTrailingCommas(text.trimmingCharacters(in: .whitespacesAndNewlines))
        if repaired.hasSuffix(",") {
            repaired.removeLast()
        }
        for closer in stack.reversed() {
            repaired.append(closer)
        }
        return repaired
    }

    private static func compactJSONText(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              let data = trimmed.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data),
              JSONSerialization.isValidJSONObject(obj),
              let compact = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
              let str = String(data: compact, encoding: .utf8) else {
            return trimmed.isEmpty ? "{}" : trimmed
        }
        return str
    }

    private static func truncatePreservingMeaning(_ text: String, maxChars: Int) -> String {
        guard text.count > maxChars, maxChars > 16 else { return text }
        return String(text.prefix(maxChars - 3)) + "..."
    }

    internal static func canonicalJSONString(from dict: [String: Any]) -> String {
        guard JSONSerialization.isValidJSONObject(dict),
              let data = try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys]),
              let str = String(data: data, encoding: .utf8) else {
            return "{}"
        }
        return str
    }

    /// Computes the incremental append-only delta between the previously emitted cumulative snapshot
    /// and a new cumulative snapshot from Apple FoundationModels.
    /// Never emits the entire `cumulative` string as a delta on non-prefix revisions.
    internal static func computeStreamDelta(emitted: String, cumulative: String) -> (delta: String, nextEmitted: String) {
        guard !cumulative.isEmpty else {
            return ("", emitted)
        }
        if cumulative == emitted {
            return ("", emitted)
        }
        if emitted.isEmpty {
            return (cumulative, cumulative)
        }
        if cumulative.hasPrefix(emitted) {
            return (String(cumulative.dropFirst(emitted.count)), cumulative)
        }

        // Compute longest common prefix character-by-character.
        var eIdx = emitted.startIndex
        var cIdx = cumulative.startIndex
        var lcpCount = 0
        while eIdx < emitted.endIndex, cIdx < cumulative.endIndex, emitted[eIdx] == cumulative[cIdx] {
            eIdx = emitted.index(after: eIdx)
            cIdx = cumulative.index(after: cIdx)
            lcpCount += 1
        }

        guard lcpCount > 0 else {
            return ("", cumulative)
        }
        let remainingEmitted = emitted.distance(from: eIdx, to: emitted.endIndex)
        let remainingCumulative = cumulative.distance(from: cIdx, to: cumulative.endIndex)
        guard remainingCumulative > remainingEmitted else {
            return ("", cumulative)
        }
        if remainingEmitted <= 2 {
            let suffixStart = cumulative.index(cIdx, offsetBy: remainingEmitted)
            return (String(cumulative[suffixStart...]), cumulative)
        }
        return ("", cumulative)
    }

    /// Generates an on-device semantic embedding vector (using the registered external BGE-small
    /// embedder when available, falling back seamlessly to Apple `NaturalLanguage` `NLEmbedding`).
    public static func embedText(_ text: String) -> [Double] {
        guard let packed = SemanticVectorEngine.embed(text: text),
              packed.count >= MemoryLayout<Float>.size else {
            return []
        }
        let count = packed.count / MemoryLayout<Float>.size
        return packed.withUnsafeBytes { raw in
            let floats = raw.bindMemory(to: Float.self)
            return (0..<count).map { Double(floats[$0]) }
        }
    }

    /// Async variant of `embedText(_:)` that prefers any registered async BGE-small embedder
    /// before falling back to synchronous external embedder / Apple `NLEmbedding`.
    public static func embedTextAsync(_ text: String) async -> [Double] {
        guard let packed = await SemanticVectorEngine.embedAsync(text: text),
              packed.count >= MemoryLayout<Float>.size else {
            return []
        }
        let count = packed.count / MemoryLayout<Float>.size
        return packed.withUnsafeBytes { raw in
            let floats = raw.bindMemory(to: Float.self)
            return (0..<count).map { Double(floats[$0]) }
        }
    }

    @discardableResult
    public static func enrichPendingRecords(
        database: MemoryGraphDatabase = .shared,
        limit: Int = 15
    ) async -> Int {
        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *), SystemLanguageModel.default.isAvailable {
            let candidates = (try? await database.recordsNeedingAIEnrichment(limit: limit)) ?? []
            guard !candidates.isEmpty else { return 0 }
            var enrichedCount = 0
            let instructions = """
            Clean up raw iPhone OCR text into a crisp personal memory card.
            Remove iOS status bars, UI chrome, and noise. Preserve real restaurant/place names, store names, prices, and return dates.
            """
            for rec in candidates {
                if Task.isCancelled { break }
                let session = LanguageModelSession(instructions: instructions)
                let prompt = """
                Current title: \(rec.title)
                Current kind: \(rec.kind.rawValue)
                OCR text:
                \(String(rec.rawText.prefix(1500)))
                """
                guard let result = try? await session.respond(to: Prompt(prompt), generating: EnrichedMemoryCard.self) else {
                    continue
                }
                let card = result.content
                let cleanTitle = card.title.trimmingCharacters(in: .whitespacesAndNewlines)
                let cleanSummary = card.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                let nextKind = MemoryKind(rawValue: card.kind.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)) ?? rec.kind
                let nextPlace = card.placeName.trimmingCharacters(in: .whitespacesAndNewlines)
                let nextMerchant = card.merchant.trimmingCharacters(in: .whitespacesAndNewlines)
                let updated = MemoryRecord(
                    id: rec.id,
                    source: rec.source,
                    kind: nextKind,
                    title: (!cleanTitle.isEmpty && !looksLikeChromeTitle(cleanTitle)) ? String(cleanTitle.prefix(80)) : rec.title,
                    summary: !cleanSummary.isEmpty ? String(cleanSummary.prefix(180)) : rec.summary,
                    rawText: rec.rawText,
                    url: rec.url,
                    domain: rec.domain,
                    localAssetId: rec.localAssetId,
                    latitude: rec.latitude,
                    longitude: rec.longitude,
                    placeName: !nextPlace.isEmpty ? nextPlace : rec.placeName,
                    merchant: !nextMerchant.isEmpty ? nextMerchant : rec.merchant,
                    amountText: rec.amountText,
                    deadlineAt: rec.deadlineAt,
                    tags: rec.tags,
                    entities: rec.entities,
                    capturedAt: rec.capturedAt,
                    createdAt: rec.createdAt,
                    pinned: rec.pinned
                )
                try? await database.upsert(updated, aiEnriched: true)
                enrichedCount += 1
            }
            return enrichedCount
        }
        #endif
        return 0
    }

    private static func generateWithConfiguredEngine(
        instructions: String,
        prompt: String
    ) async -> (text: String, engine: String)? {
        let settings = AppGroupContainer.loadAISettings()

        switch settings.mode {
        case .onDevice:
            #if canImport(FoundationModels)
            if #available(iOS 26.0, macOS 26.0, *), SystemLanguageModel.default.isAvailable {
                if let text = try? await runAppleFoundationModel(instructions: instructions, prompt: prompt),
                   !text.isEmpty {
                    return (text, "Apple FoundationModels (On-Device)")
                }
            }
            #endif
            return nil

        case .elizaCloud, .customOpenAI:
            guard !settings.apiKey.isEmpty,
                  let endpoint = resolvedChatCompletionsURL(base: settings.cloudBaseURL) else {
                return nil
            }
            if let text = try? await runOpenAICompatible(
                endpoint: endpoint,
                apiKey: settings.apiKey,
                model: settings.cloudModel,
                instructions: instructions,
                prompt: prompt
            ), !text.isEmpty {
                return (text, settings.mode == .elizaCloud ? "Eliza / Alpha Cloud" : settings.cloudModel)
            }
            return nil
        }
    }

    #if canImport(FoundationModels)
    @available(iOS 26.0, macOS 26.0, *)
    private static func runAppleFoundationModel(instructions: String, prompt: String) async throws -> String {
        let session = LanguageModelSession(instructions: instructions)
        let response = try await session.respond(to: Prompt(prompt))
        return response.content.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    #endif

    private static func resolvedChatCompletionsURL(base: String) -> URL? {
        let trimmed = base.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasSuffix("/chat/completions") {
            return URL(string: trimmed)
        }
        return URL(string: "\(trimmed)/v1/chat/completions")
    }

    private static func runOpenAICompatible(
        endpoint: URL,
        apiKey: String,
        model: String,
        instructions: String,
        prompt: String
    ) async throws -> String {
        var req = URLRequest(url: endpoint)
        req.httpMethod = "POST"
        req.timeoutInterval = 20
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")

        let payload: [String: Any] = [
            "model": model.isEmpty ? "gpt-4o-mini" : model,
            "messages": [
                ["role": "system", "content": instructions],
                ["role": "user", "content": prompt]
            ],
            "temperature": 0.2
        ]
        req.httpBody = try JSONSerialization.data(withJSONObject: payload)

        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse, (200...299).contains(http.statusCode) else {
            return ""
        }
        struct ChatResponse: Decodable {
            struct Choice: Decodable {
                struct Message: Decodable { let content: String? }
                let message: Message
            }
            let choices: [Choice]
        }
        let decoded = try JSONDecoder().decode(ChatResponse.self, from: data)
        return decoded.choices.first?.message.content?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    }

    private static let statusBarTokens: Set<String> = [
        "5g", "5guw", "5ge", "5guc", "4g", "3g", "lte", "wi-fi", "wifi", "sos",
        "carrier", "at&t", "att", "verizon", "t-mobile", "sprint", "mint",
        "visible", "vpn", "am", "pm", "uw", "uc", "hd", "silent",
        "ll", "ill", "ull", "all"
    ]

    private static let noisyChromeLines: Set<String> = [
        "back", "done", "cancel", "close", "skip", "next", "edit", "share", "save",
        "saved", "more", "menu", "home", "search", "explore", "profile", "inbox",
        "notifications", "settings", "dismiss", "ok", "got it", "continue", "finish",
        "open", "open in app", "get the app", "view all", "see all", "show more", "show less",
        "read more", "learn more", "no service", "airplane mode", "safari", "messages", "photos",
        "search or type url", "search or enter website name", "aa", "reload",
        "reader available", "private", "tabs", "bookmarks", "hide toolbar",
        "following", "for you", "following for you", "for you following",
        "live", "friends", "shop", "discover", "personal", "encrypted",
        "add comment", "add a comment", "reply", "post", "repost", "retweet",
        "like", "likes", "comment", "comments", "subscribe", "subscribed",
        "follow", "message", "send", "send message", "imessage", "text message",
        "type a message", "delivered", "read", "today", "yesterday",
        "view all comments", "original sound", "promoted", "ad", "sponsored"
    ]

    public static func looksLikeChromeTitle(_ title: String) -> Bool {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }
        if isScreenshotChromeLine(trimmed) {
            return true
        }
        let letterCount = trimmed.unicodeScalars.filter { CharacterSet.letters.contains($0) }.count
        if letterCount < 2 {
            return true
        }
        return false
    }

    public static func stripScreenshotChrome(_ text: String) -> String {
        let rawLines = text
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        let kept = rawLines.filter { !isScreenshotChromeLine($0) }
        return kept.joined(separator: "\n")
    }

    private static func isScreenshotChromeLine(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return true }

        if trimmed.rangeOfCharacter(from: .alphanumerics) == nil {
            return true
        }

        if trimmed.count <= 2 && !trimmed.contains("$") {
            return true
        }

        if isStatusBarLine(trimmed) {
            return true
        }

        // Pure standalone 1-4 digit numbers (battery %, unread counts, tab counts) without currency.
        let strippedDigits = trimmed.trimmingCharacters(in: CharacterSet(charactersIn: "•·|()[]<>‹›←→✕×,.\\/-+ "))
        if !strippedDigits.isEmpty,
           strippedDigits.count <= 4,
           strippedDigits.allSatisfy(\.isNumber),
           !trimmed.contains("$") {
            return true
        }

        let normalized = normalizeChromeCandidate(trimmed)
        if normalized.isEmpty || normalized.count <= 2 {
            return true
        }
        if noisyChromeLines.contains(normalized) {
            return true
        }

        let dividerParts = trimmed
            .components(separatedBy: CharacterSet(charactersIn: "|•·/"))
            .map { normalizeChromeCandidate($0) }
            .filter { !$0.isEmpty }
        if dividerParts.count >= 2 && dividerParts.allSatisfy({ noisyChromeLines.contains($0) || isStatusBarLine($0) }) {
            return true
        }

        return false
    }

    private static func normalizeChromeCandidate(_ line: String) -> String {
        let chromeEdgeChars = CharacterSet(charactersIn: "<‹«←>›»→✕×✖•·….,!?|/+-—–:;()[]{}\\")
            .union(.whitespacesAndNewlines)
        let stripped = line.trimmingCharacters(in: chromeEdgeChars).lowercased()
        return stripped
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    private static func isStatusBarLine(_ line: String) -> Bool {
        // Dynamic Island / iOS status-bar clock with optional trailing OCR artifact (e.g. "11:21 M", "7:07 A", "4:231", "1:50 \", "3:07 ·").
        if line.range(
            of: #"^[•·◀‹<\s]*\d{1,2}:\d{2}\d?(?:\s*(?:[ap]m|[A-Za-z\\/|•·.,!?\-]{1,2}))?$"#,
            options: [.regularExpression, .caseInsensitive]
        ) != nil {
            return true
        }

        let tokens = line
            .components(separatedBy: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "|•·")))
            .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "()[]<>‹›←→✕×,.\\/-")) }
            .filter { !$0.isEmpty }
        guard !tokens.isEmpty else { return true }

        var matchedStatusToken = false
        for token in tokens {
            let lower = token.lowercased()
            if lower.rangeOfCharacter(from: .alphanumerics) == nil {
                continue
            }
            if statusBarTokens.contains(lower) {
                matchedStatusToken = true
                continue
            }
            // OCR-mangled cellular indicators like "5gč", "5g&", "5g+", "lte+", "4g+"
            if lower.range(of: #"^(?:5g|4g|3g|lte)[^\s]{0,2}$"#, options: .regularExpression) != nil {
                matchedStatusToken = true
                continue
            }
            if lower.range(of: #"^\d{1,2}:\d{2}\d?(?:[ap]m)?$"#, options: .regularExpression) != nil {
                matchedStatusToken = true
                continue
            }
            if lower.range(of: #"^\d{1,3}%?$"#, options: .regularExpression) != nil {
                // Only counts as status bar if paired with another status token (e.g. "5G 58", "LTE 82%"), or ends in %
                if lower.hasSuffix("%") {
                    matchedStatusToken = true
                }
                continue
            }
            if lower.count == 1 && matchedStatusToken {
                continue
            }
            return false
        }
        return matchedStatusToken
    }

    public static func extractHeuristically(
        text: String,
        titleHint: String? = nil,
        urlHint: String? = nil,
        capturedAt: Date = Date()
    ) -> ExtractedMemorySignal {
        let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawLines = cleaned
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let chromeStrippedText = stripScreenshotChrome(cleaned)
        let strippedLines = chromeStrippedText
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let lines = strippedLines.isEmpty ? rawLines : strippedLines
        let lower = cleaned.lowercased()

        var entities: [MemoryEntity] = []
        var tags = Set<String>()

        var detectedURL = urlHint
        var detectedDates: [Date] = []
        var detectedAddress: String?

        if let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue
            | NSTextCheckingResult.CheckingType.date.rawValue
            | NSTextCheckingResult.CheckingType.address.rawValue) {
            let range = NSRange(cleaned.startIndex..<cleaned.endIndex, in: cleaned)
            for match in detector.matches(in: cleaned, options: [], range: range) {
                switch match.resultType {
                case .link:
                    if let url = match.url?.absoluteString {
                        if detectedURL == nil { detectedURL = url }
                        entities.append(MemoryEntity(kind: "url", value: url))
                    }
                case .date:
                    if let date = match.date {
                        detectedDates.append(date)
                    }
                case .address:
                    if let components = match.addressComponents {
                        let pieces = [
                            components[.street],
                            components[.city],
                            components[.state]
                        ].compactMap { $0 }
                        if !pieces.isEmpty {
                            let addr = pieces.joined(separator: ", ")
                            if detectedAddress == nil { detectedAddress = addr }
                            entities.append(MemoryEntity(kind: "place", value: addr))
                        }
                    }
                default:
                    break
                }
            }
        }

        let tagger = NLTagger(tagSchemes: [.nameType])
        tagger.string = cleaned
        var nlpPlaces: [String] = []
        var nlpOrgs: [String] = []
        tagger.enumerateTags(
            in: cleaned.startIndex..<cleaned.endIndex,
            unit: .word,
            scheme: .nameType,
            options: [.omitPunctuation, .omitWhitespace, .joinNames]
        ) { tag, tokenRange in
            let token = String(cleaned[tokenRange]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard token.count >= 3 else { return true }
            if tag == .placeName {
                nlpPlaces.append(token)
            } else if tag == .organizationName {
                nlpOrgs.append(token)
            }
            return true
        }

        let amountText = firstRegexMatch(in: cleaned, pattern: #"(?:USD\s*)?\$\s?[0-9]{1,5}(?:,[0-9]{3})*(?:\.[0-9]{2})?"#)
        if let amountText {
            entities.append(MemoryEntity(kind: "price", value: amountText))
        }

        let returnDays = firstRegexCaptureInt(in: lower, pattern: #"return(?:\s+window|\s+within|\s+policy)?[^0-9]{0,20}(\d{1,3})\s*days?"#)
        var deadlineAt: Date?
        if let returnDays, returnDays > 0, returnDays <= 365 {
            deadlineAt = Calendar.current.date(byAdding: .day, value: returnDays, to: capturedAt)
            tags.insert("return-window")
        } else if let futureDate = detectedDates.first(where: { $0 > Date().addingTimeInterval(-86_400) }) {
            if lower.contains("return") || lower.contains("due") || lower.contains("expire")
                || lower.contains("flight") || lower.contains("check-in") || lower.contains("reservation")
                || lower.contains("boarding") {
                deadlineAt = futureDate
            }
        }
        if let deadlineAt {
            let formatted = DateFormatter.localizedString(from: deadlineAt, dateStyle: .medium, timeStyle: .none)
            entities.append(MemoryEntity(kind: "deadline", value: formatted))
        }

        let kind = classifyKind(lower: lower, url: detectedURL, hasPrice: amountText != nil, hasAddress: detectedAddress != nil)
        tags.insert(kind.rawValue)

        let merchant = nlpOrgs.first ?? inferMerchant(lines: lines, url: detectedURL)
        if let merchant {
            entities.append(MemoryEntity(kind: "merchant", value: merchant))
        }

        var placeName: String?
        if kind == .place {
            placeName = detectedAddress ?? inferPlaceName(lines: lines, nlpPlaces: nlpPlaces, nlpOrgs: nlpOrgs)
        } else if let detectedAddress {
            placeName = detectedAddress
        }
        if let placeName {
            entities.append(MemoryEntity(kind: "place", value: placeName))
            tags.insert("geo-candidate")
        }

        let preferredTitleLine = lines.first(where: { line in
            let letters = line.unicodeScalars.filter { CharacterSet.letters.contains($0) }.count
            return letters >= 3
        }) ?? lines.first

        let rawTitle = titleHint?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title: String
        if let rawTitle, !rawTitle.isEmpty {
            title = String(rawTitle.prefix(90))
        } else if kind == .place, let place = inferPlaceTitle(lines: lines, placeName: placeName) {
            title = place
        } else if kind == .receipt, let merchant {
            title = amountText.map { "\(merchant) Receipt (\($0))" } ?? "\(merchant) Receipt"
        } else if let firstLine = preferredTitleLine {
            title = String(firstLine.prefix(90))
        } else {
            title = "Captured \(kind.label)"
        }

        let matchedWatchOuts = watchOutRules.filter { rule in
            rule.keywords.contains(where: { lower.contains($0) })
        }
        if !matchedWatchOuts.isEmpty {
            tags.insert("watch-out")
            for rule in matchedWatchOuts {
                tags.insert(rule.tag)
                entities.append(MemoryEntity(kind: "watch-out", value: rule.flag))
            }
        }

        let summary = buildSummary(
            lines: lines,
            kind: kind,
            placeName: placeName,
            merchant: merchant,
            amountText: amountText,
            deadlineAt: deadlineAt
        )

        return ExtractedMemorySignal(
            kind: kind,
            title: title,
            summary: summary,
            placeName: placeName,
            merchant: merchant,
            amountText: amountText,
            deadlineAt: deadlineAt,
            url: detectedURL,
            tags: Array(tags).sorted(),
            entities: deduplicateEntities(entities)
        )
    }

    private static func classifyKind(lower: String, url: String?, hasPrice: Bool, hasAddress: Bool) -> MemoryKind {
        let combined = url.map { "\(lower) \($0.lowercased())" } ?? lower
        let strongReceiptKeywords = ["receipt", "order #", "order confirmed", "subtotal", "total:",
                                     "return by", "invoice", "charged", "visa ending", "mastercard"]
        let softReceiptKeywords = ["return window", "refunded", "refund issued"]
        let placeKeywords = ["ramen", "sushi", "cafe", "coffee", "bakery", "bistro", "bar", "restaurant",
                             "tacos", "pizza", "izakaya", "brunch", "matcha", "hotel", "speakeasy",
                             "must try", "hidden gem", "best food", "michelin", "yelp", "google maps",
                             "airbnb.com", "zillow.com", "townhouse", "/night"]
        let recipeKeywords = ["ingredients", "tbsp", "tsp", "preheat", "bake for", "simmer", "servings", "recipe"]
        let ticketKeywords = ["boarding pass", "flight", "confirmation code", "gate ", "departure", "check-in", "itinerary"]
        let productKeywords = ["add to cart", "buy now", "in stock", "free shipping", "reviews", "amazon.com", "shop"]

        if strongReceiptKeywords.contains(where: { lower.contains($0) }) { return .receipt }
        if ticketKeywords.contains(where: { lower.contains($0) }) { return .ticket }
        if recipeKeywords.contains(where: { lower.contains($0) }) { return .recipe }
        if placeKeywords.contains(where: { combined.contains($0) }) || hasAddress { return .place }
        if productKeywords.contains(where: { combined.contains($0) }) || (hasPrice && url != nil) { return .product }
        if softReceiptKeywords.contains(where: { lower.contains($0) }) { return .receipt }
        if let url, !url.isEmpty { return .article }
        return .note
    }

    private static func inferMerchant(lines: [String], url: String?) -> String? {
        if let url, let host = URL(string: url)?.host {
            let clean = host.replacingOccurrences(of: "www.", with: "")
            if let root = clean.split(separator: ".").first {
                return root.prefix(1).uppercased() + root.dropFirst()
            }
        }
        return lines.first(where: { $0.count >= 3 && $0.count <= 32 && !$0.contains("http") })
    }

    private static func inferPlaceName(lines: [String], nlpPlaces: [String], nlpOrgs: [String]) -> String? {
        if let firstLine = lines.first, firstLine.count <= 60 {
            if let city = nlpPlaces.first, !firstLine.localizedCaseInsensitiveContains(city) {
                return "\(firstLine), \(city)"
            }
            return firstLine
        }
        return nlpPlaces.first ?? nlpOrgs.first
    }

    private static func inferPlaceTitle(lines: [String], placeName: String?) -> String? {
        if let first = lines.first, first.count >= 3 && first.count <= 64 {
            return first
        }
        return placeName
    }

    private static func buildSummary(
        lines: [String],
        kind: MemoryKind,
        placeName: String?,
        merchant: String?,
        amountText: String?,
        deadlineAt: Date?
    ) -> String {
        var bits: [String] = []
        if let placeName, kind == .place { bits.append(placeName) }
        if let merchant, kind == .receipt || kind == .product { bits.append(merchant) }
        if let amountText { bits.append(amountText) }
        if let deadlineAt {
            let dateStr = DateFormatter.localizedString(from: deadlineAt, dateStyle: .medium, timeStyle: .none)
            bits.append("Deadline \(dateStr)")
        }
        let remainingLines = lines.dropFirst().filter { line in
            guard let placeName else { return true }
            return line.localizedCaseInsensitiveCompare(placeName) != .orderedSame
        }
        let bodyPreview = remainingLines.prefix(2).joined(separator: " — ")
        if !bodyPreview.isEmpty {
            bits.append(String(bodyPreview.prefix(130)))
        } else if let first = lines.first {
            bits.append(String(first.prefix(130)))
        }
        return bits.isEmpty ? "Saved \(kind.label.lowercased()) memory." : bits.joined(separator: " · ")
    }

    private static func firstRegexMatch(in text: String, pattern: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return nil }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let match = regex.firstMatch(in: text, options: [], range: range),
              let swiftRange = Range(match.range, in: text) else {
            return nil
        }
        return String(text[swiftRange])
    }

    private static func firstRegexCaptureInt(in text: String, pattern: String) -> Int? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return nil }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        guard let match = regex.firstMatch(in: text, options: [], range: range),
              match.numberOfRanges > 1,
              let swiftRange = Range(match.range(at: 1), in: text) else {
            return nil
        }
        return Int(text[swiftRange])
    }

    private static func deduplicateEntities(_ entities: [MemoryEntity]) -> [MemoryEntity] {
        var seen = Set<String>()
        var result: [MemoryEntity] = []
        for entity in entities {
            let key = "\(entity.kind)::\(entity.value.lowercased())"
            if seen.insert(key).inserted {
                result.append(entity)
            }
        }
        return result
    }

    private struct WatchOutRule {
        let tag: String
        let flag: String
        let keywords: [String]
    }

    private static let watchOutRules: [WatchOutRule] = [
        WatchOutRule(
            tag: "auto-renew",
            flag: "Auto-renewing subscription terms detected",
            keywords: ["auto-renew", "renews automatically"]
        ),
        WatchOutRule(
            tag: "extra-fees",
            flag: "Extra service/resort/cleaning fee language detected",
            keywords: ["service fee", "cleaning fee", "resort fee"]
        ),
        WatchOutRule(
            tag: "non-refundable",
            flag: "Final sale / non-refundable policy detected",
            keywords: ["final sale", "non-refundable"]
        ),
        WatchOutRule(
            tag: "sponsored",
            flag: "Sponsored / affiliate disclosure present",
            keywords: ["sponsored", "affiliate"]
        )
    ]

    public static func detectWatchOutFlags(in text: String) -> [String] {
        let lower = text.lowercased()
        return watchOutRules.compactMap { rule in
            rule.keywords.contains(where: { lower.contains($0) }) ? rule.flag : nil
        }
    }
}

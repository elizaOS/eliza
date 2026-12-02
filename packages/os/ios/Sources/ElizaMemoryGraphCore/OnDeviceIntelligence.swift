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

private struct ToolCaptureHaltError: Error, Sendable {}

private final class LockedToolCallCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var calls: [IntelligenceToolCall] = []
    private var rejectedAttempts: Int = 0

    @discardableResult
    func record(name: String, arguments: [String: Any]) -> IntelligenceToolCall {
        lock.lock()
        defer { lock.unlock() }
        let call = IntelligenceToolCall(
            id: "call_fm_\(calls.count + 1)",
            name: name,
            argumentsJSON: OnDeviceIntelligence.canonicalJSONString(from: arguments)
        )
        calls.append(call)
        return call
    }

    /// Circuit breaker preventing a greedy 3B model from looping indefinitely on rejected tool arguments.
    func noteRejectedAttempt(limit: Int = 2) throws {
        lock.lock()
        rejectedAttempts += 1
        let exceeded = rejectedAttempts >= limit
        lock.unlock()
        if exceeded {
            throw ToolCaptureHaltError()
        }
    }

    func snapshot() -> [IntelligenceToolCall] {
        lock.lock()
        defer { lock.unlock() }
        return calls
    }
}

#if canImport(FoundationModels)
@available(iOS 26.0, macOS 26.0, *)
private struct NativeOpenViewTool: Tool {
    let name = "open_view"
    let description = "Switch or navigate the AlphaPhone screen when the user says go home, go to, open, or switch to a screen/app (home, notes, photos, clock, reminders, browser, calendar, settings, etc.)."
    let canonicalName: String
    let allowedViews: [String]
    let collector: LockedToolCallCollector

    @Generable
    struct Arguments {
        @Guide(description: "Target view ID: home, notes, photos, clock, reminders, browser, calendar, settings, account, files, camera, inbox, messages, maps, wallet, workflows, telegram, slack")
        var viewId: String
    }

    func call(arguments: Arguments) async throws -> String {
        let normalized = OnDeviceIntelligence.normalizeViewIdentifier(arguments.viewId, allowedViews: allowedViews)
        guard !normalized.isEmpty else {
            try collector.noteRejectedAttempt()
            return "Specify a valid AlphaPhone viewId."
        }
        collector.record(name: canonicalName, arguments: ["viewId": normalized])
        throw ToolCaptureHaltError()
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct NativeNotesTool: Tool {
    let name = "manage_notes"
    let description = "Create, list, read, update, or delete saved notes (do not use just to open the Notes screen — use open_view for that)."
    let allowedByLower: [String: String]
    let collector: LockedToolCallCollector

    @Generable
    struct Arguments {
        @Guide(description: "Operation to run", .anyOf(["create", "list", "get", "update", "delete"]))
        var operation: String
        @Guide(description: "Short note title (for create or update)")
        var title: String?
        @Guide(description: "Note body text (for create or update)")
        var body: String?
        @Guide(description: "Note ID (for get, update, or delete)")
        var id: String?
        @Guide(description: "Optional search filter (for list)")
        var query: String?
        @Guide(description: "Optional color: yellow, green, rose, slate")
        var color: String?
    }

    func call(arguments: Arguments) async throws -> String {
        let op = arguments.operation.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let validColors: Set<String> = ["yellow", "green", "rose", "slate"]
        let cleanColor = arguments.color?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        switch op {
        case "create":
            guard let target = allowedByLower["notes_create"] else {
                try collector.noteRejectedAttempt()
                return "Creating notes is not enabled."
            }
            let cleanTitle = (arguments.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let cleanBody = (arguments.body ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let finalTitle = cleanTitle.isEmpty ? String(cleanBody.prefix(60)) : cleanTitle
            guard !finalTitle.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide a note title."
            }
            var payload: [String: Any] = ["title": finalTitle, "body": cleanBody]
            if let cleanColor, validColors.contains(cleanColor) { payload["color"] = cleanColor }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()

        case "list":
            guard let target = allowedByLower["notes_list"] else {
                try collector.noteRejectedAttempt()
                return "Listing notes is not enabled."
            }
            var payload: [String: Any] = [:]
            if let q = arguments.query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
                payload["query"] = q
            }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()

        case "get":
            guard let target = allowedByLower["notes_get"] else {
                try collector.noteRejectedAttempt()
                return "Reading a single note is not enabled."
            }
            let id = (arguments.id ?? arguments.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide the note id."
            }
            collector.record(name: target, arguments: ["id": id])
            throw ToolCaptureHaltError()

        case "update":
            guard let target = allowedByLower["notes_update"] else {
                try collector.noteRejectedAttempt()
                return "Updating notes is not enabled."
            }
            let id = (arguments.id ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide the note id to update."
            }
            var payload: [String: Any] = ["id": id]
            if let t = arguments.title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { payload["title"] = t }
            if let b = arguments.body?.trimmingCharacters(in: .whitespacesAndNewlines), !b.isEmpty { payload["body"] = b }
            if let cleanColor, validColors.contains(cleanColor) { payload["color"] = cleanColor }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()

        case "delete":
            guard let target = allowedByLower["notes_delete"] else {
                try collector.noteRejectedAttempt()
                return "Deleting notes is not enabled."
            }
            let id = (arguments.id ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide the note id to delete."
            }
            collector.record(name: target, arguments: ["id": id])
            throw ToolCaptureHaltError()

        default:
            try collector.noteRejectedAttempt()
            return "Unsupported notes operation."
        }
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct NativeClockTimerTool: Tool {
    let name = "clock_timer"
    let description = "Create and start or delete a countdown timer in Alpha Clock."
    let canonicalName: String
    let collector: LockedToolCallCollector

    @Generable
    struct Arguments {
        @Guide(description: "Operation: create or delete", .anyOf(["create", "delete"]))
        var action: String
        @Guide(description: "Whole minutes in timer duration (e.g. 5 for a 5-minute timer)")
        var minutes: Int?
        @Guide(description: "Whole seconds in timer duration (0 or nil if only minutes/hours)")
        var seconds: Int?
        @Guide(description: "Whole hours in timer duration (0 or nil if none)")
        var hours: Int?
        @Guide(description: "Optional short timer label such as pasta")
        var label: String?
        @Guide(description: "Timer ID when action is delete")
        var id: String?
    }

    func call(arguments: Arguments) async throws -> String {
        let op = arguments.action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if op == "delete" {
            let id = (arguments.id ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide the timer id to delete."
            }
            collector.record(name: canonicalName, arguments: ["action": "delete", "id": id])
            throw ToolCaptureHaltError()
        }

        let totalSeconds = OnDeviceIntelligence.computeTimerDurationSeconds(
            hours: arguments.hours,
            minutes: arguments.minutes,
            seconds: arguments.seconds
        )
        guard totalSeconds > 0 else {
            try collector.noteRejectedAttempt()
            return "Provide a positive timer duration in minutes, seconds, or hours."
        }
        var payload: [String: Any] = [
            "action": "create",
            "durationSeconds": totalSeconds,
        ]
        if let label = arguments.label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            payload["label"] = label
        }
        collector.record(name: canonicalName, arguments: payload)
        throw ToolCaptureHaltError()
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct NativeClockAlarmTool: Tool {
    let name = "clock_alarm"
    let description = "Create or delete an alarm, or inspect current time, active timers, and alarms."
    let allowedByLower: [String: String]
    let collector: LockedToolCallCollector

    @Generable
    struct Arguments {
        @Guide(description: "Operation: state, create_alarm, or delete_alarm", .anyOf(["state", "create_alarm", "delete_alarm"]))
        var operation: String
        @Guide(description: "24-hour alarm hour 0-23 (for create_alarm)")
        var hour: Int?
        @Guide(description: "Alarm minute 0-59 (for create_alarm)")
        var minute: Int?
        @Guide(description: "Optional alarm label")
        var label: String?
        @Guide(description: "Alarm ID (for delete_alarm)")
        var id: String?
    }

    func call(arguments: Arguments) async throws -> String {
        let op = arguments.operation.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch op {
        case "state":
            guard let target = allowedByLower["clock_state"] else {
                try collector.noteRejectedAttempt()
                return "Clock state inspection is not enabled."
            }
            collector.record(name: target, arguments: [:])
            throw ToolCaptureHaltError()

        case "create_alarm":
            guard let target = allowedByLower["clock_alarm"] else {
                try collector.noteRejectedAttempt()
                return "Alarm creation is not enabled."
            }
            guard let hour = arguments.hour, (0...23).contains(hour) else {
                try collector.noteRejectedAttempt()
                return "Provide a valid 24-hour alarm hour (0-23)."
            }
            let minute = max(0, min(59, arguments.minute ?? 0))
            var payload: [String: Any] = ["action": "create", "hour": hour, "minute": minute]
            if let label = arguments.label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
                payload["label"] = label
            }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()

        case "delete_alarm":
            guard let target = allowedByLower["clock_alarm"] else {
                try collector.noteRejectedAttempt()
                return "Alarm deletion is not enabled."
            }
            let id = (arguments.id ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide the alarm id to delete."
            }
            collector.record(name: target, arguments: ["action": "delete", "id": id])
            throw ToolCaptureHaltError()

        default:
            try collector.noteRejectedAttempt()
            return "Unsupported clock operation."
        }
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct NativeRemindersTool: Tool {
    let name = "manage_reminders"
    let description = "Create, list, complete, or delete reminders (use open_view when asked only to open the Reminders screen)."
    let allowedByLower: [String: String]
    let collector: LockedToolCallCollector

    @Generable
    struct Arguments {
        @Guide(description: "Operation: create, list, complete, or delete", .anyOf(["create", "list", "complete", "delete"]))
        var operation: String
        @Guide(description: "Reminder title (for create)")
        var title: String?
        @Guide(description: "Optional reminder notes (for create)")
        var notes: String?
        @Guide(description: "Optional due date YYYY-MM-DD (for create)")
        var dueDate: String?
        @Guide(description: "Optional priority: none, low, medium, high")
        var priority: String?
        @Guide(description: "Reminder ID (for complete or delete)")
        var id: String?
        @Guide(description: "Optional search filter (for list)")
        var query: String?
        @Guide(description: "Include completed reminders (for list)")
        var includeCompleted: Bool?
    }

    func call(arguments: Arguments) async throws -> String {
        let op = arguments.operation.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let validPriorities: Set<String> = ["none", "low", "medium", "high"]
        switch op {
        case "create":
            guard let target = allowedByLower["reminders_create"] else {
                try collector.noteRejectedAttempt()
                return "Creating reminders is not enabled."
            }
            let title = (arguments.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide a reminder title."
            }
            var payload: [String: Any] = ["title": title]
            if let notes = arguments.notes?.trimmingCharacters(in: .whitespacesAndNewlines), !notes.isEmpty {
                payload["notes"] = notes
            }
            if let dueDate = arguments.dueDate?.trimmingCharacters(in: .whitespacesAndNewlines), !dueDate.isEmpty {
                payload["dueDate"] = dueDate
            }
            if let p = arguments.priority?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               validPriorities.contains(p) {
                payload["priority"] = p
            }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()

        case "list":
            guard let target = allowedByLower["reminders_list"] else {
                try collector.noteRejectedAttempt()
                return "Listing reminders is not enabled."
            }
            var payload: [String: Any] = [:]
            if let q = arguments.query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
                payload["query"] = q
            }
            if let inc = arguments.includeCompleted {
                payload["includeCompleted"] = inc
            }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()

        case "complete":
            guard let target = allowedByLower["reminders_complete"] else {
                try collector.noteRejectedAttempt()
                return "Completing reminders is not enabled."
            }
            let id = (arguments.id ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide the reminder id to complete."
            }
            collector.record(name: target, arguments: ["id": id])
            throw ToolCaptureHaltError()

        case "delete":
            guard let target = allowedByLower["reminders_delete"] else {
                try collector.noteRejectedAttempt()
                return "Deleting reminders is not enabled."
            }
            let id = (arguments.id ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !id.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide the reminder id to delete."
            }
            collector.record(name: target, arguments: ["id": id])
            throw ToolCaptureHaltError()

        default:
            try collector.noteRejectedAttempt()
            return "Unsupported reminders operation."
        }
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct NativePhotoMemoryTool: Tool {
    let name = "search_photos_memory"
    let description = "Search saved screenshots, photos, receipts, places, tickets, and deadlines, or inspect spending insights."
    let allowedByLower: [String: String]
    let collector: LockedToolCallCollector

    @Generable
    struct Arguments {
        @Guide(description: "search to find screenshots/receipts/photos, insights for totals/stats, ask for a question", .anyOf(["search", "insights", "ask"]))
        var operation: String
        @Guide(description: "Search keywords or question (e.g. Zara receipt, ramen palo alto)")
        var query: String?
        @Guide(description: "Optional max results (default 6)")
        var limit: Int?
    }

    func call(arguments: Arguments) async throws -> String {
        let op = arguments.operation.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanQuery = (arguments.query ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        switch op {
        case "insights":
            if let target = allowedByLower["memory_graph_insights"] {
                collector.record(name: target, arguments: [:])
                throw ToolCaptureHaltError()
            }
            try collector.noteRejectedAttempt()
            return "Memory graph insights are not enabled."

        case "ask":
            if let target = allowedByLower["memory_graph_ask"], !cleanQuery.isEmpty {
                var payload: [String: Any] = ["question": cleanQuery]
                if let limit = arguments.limit, limit > 0 { payload["limit"] = min(limit, 20) }
                collector.record(name: target, arguments: payload)
                throw ToolCaptureHaltError()
            }
            if let fallback = allowedByLower["memory_graph_search"], !cleanQuery.isEmpty {
                var payload: [String: Any] = ["query": cleanQuery]
                if let limit = arguments.limit, limit > 0 { payload["limit"] = min(limit, 20) }
                collector.record(name: fallback, arguments: payload)
                throw ToolCaptureHaltError()
            }
            try collector.noteRejectedAttempt()
            return "Provide a search query or question."

        default:
            guard let target = allowedByLower["memory_graph_search"] ?? allowedByLower["memory_graph_ask"] else {
                try collector.noteRejectedAttempt()
                return "Photo memory search is not enabled."
            }
            guard !cleanQuery.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide a search query."
            }
            let key = target.lowercased() == "memory_graph_ask" ? "question" : "query"
            var payload: [String: Any] = [key: cleanQuery]
            if let limit = arguments.limit, limit > 0 { payload["limit"] = min(limit, 20) }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()
        }
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct NativeSafariCopilotTool: Tool {
    let name = "safari_copilot"
    let description = "Inspect active Safari tab status or search captured Safari webpages."
    let allowedByLower: [String: String]
    let collector: LockedToolCallCollector

    @Generable
    struct Arguments {
        @Guide(description: "status for active Safari tab, pages to list or search captured pages", .anyOf(["status", "pages"]))
        var operation: String
        @Guide(description: "Optional search filter for captured pages")
        var query: String?
        @Guide(description: "Optional max pages")
        var limit: Int?
    }

    func call(arguments: Arguments) async throws -> String {
        let op = arguments.operation.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if op == "status", let target = allowedByLower["safari_copilot_status"] {
            collector.record(name: target, arguments: [:])
            throw ToolCaptureHaltError()
        }
        if let target = allowedByLower["safari_copilot_pages"] {
            var payload: [String: Any] = [:]
            if let q = arguments.query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty {
                payload["query"] = q
            }
            if let limit = arguments.limit, limit > 0 { payload["limit"] = min(limit, 20) }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()
        }
        if let target = allowedByLower["safari_copilot_status"] {
            collector.record(name: target, arguments: [:])
            throw ToolCaptureHaltError()
        }
        try collector.noteRejectedAttempt()
        return "Safari Co-Pilot tools are not enabled."
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct NativeCalendarTool: Tool {
    let name = "manage_calendar"
    let description = "List upcoming calendar events or create a new calendar event (use open_view when asked only to open Calendar)."
    let allowedByLower: [String: String]
    let collector: LockedToolCallCollector

    @Generable
    struct Arguments {
        @Guide(description: "list to view events, create to schedule a new event", .anyOf(["list", "create"]))
        var operation: String
        @Guide(description: "Event title (for create)")
        var title: String?
        @Guide(description: "Start timestamp in ISO-8601 format")
        var startIso: String?
        @Guide(description: "End timestamp in ISO-8601 format")
        var endIso: String?
        @Guide(description: "Optional event location (for create)")
        var location: String?
        @Guide(description: "Optional event notes (for create)")
        var notes: String?
        @Guide(description: "Optional max events (for list)")
        var limit: Int?
    }

    func call(arguments: Arguments) async throws -> String {
        let op = arguments.operation.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if op == "create", let target = allowedByLower["calendar_create"] {
            let title = (arguments.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let startIso = (arguments.startIso ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let endIso = (arguments.endIso ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !title.isEmpty, !startIso.isEmpty, !endIso.isEmpty else {
                try collector.noteRejectedAttempt()
                return "Provide title, startIso, and endIso for calendar_create."
            }
            var payload: [String: Any] = ["title": title, "startIso": startIso, "endIso": endIso]
            if let loc = arguments.location?.trimmingCharacters(in: .whitespacesAndNewlines), !loc.isEmpty {
                payload["location"] = loc
            }
            if let notes = arguments.notes?.trimmingCharacters(in: .whitespacesAndNewlines), !notes.isEmpty {
                payload["notes"] = notes
            }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()
        }
        if let target = allowedByLower["calendar_list"] {
            var payload: [String: Any] = [:]
            if let s = arguments.startIso?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty { payload["startIso"] = s }
            if let e = arguments.endIso?.trimmingCharacters(in: .whitespacesAndNewlines), !e.isEmpty { payload["endIso"] = e }
            if let limit = arguments.limit, limit > 0 { payload["limit"] = min(limit, 50) }
            collector.record(name: target, arguments: payload)
            throw ToolCaptureHaltError()
        }
        try collector.noteRejectedAttempt()
        return "Calendar tools are not enabled."
    }
}

@available(iOS 26.0, macOS 26.0, *)
private struct NativeGenericInvokeTool: Tool {
    let name = "invoke_tool"
    let description: String
    let allowedByLower: [String: String]
    let collector: LockedToolCallCollector

    @Generable
    struct Arguments {
        @Guide(description: "Exact custom tool name")
        var name: String
        @Guide(description: "Compact valid JSON object string of arguments, e.g. {\"key\":\"value\"}")
        var argumentsJSON: String
    }

    func call(arguments: Arguments) async throws -> String {
        let rawName = arguments.name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let canonical = allowedByLower[rawName.lowercased()] else {
            try collector.noteRejectedAttempt()
            return "Unknown custom tool '\(rawName)'."
        }
        let rawArgs = arguments.argumentsJSON.trimmingCharacters(in: .whitespacesAndNewlines)
        let parsedDict: [String: Any]
        if rawArgs.isEmpty {
            parsedDict = [:]
        } else if let dict = OnDeviceIntelligence.parseOrRepairJSONObject(rawArgs) {
            parsedDict = dict
        } else {
            try collector.noteRejectedAttempt()
            return "argumentsJSON must be a valid JSON object."
        }
        collector.record(name: canonical, arguments: parsedDict)
        throw ToolCaptureHaltError()
    }
}
#endif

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
        #if canImport(FoundationModels) && !targetEnvironment(simulator)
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
        if #available(iOS 26.0, macOS 26.0, *), appleIntelligenceAvailable {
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
        You are Alpha, a crisp, private Safari co-pilot on Alpha Phone. Answer concisely with bullet points.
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
        You are Alpha, the personal assistant on Alpha Phone helping with the user's private Photo & Memory Graph.
        Use your Memory Graph tools whenever helpful to check receipts/spending, deadlines, saved places, or search by meaning.
        Cite exact titles, prices, places, and dates from tool results or context. Never invent facts not in the user's data. Be crisp and helpful.
        """

        let settings = AppGroupContainer.loadAISettings()
        if settings.mode == .onDevice {
            #if canImport(FoundationModels)
            if #available(iOS 26.0, macOS 26.0, *), appleIntelligenceAvailable {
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
        You are Alpha, the personal assistant on Alpha Phone by Alpha Compute.
        Be direct, natural, and concise — whether chatting, writing, brainstorming, or checking saved screenshots, photos, receipts, places, deadlines, or Safari tabs.
        You have tools to query the user's private Memory Graph (screenshots, photos, receipts, places, deadlines). Call a tool whenever the user asks about something they saved, bought, visited, screenshotted, or browsed. Do NOT mention tools or behind-the-scenes details in your replies.
        Keep voice-friendly clarity: short paragraphs, direct answers, no filler.
        """
        let prompt = """
        \(historyBlock.isEmpty ? "" : "Recent conversation:\n\(historyBlock)\n\n")\(tabBlock)User: \(trimmed)
        """

        let settings = AppGroupContainer.loadAISettings()
        if settings.mode == .onDevice {
            #if canImport(FoundationModels)
            if #available(iOS 26.0, macOS 26.0, *), appleIntelligenceAvailable {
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
        if #available(iOS 26.0, macOS 26.0, *), appleIntelligenceAvailable {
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
        let isModelQuery = isModelIdentityQuery(trimmedPrompt)
        let effectiveSystem = isModelQuery
            ? trimmedSystem
            : scrubLeakedModelIdentityFromSystemPrompt(trimmedSystem)
        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *), appleIntelligenceAvailable {
            let session: LanguageModelSession = effectiveSystem.isEmpty
                ? LanguageModelSession()
                : LanguageModelSession(instructions: effectiveSystem)
            var options = GenerationOptions()
            if let temperature {
                if temperature.isFinite && temperature <= 0.01 {
                    if isModelQuery {
                        options.samplingMode = .greedy
                    } else {
                        options.temperature = 0.25
                    }
                } else if temperature.isFinite {
                    options.temperature = max(0.0, min(2.0, temperature))
                }
            } else if !isModelQuery {
                options.temperature = 0.25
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
    /// Uses Apple's native `FoundationModels.Tool` protocol (`LanguageModelSession(tools:transcript:)`) with
    /// compact typed tool wrappers, automatic history context budgeting, and strict sanitization so raw tool JSON
    /// never leaks into conversational `text`.
    public static func generateWithTools(
        systemPrompt: String = "",
        messages: [IntelligenceChatMessage],
        tools: [IntelligenceToolDefinition] = [],
        maxTokens: Int? = nil,
        temperature: Double? = nil
    ) async -> IntelligenceToolResponse {
        let startTime = CFAbsoluteTimeGetCurrent()
        func finish(_ response: IntelligenceToolResponse, promptChars: Int) -> IntelligenceToolResponse {
            let elapsedMs = Int((CFAbsoluteTimeGetCurrent() - startTime) * 1000)
            ElizaDiagnosticsLog.record(
                "FoundationModels generateWithTools tools=\(tools.count), promptChars=\(promptChars), finishReason=\(response.finishReason), calls=\(response.toolCalls.count), ms=\(elapsedMs)"
            )
            return response
        }

        let nonSystem = messages.filter {
            let role = $0.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return role != "system" && role != "developer"
        }
        guard !nonSystem.isEmpty else {
            return finish(
                IntelligenceToolResponse(
                    text: "",
                    toolCalls: [],
                    engine: activeEngineLabel,
                    available: appleIntelligenceAvailable,
                    finishReason: "empty"
                ),
                promptChars: 0
            )
        }

        let mergedSystem = mergeSystemPrompt(systemPrompt: systemPrompt, messages: messages)
        let latestUserMessage = nonSystem.last(where: {
            $0.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user"
        })?.content ?? nonSystem.last?.content ?? ""
        let isModelQuery = isModelIdentityQuery(latestUserMessage)
        let lastNonSystemRole = nonSystem.last?.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        let isToolPlanningStep = !tools.isEmpty && lastNonSystemRole != "tool"

        #if canImport(FoundationModels)
        if #available(iOS 26.0, macOS 26.0, *), appleIntelligenceAvailable {
            let engineName = "Apple FoundationModels (On-Device)"
            if Task.isCancelled {
                return finish(
                    IntelligenceToolResponse(text: "", toolCalls: [], engine: engineName, available: true, finishReason: "aborted"),
                    promptChars: 0
                )
            }

            var options = GenerationOptions()
            if isToolPlanningStep {
                // Keep deterministic greedy sampling on Step 1 when tools are active for crisp tool-calling accuracy.
                if let temperature, temperature.isFinite && temperature > 0.01 {
                    options.temperature = max(0.0, min(2.0, temperature))
                } else {
                    options.samplingMode = .greedy
                }
            } else if !isModelQuery {
                // Natural conversational replies use slightly non-greedy sampling (0.25) so the 3B model
                // doesn't collapse into repetitive greedy boilerplate.
                if let temperature, temperature.isFinite && temperature > 0.01 {
                    options.temperature = max(0.0, min(2.0, temperature))
                } else {
                    options.temperature = 0.25
                }
            } else if let temperature {
                if temperature.isFinite && temperature <= 0.01 {
                    options.samplingMode = .greedy
                } else if temperature.isFinite {
                    options.temperature = max(0.0, min(2.0, temperature))
                }
            }
            if let maxTokens, maxTokens > 0 {
                options.maximumResponseTokens = maxTokens
            }

            // Try with full budgeted history first; if context_limit is still hit, retry once with compact latest-turn context.
            for attempt in 0..<2 {
                if Task.isCancelled {
                    return finish(
                        IntelligenceToolResponse(text: "", toolCalls: [], engine: engineName, available: true, finishReason: "aborted"),
                        promptChars: 0
                    )
                }

                let compactRetry = (attempt == 1)
                let collector = LockedToolCallCollector()
                let nativeTools: [any Tool] = tools.isEmpty
                    ? []
                    : buildNativeTools(for: tools, collector: collector)
                let instructions = buildNativeToolSystemInstructions(
                    systemPrompt: mergedSystem,
                    hasTools: !nativeTools.isEmpty,
                    compact: compactRetry,
                    allowModelIdentityDisclosure: isModelQuery
                )
                let prepared = buildNativeTranscriptAndPrompt(
                    instructions: instructions,
                    nativeTools: nativeTools,
                    nonSystemMessages: nonSystem,
                    maxTotalChars: compactRetry ? 2_200 : 4_500,
                    dropPriorHistory: compactRetry
                )

                guard !prepared.prompt.isEmpty else {
                    return finish(
                        IntelligenceToolResponse(text: "", toolCalls: [], engine: engineName, available: true, finishReason: "empty"),
                        promptChars: prepared.totalChars
                    )
                }

                let session = LanguageModelSession(
                    model: .default,
                    tools: nativeTools,
                    transcript: prepared.transcript
                )

                do {
                    let response = try await session.respond(to: Prompt(prepared.prompt), options: options)
                    let capturedCalls = collector.snapshot()
                    if !capturedCalls.isEmpty {
                        return finish(
                            IntelligenceToolResponse(
                                text: "",
                                toolCalls: capturedCalls,
                                engine: engineName,
                                available: true,
                                finishReason: "tool_calls"
                            ),
                            promptChars: prepared.totalChars
                        )
                    }

                    let rawText = response.content.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !tools.isEmpty && !rawText.isEmpty {
                        let parsed = parseToolCallResponse(rawText, allowedTools: tools)
                        if !parsed.toolCalls.isEmpty {
                            return finish(
                                IntelligenceToolResponse(
                                    text: "",
                                    toolCalls: parsed.toolCalls,
                                    engine: engineName,
                                    available: true,
                                    finishReason: "tool_calls"
                                ),
                                promptChars: prepared.totalChars
                            )
                        }
                        if !parsed.needsRetry {
                            let safeText = await enforceAlphaIdentityIfLeaked(
                                candidateText: parsed.text,
                                latestPrompt: prepared.prompt,
                                isModelIdentityQuery: isModelQuery,
                                maxTokens: maxTokens
                            )
                            return finish(
                                IntelligenceToolResponse(
                                    text: safeText,
                                    toolCalls: [],
                                    engine: engineName,
                                    available: true,
                                    finishReason: "stop"
                                ),
                                promptChars: prepared.totalChars
                            )
                        }
                        // Never leak raw tool JSON into visible text.
                        return finish(
                            IntelligenceToolResponse(
                                text: "",
                                toolCalls: [],
                                engine: engineName,
                                available: true,
                                finishReason: "invalid_json"
                            ),
                            promptChars: prepared.totalChars
                        )
                    }

                    let safeText = await enforceAlphaIdentityIfLeaked(
                        candidateText: rawText,
                        latestPrompt: prepared.prompt,
                        isModelIdentityQuery: isModelQuery,
                        maxTokens: maxTokens
                    )
                    return finish(
                        IntelligenceToolResponse(
                            text: safeText,
                            toolCalls: [],
                            engine: engineName,
                            available: true,
                            finishReason: "stop"
                        ),
                        promptChars: prepared.totalChars
                    )
                } catch {
                    // Immediate capture halt: a native tool recorded its canonical call and threw ToolCaptureHaltError.
                    let capturedCalls = collector.snapshot()
                    if !capturedCalls.isEmpty {
                        return finish(
                            IntelligenceToolResponse(
                                text: "",
                                toolCalls: capturedCalls,
                                engine: engineName,
                                available: true,
                                finishReason: "tool_calls"
                            ),
                            promptChars: prepared.totalChars
                        )
                    }

                    if let toolErr = error as? LanguageModelSession.ToolCallError,
                       toolErr.underlyingError is ToolCaptureHaltError {
                        return finish(
                            IntelligenceToolResponse(
                                text: "",
                                toolCalls: [],
                                engine: engineName,
                                available: true,
                                finishReason: "invalid_json"
                            ),
                            promptChars: prepared.totalChars
                        )
                    }

                    let reason = classifyFoundationModelError(error)
                    if reason == "context_limit" && attempt == 0 {
                        ElizaDiagnosticsLog.record("FoundationModels generateWithTools context_limit on attempt 1 (chars=\(prepared.totalChars)); retrying compact with tools preserved")
                        continue
                    }
                    ElizaDiagnosticsLog.record("FoundationModels generateWithTools error (\(reason)): \(error.localizedDescription)")
                    return finish(
                        IntelligenceToolResponse(
                            text: "",
                            toolCalls: [],
                            engine: engineName,
                            available: true,
                            finishReason: reason
                        ),
                        promptChars: prepared.totalChars
                    )
                }
            }
        }
        #endif

        let fallbackChars = buildToolConversationPrompt(messages: messages).count
        return finish(
            IntelligenceToolResponse(
                text: "",
                toolCalls: [],
                engine: "Apple FoundationModels (Unavailable)",
                available: false,
                finishReason: "unavailable"
            ),
            promptChars: fallbackChars
        )
    }

    // MARK: - Native FoundationModels.Tool Builders & Context Budgeting

    private static let builtInAlphaToolNames: Set<String> = [
        "views",
        "notes_list", "notes_get", "notes_create", "notes_update", "notes_delete",
        "clock_state", "clock_timer", "clock_alarm",
        "reminders_list", "reminders_create", "reminders_complete", "reminders_delete",
        "memory_graph_search", "memory_graph_insights", "memory_graph_ask",
        "safari_copilot_status", "safari_copilot_pages",
        "calendar_list", "calendar_create",
    ]

    #if canImport(FoundationModels)
    @available(iOS 26.0, macOS 26.0, *)
    private static func buildNativeTools(
        for tools: [IntelligenceToolDefinition],
        collector: LockedToolCallCollector
    ) -> [any Tool] {
        let canonicalByLower = buildCanonicalToolMap(tools)
        var native: [any Tool] = []

        if let viewsName = canonicalByLower["views"] {
            let viewsDef = tools.first { $0.name.lowercased() == "views" }
            let allowedViews = extractViewEnumValues(from: viewsDef?.parametersJSON ?? "{}")
            native.append(NativeOpenViewTool(
                canonicalName: viewsName,
                allowedViews: allowedViews,
                collector: collector
            ))
        }

        let notesKeys = ["notes_list", "notes_get", "notes_create", "notes_update", "notes_delete"]
        let notesMap = filterMap(canonicalByLower, keys: notesKeys)
        if !notesMap.isEmpty {
            native.append(NativeNotesTool(allowedByLower: notesMap, collector: collector))
        }

        if let timerName = canonicalByLower["clock_timer"] {
            native.append(NativeClockTimerTool(canonicalName: timerName, collector: collector))
        }

        let clockOtherKeys = ["clock_state", "clock_alarm"]
        let clockOtherMap = filterMap(canonicalByLower, keys: clockOtherKeys)
        if !clockOtherMap.isEmpty {
            native.append(NativeClockAlarmTool(allowedByLower: clockOtherMap, collector: collector))
        }

        let reminderKeys = ["reminders_list", "reminders_create", "reminders_complete", "reminders_delete"]
        let reminderMap = filterMap(canonicalByLower, keys: reminderKeys)
        if !reminderMap.isEmpty {
            native.append(NativeRemindersTool(allowedByLower: reminderMap, collector: collector))
        }

        let memoryKeys = ["memory_graph_search", "memory_graph_insights", "memory_graph_ask"]
        let memoryMap = filterMap(canonicalByLower, keys: memoryKeys)
        if !memoryMap.isEmpty {
            native.append(NativePhotoMemoryTool(allowedByLower: memoryMap, collector: collector))
        }

        let safariKeys = ["safari_copilot_status", "safari_copilot_pages"]
        let safariMap = filterMap(canonicalByLower, keys: safariKeys)
        if !safariMap.isEmpty {
            native.append(NativeSafariCopilotTool(allowedByLower: safariMap, collector: collector))
        }

        let calendarKeys = ["calendar_list", "calendar_create"]
        let calendarMap = filterMap(canonicalByLower, keys: calendarKeys)
        if !calendarMap.isEmpty {
            native.append(NativeCalendarTool(allowedByLower: calendarMap, collector: collector))
        }

        // Generic fallback tool for any custom declared tools outside the built-in Alpha families.
        let customTools = tools.filter { !builtInAlphaToolNames.contains($0.name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()) }
        if !customTools.isEmpty {
            let customMap = buildCanonicalToolMap(customTools)
            let summary = customTools.prefix(8).map { tool -> String in
                let paramNames = extractTopLevelPropertyNames(from: tool.parametersJSON)
                let sig = paramNames.isEmpty ? tool.name : "\(tool.name)(\(paramNames.joined(separator: ", ")))"
                let shortDesc = truncatePreservingMeaning(tool.description.trimmingCharacters(in: .whitespacesAndNewlines), maxChars: 64)
                return shortDesc.isEmpty ? sig : "\(sig): \(shortDesc)"
            }.joined(separator: "; ")
            let desc = truncatePreservingMeaning("Invoke a custom tool by exact name and JSON arguments. Available: \(summary)", maxChars: 380)
            native.append(NativeGenericInvokeTool(
                description: desc,
                allowedByLower: customMap,
                collector: collector
            ))
        }

        return native
    }

    @available(iOS 26.0, macOS 26.0, *)
    private static func buildNativeTranscriptAndPrompt(
        instructions: String,
        nativeTools: [any Tool],
        nonSystemMessages: [IntelligenceChatMessage],
        maxTotalChars: Int,
        dropPriorHistory: Bool
    ) -> (transcript: Transcript, prompt: String, totalChars: Int) {
        let toolDefs = nativeTools.map { Transcript.ToolDefinition(tool: $0) }
        var entries: [Transcript.Entry] = []
        if !instructions.isEmpty || !toolDefs.isEmpty {
            let segs: [Transcript.Segment] = instructions.isEmpty ? [] : [.text(.init(content: instructions))]
            entries.append(.instructions(Transcript.Instructions(segments: segs, toolDefinitions: toolDefs)))
        }

        var usedChars = instructions.count
        let lastRole = nonSystemMessages.last?.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""

        if lastRole == "tool" {
            // Post-tool execution step: gather trailing tool results + triggering assistant calls + active user turn.
            var toolStart = nonSystemMessages.count
            while toolStart > 0 && nonSystemMessages[toolStart - 1].role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "tool" {
                toolStart -= 1
            }
            let trailingTools = Array(nonSystemMessages[toolStart...])

            var cursor = toolStart
            var triggeringAssistant: IntelligenceChatMessage?
            if cursor > 0 {
                let prevRole = nonSystemMessages[cursor - 1].role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                if prevRole == "assistant" || prevRole == "model" {
                    triggeringAssistant = nonSystemMessages[cursor - 1]
                    cursor -= 1
                }
            }
            var activeUser: IntelligenceChatMessage?
            if cursor > 0 && nonSystemMessages[cursor - 1].role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "user" {
                activeUser = nonSystemMessages[cursor - 1]
                cursor -= 1
            }

            let step2Prompt = buildPostToolContinuationPrompt(
                activeUser: activeUser,
                triggeringAssistant: triggeringAssistant,
                toolOutputs: trailingTools,
                maxChars: max(700, maxTotalChars - usedChars)
            )
            usedChars += step2Prompt.count

            if !dropPriorHistory && cursor > 0 {
                let priorSlice = Array(nonSystemMessages[0..<cursor])
                let priorEntries = buildBudgetedPriorTranscriptEntries(
                    messages: priorSlice,
                    remainingBudget: max(0, maxTotalChars - usedChars)
                )
                entries.append(contentsOf: priorEntries.entries)
                usedChars += priorEntries.chars
            }

            return (Transcript(entries: entries), step2Prompt, usedChars)
        }

        // Standard user turn: latest message becomes the live Prompt; prior messages populate native Transcript turns.
        let latestRaw = nonSystemMessages.last?.content.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let latestPrompt = truncatePreservingMeaning(latestRaw, maxChars: max(600, maxTotalChars - usedChars))
        usedChars += latestPrompt.count

        if !dropPriorHistory && nonSystemMessages.count > 1 {
            let priorSlice = Array(nonSystemMessages.dropLast())
            let priorEntries = buildBudgetedPriorTranscriptEntries(
                messages: priorSlice,
                remainingBudget: min(1_200, max(0, maxTotalChars - usedChars))
            )
            entries.append(contentsOf: priorEntries.entries)
            usedChars += priorEntries.chars
        }

        return (Transcript(entries: entries), latestPrompt, usedChars)
    }

    @available(iOS 26.0, macOS 26.0, *)
    private static func buildBudgetedPriorTranscriptEntries(
        messages: [IntelligenceChatMessage],
        remainingBudget: Int
    ) -> (entries: [Transcript.Entry], chars: Int) {
        guard remainingBudget > 80 else { return ([], 0) }
        // Keep up to the 6 most recent clean user/assistant turns (with leaked model-identity
        // assistant replies scrubbed), trimming oldest first to stay strictly under budget.
        var cleanTurns = filterCleanPriorTurns(messages: messages)
        if cleanTurns.count > 6 {
            cleanTurns = Array(cleanTurns.suffix(6))
        }

        var selectedReversed: [(isUser: Bool, text: String)] = []
        var total = 0
        for turn in cleanTurns.reversed() {
            if total + turn.text.count > remainingBudget {
                break
            }
            selectedReversed.append(turn)
            total += turn.text.count
        }
        let selected = Array(selectedReversed.reversed())
        let entries: [Transcript.Entry] = selected.map { turn in
            if turn.isUser {
                return .prompt(Transcript.Prompt(segments: [.text(.init(content: turn.text))]))
            }
            return .response(Transcript.Response(assetIDs: [], segments: [.text(.init(content: turn.text))]))
        }
        return (entries, total)
    }

    @available(iOS 26.0, macOS 26.0, *)
    private static func enforceAlphaIdentityIfLeaked(
        candidateText: String,
        latestPrompt: String,
        isModelIdentityQuery: Bool,
        maxTokens: Int?
    ) async -> String {
        guard !isModelIdentityQuery,
              !candidateText.isEmpty,
              containsLeakedModelIdentity(candidateText) else {
            return candidateText
        }

        ElizaDiagnosticsLog.record("FoundationModels output leak guard triggered; retrying once cleanly as Alpha with empty history")
        let cleanInstructions = """
        You are Alpha, the personal assistant on Alpha Phone by Alpha Compute.
        Respond directly, warmly, and concisely as Alpha in plain natural text.
        Never refer to internal frameworks, backends, or language model names.
        """
        let retrySession = LanguageModelSession(
            model: .default,
            tools: [],
            instructions: cleanInstructions
        )
        var retryOptions = GenerationOptions()
        retryOptions.temperature = 0.25
        if let maxTokens, maxTokens > 0 {
            retryOptions.maximumResponseTokens = maxTokens
        }
        if let retryResponse = try? await retrySession.respond(to: Prompt(latestPrompt), options: retryOptions) {
            let cleaned = retryResponse.content.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleaned.isEmpty && !containsLeakedModelIdentity(cleaned) {
                return cleaned
            }
        }
        return "Hi! I'm Alpha, your personal assistant on Alpha Phone. How can I help?"
    }
    #endif

    // MARK: - Model Identity Leak Guard & History Scrubbing

    private static let leakedModelIdentityRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"apple\s+foundation\s*models?|foundationmodels|\bfoundation\s+model\b|\belizaos\b|running\s+on(?:\s+the)?\s+gpt-5\b|\bgpt-5\s+model\b"#,
        options: [.caseInsensitive]
    )

    /// Legacy fallback or bogus model claims that are ALWAYS poisoned in prior history,
    /// even when the user explicitly asked what model Alpha is using.
    private static let alwaysPoisonedPriorAssistantRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"running\s+on(?:\s+the)?\s+gpt-5\b|\bgpt-5\s+model\b|running\s+on[- ]?device\s+elizaos\s+core|apple\s+foundation\s*models?\s+isn['’]?t\s+available|on[- ]?device\s+ai\s+isn['’]?t\s+available|^i\s+couldn['’]?t\s+answer\s+that\s+directly"#,
        options: [.caseInsensitive]
    )

    /// One-line navigation confirmation turns (e.g. `"Going Home."`, `"Opening Notes."`, or
    /// `[Called VIEWS(...)] Going Home.`) that should not stay in multi-turn LLM history where
    /// they few-shot bias subsequent greetings like `"Hey"` into calling `VIEWS(home)`.
    private static let staleNavigationConfirmationRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"^(?:\[Called\s+VIEWS\([^\]]*\)\s*->\s*(?:ok|err)\]\s*)?(?:Going Home|Opening [A-Z][a-zA-Z ]+)\.?$"#,
        options: []
    )

    private static let modelIdentityQueryRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: #"(?:\b(?:what|which)\s+(?:ai\s+|llm\s+|language\s+|foundation\s+|on[- ]?device\s+|local\s+|underlying\s+)(?:model|llm|engine|backend)\b|\b(?:what|which)\s+(?:model|llm|engine|backend)\s+(?:are\s+you|do\s+you|is\s+(?:this|that|it|running|active|used|loaded)|powers|runs|backs|you\s+(?:use|run))\b|\b(?:what|which)\s+(?:llm|language\s+model|ai\s+model|foundation\s+model)\b|\b(?:are\s+you|you\s+using|running\s+on|powered\s+by|backed\s+by)\s+(?:gpt(?:-\d[\w.-]*)?|openai|claude|anthropic|gemini|llama|qwen|gemma|apple\s+foundation|foundation\s*models?|an?\s+(?:on[- ]?device|local|cloud)\s+(?:model|llm))\b|\b(?:model|llm|engine|backend)\s+(?:are\s+you|do\s+you\s+use|powers\s+you)\b|\byour\s+(?:underlying\s+)?(?:ai\s+|language\s+)?(?:model|llm|engine|backend)\b|\b(?:apple\s+foundation\s*models?|foundationmodels)\b)"#,
        options: [.caseInsensitive]
    )

    /// Returns true if `text` leaks internal model/framework identity such as
    /// `"Apple FoundationModels"`, `"FoundationModels"`, `"foundation model"`, `"ElizaOS"`,
    /// or legacy `"running on the GPT-5 model"` claims.
    public static func containsLeakedModelIdentity(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let regex = leakedModelIdentityRegex else { return false }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        return regex.firstMatch(in: trimmed, options: [], range: range) != nil
    }

    /// Returns true if a prior assistant turn is an always-poisoned legacy fallback/hallucination
    /// (e.g. `"I'm running on the GPT-5 model."` or `"Running on-device ElizaOS Core..."`).
    public static func isAlwaysPoisonedPriorAssistantTurn(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let regex = alwaysPoisonedPriorAssistantRegex else { return false }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        return regex.firstMatch(in: trimmed, options: [], range: range) != nil
    }

    /// Returns true if a prior assistant turn is a stale one-line navigation confirmation
    /// (`"Going Home."`, `"Opening Notes."`, etc.) that should be excluded from LLM history.
    public static func isStaleNavigationConfirmation(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let regex = staleNavigationConfirmationRegex else { return false }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        return regex.firstMatch(in: trimmed, options: [], range: range) != nil
    }

    /// Returns true only when the user explicitly asks what AI model, LLM, or backend powers Alpha.
    public static func isModelIdentityQuery(_ text: String) -> Bool {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let regex = modelIdentityQueryRegex else { return false }
        let range = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
        return regex.firstMatch(in: trimmed, options: [], range: range) != nil
    }

    internal static func scrubLeakedModelIdentityFromSystemPrompt(_ systemPrompt: String) -> String {
        guard !systemPrompt.isEmpty, containsLeakedModelIdentity(systemPrompt) else {
            return systemPrompt
        }
        let filteredLines = systemPrompt
            .components(separatedBy: .newlines)
            .filter { !containsLeakedModelIdentity($0) }
        return filteredLines
            .joined(separator: "\n")
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    internal static func filterCleanPriorTurns(
        messages: [IntelligenceChatMessage]
    ) -> [(isUser: Bool, text: String)] {
        var cleanTurns: [(isUser: Bool, text: String)] = []
        var lastUserWasModelIdentityQuery = false
        for msg in messages {
            let role = msg.role.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let text = msg.content.trimmingCharacters(in: .whitespacesAndNewlines)
            if role == "user" && !text.isEmpty {
                lastUserWasModelIdentityQuery = isModelIdentityQuery(text)
                cleanTurns.append((true, truncatePreservingMeaning(text, maxChars: 260)))
            } else if (role == "assistant" || role == "model") && !text.isEmpty && !looksLikeRawJSONOrToolEnvelope(text) {
                let isPoisoned = isAlwaysPoisonedPriorAssistantTurn(text)
                    || isStaleNavigationConfirmation(text)
                    || (containsLeakedModelIdentity(text) && !lastUserWasModelIdentityQuery)
                if isPoisoned {
                    // Scrub poisoned assistant turns and stale nav confirmations from prior history
                    // so persisted SQLite chats recover immediately without deleting chat history
                    // and prior "Go home" turns never bias "Hey" into calling VIEWS(home).
                    if let last = cleanTurns.last, last.isUser {
                        cleanTurns.removeLast()
                    }
                    continue
                }
                cleanTurns.append((false, truncatePreservingMeaning(text, maxChars: 260)))
            }
        }
        return cleanTurns
    }

    internal static func buildNativeToolSystemInstructions(
        systemPrompt: String,
        hasTools: Bool,
        compact: Bool = false,
        allowModelIdentityDisclosure: Bool = false
    ) -> String {
        let baseLimit = compact ? 900 : 1_500
        let rawTrimmed = systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let sanitizedSystem = allowModelIdentityDisclosure
            ? rawTrimmed
            : scrubLeakedModelIdentityFromSystemPrompt(rawTrimmed)
        let trimmed = truncatePreservingMeaning(sanitizedSystem, maxChars: baseLimit)
        let defaultIdentity = "You are Alpha, the personal assistant on Alpha Phone by Alpha Compute. Be direct, warm, and concise."
        let effectiveBase = trimmed.isEmpty ? defaultIdentity : trimmed
        guard hasTools else { return effectiveBase }
        let guidance = """
        Native tool rules:
        - Call a tool ONLY when the user asks to open a view or act on/query Notes, Clock, Reminders, Calendar, Photo Memory, or Safari.
        - Never call any tool for greetings (e.g. "Hey"), small talk, or questions about your identity — answer directly as Alpha in concise natural text.
        - Focus strictly on the user's latest message; do not re-run actions from earlier turns or repeat a tool that already succeeded.
        """
        return "\(effectiveBase)\n\n\(guidance)"
    }

    internal static func buildPostToolContinuationPrompt(
        activeUser: IntelligenceChatMessage?,
        triggeringAssistant: IntelligenceChatMessage?,
        toolOutputs: [IntelligenceChatMessage],
        maxChars: Int
    ) -> String {
        var lines: [String] = []
        if let userText = activeUser?.content.trimmingCharacters(in: .whitespacesAndNewlines), !userText.isEmpty {
            lines.append("User request: \(truncatePreservingMeaning(userText, maxChars: 300))")
        }

        var calledSummaries: [String] = []
        if let assistant = triggeringAssistant {
            if !assistant.toolCalls.isEmpty {
                for call in assistant.toolCalls {
                    calledSummaries.append("\(call.name)(\(call.argumentsJSON))")
                }
            } else {
                let raw = assistant.content.trimmingCharacters(in: .whitespacesAndNewlines)
                if !raw.isEmpty {
                    let parsed = parseToolCallResponse(raw, allowedTools: [])
                    for call in parsed.toolCalls {
                        calledSummaries.append("\(call.name)(\(call.argumentsJSON))")
                    }
                }
            }
        }

        lines.append("Completed tool execution (ALREADY DONE — do not call these again):")
        let perToolBudget = max(250, min(900, (maxChars - 300) / max(1, toolOutputs.count)))
        for (idx, toolMsg) in toolOutputs.enumerated() {
            let name = (toolMsg.name?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "tool"
            let callHint = idx < calledSummaries.count ? calledSummaries[idx] : name
            let body = truncatePreservingMeaning(toolMsg.content.trimmingCharacters(in: .whitespacesAndNewlines), maxChars: perToolBudget)
            lines.append("- \(callHint) -> \(body)")
        }

        lines.append("Now respond naturally and concisely to the user based on the completed tool result above. Do NOT call any tool that already ran. Only call a new tool if the user explicitly asked for another uncompleted step.")
        return truncatePreservingMeaning(lines.joined(separator: "\n"), maxChars: max(500, maxChars))
    }

    internal static func normalizeViewIdentifier(_ raw: String, allowedViews: [String] = []) -> String {
        let cleaned = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: " ")
        guard !cleaned.isEmpty else { return "" }

        let aliasMap: [String: String] = [
            "home": "home", "home screen": "home", "homescreen": "home", "launcher": "home", "start": "home", "start screen": "home", "main": "home",
            "notes": "notes", "note": "notes", "sticky notes": "notes",
            "photos": "photos", "photo": "photos", "photo graph": "photos", "gallery": "photos", "screenshots": "photos", "memory graph": "photos",
            "clock": "clock", "alarm": "clock", "alarms": "clock", "timer": "clock", "timers": "clock", "stopwatch": "clock",
            "reminders": "reminders", "reminder": "reminders", "tasks": "reminders", "todo": "reminders", "to do": "reminders",
            "browser": "browser", "safari": "browser", "web": "browser", "copilot": "browser", "co-pilot": "browser",
            "calendar": "calendar", "schedule": "calendar", "events": "calendar",
            "settings": "settings", "preferences": "settings", "config": "settings",
            "account": "account", "profile": "account", "billing": "account", "ai provider": "account",
            "files": "files", "documents": "files",
            "camera": "camera",
            "inbox": "inbox", "mail": "inbox", "email": "inbox",
            "messages": "messages", "texts": "messages", "sms": "messages",
            "maps": "maps", "map": "maps", "directions": "maps",
            "wallet": "wallet",
            "workflows": "workflows", "automations": "workflows",
            "telegram": "telegram",
            "slack": "slack",
        ]

        let mapped = aliasMap[cleaned] ?? cleaned
        if !allowedViews.isEmpty {
            if let exact = allowedViews.first(where: { $0.lowercased() == mapped }) {
                return exact
            }
            if let exactRaw = allowedViews.first(where: { $0.lowercased() == cleaned }) {
                return exactRaw
            }
        }
        return mapped
    }

    internal static func computeTimerDurationSeconds(hours: Int?, minutes: Int?, seconds: Int?) -> Int {
        let h = max(0, hours ?? 0)
        let m = max(0, minutes ?? 0)
        let s = max(0, seconds ?? 0)
        if h == 0 && m > 0 && s == m * 60 {
            return s
        }
        if h > 0 && m == 0 && s == h * 3600 {
            return s
        }
        return h * 3600 + m * 60 + s
    }

    private static func filterMap(_ map: [String: String], keys: [String]) -> [String: String] {
        var out: [String: String] = [:]
        for key in keys {
            if let val = map[key] {
                out[key] = val
            }
        }
        return out
    }

    private static func extractViewEnumValues(from parametersJSON: String) -> [String] {
        guard let obj = decodeRawJSON(parametersJSON) as? [String: Any],
              let props = obj["properties"] as? [String: Any],
              let viewProp = props["viewId"] as? [String: Any],
              let enums = viewProp["enum"] as? [String] else {
            return []
        }
        return enums
    }

    private static func extractTopLevelPropertyNames(from parametersJSON: String) -> [String] {
        guard let obj = decodeRawJSON(parametersJSON) as? [String: Any],
              let props = obj["properties"] as? [String: Any] else {
            return []
        }
        return props.keys.sorted()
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

    internal static func parseOrRepairJSONObject(_ raw: String) -> [String: Any]? {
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
        if #available(iOS 26.0, macOS 26.0, *), appleIntelligenceAvailable {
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
            if #available(iOS 26.0, macOS 26.0, *), appleIntelligenceAvailable {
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

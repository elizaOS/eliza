import CoreSpotlight
import Foundation
import UniformTypeIdentifiers

#if canImport(AppIntents)
import AppIntents
#endif

public enum SpotlightMemoryIndexer {
    private static let domainIdentifier = "ai.elizaos.memory"

    private static var hasAppBundleProxy: Bool {
        let ext = Bundle.main.bundleURL.pathExtension.lowercased()
        return ext == "app" || ext == "appex"
    }

    public static func indexBatch(_ records: [MemoryRecord]) {
        guard hasAppBundleProxy, CSSearchableIndex.isIndexingAvailable(), !records.isEmpty else {
            return
        }
        let items: [CSSearchableItem] = records.prefix(100).map { record in
            let attrs = CSSearchableItemAttributeSet(contentType: .content)
            attrs.title = record.title
            attrs.contentDescription = record.summary
            attrs.textContent = String(record.rawText.prefix(1200))
            var keywords = record.tags
            if let place = record.placeName { keywords.append(place) }
            if let merchant = record.merchant { keywords.append(merchant) }
            if let amount = record.amountText { keywords.append(amount) }
            if let domain = record.domain { keywords.append(domain) }
            keywords.append(record.kind.label)
            keywords.append(record.source.label)
            attrs.keywords = keywords
            attrs.contentCreationDate = record.capturedAt
            if let lat = record.latitude, let lon = record.longitude {
                attrs.latitude = NSNumber(value: lat)
                attrs.longitude = NSNumber(value: lon)
            }
            if let place = record.placeName {
                attrs.namedLocation = place
            }
            if let urlStr = record.url, let url = URL(string: urlStr) {
                attrs.url = url
            }
            return CSSearchableItem(
                uniqueIdentifier: "eliza-memory:\(record.id)",
                domainIdentifier: domainIdentifier,
                attributeSet: attrs
            )
        }
        CSSearchableIndex.default().indexSearchableItems(items) { _ in }
    }

    public static func remove(id: String) {
        guard hasAppBundleProxy, CSSearchableIndex.isIndexingAvailable() else { return }
        CSSearchableIndex.default().deleteSearchableItems(withIdentifiers: ["eliza-memory:\(id)"]) { _ in }
    }
}

#if canImport(AppIntents)
@available(iOS 17.0, *)
public struct AskElizaMemoryIntent: AppIntent {
    public static var title: LocalizedStringResource = "Ask Eliza Memory Graph"
    public static var description = IntentDescription("Ask your private on-device Photo Graph and Safari Memory a question using Apple Intelligence.")
    public static var openAppWhenRun: Bool = false

    @Parameter(title: "Question")
    public var question: String

    public init() {
        self.question = ""
    }

    public init(question: String) {
        self.question = question
    }

    public func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let trimmed = question.trimmingCharacters(in: .whitespacesAndNewlines)
        let query = trimmed.isEmpty ? "Summarize my recent saved places, receipts, and deadlines." : trimmed
        let matches = (try? await MemoryGraphDatabase.shared.search(query: query, limit: 8)) ?? []
        let reply = await OnDeviceIntelligence.askMemory(question: query, records: matches)
        return .result(value: reply.answer, dialog: IntentDialog(stringLiteral: reply.answer))
    }
}

@available(iOS 17.0, *)
public struct CheckExpiringDeadlinesIntent: AppIntent {
    public static var title: LocalizedStringResource = "Check Expiring Returns & Deadlines"
    public static var description = IntentDescription("List upcoming return windows, flights, and ticket deadlines from your private Memory Graph.")
    public static var openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult & ReturnsValue<String> & ProvidesDialog {
        let deadlines = (try? await MemoryGraphDatabase.shared.upcomingDeadlines(withinDays: 30)) ?? []
        if deadlines.isEmpty {
            let msg = "No return windows or deadlines coming up in the next 30 days."
            return .result(value: msg, dialog: IntentDialog(stringLiteral: msg))
        }
        let lines = deadlines.prefix(5).map { rec in
            let daysText: String
            if let days = rec.daysUntilDeadline {
                daysText = days <= 0 ? "today" : "in \(days) days"
            } else {
                daysText = "soon"
            }
            let amt = rec.amountText.map { " (\($0))" } ?? ""
            return "\(rec.title)\(amt) — due \(daysText)"
        }
        let summary = "You have \(deadlines.count) upcoming deadline\(deadlines.count == 1 ? "" : "s"): " + lines.joined(separator: "; ")
        return .result(value: summary, dialog: IntentDialog(stringLiteral: summary))
    }
}

@available(iOS 17.0, *)
public struct ElizaMemoryShortcuts: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AskElizaMemoryIntent(),
            phrases: [
                "Ask \(.applicationName) about my screenshots",
                "Search my memory in \(.applicationName)"
            ],
            shortTitle: "Ask Memory Graph",
            systemImageName: "sparkles"
        )
        AppShortcut(
            intent: CheckExpiringDeadlinesIntent(),
            phrases: [
                "Check expiring returns in \(.applicationName)",
                "Check deadlines in \(.applicationName)"
            ],
            shortTitle: "Expiring Deadlines",
            systemImageName: "clock.badge.exclamationmark"
        )
    }
}
#endif

#if os(iOS)
import Foundation
import SafariServices
import ElizaMemoryGraphCore

public enum SafariBridgeStore {
    private static let activeTabFile = "safari_active_tab.json"
    private static let actionQueueFile = "safari_action_queue.json"

    public static func loadPolicy() -> SafariAllowlistPolicy {
        let url = AppGroupContainer.safariBridgeDirectoryURL.appendingPathComponent(SafariExtensionAccess.policyFile)
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(SafariAllowlistPolicy.self, from: data) else {
            return SafariAllowlistPolicy()
        }
        return decoded
    }

    public static func savePolicy(_ policy: SafariAllowlistPolicy) {
        let url = AppGroupContainer.safariBridgeDirectoryURL.appendingPathComponent(SafariExtensionAccess.policyFile)
        if let data = try? JSONEncoder().encode(policy) {
            try? data.write(to: url, options: .atomic)
        }
    }

    public static func loadActiveTab() -> SafariPageSnapshot? {
        let url = AppGroupContainer.safariBridgeDirectoryURL.appendingPathComponent(activeTabFile)
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(SafariPageSnapshot.self, from: data) else {
            return nil
        }
        return decoded
    }

    public static func saveActiveTab(_ snapshot: SafariPageSnapshot) {
        let url = AppGroupContainer.safariBridgeDirectoryURL.appendingPathComponent(activeTabFile)
        if let data = try? JSONEncoder().encode(snapshot) {
            try? data.write(to: url, options: .atomic)
        }
    }

    public static func loadPendingActions() -> [SafariActionRequest] {
        let url = AppGroupContainer.safariBridgeDirectoryURL.appendingPathComponent(actionQueueFile)
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode([SafariActionRequest].self, from: data) else {
            return []
        }
        return decoded
    }

    public static func savePendingActions(_ actions: [SafariActionRequest]) {
        let url = AppGroupContainer.safariBridgeDirectoryURL.appendingPathComponent(actionQueueFile)
        if let data = try? JSONEncoder().encode(actions) {
            try? data.write(to: url, options: .atomic)
        }
    }

    public static func enqueueAction(_ action: SafariActionRequest) {
        var existing = loadPendingActions()
        existing.removeAll { $0.id == action.id }
        existing.append(action)
        savePendingActions(existing)
    }

    public static func approveAction(id: String) {
        let policy = loadPolicy()
        let updated = loadPendingActions().map { item -> SafariActionRequest in
            guard item.id == id, policy.isAllowed(item.targetDomain) else { return item }
            return SafariActionRequest(
                id: item.id,
                kind: item.kind,
                targetDomain: item.targetDomain,
                selector: item.selector,
                value: item.value,
                url: item.url,
                reason: item.reason,
                approvedByOwner: true,
                createdAt: item.createdAt
            )
        }
        savePendingActions(updated)
    }

    public static func completeAction(id: String) {
        var existing = loadPendingActions()
        existing.removeAll { $0.id == id }
        savePendingActions(existing)
    }
}

public enum SafariNativeMessageRouter {
    public static func handle(payload: [String: Any]) async -> [String: Any] {
        await handle(payload: payload, policy: SafariBridgeStore.loadPolicy())
    }

    static func handleExtension(payload: [String: Any]) async -> [String: Any] {
        let bridgeDirectory = AppGroupContainer.entitledRootURL.map { AppGroupContainer.safariBridgeDirectoryURL(in: $0) }
        guard let policy = SafariExtensionAccess.loadPolicy(in: bridgeDirectory) else {
            return ["ok": false, "error": "Shared Safari policy is unavailable", "overlayPillEnabled": false]
        }
        return await handle(payload: payload, policy: policy)
    }

    private static func handle(payload: [String: Any], policy: SafariAllowlistPolicy) async -> [String: Any] {
        let type = (payload["type"] as? String) ?? ""

        switch type {
        case "get_status":
            if let pageCapture = payload["pageCapture"] {
                guard let request = pageCapture as? [String: String],
                      let pageDomain = request["domain"],
                      let rawPurpose = request["purpose"],
                      let purpose = SafariCapturePurpose(rawValue: rawPurpose) else {
                    return ["ok": false, "error": "Invalid capture permission request"]
                }
                return [
                    "ok": true,
                    "overlayPillEnabled": policy.overlayPillEnabled,
                    "pageCapture": [
                        "domain": pageDomain,
                        "purpose": purpose.rawValue,
                        "allowed": policy.captureRefusal(pageDomain, purpose: purpose) == nil
                    ]
                ]
            }
            let stats: MemoryGraphStats
            do {
                stats = try await MemoryGraphDatabase.shared.stats()
            } catch {
                return [
                    "ok": false,
                    "error": error.localizedDescription,
                    "passiveCaptureEnabled": policy.passiveCaptureEnabled,
                    "overlayPillEnabled": policy.overlayPillEnabled
                ]
            }
            return [
                "ok": true,
                "engine": OnDeviceIntelligence.activeEngineLabel,
                "passiveCaptureEnabled": policy.passiveCaptureEnabled,
                "overlayPillEnabled": policy.overlayPillEnabled,
                "allowedDomains": policy.allowedDomains,
                "blockedDomains": policy.blockedDomains,
                "stats": [
                    "total": stats.totalCount,
                    "safari": stats.safariCount,
                    "screenshots": stats.screenshotCount,
                    "places": stats.placesCount,
                    "deadlines": stats.deadlinesCount
                ]
            ]

        case "capture_page":
            return await capturePage(payload: payload, policy: policy)

        case "ask_page", "bs_check_page":
            return await analyzePage(payload: payload, policy: policy, isBSCheck: type == "bs_check_page")

        case "search_memory":
            let query = (payload["query"] as? String) ?? ""
            let results: [MemoryRecord]
            do {
                results = try await MemoryGraphDatabase.shared.search(query: query, limit: 8)
            } catch {
                return ["ok": false, "error": error.localizedDescription]
            }
            return [
                "ok": true,
                "results": results.map { rec in
                    [
                        "id": rec.id,
                        "source": rec.source.label,
                        "kind": rec.kind.label,
                        "title": rec.title,
                        "summary": rec.summary,
                        "url": rec.url ?? "",
                        "domain": rec.domain ?? "",
                        "amount": rec.amountText ?? ""
                    ]
                }
            ]

        case "get_pending_actions":
            let host = (payload["domain"] as? String) ?? ""
            let approved = SafariBridgeStore.loadPendingActions().filter { action in
                action.approvedByOwner
                    && policy.isAllowed(host)
                    && policy.isAllowed(action.targetDomain)
                    && policy.host(host, isWithin: action.targetDomain)
            }
            return [
                "ok": true,
                "actions": approved.map { action in
                    [
                        "id": action.id,
                        "kind": action.kind.rawValue,
                        "selector": action.selector ?? "",
                        "value": action.value ?? "",
                        "url": action.url ?? "",
                        "reason": action.reason
                    ]
                }
            ]

        case "complete_action":
            if let id = payload["id"] as? String {
                SafariBridgeStore.completeAction(id: id)
            }
            return ["ok": true]

        default:
            return ["ok": false, "error": "Unsupported message type: \(type)"]
        }
    }

    public static func capturePage(payload: [String: Any]) async -> [String: Any] {
        await capturePage(payload: payload, policy: SafariBridgeStore.loadPolicy())
    }

    private static func capturePage(payload: [String: Any], policy: SafariAllowlistPolicy) async -> [String: Any] {
        guard let urlString = payload["url"] as? String, !urlString.isEmpty else {
            return ["ok": false, "error": "Missing url"]
        }
        let host = URL(string: urlString)?.host ?? ""
        let purpose: SafariCapturePurpose = (payload["passive"] as? Bool) == true ? .passive : .manual
        if let refusal = policy.captureRefusal(host, purpose: purpose) {
            return ["ok": false, "skipped": true, "reason": refusal]
        }

        let title = (payload["title"] as? String) ?? host
        let text = (payload["text"] as? String) ?? ""
        let selection = payload["selection"] as? String
        let snapshot = SafariPageSnapshot(
            url: urlString,
            domain: host,
            title: title,
            text: String(text.prefix(12_000)),
            selection: selection
        )
        SafariBridgeStore.saveActiveTab(snapshot)

        let extracted = await OnDeviceIntelligence.extract(
            text: text,
            titleHint: title,
            urlHint: urlString,
            capturedAt: Date()
        )
        let existing: MemoryRecord?
        do {
            existing = try await MemoryGraphDatabase.shared.findByURL(urlString)
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }
        let record = MemoryRecord(
            id: existing?.id ?? "safari:\(urlString.hashValue)",
            source: .safariPage,
            kind: extracted.kind,
            title: extracted.title,
            summary: extracted.summary,
            rawText: String(text.prefix(12_000)),
            url: urlString,
            domain: host,
            placeName: extracted.placeName,
            merchant: extracted.merchant,
            amountText: extracted.amountText,
            deadlineAt: extracted.deadlineAt,
            tags: extracted.tags,
            entities: extracted.entities,
            capturedAt: Date(),
            createdAt: existing?.createdAt ?? Date(),
            pinned: existing?.pinned ?? false
        )
        do {
            try await MemoryGraphDatabase.shared.upsert(record)
        } catch {
            return ["ok": false, "error": error.localizedDescription]
        }
        return [
            "ok": true,
            "recordId": record.id,
            "kind": record.kind.label,
            "summary": record.summary
        ]
    }

    private static func analyzePage(payload: [String: Any], policy: SafariAllowlistPolicy, isBSCheck: Bool) async -> [String: Any] {
        let url = (payload["url"] as? String) ?? ""
        let host = URL(string: url)?.host ?? ""
        if let refusal = policy.captureRefusal(host, purpose: .manual) {
            return ["ok": false, "error": refusal]
        }
        let title = (payload["title"] as? String) ?? "Safari Page"
        let text = (payload["text"] as? String) ?? ""
        let question = isBSCheck ? nil : (payload["question"] as? String)
        let searchTerms = "\(title) \(host)"
        let related = (try? await MemoryGraphDatabase.shared.search(query: searchTerms, limit: 5)) ?? []
        let answer = await OnDeviceIntelligence.analyzeWebPage(
            title: title,
            url: url,
            text: text,
            question: question,
            relatedMemories: related
        )
        return [
            "ok": true,
            "answer": answer.answer,
            "engine": answer.engineUsed,
            "relatedCount": related.count
        ]
    }

    public static func seedSampleSafariMemories(database: MemoryGraphDatabase = .shared) async {
        let samples: [(url: String, title: String, text: String)] = [
            (
                "https://www.airbnb.com/rooms/kyoto-machia-4421",
                "Kyoto Machiya Townhouse — Higashiyama",
                "Private traditional machiya townhouse in Higashiyama, Kyoto. $245/night + $95 cleaning fee + $48 service fee. Non-refundable after 48 hours. 4.92 stars (118 reviews)."
            ),
            (
                "https://www.amazon.com/dp/B0SONYWH1000",
                "Sony WH-1000XM6 Noise Canceling Headphones",
                "Sony WH-1000XM6 Wireless Noise Canceling Over-Ear Headphones. Price: $348.00. Free shipping. Return window: 30 days. Sponsored comparison alternatives listed below."
            ),
            (
                "https://www.zillow.com/homedetails/mission-loft-94110",
                "742 Valencia St Loft — Mission District",
                "1 bed 1 bath sunny loft at 742 Valencia St, San Francisco, CA. $3,450/mo. HOA and utility fee not included. Near Tartine Bakery and Dolores Park."
            )
        ]
        for sample in samples {
            _ = await capturePage(payload: [
                "url": sample.url,
                "title": sample.title,
                "text": sample.text
            ])
        }
    }
}

open class ElizaSafariWebExtensionHandlerBase: NSObject, NSExtensionRequestHandling {
    public override init() {
        super.init()
    }

    public func beginRequest(with context: NSExtensionContext) {
        let item = context.inputItems.first as? NSExtensionItem
        let rawMessage: Any?
        if #available(iOS 15.0, *) {
            rawMessage = item?.userInfo?[SFExtensionMessageKey]
        } else {
            rawMessage = item?.userInfo?["message"]
        }
        let payload = (rawMessage as? [String: Any]) ?? [:]

        Task {
            let reply = await SafariNativeMessageRouter.handleExtension(payload: payload)
            let response = NSExtensionItem()
            if #available(iOS 15.0, *) {
                response.userInfo = [SFExtensionMessageKey: reply]
            } else {
                response.userInfo = ["message": reply]
            }
            context.completeRequest(returningItems: [response], completionHandler: nil)
        }
    }
}
#endif

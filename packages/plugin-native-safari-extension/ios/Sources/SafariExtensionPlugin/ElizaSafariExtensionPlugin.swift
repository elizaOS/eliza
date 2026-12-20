import Foundation
import Capacitor
import ElizaMemoryGraphCore
import ElizaSafariExtensionCore

@objc(ElizaSafariExtensionPlugin)
public class ElizaSafariExtensionPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ElizaSafariExtensionPlugin"
    public let jsName = "ElizaSafariExtension"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getCapturedPages", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "updatePolicy", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "enqueueAction", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "analyzeActiveTab", returnType: CAPPluginReturnPromise),
    ]

    @objc func getStatus(_ call: CAPPluginCall) {
        Task {
            let policy = SafariBridgeStore.loadPolicy()
            let activeTab = SafariBridgeStore.loadActiveTab()
            let stats: MemoryGraphStats
            do {
                stats = try await MemoryGraphDatabase.shared.stats()
            } catch {
                call.reject(error.localizedDescription)
                return
            }
            call.resolve([
                "ok": true,
                "engine": OnDeviceIntelligence.activeEngineLabel,
                "passiveCaptureEnabled": policy.passiveCaptureEnabled,
                "overlayPillEnabled": policy.overlayPillEnabled,
                "allowedDomains": policy.allowedDomains,
                "blockedDomains": policy.blockedDomains,
                "activeTabUrl": activeTab?.url ?? NSNull(),
                "activeTabTitle": activeTab?.title ?? NSNull(),
                "capturedCount": stats.safariCount,
            ])
        }
    }

    @objc func getCapturedPages(_ call: CAPPluginCall) {
        let query = call.getString("query") ?? ""
        let limit = call.getInt("limit") ?? 50
        Task {
            let records: [MemoryRecord]
            do {
                records = try await MemoryGraphDatabase.shared.search(
                    query: query,
                    sources: [.safariPage],
                    limit: limit
                )
            } catch {
                call.reject(error.localizedDescription)
                return
            }
            let iso = ISO8601DateFormatter()
            let pages: [[String: Any]] = records.map { rec in
                [
                    "id": rec.id,
                    "url": rec.url ?? "",
                    "domain": rec.domain ?? "",
                    "title": rec.title,
                    "summary": rec.summary,
                    "kind": rec.kind.rawValue,
                    "amountText": rec.amountText ?? NSNull(),
                    "capturedAt": iso.string(from: rec.capturedAt),
                ]
            }
            call.resolve(["pages": pages])
        }
    }

    @objc func updatePolicy(_ call: CAPPluginCall) {
        var policy = SafariBridgeStore.loadPolicy()
        if let passive = call.getBool("passiveCaptureEnabled") {
            policy.passiveCaptureEnabled = passive
        }
        if let pill = call.getBool("overlayPillEnabled") {
            policy.overlayPillEnabled = pill
        }
        if let allowed = call.getArray("allowedDomains") as? [String] {
            policy.allowedDomains = allowed
        }
        if let blocked = call.getArray("blockedDomains") as? [String] {
            policy.blockedDomains = blocked
        }
        SafariBridgeStore.savePolicy(policy)
        call.resolve(["ok": true])
    }

    @objc func enqueueAction(_ call: CAPPluginCall) {
        guard let kindRaw = call.getString("kind"),
              let kind = SafariBrowserActionKind(rawValue: kindRaw),
              let domain = call.getString("targetDomain"),
              let reason = call.getString("reason") else {
            call.reject("Missing required Safari action fields")
            return
        }
        let policy = SafariBridgeStore.loadPolicy()
        let targetDomain = policy.normalizedDomain(domain)
        guard !targetDomain.isEmpty, policy.isAllowed(targetDomain) else {
            call.reject("Target domain is not permitted by Safari policy")
            return
        }
        let action = SafariActionRequest(
            id: call.getString("id") ?? UUID().uuidString,
            kind: kind,
            targetDomain: targetDomain,
            selector: call.getString("selector"),
            value: call.getString("value"),
            url: call.getString("url"),
            reason: reason,
            approvedByOwner: false
        )
        do {
            try SafariBridgeStore.enqueueAction(action)
            call.resolve(["ok": true, "id": action.id])
        } catch {
            call.reject("Safari action could not be queued")
        }
    }

    @objc func analyzeActiveTab(_ call: CAPPluginCall) {
        let question = call.getString("question")
        Task {
            guard let tab = SafariBridgeStore.loadActiveTab() else {
                call.resolve([
                    "ok": false,
                    "answer": "No active Safari tab captured yet.",
                    "engine": OnDeviceIntelligence.activeEngineLabel,
                    "url": NSNull(),
                ])
                return
            }
            let related: [MemoryRecord]
            do {
                related = try await MemoryGraphDatabase.shared.search(query: tab.title, limit: 5)
            } catch {
                call.reject(error.localizedDescription)
                return
            }
            let answer = await OnDeviceIntelligence.analyzeWebPage(
                title: tab.title,
                url: tab.url,
                text: tab.text,
                question: question,
                relatedMemories: related
            )
            call.resolve([
                "ok": true,
                "answer": answer.answer,
                "engine": answer.engineUsed,
                "url": tab.url,
            ])
        }
    }
}

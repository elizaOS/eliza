#if os(iOS)
import Foundation
import UIKit
import ElizaMemoryGraphCore

@MainActor
public enum ElizaDeviceCore {
    public static func triggerHaptic(kind: String) {
        switch kind.lowercased() {
        case "success":
            UINotificationFeedbackGenerator().notificationOccurred(.success)
        case "warning":
            UINotificationFeedbackGenerator().notificationOccurred(.warning)
        case "error":
            UINotificationFeedbackGenerator().notificationOccurred(.error)
        case "heavy":
            UIImpactFeedbackGenerator(style: .heavy).impactOccurred()
        case "medium":
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        case "selection":
            UISelectionFeedbackGenerator().selectionChanged()
        default:
            UIImpactFeedbackGenerator(style: .light).impactOccurred()
        }
    }

    public static func copyText(_ text: String) {
        UIPasteboard.general.string = text
    }

    public static func shareText(title: String, text: String) -> Bool {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let root = scenes.flatMap(\.windows).first(where: \.isKeyWindow)?.rootViewController else {
            return false
        }
        var top = root
        while let presented = top.presentedViewController {
            top = presented
        }
        let items: [Any] = title.isEmpty ? [text] : ["\(title)\n\(text)"]
        let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
        if let popover = controller.popoverPresentationController {
            popover.sourceView = top.view
            popover.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY, width: 1, height: 1)
        }
        top.present(controller, animated: true)
        return true
    }

    public static func diagnosticsFacts() -> [String: Any] {
        [
            "platform": "ios",
            "osVersion": UIDevice.current.systemVersion,
            "model": UIDevice.current.model,
            "appGroup": AppGroupContainer.appGroupIdentifier,
            "appleIntelligenceAvailable": OnDeviceIntelligence.appleIntelligenceAvailable,
            "activeAIEngine": OnDeviceIntelligence.activeEngineLabel
        ]
    }
}
#endif

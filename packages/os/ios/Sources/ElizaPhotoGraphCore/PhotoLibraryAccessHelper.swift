#if os(iOS)
import Foundation
import Photos
import PhotosUI
import UIKit

public extension Notification.Name {
    static let elizaPhotoLibraryDidChange = Notification.Name("ai.elizaos.photoLibraryDidChange")
}

public enum PhotoAccessLevel: String, Sendable, Equatable {
    case full
    case limited
    case denied
    case notDetermined

    public init(status: PHAuthorizationStatus) {
        switch status {
        case .authorized:
            self = .full
        case .limited:
            self = .limited
        case .denied, .restricted:
            self = .denied
        case .notDetermined:
            self = .notDetermined
        @unknown default:
            self = .denied
        }
    }
}

public extension PHAuthorizationStatus {
    var elizaAccessLevel: PhotoAccessLevel {
        PhotoAccessLevel(status: self)
    }
}

@MainActor
public final class PhotoLibraryChangeRelay: NSObject, PHPhotoLibraryChangeObserver {
    public static let shared = PhotoLibraryChangeRelay()
    private var isRegistered = false

    private override init() {
        super.init()
    }

    public func ensureRegistered() {
        guard !isRegistered else { return }
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard status == .authorized || status == .limited else { return }
        PHPhotoLibrary.shared().register(self)
        isRegistered = true
    }

    public nonisolated func photoLibraryDidChange(_ changeInstance: PHChange) {
        Task { @MainActor in
            NotificationCenter.default.post(name: .elizaPhotoLibraryDidChange, object: nil)
        }
    }
}

@MainActor
public enum PhotoLibraryAccessHelper {
    public static func topMostViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .filter { $0.activationState == .foregroundActive || $0.activationState == .foregroundInactive }
        let keyWindow = scenes
            .flatMap(\.windows)
            .first(where: \.isKeyWindow) ?? scenes.first?.windows.first
        var current = keyWindow?.rootViewController
        while let presented = current?.presentedViewController {
            current = presented
        }
        return current
    }

    @discardableResult
    public static func presentLimitedLibraryPicker(completion: (@MainActor ([String]) -> Void)? = nil) -> Bool {
        PhotoLibraryChangeRelay.shared.ensureRegistered()
        guard let presenter = topMostViewController() else {
            completion?([])
            return false
        }
        PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: presenter) { addedIdentifiers in
            Task { @MainActor in
                NotificationCenter.default.post(name: .elizaPhotoLibraryDidChange, object: nil)
                completion?(addedIdentifiers)
            }
        }
        return true
    }

    @discardableResult
    public static func openAppSettings() -> Bool {
        guard let url = URL(string: UIApplication.openSettingsURLString) else {
            return false
        }
        UIApplication.shared.open(url)
        return true
    }
}
#endif

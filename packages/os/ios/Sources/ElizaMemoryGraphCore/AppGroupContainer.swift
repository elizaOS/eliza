import Foundation
import Security

public enum AppGroupContainer {
    private static let infoPlistAppGroupKey = "ElizaAppGroupIdentifier"
    private static let defaultFallbackGroup = "group.ai.elizaos.memory"
    private static let settingsFileName = "ai_provider_settings.json"

    public static var appGroupIdentifier: String {
        resolveAppGroupIdentifier(
            configured: Bundle.main.object(forInfoDictionaryKey: infoPlistAppGroupKey) as? String,
            bundleIdentifier: Bundle.main.bundleIdentifier
        )
    }

    static func resolveAppGroupIdentifier(configured: String?, bundleIdentifier: String?) -> String {
        // The trimmed value is the identifier: returning the raw plist string
        // would name a group (and keychain service / defaults suite) with
        // surrounding whitespace that no entitlement grants, silently
        // splitting the app and its extensions into different containers.
        if let trimmed = configured?.trimmingCharacters(in: .whitespacesAndNewlines),
           !trimmed.isEmpty {
            return trimmed
        }
        if let bundleID = bundleIdentifier {
            if let dotRange = bundleID.range(of: ".Extension", options: [.backwards, .anchored]) {
                return "group.\(bundleID[..<dotRange.lowerBound])"
            }
            if let dotRange = bundleID.range(of: ".SafariExtension", options: [.backwards, .anchored]) {
                return "group.\(bundleID[..<dotRange.lowerBound])"
            }
            return "group.\(bundleID)"
        }
        return defaultFallbackGroup
    }

    package static var entitledRootURL: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupIdentifier)?
            .appendingPathComponent("ElizaMemoryGraph", isDirectory: true)
    }

    public static var sharedRootURL: URL {
        let fm = FileManager.default
        if let root = entitledRootURL {
            try? fm.createDirectory(at: root, withIntermediateDirectories: true)
            return root
        }
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        let root = appSupport.appendingPathComponent("ElizaMemoryGraph", isDirectory: true)
        try? fm.createDirectory(at: root, withIntermediateDirectories: true)
        return root
    }

    public static var databaseURL: URL {
        sharedRootURL.appendingPathComponent("memory_graph.sqlite", isDirectory: false)
    }

    public static var safariBridgeDirectoryURL: URL {
        let dir = safariBridgeDirectoryURL(in: sharedRootURL)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    package static func safariBridgeDirectoryURL(in root: URL) -> URL {
        root.appendingPathComponent("SafariBridge", isDirectory: true)
    }

    public static var thumbnailsDirectoryURL: URL {
        let dir = sharedRootURL.appendingPathComponent("Thumbnails", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    public static var sharedDefaults: UserDefaults {
        UserDefaults(suiteName: appGroupIdentifier) ?? .standard
    }

    public static func loadAISettings() -> AIProviderSettings {
        let url = sharedRootURL.appendingPathComponent(settingsFileName)
        guard let data = try? Data(contentsOf: url),
              let decoded = try? JSONDecoder().decode(AIProviderSettings.self, from: data) else {
            return AIProviderSettings()
        }
        var result = decoded
        if let keychainKey = loadKeychainSecret(account: "ai_provider_api_key"), !keychainKey.isEmpty {
            result.apiKey = keychainKey
        }
        return result
    }

    public static func saveAISettings(_ settings: AIProviderSettings) {
        if !settings.apiKey.isEmpty {
            saveKeychainSecret(settings.apiKey, account: "ai_provider_api_key")
        } else {
            deleteKeychainSecret(account: "ai_provider_api_key")
        }
        var sanitized = settings
        sanitized.apiKey = ""
        let url = sharedRootURL.appendingPathComponent(settingsFileName)
        if let data = try? JSONEncoder().encode(sanitized) {
            try? data.write(to: url, options: .atomic)
        }
    }

    public static func saveKeychainSecret(_ value: String, account: String, service: String? = nil) {
        let resolvedService = service ?? appGroupIdentifier
        guard let data = value.data(using: .utf8) else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: resolvedService,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
        var attributes = query
        attributes[kSecValueData as String] = data
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(attributes as CFDictionary, nil)
    }

    public static func loadKeychainSecret(account: String, service: String? = nil) -> String? {
        let resolvedService = service ?? appGroupIdentifier
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: resolvedService,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess, let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    public static func deleteKeychainSecret(account: String, service: String? = nil) {
        let resolvedService = service ?? appGroupIdentifier
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: resolvedService,
            kSecAttrAccount as String: account
        ]
        SecItemDelete(query as CFDictionary)
    }
}

import Foundation
import ElizaMemoryGraphCore

public enum ElizaSecureStoreError: Error, LocalizedError {
    case slotForbidden(String)
    case sizeLimitExceeded(String, Int)

    public var errorDescription: String? {
        switch self {
        case .slotForbidden(let slot): return "Secure store slot is native-only or disallowed: \(slot)"
        case .sizeLimitExceeded(let slot, let limit): return "Secure store slot \(slot) exceeded limit \(limit) bytes"
        }
    }
}

public struct SecureStoreSlotRule: Sendable {
    public let pattern: String
    public let limit: Int

    public init(pattern: String, limit: Int) {
        self.pattern = pattern
        self.limit = limit
    }
}

public final class ElizaSecureStoreCore: @unchecked Sendable {
    public static let shared = ElizaSecureStoreCore()

    public static let directLlmApiKeySlot = "direct-llm-api-key"
    public static let directVoiceApiKeySlot = "direct-voice-api-key"

    private let nativeOnlySlots: Set<String> = [
        "device",
        "device-execution",
        "action-journal",
        "assistant-draft",
        "direct-llm-api-key",
        "direct-voice-api-key"
    ]

    private let allowedRules: [SecureStoreSlotRule] = [
        SecureStoreSlotRule(pattern: "^notes-draft:[1-9][0-9]*$", limit: 256 * 1024),
        SecureStoreSlotRule(pattern: "^notes-folders:[1-9][0-9]*$", limit: 64 * 1024),
        SecureStoreSlotRule(pattern: "^messaging-sessions:(v1|telegram:v2|slack:v2)$", limit: 256 * 1024),
        SecureStoreSlotRule(pattern: "^inbox-saved-bodies$", limit: 2 * 1024 * 1024),
        SecureStoreSlotRule(pattern: "^sms-draft:v2:(new|thread:[1-9][0-9]{0,18}|recipients:[0-9a-f]{64})$", limit: 2 * 1024 * 1024),
        SecureStoreSlotRule(pattern: "^sms-outgoing:v2:device$", limit: 64 * 1024)
    ]

    private let serviceName = "\(AppGroupContainer.appGroupIdentifier).secure-store"

    public init() {}

    public func read(slot: String, allowNativeOnly: Bool = false) throws -> String? {
        try validate(slot: slot, byteCount: 0, allowNativeOnly: allowNativeOnly)
        return AppGroupContainer.loadKeychainSecret(account: slot, service: serviceName)
    }

    public func write(slot: String, value: String, allowNativeOnly: Bool = false) throws {
        let bytes = value.utf8.count
        try validate(slot: slot, byteCount: bytes, allowNativeOnly: allowNativeOnly)
        AppGroupContainer.saveKeychainSecret(value, account: slot, service: serviceName)
    }

    public func remove(slot: String, allowNativeOnly: Bool = false) throws {
        try validate(slot: slot, byteCount: 0, allowNativeOnly: allowNativeOnly)
        AppGroupContainer.deleteKeychainSecret(account: slot, service: serviceName)
    }

    private func validate(slot: String, byteCount: Int, allowNativeOnly: Bool) throws {
        if nativeOnlySlots.contains(slot) {
            guard allowNativeOnly else {
                throw ElizaSecureStoreError.slotForbidden(slot)
            }
            return
        }
        guard let matched = allowedRules.first(where: { rule in
            guard let range = slot.range(of: rule.pattern, options: .regularExpression) else {
                return false
            }
            // ICU `$` also matches before a final line terminator, so a
            // pattern match alone would admit e.g. "notes-draft:1\n" as a
            // distinct keychain account. The match must cover the slot.
            return range.lowerBound == slot.startIndex && range.upperBound == slot.endIndex
        }) else {
            throw ElizaSecureStoreError.slotForbidden(slot)
        }
        if byteCount > matched.limit {
            throw ElizaSecureStoreError.sizeLimitExceeded(slot, matched.limit)
        }
    }
}

import XCTest
@testable import ElizaOSBridges

final class ElizaSecureStoreCoreTests: XCTestCase {
    private let store = ElizaSecureStoreCore()

    func testNativeOnlySlotsAreRejectedWithoutOverride() {
        let nativeOnlySlots = [
            "device",
            "device-execution",
            "action-journal",
            "assistant-draft"
        ]

        for slot in nativeOnlySlots {
            assertSlotForbidden(expectedSlot: slot) {
                _ = try store.read(slot: slot)
            }
            assertSlotForbidden(expectedSlot: slot) {
                try store.write(slot: slot, value: "payload")
            }
            assertSlotForbidden(expectedSlot: slot) {
                try store.remove(slot: slot)
            }
        }
    }

    func testNativeOnlySlotsAllowedWithExplicitNativeOverride() throws {
        try store.write(slot: "device", value: "native-device-state", allowNativeOnly: true)
        _ = try store.read(slot: "device", allowNativeOnly: true)
        try store.remove(slot: "device", allowNativeOnly: true)
    }

    func testAllowedSlotPatternsPassValidation() throws {
        let validHex64 = String(repeating: "a1b2c3d4", count: 8)
        let validSlots = [
            "notes-draft:1",
            "notes-draft:4209",
            "notes-folders:1",
            "notes-folders:99",
            "messaging-sessions:v1",
            "messaging-sessions:telegram:v2",
            "messaging-sessions:slack:v2",
            "inbox-saved-bodies",
            "sms-draft:v2:new",
            "sms-draft:v2:thread:1",
            "sms-draft:v2:thread:1234567890123456789",
            "sms-draft:v2:recipients:\(validHex64)",
            "sms-outgoing:v2:device"
        ]

        for slot in validSlots {
            try store.write(slot: slot, value: "ok")
            _ = try store.read(slot: slot)
            try store.remove(slot: slot)
        }
    }

    func testDisallowedSlotPatternsAreRejected() {
        let invalidHexUpper = String(repeating: "A1B2C3D4", count: 8)
        let invalidHexShort = String(repeating: "a", count: 63)
        let invalidSlots = [
            "",
            "arbitrary-slot",
            "notes-draft:0",
            "notes-draft:-5",
            "notes-draft:abc",
            "notes-folders:0",
            "notes-folders:1:extra",
            "messaging-sessions:v2",
            "messaging-sessions:discord:v2",
            "inbox-saved-bodies:extra",
            "sms-draft:v2:thread:0",
            "sms-draft:v2:thread:12345678901234567890",
            "sms-draft:v2:recipients:\(invalidHexUpper)",
            "sms-draft:v2:recipients:\(invalidHexShort)",
            "sms-outgoing:v2:cloud",
            "notes-draft:1\n",
            "notes-folders:1\r\n",
            "messaging-sessions:v1\n",
            "inbox-saved-bodies\n",
            "sms-outgoing:v2:device\u{2028}"
        ]

        for slot in invalidSlots {
            assertSlotForbidden(expectedSlot: slot) {
                try store.write(slot: slot, value: "ok")
            }
            assertSlotForbidden(expectedSlot: slot) {
                _ = try store.read(slot: slot)
            }
        }
    }

    func testByteLimitEnforcementIncludingMultiByteUTF8() throws {
        let sixtyFourKiB = 64 * 1024
        let twoFiftySixKiB = 256 * 1024

        let exact64K = String(repeating: "a", count: sixtyFourKiB)
        try store.write(slot: "sms-outgoing:v2:device", value: exact64K)
        try store.remove(slot: "sms-outgoing:v2:device")

        let over64K = String(repeating: "a", count: sixtyFourKiB + 1)
        assertSizeLimitExceeded(expectedSlot: "sms-outgoing:v2:device", expectedLimit: sixtyFourKiB) {
            try store.write(slot: "sms-outgoing:v2:device", value: over64K)
        }

        assertSizeLimitExceeded(expectedSlot: "notes-folders:7", expectedLimit: sixtyFourKiB) {
            try store.write(slot: "notes-folders:7", value: over64K)
        }

        let multiByteOver64K = String(repeating: "🔥", count: 20_000)
        XCTAssertLessThan(multiByteOver64K.count, sixtyFourKiB)
        XCTAssertGreaterThan(multiByteOver64K.utf8.count, sixtyFourKiB)
        assertSizeLimitExceeded(expectedSlot: "notes-folders:7", expectedLimit: sixtyFourKiB) {
            try store.write(slot: "notes-folders:7", value: multiByteOver64K)
        }

        let over256K = String(repeating: "b", count: twoFiftySixKiB + 1)
        assertSizeLimitExceeded(expectedSlot: "notes-draft:1", expectedLimit: twoFiftySixKiB) {
            try store.write(slot: "notes-draft:1", value: over256K)
        }
        assertSizeLimitExceeded(expectedSlot: "messaging-sessions:v1", expectedLimit: twoFiftySixKiB) {
            try store.write(slot: "messaging-sessions:v1", value: over256K)
        }
    }

    private func assertSlotForbidden(
        expectedSlot: String,
        file: StaticString = #filePath,
        line: UInt = #line,
        _ operation: () throws -> Void
    ) {
        do {
            try operation()
            XCTFail("Expected slotForbidden for '\(expectedSlot)'", file: file, line: line)
        } catch let error as ElizaSecureStoreError {
            guard case .slotForbidden(let slot) = error else {
                XCTFail("Expected slotForbidden, got \(error)", file: file, line: line)
                return
            }
            XCTAssertEqual(slot, expectedSlot, file: file, line: line)
        } catch {
            XCTFail("Unexpected error type: \(error)", file: file, line: line)
        }
    }

    private func assertSizeLimitExceeded(
        expectedSlot: String,
        expectedLimit: Int,
        file: StaticString = #filePath,
        line: UInt = #line,
        _ operation: () throws -> Void
    ) {
        do {
            try operation()
            XCTFail("Expected sizeLimitExceeded for '\(expectedSlot)'", file: file, line: line)
        } catch let error as ElizaSecureStoreError {
            guard case .sizeLimitExceeded(let slot, let limit) = error else {
                XCTFail("Expected sizeLimitExceeded, got \(error)", file: file, line: line)
                return
            }
            XCTAssertEqual(slot, expectedSlot, file: file, line: line)
            XCTAssertEqual(limit, expectedLimit, file: file, line: line)
        } catch {
            XCTFail("Unexpected error type: \(error)", file: file, line: line)
        }
    }
}

import XCTest
@testable import ElizaSafariExtensionCore

final class SafariAllowlistPolicyTests: XCTestCase {
    func testDomainNormalization() {
        let policy = SafariAllowlistPolicy()

        XCTAssertEqual(policy.normalizedDomain("https://www.Amazon.com/dp/B0SONYWH1000"), "amazon.com")
        XCTAssertEqual(policy.normalizedDomain("http://www.zillow.com/homedetails/123"), "zillow.com")
        XCTAssertEqual(policy.normalizedDomain("  WWW.ELIZA.HOW/docs/ios  "), "eliza.how")
        XCTAssertEqual(policy.normalizedDomain("https://old.reddit.com/r/swift"), "old.reddit.com")
        XCTAssertEqual(policy.normalizedDomain("  "), "")
    }

    func testAllowlistExactAndSubdomainMatching() {
        let policy = SafariAllowlistPolicy()

        XCTAssertTrue(policy.isAllowed("amazon.com"))
        XCTAssertTrue(policy.isAllowed("https://www.amazon.com/gp/cart"))
        XCTAssertTrue(policy.isAllowed("smile.amazon.com"))
        XCTAssertTrue(policy.isAllowed("app.alphaphone.dev"))
        XCTAssertTrue(policy.isAllowed("https://old.reddit.com/r/localLLaMA"))

        XCTAssertFalse(policy.isAllowed("example.com"))
        XCTAssertFalse(policy.isAllowed("notamazon.com"))
        XCTAssertFalse(policy.isAllowed("amazon.com.evil.example"))
        XCTAssertFalse(policy.isAllowed(""))
    }

    func testBankingAndPrivacyBlocklistAndPrecedence() {
        var policy = SafariAllowlistPolicy()

        XCTAssertTrue(policy.isBlocked("chase.com"))
        XCTAssertTrue(policy.isBlocked("https://secure.chase.com/web/auth"))
        XCTAssertTrue(policy.isBlocked("www.bankofamerica.com"))
        XCTAssertTrue(policy.isBlocked("online.wellsfargo.com"))
        XCTAssertTrue(policy.isBlocked("https://accounts.google.com/signin"))

        XCTAssertFalse(policy.isAllowed("chase.com"))
        XCTAssertFalse(policy.isAllowed("secure.chase.com"))
        XCTAssertFalse(policy.isAllowed("accounts.google.com"))
        XCTAssertFalse(policy.isBlocked("mychase.com"))
        XCTAssertFalse(policy.isBlocked("mail.google.com"))

        policy.allowedDomains.append("chase.com")
        policy.allowedDomains.append("accounts.google.com")
        XCTAssertTrue(policy.isBlocked("secure.chase.com"))
        XCTAssertFalse(policy.isAllowed("secure.chase.com"))
        XCTAssertFalse(policy.isAllowed("accounts.google.com"))
    }

    func testPassiveCaptureRequiresEnabledAndAllowedCurrentDomain() {
        var policy = SafariAllowlistPolicy(
            allowedDomains: ["allowed.test", "blocked.test"],
            blockedDomains: ["blocked.test"]
        )

        XCTAssertNil(policy.passiveCaptureRefusal("sub.allowed.test"))
        XCTAssertNotNil(policy.passiveCaptureRefusal("blocked.test"))
        XCTAssertNotNil(policy.passiveCaptureRefusal("unknown.test"))
        XCTAssertNotNil(policy.passiveCaptureRefusal(""))

        policy.passiveCaptureEnabled = false
        XCTAssertNotNil(policy.passiveCaptureRefusal("sub.allowed.test"))
    }

    func testApprovedActionRunsOnlyOnItsTargetDomainOrSubdomain() {
        let policy = SafariAllowlistPolicy()

        XCTAssertTrue(policy.host("amazon.com", isWithin: "amazon.com"))
        XCTAssertTrue(policy.host("www.amazon.com", isWithin: "amazon.com"))
        XCTAssertTrue(policy.host("smile.amazon.com", isWithin: "amazon.com"))

        XCTAssertFalse(policy.host("amazon.com", isWithin: "on.com"))
        XCTAssertFalse(policy.host("notamazon.com", isWithin: "amazon.com"))
        XCTAssertFalse(policy.host("amazon.com.evil.example", isWithin: "amazon.com"))
        XCTAssertFalse(policy.host("", isWithin: "amazon.com"))
        XCTAssertFalse(policy.host("amazon.com", isWithin: ""))
    }
}

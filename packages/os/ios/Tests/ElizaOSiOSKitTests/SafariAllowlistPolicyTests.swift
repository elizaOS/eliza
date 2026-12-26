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
        XCTAssertFalse(policy.isAllowed("app.product.test"))
        let configuredPolicy = SafariAllowlistPolicy(allowedDomains: ["product.test"])
        XCTAssertTrue(configuredPolicy.isAllowed("app.product.test"))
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

    func testStoredPolicyEntriesMatchInNormalizedForm() {
        let policy = SafariAllowlistPolicy(
            allowedDomains: ["HTTPS://WWW.Product.Test/catalog", " spaced.test "],
            blockedDomains: ["Chase.com", "www.bankofamerica.com", "https://accounts.google.com/signin", "  "]
        )

        XCTAssertTrue(policy.isAllowed("product.test"))
        XCTAssertTrue(policy.isAllowed("app.product.test"))
        XCTAssertTrue(policy.isAllowed("spaced.test"))
        XCTAssertTrue(policy.isBlocked("chase.com"))
        XCTAssertTrue(policy.isBlocked("secure.chase.com"))
        XCTAssertTrue(policy.isBlocked("bankofamerica.com"))
        XCTAssertTrue(policy.isBlocked("accounts.google.com"))
        XCTAssertFalse(policy.isAllowed("chase.com"))
        XCTAssertFalse(policy.isBlocked(""))
        XCTAssertFalse(policy.isAllowed(""))
    }

    func testPageCaptureUsesCurrentDomainAndPurpose() {
        var policy = SafariAllowlistPolicy(
            allowedDomains: ["allowed.test", "blocked.test"],
            blockedDomains: ["blocked.test"]
        )

        XCTAssertNil(policy.captureRefusal("sub.allowed.test", purpose: .passive))
        XCTAssertNotNil(policy.captureRefusal("blocked.test", purpose: .passive))
        XCTAssertNotNil(policy.captureRefusal("unknown.test", purpose: .passive))
        XCTAssertNotNil(policy.captureRefusal("", purpose: .passive))

        policy.passiveCaptureEnabled = false
        XCTAssertNotNil(policy.captureRefusal("sub.allowed.test", purpose: .passive))
        XCTAssertNil(policy.captureRefusal("sub.allowed.test", purpose: .manual))
        XCTAssertNil(policy.captureRefusal("unknown.test", purpose: .manual))
        XCTAssertNotNil(policy.captureRefusal("blocked.test", purpose: .manual))
        XCTAssertNotNil(policy.captureRefusal("", purpose: .manual))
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

    func testSharedActionApprovalSurvivesReopenAndDispatchesOnce() async throws {
        let files = FileManager.default
        let directory = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try files.createDirectory(at: directory, withIntermediateDirectories: false)
        defer { try? files.removeItem(at: directory) }
        let journal = SafariActionJournal(directory: directory)
        let policy = SafariAllowlistPolicy(allowedDomains: ["allowed.test", "blocked.test"], blockedDomains: ["blocked.test"])
        let original = SafariActionRequest(id: "queued-click", kind: .click, targetDomain: "allowed.test", selector: "#reviewed",
                                           reason: "Synthetic click", approvedByOwner: true)
        let jsonQueue = directory.appendingPathComponent("safari_action_queue.json")
        try JSONEncoder().encode([original]).write(to: jsonQueue)
        let digest = String(repeating: "a", count: 64)
        let page = try XCTUnwrap(SafariActionDocument(tab: 7, instance: UUID(), host: "allowed.test", urlDigest: digest))
        XCTAssertNil(SafariActionDocument(tab: 7, instance: UUID(), host: "allowed.test/path", urlDigest: digest))
        XCTAssertNil(SafariActionDocument(tab: 7, instance: UUID(), host: "allowed.test", urlDigest: "short"))
        let pending = try XCTUnwrap(journal.entries().first?.request)
        XCTAssertFalse(pending.approvedByOwner)
        XCTAssertNil(try journal.claim(page, policy: { policy }))
        try journal.enqueue(SafariActionRequest(id: original.id, kind: original.kind, targetDomain: original.targetDomain,
                                               selector: original.selector, reason: original.reason))
        let changed = SafariActionRequest(id: original.id, kind: original.kind, targetDomain: original.targetDomain,
                                         selector: "#other", reason: original.reason)
        XCTAssertThrowsError(try journal.enqueue(changed))
        XCTAssertThrowsError(try journal.approve(changed, policy: policy))
        try journal.approve(pending, policy: policy)

        let blocked = try XCTUnwrap(SafariActionDocument(tab: 8, instance: UUID(), host: "blocked.test", urlDigest: digest))
        XCTAssertNil(try journal.claim(blocked, policy: { policy }))
        XCTAssertNil(try journal.claim(page, policy: { nil }))
        let contenders = [page, try XCTUnwrap(SafariActionDocument(tab: 9, instance: UUID(), host: page.host, urlDigest: digest))]
        let winners = try await withThrowingTaskGroup(of: SafariActionJournal.Dispatch?.self) { group in
            for contender in contenders {
                group.addTask { try SafariActionJournal(directory: directory).claim(contender, policy: { policy }) }
            }
            var results: [SafariActionJournal.Dispatch] = []
            for try await outcome in group {
                if let outcome { results.append(outcome) }
            }
            return results
        }
        XCTAssertEqual(winners.count, 1)
        let dispatch = try XCTUnwrap(winners.first)
        let owner = try XCTUnwrap(contenders.first { $0.identity.instance == dispatch.claim.document.instance })
        let other = try XCTUnwrap(contenders.first { $0.identity.instance != owner.identity.instance })
        XCTAssertEqual(dispatch.request, pending)

        let reopened = SafariActionJournal(directory: directory)
        XCTAssertEqual(try reopened.entries().first?.phase, .claimed(dispatch.claim))
        XCTAssertNil(try reopened.entries().first?.request)
        XCTAssertNil(try reopened.claim(owner, policy: { policy }))
        XCTAssertThrowsError(try reopened.finish(id: original.id, claim: dispatch.claim.id, document: other, outcome: .dispatched))
        let wrongDigest = try XCTUnwrap(SafariActionDocument(tab: owner.identity.tab, instance: owner.identity.instance,
                                                            host: owner.host, urlDigest: String(repeating: "b", count: 64)))
        XCTAssertThrowsError(try reopened.finish(id: original.id, claim: dispatch.claim.id, document: wrongDigest, outcome: .dispatched))
        try reopened.finish(id: original.id, claim: dispatch.claim.id, document: owner, outcome: .unknown)
        try reopened.finish(id: original.id, claim: dispatch.claim.id, document: owner, outcome: .unknown)
        XCTAssertThrowsError(try reopened.finish(id: original.id, claim: dispatch.claim.id, document: owner, outcome: .dispatched))
        XCTAssertEqual(try reopened.entries().first?.phase, .settled(dispatch.claim, .unknown))
        XCTAssertNil(try reopened.claim(page, policy: { policy }))

        let move = SafariActionRequest(id: "move", kind: .navigate, targetDomain: "allowed.test",
                                       url: "https://blocked.test/destination", reason: "Synthetic navigation")
        try reopened.enqueue(move)
        XCTAssertThrowsError(try reopened.approve(move, policy: policy))
        XCTAssertNil(try reopened.claim(page, policy: { policy }))

        for outcome in [SafariActionOutcome.dispatched, .refused] {
            let request = SafariActionRequest(id: outcome.rawValue, kind: .navigate, targetDomain: "allowed.test",
                                              url: "https://sub.allowed.test/destination", reason: "Synthetic navigation")
            try reopened.enqueue(request)
            try reopened.approve(request, policy: policy)
            let granted = try XCTUnwrap(reopened.claim(page, policy: { policy }))
            XCTAssertEqual(granted.destinationHost, "sub.allowed.test")
            try reopened.finish(id: request.id, claim: granted.claim.id, document: page, outcome: outcome)
            XCTAssertEqual(try reopened.entries().first { $0.id == request.id }?.phase, .settled(granted.claim, outcome))
            XCTAssertNil(try reopened.claim(page, policy: { policy }))
        }
    }

    func testExtensionPolicyRequiresSharedDirectoryAndHonorsStoredAuthority() throws {
        let files = FileManager.default
        let directory = files.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? files.removeItem(at: directory) }
        let url = directory.appendingPathComponent(SafariExtensionAccess.policyFile)

        XCTAssertNil(SafariExtensionAccess.loadPolicy(in: nil))
        XCTAssertEqual(SafariExtensionAccess.loadPolicy(in: directory), SafariAllowlistPolicy())

        let policy = SafariAllowlistPolicy(passiveCaptureEnabled: false, blockedDomains: ["blocked.test"])
        try JSONEncoder().encode(policy).write(to: url, options: .atomic)
        XCTAssertEqual(SafariExtensionAccess.loadPolicy(in: directory), policy)

        try Data("incomplete".utf8).write(to: url, options: .atomic)
        XCTAssertNil(SafariExtensionAccess.loadPolicy(in: directory))

        try files.removeItem(at: url)
        try files.createDirectory(at: url, withIntermediateDirectories: false)
        XCTAssertNil(SafariExtensionAccess.loadPolicy(in: directory))

        try files.removeItem(at: url)
        try files.createSymbolicLink(at: url, withDestinationURL: directory.appendingPathComponent("missing"))
        XCTAssertNil(SafariExtensionAccess.loadPolicy(in: directory))
    }
}

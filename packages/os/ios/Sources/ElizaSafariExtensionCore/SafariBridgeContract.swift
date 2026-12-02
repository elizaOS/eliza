import Foundation

public struct SafariPageLink: Codable, Hashable, Sendable {
    public let text: String
    public let href: String

    public init(text: String, href: String) {
        self.text = text
        self.href = href
    }
}

public struct SafariPageSnapshot: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let url: String
    public let domain: String
    public let title: String
    public let text: String
    public let selection: String?
    public let links: [SafariPageLink]
    public let capturedAt: Date

    public init(
        id: String = UUID().uuidString,
        url: String,
        domain: String? = nil,
        title: String,
        text: String,
        selection: String? = nil,
        links: [SafariPageLink] = [],
        capturedAt: Date = Date()
    ) {
        self.id = id
        self.url = url
        self.domain = domain ?? URL(string: url)?.host ?? ""
        self.title = title
        self.text = text
        self.selection = selection
        self.links = links
        self.capturedAt = capturedAt
    }
}

public enum SafariBrowserActionKind: String, Codable, Sendable, CaseIterable {
    case navigate
    case click
    case type
    case submit
    case scroll
    case extract
}

public struct SafariActionRequest: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let kind: SafariBrowserActionKind
    public let targetDomain: String
    public let selector: String?
    public let value: String?
    public let url: String?
    public let reason: String
    public let approvedByOwner: Bool
    public let createdAt: Date

    public init(
        id: String = UUID().uuidString,
        kind: SafariBrowserActionKind,
        targetDomain: String,
        selector: String? = nil,
        value: String? = nil,
        url: String? = nil,
        reason: String,
        approvedByOwner: Bool = false,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.kind = kind
        self.targetDomain = targetDomain
        self.selector = selector
        self.value = value
        self.url = url
        self.reason = reason
        self.approvedByOwner = approvedByOwner
        self.createdAt = createdAt
    }
}

enum SafariCapturePurpose: String {
    case passive, manual
}

enum SafariExtensionAccess {
    static let policyFile = "safari_policy.json"

    static func loadPolicy(in bridgeDirectory: URL?) -> SafariAllowlistPolicy? {
        guard let bridgeDirectory else { return nil }
        let files = FileManager.default
        let url = bridgeDirectory.appendingPathComponent(policyFile)
        do {
            try files.createDirectory(at: bridgeDirectory, withIntermediateDirectories: true)
            let attributes: [FileAttributeKey: Any]
            do {
                attributes = try files.attributesOfItem(atPath: url.path)
            } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
                return SafariAllowlistPolicy()
            }
            guard attributes[.type] as? FileAttributeType == .typeRegular else { return nil }
            return try JSONDecoder().decode(SafariAllowlistPolicy.self, from: Data(contentsOf: url))
        } catch {
            return nil
        }
    }
}

public struct SafariAllowlistPolicy: Codable, Equatable, Sendable {
    public var passiveCaptureEnabled: Bool
    public var overlayPillEnabled: Bool
    public var allowedDomains: [String]
    public var blockedDomains: [String]

    public init(
        passiveCaptureEnabled: Bool = true,
        overlayPillEnabled: Bool = true,
        allowedDomains: [String] = [
            "amazon.com",
            "zillow.com",
            "airbnb.com",
            "reddit.com",
            "yelp.com",
            "eliza.how",
            "alphaphone.dev"
        ],
        blockedDomains: [String] = [
            "chase.com",
            "bankofamerica.com",
            "wellsfargo.com",
            "accounts.google.com"
        ]
    ) {
        self.passiveCaptureEnabled = passiveCaptureEnabled
        self.overlayPillEnabled = overlayPillEnabled
        self.allowedDomains = allowedDomains
        self.blockedDomains = blockedDomains
    }

    public func normalizedDomain(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "^https?://", with: "", options: .regularExpression)
            .components(separatedBy: "/").first?
            .replacingOccurrences(of: "^www\\.", with: "", options: .regularExpression) ?? ""
    }

    public func isBlocked(_ host: String) -> Bool {
        let clean = normalizedDomain(host)
        return blockedDomains.contains { clean == $0 || clean.hasSuffix(".\($0)") }
    }

    public func isAllowed(_ host: String) -> Bool {
        let clean = normalizedDomain(host)
        if isBlocked(clean) { return false }
        return allowedDomains.contains { clean == $0 || clean.hasSuffix(".\($0)") }
    }

    func captureRefusal(_ host: String, purpose: SafariCapturePurpose) -> String? {
        if normalizedDomain(host).isEmpty {
            return "Missing page domain"
        }
        if isBlocked(host) {
            return "Domain is on privacy blocklist"
        }
        if purpose == .passive {
            if !passiveCaptureEnabled {
                return "Passive capture is turned off"
            }
            if !isAllowed(host) {
                return "Domain is not on the passive capture allowlist"
            }
        }
        return nil
    }

    public func host(_ host: String, isWithin domain: String) -> Bool {
        let cleanHost = normalizedDomain(host)
        let cleanDomain = normalizedDomain(domain)
        guard !cleanHost.isEmpty, !cleanDomain.isEmpty else { return false }
        return cleanHost == cleanDomain || cleanHost.hasSuffix(".\(cleanDomain)")
    }
}

import CryptoKit
import Foundation
import SQLite3

enum SafariActionOutcome: String, Codable, Sendable {
    case dispatched, refused, unknown
}

struct SafariActionDocument: Sendable {
    let host: String
    let identity: SafariActionClaim.Document

    init?(tab: Int, instance: UUID, host: String, urlDigest: String) {
        guard tab >= 0, host.utf8.count <= 253, SafariActionJournal.webHost("https://\(host)/") == host,
              urlDigest.utf8.count == 64,
              urlDigest.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
        self.host = host
        identity = .init(tab: tab, instance: instance, urlDigest: urlDigest)
    }
}

struct SafariActionClaim: Codable, Equatable, Sendable {
    struct Document: Codable, Equatable, Sendable {
        let tab: Int
        let instance: UUID
        let urlDigest: String
    }

    let id: UUID
    let document: Document
}

struct SafariActionEntry: Codable, Equatable, Identifiable, Sendable {
    enum Phase: Codable, Equatable, Sendable {
        case pending(SafariActionRequest)
        case approved(SafariActionRequest)
        case claimed(SafariActionClaim)
        case settled(SafariActionClaim, SafariActionOutcome)
        case dismissed
    }

    let id: String
    fileprivate let signature: String
    let kind: SafariBrowserActionKind
    let domain: String
    let createdAt: Date
    var phase: Phase

    var request: SafariActionRequest? {
        switch phase {
        case .pending(let request), .approved(let request): return request
        default: return nil
        }
    }
}

struct SafariActionJournal: Sendable {
    enum Failure: Error {
        case unavailable, conflict, refused
    }

    struct Dispatch: Sendable {
        let request: SafariActionRequest
        let claim: SafariActionClaim
        let destinationHost: String?
    }

    let directory: URL
    private var database: URL { directory.appendingPathComponent("safari_actions.sqlite") }

    func entries() throws -> [SafariActionEntry] {
        try transaction { $0.values.sorted { $0.createdAt < $1.createdAt } }
    }

    func enqueue(_ request: SafariActionRequest) throws {
        guard !request.id.isEmpty else { throw Failure.refused }
        let entry = try Self.entry(request)
        try transaction { entries in
            if let saved = entries[entry.id] {
                guard saved.signature == entry.signature else { throw Failure.conflict }
            } else {
                entries[entry.id] = entry
            }
        }
    }

    func approve(_ reviewed: SafariActionRequest, policy: SafariAllowlistPolicy) throws {
        try transaction { entries in
            guard let entry = entries[reviewed.id], entry.request == reviewed,
                  Self.permitted(reviewed, policy: policy) else { throw Failure.refused }
            switch entry.phase {
            case .pending:
                entries[reviewed.id]?.phase = .approved(reviewed)
            case .approved:
                break
            default:
                throw Failure.refused
            }
        }
    }

    func dismiss(_ reviewed: SafariActionRequest) throws {
        try transaction { entries in
            guard let entry = entries[reviewed.id] else { throw Failure.refused }
            if entry.phase == .dismissed, entry.signature == (try Self.entry(reviewed)).signature { return }
            guard entry.request == reviewed else { throw Failure.refused }
            entries[reviewed.id]?.phase = .dismissed
        }
    }

    func claim(_ document: SafariActionDocument, policy: () -> SafariAllowlistPolicy?) throws -> Dispatch? {
        try transaction { entries in
            guard let policy = policy(), policy.isAllowed(document.host) else { return nil }
            for entry in entries.values.sorted(by: { $0.createdAt < $1.createdAt }) {
                guard case .approved(let request) = entry.phase,
                      policy.host(document.host, isWithin: request.targetDomain),
                      Self.permitted(request, policy: policy) else { continue }
                let claim = SafariActionClaim(id: UUID(), document: document.identity)
                entries[entry.id]?.phase = .claimed(claim)
                return Dispatch(request: request, claim: claim, destinationHost: request.url.flatMap(Self.webHost))
            }
            return nil
        }
    }

    func finish(id: String, claim: UUID, document: SafariActionDocument, outcome: SafariActionOutcome) throws {
        let receipt = SafariActionClaim(id: claim, document: document.identity)
        try transaction { entries in
            guard let entry = entries[id] else { throw Failure.refused }
            switch entry.phase {
            case .claimed(let accepted) where accepted == receipt:
                entries[id]?.phase = .settled(receipt, outcome)
            case .settled(let accepted, let saved) where accepted == receipt && saved == outcome:
                break
            default:
                throw Failure.conflict
            }
        }
    }

    static func webHost(_ address: String) -> String? {
        guard let url = URLComponents(string: address), url.scheme?.lowercased() == "https",
              url.user == nil, url.password == nil, let host = url.host, !host.isEmpty else { return nil }
        return host.lowercased()
    }

    static func permitted(_ request: SafariActionRequest, policy: SafariAllowlistPolicy) -> Bool {
        guard policy.isAllowed(request.targetDomain) else { return false }
        guard request.kind == .navigate else { return true }
        guard let destination = request.url, let host = webHost(destination) else { return false }
        return policy.isAllowed(host) && policy.host(host, isWithin: request.targetDomain)
    }

    fileprivate static func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private static func entry(_ source: SafariActionRequest) throws -> SafariActionEntry {
        let request = SafariActionRequest(
            id: source.id, kind: source.kind, targetDomain: source.targetDomain, selector: source.selector,
            value: source.value, url: source.url, reason: source.reason, createdAt: source.createdAt
        )
        let identity = SafariActionRequest(
            id: source.id, kind: source.kind, targetDomain: source.targetDomain, selector: source.selector,
            value: source.value, url: source.url, reason: source.reason, createdAt: Date(timeIntervalSinceReferenceDate: 0)
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        return SafariActionEntry(
            id: source.id, signature: digest(try encoder.encode(identity)), kind: source.kind,
            domain: source.targetDomain, createdAt: source.createdAt, phase: .pending(request)
        )
    }

    private func loadQueuedJson() throws -> [String: SafariActionEntry] {
        let source = directory.appendingPathComponent("safari_action_queue.json")
        let data: Data
        do {
            data = try Data(contentsOf: source)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            return [:]
        }
        var entries: [String: SafariActionEntry] = [:]
        for request in try JSONDecoder().decode([SafariActionRequest].self, from: data) {
            let entry = try Self.entry(request)
            guard entries.updateValue(entry, forKey: entry.id) == nil else { throw Failure.conflict }
        }
        return entries
    }

    private func transaction<T>(_ change: (inout [String: SafariActionEntry]) throws -> T) throws -> T {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        let opened = sqlite3_open_v2(database.path, &handle, flags, nil)
        defer { if let handle { sqlite3_close(handle) } }
        guard opened == SQLITE_OK, let handle else { throw Failure.unavailable }
        sqlite3_busy_timeout(handle, 2_000)
        try execute(handle, "PRAGMA synchronous = FULL;")
        try execute(handle, "BEGIN IMMEDIATE;")
        defer { _ = sqlite3_exec(handle, "ROLLBACK;", nil, nil, nil) }
        try execute(handle, "CREATE TABLE IF NOT EXISTS queue (slot INTEGER PRIMARY KEY CHECK (slot = 1), body BLOB NOT NULL);")

        let stored = try read(handle)
        var entries = try stored ?? loadQueuedJson()
        let result = try change(&entries)
        if entries != stored { try save(entries, in: handle) }
        try execute(handle, "COMMIT;")
        return result
    }

    private func execute(_ handle: OpaquePointer, _ query: String) throws {
        guard sqlite3_exec(handle, query, nil, nil, nil) == SQLITE_OK else { throw Failure.unavailable }
    }

    private func read(_ handle: OpaquePointer) throws -> [String: SafariActionEntry]? {
        var statement: OpaquePointer?
        defer { sqlite3_finalize(statement) }
        guard sqlite3_prepare_v2(handle, "SELECT body FROM queue WHERE slot = 1;", -1, &statement, nil) == SQLITE_OK else {
            throw Failure.unavailable
        }
        let step = sqlite3_step(statement)
        if step == SQLITE_DONE { return nil }
        guard step == SQLITE_ROW, let bytes = sqlite3_column_blob(statement, 0) else { throw Failure.unavailable }
        let body = Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, 0)))
        let entries = try JSONDecoder().decode([String: SafariActionEntry].self, from: body)
        guard entries.allSatisfy({ $0.key == $0.value.id }) else { throw Failure.unavailable }
        return entries
    }

    private func save(_ entries: [String: SafariActionEntry], in handle: OpaquePointer) throws {
        let body = try JSONEncoder().encode(entries)
        guard let size = Int32(exactly: body.count) else { throw Failure.unavailable }
        var statement: OpaquePointer?
        defer { sqlite3_finalize(statement) }
        guard sqlite3_prepare_v2(handle, "INSERT OR REPLACE INTO queue VALUES (1, ?);", -1, &statement, nil) == SQLITE_OK else {
            throw Failure.unavailable
        }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        let bound = body.withUnsafeBytes { sqlite3_bind_blob(statement, 1, $0.baseAddress, size, transient) }
        guard bound == SQLITE_OK, sqlite3_step(statement) == SQLITE_DONE else { throw Failure.unavailable }
    }
}

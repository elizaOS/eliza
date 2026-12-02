import Foundation
import SQLite3
import ElizaMemoryGraphCore

/// Lightweight, thread-safe SQLite3 key-value store for `@elizaos/core` agent state persistence.
/// Uses WAL journaling for safe concurrent reads/writes and atomic upserts.
public final class NativeAgentStoreBridge: @unchecked Sendable {
    public static let shared = NativeAgentStoreBridge()

    public static var defaultDatabaseURL: URL {
        let fm = FileManager.default
        if let containerURL = fm.containerURL(forSecurityApplicationGroupIdentifier: AppGroupContainer.appGroupIdentifier) {
            let dir = containerURL.appendingPathComponent("ElizaAgentStore", isDirectory: true)
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
            return dir.appendingPathComponent("agent_kv.sqlite3", isDirectory: false)
        }
        let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? fm.temporaryDirectory
        let dir = appSupport.appendingPathComponent("ElizaAgentStore", isDirectory: true)
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir.appendingPathComponent("agent_kv.sqlite3", isDirectory: false)
    }

    public let databasePath: URL

    private let lock = NSLock()
    private var db: OpaquePointer?
    private let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    public init(databasePath: URL = NativeAgentStoreBridge.defaultDatabaseURL) {
        self.databasePath = databasePath
    }

    deinit {
        close()
    }

    /// Closes the underlying SQLite connection cleanly (useful for deterministic reopen tests or shutdown).
    public func close() {
        lock.lock()
        defer { lock.unlock() }
        if let handle = db {
            sqlite3_close_v2(handle)
            db = nil
        }
    }

    /// Reads the stored UTF-8 value for `key`, or `nil` if absent.
    public func get(key: String) -> String? {
        lock.lock()
        defer { lock.unlock() }

        guard let handle = ensureOpenLocked() else { return nil }
        let sql = "SELECT value FROM agent_kv WHERE key = ?1 LIMIT 1;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            logSqliteError(handle, context: "get prepare")
            return nil
        }
        defer { sqlite3_finalize(stmt) }

        bindText(stmt, index: 1, value: key)

        let rc = sqlite3_step(stmt)
        guard rc == SQLITE_ROW else {
            if rc != SQLITE_DONE {
                logSqliteError(handle, context: "get step")
            }
            return nil
        }
        return readTextColumn(stmt, index: 0)
    }

    /// Atomically inserts or updates `value` for `key`.
    @discardableResult
    public func set(key: String, value: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }

        guard let handle = ensureOpenLocked() else { return false }
        let sql = """
        INSERT INTO agent_kv (key, value, updated_at)
        VALUES (?1, ?2, ?3)
        ON CONFLICT(key) DO UPDATE SET
            value = excluded.value,
            updated_at = excluded.updated_at;
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            logSqliteError(handle, context: "set prepare")
            return false
        }
        defer { sqlite3_finalize(stmt) }

        bindText(stmt, index: 1, value: key)
        bindText(stmt, index: 2, value: value)
        sqlite3_bind_double(stmt, 3, Date().timeIntervalSince1970)

        let rc = sqlite3_step(stmt)
        if rc != SQLITE_DONE {
            logSqliteError(handle, context: "set step")
            return false
        }
        return true
    }

    /// Removes the entry for `key` if present.
    @discardableResult
    public func remove(key: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }

        guard let handle = ensureOpenLocked() else { return false }
        let sql = "DELETE FROM agent_kv WHERE key = ?1;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            logSqliteError(handle, context: "remove prepare")
            return false
        }
        defer { sqlite3_finalize(stmt) }

        bindText(stmt, index: 1, value: key)

        let rc = sqlite3_step(stmt)
        if rc != SQLITE_DONE {
            logSqliteError(handle, context: "remove step")
            return false
        }
        return true
    }

    /// Lists all keys matching `prefix` (exact case-sensitive prefix match, sorted ascending).
    /// Passing an empty prefix returns all keys in the store.
    public func listKeys(prefix: String = "") -> [String] {
        lock.lock()
        defer { lock.unlock() }

        guard let handle = ensureOpenLocked() else { return [] }
        let sql = prefix.isEmpty
            ? "SELECT key FROM agent_kv ORDER BY key ASC;"
            : "SELECT key FROM agent_kv WHERE substr(key, 1, length(?1)) = ?1 ORDER BY key ASC;"

        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            logSqliteError(handle, context: "listKeys prepare")
            return []
        }
        defer { sqlite3_finalize(stmt) }

        if !prefix.isEmpty {
            bindText(stmt, index: 1, value: prefix)
        }

        var keys: [String] = []
        while true {
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW {
                if let key = readTextColumn(stmt, index: 0) {
                    keys.append(key)
                }
            } else {
                if rc != SQLITE_DONE {
                    logSqliteError(handle, context: "listKeys step")
                }
                break
            }
        }
        return keys
    }

    /// Returns the active SQLite journal mode (expected `"wal"` on disk-backed databases).
    internal func currentJournalMode() -> String? {
        lock.lock()
        defer { lock.unlock() }

        guard let handle = ensureOpenLocked() else { return nil }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "PRAGMA journal_mode;", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return nil
        }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return readTextColumn(stmt, index: 0)?.lowercased()
    }

    // MARK: - Private SQLite Helpers

    private func ensureOpenLocked() -> OpaquePointer? {
        if let existing = db {
            return existing
        }
        let parentDir = databasePath.deletingLastPathComponent()
        do {
            try FileManager.default.createDirectory(at: parentDir, withIntermediateDirectories: true)
        } catch {
            ElizaDiagnosticsLog.record("NativeAgentStoreBridge mkdir failed: \(error.localizedDescription)")
            return nil
        }

        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX
        let openCode = sqlite3_open_v2(databasePath.path, &handle, flags, nil)
        guard openCode == SQLITE_OK, let handle else {
            let msg = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "code \(openCode)"
            if let handle { sqlite3_close_v2(handle) }
            ElizaDiagnosticsLog.record("NativeAgentStoreBridge open failed: \(msg)")
            return nil
        }

        self.db = handle
        guard executeLocked(handle, sql: "PRAGMA journal_mode = WAL;"),
              executeLocked(handle, sql: "PRAGMA synchronous = NORMAL;"),
              executeLocked(handle, sql: "PRAGMA busy_timeout = 5000;"),
              executeLocked(handle, sql: """
              CREATE TABLE IF NOT EXISTS agent_kv (
                  key TEXT PRIMARY KEY NOT NULL,
                  value TEXT NOT NULL,
                  updated_at REAL NOT NULL
              );
              """) else {
            sqlite3_close_v2(handle)
            self.db = nil
            return nil
        }
        return handle
    }

    @discardableResult
    private func executeLocked(_ handle: OpaquePointer, sql: String) -> Bool {
        var errMsg: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(handle, sql, nil, nil, &errMsg)
        if rc != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? "SQLite error \(rc)"
            if let errMsg { sqlite3_free(errMsg) }
            ElizaDiagnosticsLog.record("NativeAgentStoreBridge exec error: \(msg)")
            return false
        }
        return true
    }

    private func bindText(_ stmt: OpaquePointer, index: Int32, value: String) {
        let utf8 = Array(value.utf8)
        if utf8.isEmpty {
            sqlite3_bind_text(stmt, index, "", 0, sqliteTransient)
        } else {
            utf8.withUnsafeBytes { rawBuf in
                let ptr = rawBuf.bindMemory(to: CChar.self).baseAddress
                sqlite3_bind_text(stmt, index, ptr, Int32(utf8.count), sqliteTransient)
            }
        }
    }

    private func readTextColumn(_ stmt: OpaquePointer, index: Int32) -> String? {
        if sqlite3_column_type(stmt, index) == SQLITE_NULL {
            return nil
        }
        let byteCount = Int(sqlite3_column_bytes(stmt, index))
        if byteCount == 0 {
            return ""
        }
        guard let ptr = sqlite3_column_text(stmt, index) else {
            return ""
        }
        return String(decoding: UnsafeBufferPointer(start: ptr, count: byteCount), as: UTF8.self)
    }

    private func logSqliteError(_ handle: OpaquePointer, context: String) {
        let msg = String(cString: sqlite3_errmsg(handle))
        ElizaDiagnosticsLog.record("NativeAgentStoreBridge \(context) error: \(msg)")
    }
}

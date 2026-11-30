import Foundation
import SQLite3

public extension Notification.Name {
    static let elizaMemoryGraphDidChange = Notification.Name("ai.elizaos.memoryGraphDidChange")
}

public enum MemoryGraphDatabaseError: Error, LocalizedError {
    case openFailed(String)
    case prepareFailed(String)
    case stepFailed(String)

    public var errorDescription: String? {
        switch self {
        case .openFailed(let message): return "SQLite open failed: \(message)"
        case .prepareFailed(let message): return "SQLite prepare failed: \(message)"
        case .stepFailed(let message): return "SQLite step failed: \(message)"
        }
    }
}

public actor MemoryGraphDatabase {
    public static let shared = MemoryGraphDatabase(databaseURL: AppGroupContainer.databaseURL)

    private let databaseURL: URL
    private var db: OpaquePointer?
    private let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

    public init(databaseURL: URL) {
        self.databaseURL = databaseURL
    }

    deinit {
        if let db {
            sqlite3_close(db)
        }
    }

    private func ensureOpen() throws -> OpaquePointer {
        if let db {
            return db
        }
        try FileManager.default.createDirectory(
            at: databaseURL.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_CREATE | SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX
        let code = sqlite3_open_v2(databaseURL.path, &handle, flags, nil)
        guard code == SQLITE_OK, let handle else {
            let msg = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "code \(code)"
            if let handle { sqlite3_close(handle) }
            throw MemoryGraphDatabaseError.openFailed(msg)
        }
        self.db = handle
        try execute("PRAGMA journal_mode = WAL;")
        try execute("PRAGMA synchronous = NORMAL;")
        try migrate(handle)
        return handle
    }

    private func migrate(_ handle: OpaquePointer) throws {
        try execute("""
        CREATE TABLE IF NOT EXISTS memory_records (
            id TEXT PRIMARY KEY NOT NULL,
            source TEXT NOT NULL,
            kind TEXT NOT NULL,
            title TEXT NOT NULL,
            summary TEXT NOT NULL,
            raw_text TEXT NOT NULL,
            url TEXT,
            domain TEXT,
            local_asset_id TEXT,
            latitude REAL,
            longitude REAL,
            place_name TEXT,
            merchant TEXT,
            amount_text TEXT,
            deadline_at REAL,
            tags_json TEXT NOT NULL,
            entities_json TEXT NOT NULL,
            captured_at REAL NOT NULL,
            created_at REAL NOT NULL,
            pinned INTEGER NOT NULL DEFAULT 0
        );
        """)
        try execute("CREATE INDEX IF NOT EXISTS idx_memory_source ON memory_records(source);")
        try execute("CREATE INDEX IF NOT EXISTS idx_memory_kind ON memory_records(kind);")
        try execute("CREATE INDEX IF NOT EXISTS idx_memory_asset ON memory_records(local_asset_id);")
        try execute("CREATE INDEX IF NOT EXISTS idx_memory_url ON memory_records(url);")
        try execute("CREATE INDEX IF NOT EXISTS idx_memory_captured ON memory_records(captured_at DESC);")
        try execute("""
        CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
            id UNINDEXED,
            title,
            summary,
            raw_text,
            domain,
            place_name,
            merchant,
            tags_text
        );
        """)
        try execute("""
        CREATE TABLE IF NOT EXISTS scanned_skipped_assets (
            local_asset_id TEXT PRIMARY KEY NOT NULL,
            reason TEXT NOT NULL,
            scanned_at REAL NOT NULL
        );
        """)
    }

    private func execute(_ sql: String) throws {
        guard let handle = db else { return }
        var errMsg: UnsafeMutablePointer<CChar>?
        let rc = sqlite3_exec(handle, sql, nil, nil, &errMsg)
        if rc != SQLITE_OK {
            let msg = errMsg.map { String(cString: $0) } ?? "SQLite error \(rc)"
            if let errMsg { sqlite3_free(errMsg) }
            throw MemoryGraphDatabaseError.stepFailed(msg)
        }
    }

    public func upsert(_ record: MemoryRecord) throws {
        let handle = try ensureOpen()
        let encoder = JSONEncoder()
        let tagsJSON = String(data: (try? encoder.encode(record.tags)) ?? Data("[]".utf8), encoding: .utf8) ?? "[]"
        let entitiesJSON = String(data: (try? encoder.encode(record.entities)) ?? Data("[]".utf8), encoding: .utf8) ?? "[]"

        let sql = """
        INSERT OR REPLACE INTO memory_records (
            id, source, kind, title, summary, raw_text, url, domain, local_asset_id,
            latitude, longitude, place_name, merchant, amount_text, deadline_at,
            tags_json, entities_json, captured_at, created_at, pinned
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }

        bindText(stmt, 1, record.id)
        bindText(stmt, 2, record.source.rawValue)
        bindText(stmt, 3, record.kind.rawValue)
        bindText(stmt, 4, record.title)
        bindText(stmt, 5, record.summary)
        bindText(stmt, 6, record.rawText)
        bindOptionalText(stmt, 7, record.url)
        bindOptionalText(stmt, 8, record.domain)
        bindOptionalText(stmt, 9, record.localAssetId)
        bindOptionalDouble(stmt, 10, record.latitude)
        bindOptionalDouble(stmt, 11, record.longitude)
        bindOptionalText(stmt, 12, record.placeName)
        bindOptionalText(stmt, 13, record.merchant)
        bindOptionalText(stmt, 14, record.amountText)
        bindOptionalDouble(stmt, 15, record.deadlineAt?.timeIntervalSince1970)
        bindText(stmt, 16, tagsJSON)
        bindText(stmt, 17, entitiesJSON)
        sqlite3_bind_double(stmt, 18, record.capturedAt.timeIntervalSince1970)
        sqlite3_bind_double(stmt, 19, record.createdAt.timeIntervalSince1970)
        sqlite3_bind_int(stmt, 20, record.pinned ? 1 : 0)

        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw MemoryGraphDatabaseError.stepFailed(String(cString: sqlite3_errmsg(handle)))
        }

        try refreshFTS(handle: handle, record: record)
        postDidChangeNotification()
    }

    private func refreshFTS(handle: OpaquePointer, record: MemoryRecord) throws {
        var delStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "DELETE FROM memory_fts WHERE id = ?;", -1, &delStmt, nil) == SQLITE_OK, let delStmt {
            defer { sqlite3_finalize(delStmt) }
            bindText(delStmt, 1, record.id)
            sqlite3_step(delStmt)
        }

        var insStmt: OpaquePointer?
        let ftsSQL = """
        INSERT INTO memory_fts (id, title, summary, raw_text, domain, place_name, merchant, tags_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?);
        """
        guard sqlite3_prepare_v2(handle, ftsSQL, -1, &insStmt, nil) == SQLITE_OK, let insStmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(insStmt) }
        bindText(insStmt, 1, record.id)
        bindText(insStmt, 2, record.title)
        bindText(insStmt, 3, record.summary)
        bindText(insStmt, 4, record.rawText)
        bindText(insStmt, 5, record.domain ?? "")
        bindText(insStmt, 6, record.placeName ?? "")
        bindText(insStmt, 7, record.merchant ?? "")
        bindText(insStmt, 8, record.tags.joined(separator: " "))
        guard sqlite3_step(insStmt) == SQLITE_DONE else {
            throw MemoryGraphDatabaseError.stepFailed(String(cString: sqlite3_errmsg(handle)))
        }
    }

    public func delete(id: String) throws {
        let handle = try ensureOpen()
        var deletedRows: Int32 = 0
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "DELETE FROM memory_records WHERE id = ?;", -1, &stmt, nil) == SQLITE_OK, let stmt {
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, id)
            if sqlite3_step(stmt) == SQLITE_DONE {
                deletedRows = sqlite3_changes(handle)
            }
        }
        var ftsStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "DELETE FROM memory_fts WHERE id = ?;", -1, &ftsStmt, nil) == SQLITE_OK, let ftsStmt {
            defer { sqlite3_finalize(ftsStmt) }
            bindText(ftsStmt, 1, id)
            sqlite3_step(ftsStmt)
        }
        if deletedRows > 0 {
            postDidChangeNotification()
        }
    }

    private func postDidChangeNotification() {
        Task { @MainActor in
            NotificationCenter.default.post(name: .elizaMemoryGraphDidChange, object: nil)
        }
    }

    public func indexedAssetIDs() throws -> Set<String> {
        let handle = try ensureOpen()
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "SELECT local_asset_id FROM memory_records WHERE local_asset_id IS NOT NULL;", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        var ids = Set<String>()
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let cStr = sqlite3_column_text(stmt, 0) {
                ids.insert(String(cString: cStr))
            }
        }
        return ids
    }

    public func markAssetSkipped(_ localAssetId: String, reason: String = "no_text") throws {
        let trimmed = localAssetId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let handle = try ensureOpen()
        let sql = """
        INSERT OR REPLACE INTO scanned_skipped_assets (local_asset_id, reason, scanned_at)
        VALUES (?, ?, ?);
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, trimmed)
        bindText(stmt, 2, reason)
        sqlite3_bind_double(stmt, 3, Date().timeIntervalSince1970)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw MemoryGraphDatabaseError.stepFailed(String(cString: sqlite3_errmsg(handle)))
        }
    }

    public func skippedAssetIDs() throws -> Set<String> {
        let handle = try ensureOpen()
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "SELECT local_asset_id FROM scanned_skipped_assets;", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        var ids = Set<String>()
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let cStr = sqlite3_column_text(stmt, 0) {
                ids.insert(String(cString: cStr))
            }
        }
        return ids
    }

    public func processedAssetIDs() throws -> Set<String> {
        let indexed = try indexedAssetIDs()
        let skipped = try skippedAssetIDs()
        return indexed.union(skipped)
    }

    public func clearSkippedAssets() throws {
        _ = try ensureOpen()
        try execute("DELETE FROM scanned_skipped_assets;")
    }

    @discardableResult
    public func repairChromeTitlesIfNeeded() throws -> Int {
        let records = try list(sources: [.screenshot, .photo], limit: 2000)
        var repaired = 0
        for rec in records {
            guard !rec.rawText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  OnDeviceIntelligence.looksLikeChromeTitle(rec.title) else {
                continue
            }
            let reextracted = OnDeviceIntelligence.extractHeuristically(
                text: rec.rawText,
                titleHint: nil,
                urlHint: rec.url,
                capturedAt: rec.capturedAt
            )
            guard reextracted.title != rec.title,
                  !OnDeviceIntelligence.looksLikeChromeTitle(reextracted.title) else {
                continue
            }
            let updated = MemoryRecord(
                id: rec.id,
                source: rec.source,
                kind: reextracted.kind,
                title: reextracted.title,
                summary: reextracted.summary,
                rawText: rec.rawText,
                url: rec.url ?? reextracted.url,
                domain: rec.domain ?? reextracted.url.flatMap { URL(string: $0)?.host },
                localAssetId: rec.localAssetId,
                latitude: rec.latitude,
                longitude: rec.longitude,
                placeName: rec.placeName ?? reextracted.placeName,
                merchant: rec.merchant ?? reextracted.merchant,
                amountText: rec.amountText ?? reextracted.amountText,
                deadlineAt: rec.deadlineAt ?? reextracted.deadlineAt,
                tags: reextracted.tags,
                entities: reextracted.entities,
                capturedAt: rec.capturedAt,
                createdAt: rec.createdAt,
                pinned: rec.pinned
            )
            try upsertSilent(updated)
            repaired += 1
        }
        if repaired > 0 {
            postDidChangeNotification()
        }
        return repaired
    }

    private func upsertSilent(_ record: MemoryRecord) throws {
        let handle = try ensureOpen()
        let encoder = JSONEncoder()
        let tagsJSON = String(data: (try? encoder.encode(record.tags)) ?? Data("[]".utf8), encoding: .utf8) ?? "[]"
        let entitiesJSON = String(data: (try? encoder.encode(record.entities)) ?? Data("[]".utf8), encoding: .utf8) ?? "[]"
        let sql = """
        INSERT OR REPLACE INTO memory_records (
            id, source, kind, title, summary, raw_text, url, domain, local_asset_id,
            latitude, longitude, place_name, merchant, amount_text, deadline_at,
            tags_json, entities_json, captured_at, created_at, pinned
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, record.id)
        bindText(stmt, 2, record.source.rawValue)
        bindText(stmt, 3, record.kind.rawValue)
        bindText(stmt, 4, record.title)
        bindText(stmt, 5, record.summary)
        bindText(stmt, 6, record.rawText)
        bindOptionalText(stmt, 7, record.url)
        bindOptionalText(stmt, 8, record.domain)
        bindOptionalText(stmt, 9, record.localAssetId)
        bindOptionalDouble(stmt, 10, record.latitude)
        bindOptionalDouble(stmt, 11, record.longitude)
        bindOptionalText(stmt, 12, record.placeName)
        bindOptionalText(stmt, 13, record.merchant)
        bindOptionalText(stmt, 14, record.amountText)
        bindOptionalDouble(stmt, 15, record.deadlineAt?.timeIntervalSince1970)
        bindText(stmt, 16, tagsJSON)
        bindText(stmt, 17, entitiesJSON)
        sqlite3_bind_double(stmt, 18, record.capturedAt.timeIntervalSince1970)
        sqlite3_bind_double(stmt, 19, record.createdAt.timeIntervalSince1970)
        sqlite3_bind_int(stmt, 20, record.pinned ? 1 : 0)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw MemoryGraphDatabaseError.stepFailed(String(cString: sqlite3_errmsg(handle)))
        }
        try refreshFTS(handle: handle, record: record)
    }

    public func get(id: String) throws -> MemoryRecord? {
        let handle = try ensureOpen()
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "SELECT * FROM memory_records WHERE id = ? LIMIT 1;", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return decodeRow(stmt)
    }

    public func setPinned(id: String, pinned: Bool) throws {
        let handle = try ensureOpen()
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "UPDATE memory_records SET pinned = ? WHERE id = ?;", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_int(stmt, 1, pinned ? 1 : 0)
        bindText(stmt, 2, id)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw MemoryGraphDatabaseError.stepFailed(String(cString: sqlite3_errmsg(handle)))
        }
        if sqlite3_changes(handle) > 0 {
            postDidChangeNotification()
        }
    }

    public func findByURL(_ url: String) throws -> MemoryRecord? {
        let handle = try ensureOpen()
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "SELECT * FROM memory_records WHERE url = ? LIMIT 1;", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, url)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return decodeRow(stmt)
    }

    public func list(
        sources: [MemorySource]? = nil,
        kind: MemoryKind? = nil,
        limit: Int = 500
    ) throws -> [MemoryRecord] {
        let handle = try ensureOpen()
        var clauses: [String] = []
        var bindings: [String] = []

        if let sources, !sources.isEmpty {
            let placeholders = Array(repeating: "?", count: sources.count).joined(separator: ", ")
            clauses.append("source IN (\(placeholders))")
            bindings.append(contentsOf: sources.map(\.rawValue))
        }
        if let kind {
            clauses.append("kind = ?")
            bindings.append(kind.rawValue)
        }

        let whereClause = clauses.isEmpty ? "" : "WHERE " + clauses.joined(separator: " AND ")
        let sql = "SELECT * FROM memory_records \(whereClause) ORDER BY pinned DESC, captured_at DESC LIMIT ?;"

        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }

        for (index, value) in bindings.enumerated() {
            bindText(stmt, Int32(index + 1), value)
        }
        sqlite3_bind_int(stmt, Int32(bindings.count + 1), Int32(limit))

        var results: [MemoryRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let record = decodeRow(stmt) {
                results.append(record)
            }
        }
        return results
    }

    public func search(
        query: String,
        sources: [MemorySource]? = nil,
        kind: MemoryKind? = nil,
        limit: Int = 50
    ) throws -> [MemoryRecord] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return try list(sources: sources, kind: kind, limit: limit)
        }
        let handle = try ensureOpen()
        let ftsQuery = buildFTSQuery(trimmed)
        if ftsQuery.isEmpty {
            return try list(sources: sources, kind: kind, limit: limit)
        }

        var clauses = ["memory_fts MATCH ?"]
        var bindings = [ftsQuery]

        if let sources, !sources.isEmpty {
            let placeholders = Array(repeating: "?", count: sources.count).joined(separator: ", ")
            clauses.append("m.source IN (\(placeholders))")
            bindings.append(contentsOf: sources.map(\.rawValue))
        }
        if let kind {
            clauses.append("m.kind = ?")
            bindings.append(kind.rawValue)
        }

        let sql = """
        SELECT m.*
        FROM memory_fts
        JOIN memory_records m ON m.id = memory_fts.id
        WHERE \(clauses.joined(separator: " AND "))
        ORDER BY bm25(memory_fts), m.captured_at DESC
        LIMIT ?;
        """

        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return try fallbackLikeSearch(query: trimmed, sources: sources, kind: kind, limit: limit)
        }
        defer { sqlite3_finalize(stmt) }

        for (idx, value) in bindings.enumerated() {
            bindText(stmt, Int32(idx + 1), value)
        }
        sqlite3_bind_int(stmt, Int32(bindings.count + 1), Int32(limit))

        var results: [MemoryRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let record = decodeRow(stmt) {
                results.append(record)
            }
        }
        return results
    }

    private func fallbackLikeSearch(
        query: String,
        sources: [MemorySource]?,
        kind: MemoryKind?,
        limit: Int
    ) throws -> [MemoryRecord] {
        let all = try list(sources: sources, kind: kind, limit: 1000)
        let needle = query.lowercased()
        return Array(all.filter { record in
            record.title.lowercased().contains(needle)
                || record.summary.lowercased().contains(needle)
                || record.rawText.lowercased().contains(needle)
                || (record.placeName?.lowercased().contains(needle) ?? false)
                || (record.merchant?.lowercased().contains(needle) ?? false)
                || (record.domain?.lowercased().contains(needle) ?? false)
        }.prefix(limit))
    }

    public func upcomingDeadlines(withinDays days: Int = 45) throws -> [MemoryRecord] {
        let now = Date().addingTimeInterval(-86_400)
        let horizon = Date().addingTimeInterval(Double(days) * 86_400)
        let handle = try ensureOpen()
        let sql = """
        SELECT * FROM memory_records
        WHERE deadline_at IS NOT NULL AND deadline_at >= ? AND deadline_at <= ?
        ORDER BY deadline_at ASC;
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_double(stmt, 1, now.timeIntervalSince1970)
        sqlite3_bind_double(stmt, 2, horizon.timeIntervalSince1970)
        var results: [MemoryRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let rec = decodeRow(stmt) { results.append(rec) }
        }
        return results
    }

    public func geoTaggedRecords(sources: [MemorySource]? = nil) throws -> [MemoryRecord] {
        let all = try list(sources: sources, limit: 1000)
        return all.filter(\.hasLocation)
    }

    public func stats() throws -> MemoryGraphStats {
        let handle = try ensureOpen()
        let startOfToday = Calendar.current.startOfDay(for: Date()).timeIntervalSince1970
        let sql = """
        SELECT
            COUNT(*),
            COALESCE(SUM(CASE WHEN source = 'safari_page' THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN source IN ('screenshot', 'photo') THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN kind = 'place' OR (latitude IS NOT NULL AND longitude IS NOT NULL) THEN 1 ELSE 0 END), 0),
            COALESCE(SUM(CASE WHEN deadline_at IS NOT NULL AND deadline_at >= ? THEN 1 ELSE 0 END), 0)
        FROM memory_records;
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_double(stmt, 1, startOfToday)
        guard sqlite3_step(stmt) == SQLITE_ROW else {
            return MemoryGraphStats()
        }
        return MemoryGraphStats(
            totalCount: Int(sqlite3_column_int64(stmt, 0)),
            safariCount: Int(sqlite3_column_int64(stmt, 1)),
            screenshotCount: Int(sqlite3_column_int64(stmt, 2)),
            placesCount: Int(sqlite3_column_int64(stmt, 3)),
            deadlinesCount: Int(sqlite3_column_int64(stmt, 4))
        )
    }

    private func buildFTSQuery(_ raw: String) -> String {
        let tokens = raw
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { $0.count >= 2 }
        return tokens.map { "\($0)*" }.joined(separator: " OR ")
    }

    private func bindText(_ stmt: OpaquePointer, _ idx: Int32, _ value: String) {
        sqlite3_bind_text(stmt, idx, value, -1, sqliteTransient)
    }

    private func bindOptionalText(_ stmt: OpaquePointer, _ idx: Int32, _ value: String?) {
        if let value {
            sqlite3_bind_text(stmt, idx, value, -1, sqliteTransient)
        } else {
            sqlite3_bind_null(stmt, idx)
        }
    }

    private func bindOptionalDouble(_ stmt: OpaquePointer, _ idx: Int32, _ value: Double?) {
        if let value {
            sqlite3_bind_double(stmt, idx, value)
        } else {
            sqlite3_bind_null(stmt, idx)
        }
    }

    private func decodeRow(_ stmt: OpaquePointer) -> MemoryRecord? {
        guard let id = columnText(stmt, 0),
              let sourceRaw = columnText(stmt, 1),
              let source = MemorySource(rawValue: sourceRaw),
              let kindRaw = columnText(stmt, 2),
              let kind = MemoryKind(rawValue: kindRaw),
              let title = columnText(stmt, 3),
              let summary = columnText(stmt, 4),
              let rawText = columnText(stmt, 5) else {
            return nil
        }
        let decoder = JSONDecoder()
        let tagsJSON = columnText(stmt, 15) ?? "[]"
        let entitiesJSON = columnText(stmt, 16) ?? "[]"
        let tags = (try? decoder.decode([String].self, from: Data(tagsJSON.utf8))) ?? []
        let entities = (try? decoder.decode([MemoryEntity].self, from: Data(entitiesJSON.utf8))) ?? []

        let deadline: Date? = sqlite3_column_type(stmt, 14) == SQLITE_NULL
            ? nil
            : Date(timeIntervalSince1970: sqlite3_column_double(stmt, 14))

        return MemoryRecord(
            id: id,
            source: source,
            kind: kind,
            title: title,
            summary: summary,
            rawText: rawText,
            url: columnText(stmt, 6),
            domain: columnText(stmt, 7),
            localAssetId: columnText(stmt, 8),
            latitude: columnDouble(stmt, 9),
            longitude: columnDouble(stmt, 10),
            placeName: columnText(stmt, 11),
            merchant: columnText(stmt, 12),
            amountText: columnText(stmt, 13),
            deadlineAt: deadline,
            tags: tags,
            entities: entities,
            capturedAt: Date(timeIntervalSince1970: sqlite3_column_double(stmt, 17)),
            createdAt: Date(timeIntervalSince1970: sqlite3_column_double(stmt, 18)),
            pinned: sqlite3_column_int(stmt, 19) != 0
        )
    }

    private func columnText(_ stmt: OpaquePointer, _ idx: Int32) -> String? {
        guard sqlite3_column_type(stmt, idx) != SQLITE_NULL,
              let cStr = sqlite3_column_text(stmt, idx) else {
            return nil
        }
        return String(cString: cStr)
    }

    private func columnDouble(_ stmt: OpaquePointer, _ idx: Int32) -> Double? {
        guard sqlite3_column_type(stmt, idx) != SQLITE_NULL else { return nil }
        return sqlite3_column_double(stmt, idx)
    }
}

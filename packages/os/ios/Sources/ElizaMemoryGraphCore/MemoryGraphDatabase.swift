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
        try execute("""
        CREATE TABLE IF NOT EXISTS memory_vectors (
            id TEXT PRIMARY KEY NOT NULL,
            text_embedding BLOB,
            feature_print BLOB,
            visual_labels TEXT NOT NULL DEFAULT '',
            qr_payloads TEXT NOT NULL DEFAULT '',
            ai_enriched INTEGER NOT NULL DEFAULT 0,
            updated_at REAL NOT NULL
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

    public func upsert(_ record: MemoryRecord, vector: MemoryVectorEntry? = nil, aiEnriched: Bool = false) throws {
        let handle = try ensureOpen()
        try upsertRecordRow(handle: handle, record: record)
        try refreshFTS(handle: handle, record: record)
        let resolvedVector = vector ?? MemoryVectorEntry(
            id: record.id,
            textEmbedding: SemanticVectorEngine.embed(text: SemanticVectorEngine.embeddingText(for: record))
        )
        try upsertVectorRow(handle: handle, vector: resolvedVector, aiEnriched: aiEnriched)
        SpotlightMemoryIndexer.indexBatch([record])
        postDidChangeNotification()
    }

    public func upsertBatch(
        _ items: [(record: MemoryRecord, vector: MemoryVectorEntry?)],
        aiEnriched: Bool = false
    ) throws {
        guard !items.isEmpty else { return }
        let handle = try ensureOpen()
        try execute("BEGIN IMMEDIATE;")
        do {
            for item in items {
                try upsertRecordRow(handle: handle, record: item.record)
                try refreshFTS(handle: handle, record: item.record)
                if let vec = item.vector {
                    try upsertVectorRow(handle: handle, vector: vec, aiEnriched: aiEnriched)
                } else if let emb = SemanticVectorEngine.embed(text: SemanticVectorEngine.embeddingText(for: item.record)) {
                    try upsertVectorRow(
                        handle: handle,
                        vector: MemoryVectorEntry(id: item.record.id, textEmbedding: emb),
                        aiEnriched: aiEnriched
                    )
                }
            }
            try execute("COMMIT;")
        } catch {
            _ = try? execute("ROLLBACK;")
            throw error
        }
        SpotlightMemoryIndexer.indexBatch(items.map(\.record))
        postDidChangeNotification()
    }

    public func markAssetsSkippedBatch(_ items: [(localAssetId: String, reason: String)]) throws {
        guard !items.isEmpty else { return }
        let handle = try ensureOpen()
        let now = Date().timeIntervalSince1970
        let sql = """
        INSERT OR REPLACE INTO scanned_skipped_assets (local_asset_id, reason, scanned_at)
        VALUES (?, ?, ?);
        """
        try execute("BEGIN IMMEDIATE;")
        do {
            var stmt: OpaquePointer?
            guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
                throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
            }
            defer { sqlite3_finalize(stmt) }
            for item in items {
                let trimmed = item.localAssetId.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { continue }
                sqlite3_reset(stmt)
                sqlite3_clear_bindings(stmt)
                bindText(stmt, 1, trimmed)
                bindText(stmt, 2, item.reason)
                sqlite3_bind_double(stmt, 3, now)
                guard sqlite3_step(stmt) == SQLITE_DONE else {
                    throw MemoryGraphDatabaseError.stepFailed(String(cString: sqlite3_errmsg(handle)))
                }
            }
            try execute("COMMIT;")
        } catch {
            _ = try? execute("ROLLBACK;")
            throw error
        }
    }

    private func upsertRecordRow(handle: OpaquePointer, record: MemoryRecord) throws {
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
    }

    private func upsertVectorRow(handle: OpaquePointer, vector: MemoryVectorEntry, aiEnriched: Bool) throws {
        let sql = """
        INSERT INTO memory_vectors (id, text_embedding, feature_print, visual_labels, qr_payloads, ai_enriched, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            text_embedding = COALESCE(excluded.text_embedding, memory_vectors.text_embedding),
            feature_print = COALESCE(excluded.feature_print, memory_vectors.feature_print),
            visual_labels = CASE WHEN excluded.visual_labels != '' THEN excluded.visual_labels ELSE memory_vectors.visual_labels END,
            qr_payloads = CASE WHEN excluded.qr_payloads != '' THEN excluded.qr_payloads ELSE memory_vectors.qr_payloads END,
            ai_enriched = CASE WHEN excluded.ai_enriched != 0 THEN 1 ELSE memory_vectors.ai_enriched END,
            updated_at = excluded.updated_at;
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            throw MemoryGraphDatabaseError.prepareFailed(String(cString: sqlite3_errmsg(handle)))
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, vector.id)
        bindOptionalBlob(stmt, 2, vector.textEmbedding)
        bindOptionalBlob(stmt, 3, vector.featurePrint)
        bindText(stmt, 4, Self.encodeMetadataList(vector.visualLabels))
        bindText(stmt, 5, Self.encodeMetadataList(vector.qrPayloads))
        sqlite3_bind_int(stmt, 6, aiEnriched ? 1 : 0)
        sqlite3_bind_double(stmt, 7, Date().timeIntervalSince1970)
        guard sqlite3_step(stmt) == SQLITE_DONE else {
            throw MemoryGraphDatabaseError.stepFailed(String(cString: sqlite3_errmsg(handle)))
        }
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
        var vecStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "DELETE FROM memory_vectors WHERE id = ?;", -1, &vecStmt, nil) == SQLITE_OK, let vecStmt {
            defer { sqlite3_finalize(vecStmt) }
            bindText(vecStmt, 1, id)
            sqlite3_step(vecStmt)
        }
        if deletedRows > 0 {
            SpotlightMemoryIndexer.remove(id: id)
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
        // Fast SQLite pre-filter: only load records with short/numeric/chrome-like titles (avoid deserializing thousands of clean rows).
        let handle = try ensureOpen()
        let sql = """
        SELECT * FROM memory_records
        WHERE source IN ('screenshot', 'photo')
          AND length(trim(raw_text)) >= 6
          AND (length(title) <= 22 OR title LIKE '%:%' OR title LIKE '%5G%' OR title LIKE '%LTE%' OR title LIKE '%•%')
        ORDER BY captured_at DESC
        LIMIT 200;
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return 0
        }
        defer { sqlite3_finalize(stmt) }
        var candidates: [MemoryRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let rec = decodeRow(stmt) {
                candidates.append(rec)
            }
        }
        var toUpdate: [MemoryRecord] = []
        for rec in candidates {
            guard OnDeviceIntelligence.looksLikeChromeTitle(rec.title) else { continue }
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
            toUpdate.append(MemoryRecord(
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
            ))
        }
        if !toUpdate.isEmpty {
            try execute("BEGIN IMMEDIATE;")
            do {
                for updated in toUpdate {
                    try upsertRecordRow(handle: handle, record: updated)
                    try refreshFTS(handle: handle, record: updated)
                }
                try execute("COMMIT;")
            } catch {
                _ = try? execute("ROLLBACK;")
                throw error
            }
            postDidChangeNotification()
        }
        return toUpdate.count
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
        var ftsResults: [MemoryRecord] = []
        if sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt {
            defer { sqlite3_finalize(stmt) }
            for (idx, value) in bindings.enumerated() {
                bindText(stmt, Int32(idx + 1), value)
            }
            sqlite3_bind_int(stmt, Int32(bindings.count + 1), Int32(max(limit, 40)))
            while sqlite3_step(stmt) == SQLITE_ROW {
                if let record = decodeRow(stmt) {
                    ftsResults.append(record)
                }
            }
        } else {
            ftsResults = try fallbackLikeSearch(query: trimmed, sources: sources, kind: kind, limit: limit)
        }

        // Hybrid semantic retrieval: blend FTS5 keyword BM25 with on-device NLEmbedding cosine similarity (RRF).
        guard let queryVec = SemanticVectorEngine.embed(text: trimmed) else {
            return Array(ftsResults.prefix(limit))
        }

        let strongSimilarity: Float = 0.65
        let keywordIDs = Set(ftsResults.map(\.id))
        let semanticHits = try semanticSearchIDs(
            handle: handle,
            queryEmbedding: queryVec,
            sources: sources,
            kind: kind,
            limit: max(limit, 30)
        ).filter { hit in
            keywordIDs.isEmpty || keywordIDs.contains(hit.id) || hit.score >= strongSimilarity
        }
        guard !semanticHits.isEmpty else {
            return Array(ftsResults.prefix(limit))
        }

        var rrfScores: [String: Float] = [:]
        var recordById: [String: MemoryRecord] = [:]
        for (rank, rec) in ftsResults.enumerated() {
            recordById[rec.id] = rec
            // Give exact keyword/FTS5 matches strong base weight + reciprocal rank.
            rrfScores[rec.id, default: 0] += 1.5 / Float(rank + 10)
        }
        for (rank, hit) in semanticHits.enumerated() {
            let weight: Float = hit.score >= strongSimilarity ? 1.35 : 0.95
            rrfScores[hit.id, default: 0] += weight / Float(rank + 12)
        }

        let missingIDs = semanticHits.map(\.id).filter { recordById[$0] == nil }
        for id in missingIDs {
            if let rec = try get(id: id) {
                recordById[id] = rec
            }
        }

        let ranked = rrfScores
            .sorted { lhs, rhs in
                if lhs.value != rhs.value { return lhs.value > rhs.value }
                let lDate = recordById[lhs.key]?.capturedAt ?? .distantPast
                let rDate = recordById[rhs.key]?.capturedAt ?? .distantPast
                return lDate > rDate
            }
            .prefix(limit)
            .compactMap { recordById[$0.key] }

        return Array(ranked)
    }

    private func semanticSearchIDs(
        handle: OpaquePointer,
        queryEmbedding: Data,
        sources: [MemorySource]?,
        kind: MemoryKind?,
        limit: Int
    ) throws -> [(id: String, score: Float)] {
        var clauses = ["v.text_embedding IS NOT NULL"]
        var bindings: [String] = []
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
        SELECT v.id, v.text_embedding
        FROM memory_vectors v
        JOIN memory_records m ON m.id = v.id
        WHERE \(clauses.joined(separator: " AND "));
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return []
        }
        defer { sqlite3_finalize(stmt) }
        for (idx, val) in bindings.enumerated() {
            bindText(stmt, Int32(idx + 1), val)
        }

        let threshold: Float = 0.44
        var scored: [(id: String, score: Float)] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let id = columnText(stmt, 0),
                  let blob = columnBlob(stmt, 1) else {
                continue
            }
            let sim = SemanticVectorEngine.cosineSimilarity(queryEmbedding, blob)
            if sim >= threshold {
                scored.append((id, sim))
            }
        }
        scored.sort { $0.score > $1.score }
        return Array(scored.prefix(limit))
    }

    public func findSimilar(toRecordId recordId: String, limit: Int = 8) throws -> [SimilarMemoryMatch] {
        let handle = try ensureOpen()
        guard let targetRecord = try get(id: recordId) else { return [] }

        var targetFPData: Data?
        var targetVecData: Data?
        var targetStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "SELECT text_embedding, feature_print FROM memory_vectors WHERE id = ? LIMIT 1;", -1, &targetStmt, nil) == SQLITE_OK,
           let targetStmt {
            defer { sqlite3_finalize(targetStmt) }
            bindText(targetStmt, 1, recordId)
            if sqlite3_step(targetStmt) == SQLITE_ROW {
                targetVecData = columnBlob(targetStmt, 0)
                targetFPData = columnBlob(targetStmt, 1)
            }
        }
        if targetVecData == nil {
            targetVecData = SemanticVectorEngine.embed(text: SemanticVectorEngine.embeddingText(for: targetRecord))
        }
        let targetFP = targetFPData.flatMap { SemanticVectorEngine.unarchiveFeaturePrint($0) }

        var candidates: [(id: String, score: Float, kind: String)] = []
        var stmt: OpaquePointer?
        let sql = "SELECT id, text_embedding, feature_print FROM memory_vectors WHERE id != ?;"
        if sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt {
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, 1, recordId)
            while sqlite3_step(stmt) == SQLITE_ROW {
                guard let id = columnText(stmt, 0) else { continue }
                var bestScore: Float = 0
                var matchKind = "semantic"
                if let targetFP,
                   let fpData = columnBlob(stmt, 2),
                   let candFP = SemanticVectorEngine.unarchiveFeaturePrint(fpData),
                   let visScore = SemanticVectorEngine.visualSimilarityScore(from: targetFP, to: candFP),
                   visScore >= 0.42 {
                    bestScore = visScore
                    matchKind = "visual"
                }
                if let targetVecData,
                   let vecData = columnBlob(stmt, 1) {
                    let semScore = SemanticVectorEngine.cosineSimilarity(targetVecData, vecData)
                    if matchKind == "visual" {
                        bestScore = max(bestScore, (bestScore * 0.65) + (max(0, semScore) * 0.35))
                    } else if semScore >= 0.50 {
                        bestScore = semScore
                        matchKind = "semantic"
                    }
                }
                if bestScore >= 0.42 {
                    candidates.append((id, bestScore, matchKind))
                }
            }
        }

        candidates.sort { $0.score > $1.score }
        var results: [SimilarMemoryMatch] = []
        for cand in candidates.prefix(limit) {
            if let rec = try get(id: cand.id) {
                results.append(SimilarMemoryMatch(record: rec, score: cand.score, matchKind: cand.kind))
            }
        }
        return results
    }

    public func fetchRecordsMissingEmbeddings(limit: Int = 40) throws -> [(id: String, text: String)] {
        let handle = try ensureOpen()
        let sql = """
        SELECT m.id, m.title, m.summary, COALESCE(m.place_name, ''), COALESCE(m.merchant, ''), COALESCE(m.amount_text, ''), substr(m.raw_text, 1, 320)
        FROM memory_records m
        LEFT JOIN memory_vectors v ON v.id = m.id
        WHERE v.id IS NULL OR v.text_embedding IS NULL
        ORDER BY m.captured_at DESC
        LIMIT ?;
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return []
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_int(stmt, 1, Int32(limit))
        var rows: [(id: String, text: String)] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            guard let id = columnText(stmt, 0) else { continue }
            let parts = [
                columnText(stmt, 1) ?? "",
                columnText(stmt, 2) ?? "",
                columnText(stmt, 3) ?? "",
                columnText(stmt, 4) ?? "",
                columnText(stmt, 5) ?? "",
                columnText(stmt, 6) ?? ""
            ].filter { !$0.isEmpty }
            rows.append((id, parts.joined(separator: " ")))
        }
        return rows
    }

    public func saveEmbeddingsBatch(_ entries: [(id: String, embedding: Data)]) throws {
        guard !entries.isEmpty else { return }
        let handle = try ensureOpen()
        try execute("BEGIN IMMEDIATE;")
        do {
            for entry in entries {
                try upsertVectorRow(
                    handle: handle,
                    vector: MemoryVectorEntry(id: entry.id, textEmbedding: entry.embedding),
                    aiEnriched: false
                )
            }
            try execute("COMMIT;")
        } catch {
            _ = try? execute("ROLLBACK;")
            throw error
        }
    }

    @discardableResult
    public nonisolated func backfillMissingEmbeddings(limit: Int = 300) async throws -> Int {
        guard SemanticVectorEngine.isAvailable else { return 0 }
        var totalUpdated = 0
        let chunkSize = 30
        while totalUpdated < limit {
            if Task.isCancelled { break }
            let remaining = min(chunkSize, limit - totalUpdated)
            let pending = try await fetchRecordsMissingEmbeddings(limit: remaining)
            if pending.isEmpty { break }
            // Compute NLEmbedding vectors OUTSIDE the database actor so UI reads never block!
            let computed: [(id: String, embedding: Data)] = await Task.detached(priority: .utility) {
                pending.compactMap { item in
                    guard let emb = SemanticVectorEngine.embed(text: item.text) else { return nil }
                    return (item.id, emb)
                }
            }.value
            if !computed.isEmpty {
                try await saveEmbeddingsBatch(computed)
                totalUpdated += computed.count
            } else {
                break
            }
            try? await Task.sleep(nanoseconds: 25_000_000)
        }
        return totalUpdated
    }

    public func recordsNeedingAIEnrichment(limit: Int = 25) throws -> [MemoryRecord] {
        let handle = try ensureOpen()
        let sql = """
        SELECT m.*
        FROM memory_records m
        LEFT JOIN memory_vectors v ON v.id = m.id
        WHERE (v.ai_enriched IS NULL OR v.ai_enriched = 0)
          AND length(trim(m.raw_text)) >= 20
        ORDER BY
          CASE WHEN m.kind IN ('receipt', 'place', 'ticket', 'recipe', 'product') THEN 0 ELSE 1 END,
          m.captured_at DESC
        LIMIT ?;
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return []
        }
        defer { sqlite3_finalize(stmt) }
        sqlite3_bind_int(stmt, 1, Int32(limit))
        var rows: [MemoryRecord] = []
        while sqlite3_step(stmt) == SQLITE_ROW {
            if let rec = decodeRow(stmt) { rows.append(rec) }
        }
        return rows
    }

    public func vectorMetadata(forId id: String) throws -> (visualLabels: [String], qrPayloads: [String]) {
        let handle = try ensureOpen()
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "SELECT visual_labels, qr_payloads FROM memory_vectors WHERE id = ? LIMIT 1;", -1, &stmt, nil) == SQLITE_OK,
              let stmt else {
            return ([], [])
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, id)
        guard sqlite3_step(stmt) == SQLITE_ROW else { return ([], []) }
        let labelsRaw = columnText(stmt, 0) ?? ""
        let qrRaw = columnText(stmt, 1) ?? ""
        return (
            Self.decodeMetadataList(labelsRaw, legacySeparator: ","),
            Self.decodeMetadataList(qrRaw, legacySeparator: "\n")
        )
    }

    /// Metadata lists are stored as JSON so a value may itself contain the old
    /// separator (a multiline QR payload, a label with a comma). An empty list
    /// still stores as "" so the upsert's keep-existing rule is unchanged.
    private static func encodeMetadataList(_ values: [String]) -> String {
        guard !values.isEmpty,
              let data = try? JSONEncoder().encode(values),
              let text = String(data: data, encoding: .utf8) else {
            return ""
        }
        return text
    }

    private static func decodeMetadataList(_ raw: String, legacySeparator: Character) -> [String] {
        if raw.hasPrefix("["),
           let decoded = try? JSONDecoder().decode([String].self, from: Data(raw.utf8)) {
            return decoded
        }
        // Rows written before JSON storage joined values on the separator.
        return raw.split(separator: legacySeparator)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    public func spendingSummary(merchantFilter: String? = nil) throws -> SpendingSummaryReport {
        let receipts = try list(kind: .receipt, limit: 1500)
        let needle = merchantFilter?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        var total: Double = 0
        var matched: [(title: String, merchant: String?, amountText: String?, amountValue: Double, date: Date)] = []
        for rec in receipts {
            if !needle.isEmpty {
                let hay = "\(rec.title) \(rec.merchant ?? "") \(rec.summary) \(rec.rawText)".lowercased()
                if !hay.contains(needle) { continue }
            }
            let val = SemanticVectorEngine.parseDollarAmount(from: rec.amountText) ?? 0
            total += val
            matched.append((rec.title, rec.merchant, rec.amountText, val, rec.capturedAt))
        }
        matched.sort { $0.date > $1.date }
        return SpendingSummaryReport(
            receiptCount: matched.count,
            totalAmount: total,
            formattedTotal: SemanticVectorEngine.formatCurrency(total),
            topReceipts: Array(matched.prefix(12))
        )
    }

    public func computeInsights() throws -> MemoryGraphInsights {
        let handle = try ensureOpen()
        let baseStats = try stats()

        var receiptCount = 0
        var totalSpend: Double = 0
        var recStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "SELECT amount_text FROM memory_records WHERE kind = 'receipt';", -1, &recStmt, nil) == SQLITE_OK,
           let recStmt {
            defer { sqlite3_finalize(recStmt) }
            while sqlite3_step(recStmt) == SQLITE_ROW {
                receiptCount += 1
                if let amtStr = columnText(recStmt, 0),
                   let val = SemanticVectorEngine.parseDollarAmount(from: amtStr) {
                    totalSpend += val
                }
            }
        }

        let now = Date().addingTimeInterval(-86_400).timeIntervalSince1970
        let horizon = Date().addingTimeInterval(30 * 86_400).timeIntervalSince1970
        var upcomingDeadlinesCount = 0
        var dlStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "SELECT COUNT(*) FROM memory_records WHERE deadline_at IS NOT NULL AND deadline_at >= ? AND deadline_at <= ?;", -1, &dlStmt, nil) == SQLITE_OK,
           let dlStmt {
            defer { sqlite3_finalize(dlStmt) }
            sqlite3_bind_double(dlStmt, 1, now)
            sqlite3_bind_double(dlStmt, 2, horizon)
            if sqlite3_step(dlStmt) == SQLITE_ROW {
                upcomingDeadlinesCount = Int(sqlite3_column_int64(dlStmt, 0))
            }
        }

        var geoCount = 0
        var geoStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, "SELECT COUNT(*) FROM memory_records WHERE latitude IS NOT NULL AND longitude IS NOT NULL;", -1, &geoStmt, nil) == SQLITE_OK,
           let geoStmt {
            defer { sqlite3_finalize(geoStmt) }
            if sqlite3_step(geoStmt) == SQLITE_ROW {
                geoCount = Int(sqlite3_column_int64(geoStmt, 0))
            }
        }

        var visualCount = 0
        var vectorCount = 0
        var vecStmt: OpaquePointer?
        if sqlite3_prepare_v2(handle, """
            SELECT
                COALESCE(SUM(CASE WHEN feature_print IS NOT NULL OR visual_labels != '' THEN 1 ELSE 0 END), 0),
                COALESCE(SUM(CASE WHEN text_embedding IS NOT NULL THEN 1 ELSE 0 END), 0)
            FROM memory_vectors;
            """, -1, &vecStmt, nil) == SQLITE_OK,
           let vecStmt {
            defer { sqlite3_finalize(vecStmt) }
            if sqlite3_step(vecStmt) == SQLITE_ROW {
                visualCount = Int(sqlite3_column_int64(vecStmt, 0))
                vectorCount = Int(sqlite3_column_int64(vecStmt, 1))
            }
        }

        let fmAvailable = OnDeviceIntelligence.appleIntelligenceAvailable
        var activeModels: [String] = []
        if fmAvailable {
            activeModels.append("Apple Intelligence")
        }
        activeModels.append("Vision Neural Engine")
        if SemanticVectorEngine.isAvailable {
            activeModels.append("Semantic Vectors")
        }
        activeModels.append("Visual Similarity")

        return MemoryGraphInsights(
            totalCount: baseStats.totalCount,
            receiptCount: receiptCount,
            totalSpendAmount: totalSpend,
            totalSpendFormatted: SemanticVectorEngine.formatCurrency(totalSpend),
            placesCount: baseStats.placesCount,
            geoPlacesCount: geoCount,
            upcomingDeadlinesCount: upcomingDeadlinesCount,
            visualIndexedCount: visualCount,
            vectorIndexedCount: vectorCount,
            appleIntelligenceAvailable: fmAvailable,
            activeModels: activeModels
        )
    }

    public func updatePlaceName(id: String, placeName: String) throws {
        let handle = try ensureOpen()
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(handle, "UPDATE memory_records SET place_name = ? WHERE id = ? AND (place_name IS NULL OR place_name = '');", -1, &stmt, nil) == SQLITE_OK,
              let stmt else {
            return
        }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, 1, placeName)
        bindText(stmt, 2, id)
        if sqlite3_step(stmt) == SQLITE_DONE, sqlite3_changes(handle) > 0 {
            if let updated = try get(id: id) {
                try refreshFTS(handle: handle, record: updated)
            }
        }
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

    private func bindOptionalBlob(_ stmt: OpaquePointer, _ idx: Int32, _ value: Data?) {
        if let value, !value.isEmpty {
            _ = value.withUnsafeBytes { rawBuf in
                sqlite3_bind_blob(stmt, idx, rawBuf.baseAddress, Int32(value.count), sqliteTransient)
            }
        } else {
            sqlite3_bind_null(stmt, idx)
        }
    }

    private func columnBlob(_ stmt: OpaquePointer, _ idx: Int32) -> Data? {
        guard sqlite3_column_type(stmt, idx) != SQLITE_NULL,
              let bytes = sqlite3_column_blob(stmt, idx) else {
            return nil
        }
        let count = Int(sqlite3_column_bytes(stmt, idx))
        guard count > 0 else { return nil }
        return Data(bytes: bytes, count: count)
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

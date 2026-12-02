import CryptoKit
import Foundation

/// Lifecycle state of a resumable model download.
public enum LocalDownloadState: String, Codable, Sendable, Equatable {
    case idle
    case downloading
    case verifying
    case completed
    case cancelled
    case failed
}

/// Live progress update emitted during model download and SHA-256 verification.
public struct LocalDownloadProgress: Codable, Sendable, Equatable {
    public let modelId: String
    public let bytesDownloaded: Int64
    public let totalBytes: Int64
    public let percent: Double
    public let state: LocalDownloadState
    public let message: String?

    public init(
        modelId: String,
        bytesDownloaded: Int64,
        totalBytes: Int64,
        state: LocalDownloadState,
        message: String? = nil
    ) {
        self.modelId = modelId
        self.bytesDownloaded = max(0, bytesDownloaded)
        self.totalBytes = max(0, totalBytes)
        if totalBytes > 0 {
            self.percent = min(100.0, max(0.0, (Double(bytesDownloaded) / Double(totalBytes)) * 100.0))
        } else {
            self.percent = state == .completed ? 100.0 : 0.0
        }
        self.state = state
        self.message = message
    }
}

/// Errors thrown during local model download, verification, or storage management.
public enum LocalModelDownloadError: Error, LocalizedError, Sendable, Equatable {
    case unknownModel(String)
    case insufficientDiskSpace(requiredMb: Int64, availableMb: Int64)
    case httpFailure(statusCode: Int, url: String)
    case checksumMismatch(expected: String, actual: String)
    case fileSizeMismatch(expected: Int64, actual: Int64)
    case cancelled(String)
    case ioFailure(String)

    public var errorDescription: String? {
        switch self {
        case .unknownModel(let id):
            return "Unknown local model id: \(id)"
        case .insufficientDiskSpace(let req, let avail):
            return "Requires at least \(req) MB free storage (available: \(avail) MB)"
        case .httpFailure(let code, let url):
            return "Model download failed with HTTP \(code) for \(url)"
        case .checksumMismatch(let expected, let actual):
            return "SHA-256 mismatch: expected \(expected), got \(actual)"
        case .fileSizeMismatch(let expected, let actual):
            return "Model file size mismatch: expected \(expected) bytes, got \(actual) bytes"
        case .cancelled(let id):
            return "Download cancelled for model \(id)"
        case .ioFailure(let reason):
            return "Local model storage error: \(reason)"
        }
    }
}

/// Manages resumable `URLSession` GGUF downloads with live byte progress and streaming `CryptoKit.SHA256` verification.
public actor LocalModelDownloader {
    public typealias ProgressHandler = @Sendable (LocalDownloadProgress) async -> Void

    private let baseDirectory: URL
    private let session: URLSession
    private var activeTasks: [String: Task<URL, Error>] = [:]
    private var lastProgress: [String: LocalDownloadProgress] = [:]

    public init(
        baseDirectory: URL? = nil,
        session: URLSession? = nil
    ) {
        self.baseDirectory = baseDirectory ?? LocalLlmCatalog.defaultModelsDirectory()
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.default
            config.waitsForConnectivity = true
            config.timeoutIntervalForRequest = 60
            config.timeoutIntervalForResource = 60 * 60 * 6
            self.session = URLSession(configuration: config)
        }
    }

    /// Returns the most recently observed download progress for `modelId`, if any.
    public func progress(for modelId: String) -> LocalDownloadProgress? {
        lastProgress[modelId]
    }

    /// Returns all tracked download progress snapshots.
    public func allProgress() -> [String: LocalDownloadProgress] {
        lastProgress
    }

    /// Downloads (or resumes) the GGUF model identified by `modelId`, verifies its SHA-256 digest
    /// via streaming `CryptoKit.SHA256`, and atomically moves it into place under `baseDirectory`.
    @discardableResult
    public func download(
        modelId: String,
        enforceDiskCheck: Bool = true,
        onProgress: ProgressHandler? = nil
    ) async throws -> URL {
        guard let entry = LocalLlmCatalog.entry(id: modelId) else {
            throw LocalModelDownloadError.unknownModel(modelId)
        }
        return try await download(entry: entry, enforceDiskCheck: enforceDiskCheck, onProgress: onProgress)
    }

    /// Downloads (or resumes) a specific `LocalLlmCatalogEntry` with streaming SHA-256 verification.
    @discardableResult
    public func download(
        entry: LocalLlmCatalogEntry,
        enforceDiskCheck: Bool = true,
        onProgress: ProgressHandler? = nil
    ) async throws -> URL {
        let modelId = entry.id
        if let existingTask = activeTasks[modelId] {
            return try await existingTask.value
        }

        let finalURL = LocalLlmCatalog.modelFileURL(for: entry, baseDirectory: baseDirectory)
        let partialURL = LocalLlmCatalog.partialFileURL(for: entry, baseDirectory: baseDirectory)

        // If already installed and verified, return immediately.
        if FileManager.default.fileExists(atPath: finalURL.path) {
            if (try? Self.verifyFile(at: finalURL, expectedSHA256: entry.sha256, expectedSizeBytes: entry.sizeBytes)) != nil {
                let done = LocalDownloadProgress(
                    modelId: modelId,
                    bytesDownloaded: entry.sizeBytes,
                    totalBytes: entry.sizeBytes,
                    state: .completed,
                    message: "Already installed and verified"
                )
                lastProgress[modelId] = done
                await onProgress?(done)
                return finalURL
            }
            // Corrupt final file — remove before re-downloading.
            try? FileManager.default.removeItem(at: finalURL)
        }

        if enforceDiskCheck {
            let existingPartial = Self.fileSize(at: partialURL)
            let remainingBytes = max(0, entry.sizeBytes - existingPartial)
            let mib: Int64 = 1024 * 1024
            let requiredMb = max(256, ((remainingBytes + mib - 1) / mib) + LocalLlmCatalog.diskHeadroomMb)
            let availableMb = LocalLlmCatalog.availableDiskSpaceMb(at: baseDirectory)
            if availableMb > 0 && availableMb < requiredMb {
                throw LocalModelDownloadError.insufficientDiskSpace(requiredMb: requiredMb, availableMb: availableMb)
            }
        }

        let urlSession = self.session
        let task = Task<URL, Error> {
            try FileManager.default.createDirectory(
                at: finalURL.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )

            var resumeOffset = Self.fileSize(at: partialURL)
            if resumeOffset > entry.sizeBytes {
                try? FileManager.default.removeItem(at: partialURL)
                resumeOffset = 0
            }

            if resumeOffset < entry.sizeBytes {
                var request = URLRequest(url: entry.url)
                request.httpMethod = "GET"
                if resumeOffset > 0 {
                    request.setValue("bytes=\(resumeOffset)-", forHTTPHeaderField: "Range")
                }

                let (asyncBytes, response) = try await urlSession.bytes(for: request)
                guard let httpResponse = response as? HTTPURLResponse else {
                    throw LocalModelDownloadError.httpFailure(statusCode: 0, url: entry.url.absoluteString)
                }

                let statusCode = httpResponse.statusCode
                if statusCode == 416 && resumeOffset >= entry.sizeBytes {
                    // Range not satisfiable because we already hold all bytes; proceed to verify.
                } else if statusCode == 206 {
                    // Resuming from existing offset.
                } else if (200...299).contains(statusCode) {
                    // Server ignored Range header and returned full stream; truncate partial file.
                    if resumeOffset > 0 {
                        try? FileManager.default.removeItem(at: partialURL)
                        resumeOffset = 0
                    }
                } else {
                    throw LocalModelDownloadError.httpFailure(statusCode: statusCode, url: entry.url.absoluteString)
                }

                if statusCode != 416 {
                    if !FileManager.default.fileExists(atPath: partialURL.path) {
                        FileManager.default.createFile(atPath: partialURL.path, contents: nil)
                    }
                    let handle = try FileHandle(forWritingTo: partialURL)
                    defer { try? handle.close() }

                    if resumeOffset > 0 {
                        try handle.seekToEnd()
                    } else {
                        try handle.truncate(atOffset: 0)
                    }

                    var writtenBytes = resumeOffset
                    var buffer = Data()
                    buffer.reserveCapacity(256 * 1024)
                    var lastEmittedBytes = writtenBytes
                    let emitStep: Int64 = max(256 * 1024, entry.sizeBytes / 200)

                    let initial = LocalDownloadProgress(
                        modelId: modelId,
                        bytesDownloaded: writtenBytes,
                        totalBytes: entry.sizeBytes,
                        state: .downloading
                    )
                    await self.recordProgress(initial, handler: onProgress)

                    for try await byte in asyncBytes {
                        if Task.isCancelled {
                            if !buffer.isEmpty {
                                try handle.write(contentsOf: buffer)
                                buffer.removeAll(keepingCapacity: false)
                            }
                            throw LocalModelDownloadError.cancelled(modelId)
                        }
                        buffer.append(byte)
                        if buffer.count >= 256 * 1024 {
                            try handle.write(contentsOf: buffer)
                            writtenBytes += Int64(buffer.count)
                            buffer.removeAll(keepingCapacity: true)

                            if writtenBytes - lastEmittedBytes >= emitStep {
                                lastEmittedBytes = writtenBytes
                                let update = LocalDownloadProgress(
                                    modelId: modelId,
                                    bytesDownloaded: writtenBytes,
                                    totalBytes: entry.sizeBytes,
                                    state: .downloading
                                )
                                await self.recordProgress(update, handler: onProgress)
                            }
                        }
                    }

                    if !buffer.isEmpty {
                        try handle.write(contentsOf: buffer)
                        writtenBytes += Int64(buffer.count)
                        buffer.removeAll(keepingCapacity: false)
                    }

                    let endDownload = LocalDownloadProgress(
                        modelId: modelId,
                        bytesDownloaded: writtenBytes,
                        totalBytes: entry.sizeBytes,
                        state: .verifying,
                        message: "Verifying SHA-256 digest"
                    )
                    await self.recordProgress(endDownload, handler: onProgress)
                }
            } else {
                let verifying = LocalDownloadProgress(
                    modelId: modelId,
                    bytesDownloaded: resumeOffset,
                    totalBytes: entry.sizeBytes,
                    state: .verifying,
                    message: "Verifying SHA-256 digest"
                )
                await self.recordProgress(verifying, handler: onProgress)
            }

            if Task.isCancelled {
                throw LocalModelDownloadError.cancelled(modelId)
            }

            do {
                try Self.verifyFile(
                    at: partialURL,
                    expectedSHA256: entry.sha256,
                    expectedSizeBytes: entry.sizeBytes
                )
            } catch {
                // Corrupt partial file: delete so the next download starts fresh.
                try? FileManager.default.removeItem(at: partialURL)
                throw error
            }

            if FileManager.default.fileExists(atPath: finalURL.path) {
                try FileManager.default.removeItem(at: finalURL)
            }
            try FileManager.default.moveItem(at: partialURL, to: finalURL)

            let completed = LocalDownloadProgress(
                modelId: modelId,
                bytesDownloaded: entry.sizeBytes,
                totalBytes: entry.sizeBytes,
                state: .completed,
                message: "Verified and ready"
            )
            await self.recordProgress(completed, handler: onProgress)
            return finalURL
        }

        activeTasks[modelId] = task
        defer { activeTasks[modelId] = nil }

        do {
            return try await task.value
        } catch let err as LocalModelDownloadError {
            if case .cancelled = err {
                let bytes = Self.fileSize(at: partialURL)
                let cancelled = LocalDownloadProgress(
                    modelId: modelId,
                    bytesDownloaded: bytes,
                    totalBytes: entry.sizeBytes,
                    state: .cancelled,
                    message: "Download paused; partial file kept for resume"
                )
                lastProgress[modelId] = cancelled
                await onProgress?(cancelled)
            } else {
                let bytes = Self.fileSize(at: partialURL)
                let failed = LocalDownloadProgress(
                    modelId: modelId,
                    bytesDownloaded: bytes,
                    totalBytes: entry.sizeBytes,
                    state: .failed,
                    message: err.localizedDescription
                )
                lastProgress[modelId] = failed
                await onProgress?(failed)
            }
            throw err
        } catch is CancellationError {
            let bytes = Self.fileSize(at: partialURL)
            let cancelled = LocalDownloadProgress(
                modelId: modelId,
                bytesDownloaded: bytes,
                totalBytes: entry.sizeBytes,
                state: .cancelled,
                message: "Download paused; partial file kept for resume"
            )
            lastProgress[modelId] = cancelled
            await onProgress?(cancelled)
            throw LocalModelDownloadError.cancelled(modelId)
        } catch {
            let bytes = Self.fileSize(at: partialURL)
            let failed = LocalDownloadProgress(
                modelId: modelId,
                bytesDownloaded: bytes,
                totalBytes: entry.sizeBytes,
                state: .failed,
                message: error.localizedDescription
            )
            lastProgress[modelId] = failed
            await onProgress?(failed)
            throw error
        }
    }

    /// Cancels an active download while preserving partial bytes on disk for later resume.
    @discardableResult
    public func cancelDownload(modelId: String) -> Bool {
        guard let task = activeTasks[modelId] else {
            return false
        }
        task.cancel()
        activeTasks[modelId] = nil
        return true
    }

    /// Cancels any active download and removes both verified and partial model files from disk.
    public func delete(modelId: String) throws {
        guard let entry = LocalLlmCatalog.entry(id: modelId) else {
            throw LocalModelDownloadError.unknownModel(modelId)
        }
        cancelDownload(modelId: modelId)
        let modelDir = LocalLlmCatalog.modelDirectory(for: entry, baseDirectory: baseDirectory)
        if FileManager.default.fileExists(atPath: modelDir.path) {
            try FileManager.default.removeItem(at: modelDir)
        }
        lastProgress[modelId] = nil
    }

    // MARK: - Streaming SHA-256 Verification

    /// Computes a lowercase hexadecimal SHA-256 digest by streaming the file in 1 MiB chunks.
    public static func computeSHA256(fileURL: URL, chunkSize: Int = 1024 * 1024) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }

        var hasher = SHA256()
        while true {
            let chunk: Data?
            do {
                chunk = try handle.read(upToCount: chunkSize)
            } catch {
                throw LocalModelDownloadError.ioFailure(error.localizedDescription)
            }
            guard let data = chunk, !data.isEmpty else { break }
            hasher.update(data: data)
        }
        let digest = hasher.finalize()
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    /// Verifies file size (if specified) and streaming SHA-256 digest against the pinned catalog hash.
    public static func verifyFile(
        at fileURL: URL,
        expectedSHA256: String,
        expectedSizeBytes: Int64? = nil
    ) throws {
        let actualSize = fileSize(at: fileURL)
        if let expectedSizeBytes, expectedSizeBytes > 0, actualSize != expectedSizeBytes {
            throw LocalModelDownloadError.fileSizeMismatch(expected: expectedSizeBytes, actual: actualSize)
        }
        let actualDigest = try computeSHA256(fileURL: fileURL)
        let normalizedExpected = expectedSHA256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard actualDigest == normalizedExpected else {
            throw LocalModelDownloadError.checksumMismatch(expected: normalizedExpected, actual: actualDigest)
        }
    }

    private func recordProgress(_ progress: LocalDownloadProgress, handler: ProgressHandler?) async {
        lastProgress[progress.modelId] = progress
        await handler?(progress)
    }

    private static func fileSize(at url: URL) -> Int64 {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? NSNumber else {
            return 0
        }
        return size.int64Value
    }
}

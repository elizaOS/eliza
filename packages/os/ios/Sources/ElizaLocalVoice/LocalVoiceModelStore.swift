import CryptoKit
import Foundation

/// Lifecycle state of a resumable voice model download.
public enum LocalVoiceDownloadState: String, Codable, Sendable, Equatable {
    case idle
    case downloading
    case verifying
    case compilingLexicon
    case completed
    case cancelled
    case failed
}

/// Progress update emitted while downloading and verifying neural voice assets.
public struct LocalVoiceDownloadProgress: Codable, Sendable, Equatable {
    public let assetId: String
    public let bytesDownloaded: Int64
    public let totalBytes: Int64
    public let percent: Double
    public let state: LocalVoiceDownloadState
    public let message: String?

    public init(
        assetId: String,
        bytesDownloaded: Int64,
        totalBytes: Int64,
        state: LocalVoiceDownloadState,
        message: String? = nil
    ) {
        self.assetId = assetId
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

/// Errors thrown by `LocalVoiceModelStore`.
public enum LocalVoiceModelStoreError: Error, LocalizedError, Sendable, Equatable {
    case unknownVoicePreset(String)
    case missingDownloadURL(String)
    case httpFailure(statusCode: Int, url: String)
    case checksumMismatch(assetId: String, expected: String, actual: String)
    case fileSizeMismatch(assetId: String, expected: Int64, actual: Int64)
    case cancelled(String)
    case ioFailure(String)

    public var errorDescription: String? {
        switch self {
        case .unknownVoicePreset(let id):
            return "Unknown local voice preset: \(id)"
        case .missingDownloadURL(let id):
            return "Asset '\(id)' does not have a public download URL; stage a local GGUF file instead."
        case .httpFailure(let code, let url):
            return "Download failed with HTTP \(code) for \(url)"
        case .checksumMismatch(let id, let expected, let actual):
            return "SHA-256 mismatch for \(id): expected \(expected), got \(actual)"
        case .fileSizeMismatch(let id, let expected, let actual):
            return "Size mismatch for \(id): expected \(expected) bytes, got \(actual) bytes"
        case .cancelled(let id):
            return "Download cancelled for \(id)"
        case .ioFailure(let msg):
            return "Voice model store error: \(msg)"
        }
    }
}

/// Manages resumable SHA-256 verified downloads and local storage for Kokoro-82M,
/// Paradee-8M, Misaki G2P lexicon (`misaki-en-us.lex`), and Silero VAD v5.
public actor LocalVoiceModelStore {
    public typealias ProgressHandler = @Sendable (LocalVoiceDownloadProgress) async -> Void

    public let baseDirectory: URL
    private let session: URLSession
    private var activeDownloads: [String: Task<URL, Error>] = [:]
    private var latestProgress: [String: LocalVoiceDownloadProgress] = [:]

    public init(
        baseDirectory: URL? = nil,
        session: URLSession? = nil
    ) {
        self.baseDirectory = baseDirectory ?? LocalVoiceCatalog.defaultStorageDirectory()
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.default
            config.waitsForConnectivity = true
            config.timeoutIntervalForRequest = 60
            config.timeoutIntervalForResource = 60 * 60
            self.session = URLSession(configuration: config)
        }
    }

    public func progress(for assetId: String) -> LocalVoiceDownloadProgress? {
        latestProgress[assetId]
    }

    /// Cancels an active download for `assetId`, preserving `.partial` bytes for later resume.
    public func cancelDownload(assetId: String) {
        activeDownloads[assetId]?.cancel()
        activeDownloads[assetId] = nil
    }

    /// Returns true if Silero VAD v5 GGUF is present on disk with non-zero bytes.
    public func isSileroVadInstalled() -> Bool {
        let url = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.sileroVadV5, baseDirectory: baseDirectory)
        return Self.fileSize(at: url) == LocalVoiceCatalog.sileroVadV5.sizeBytes
    }

    /// Returns true if Kokoro-82M GGUF, requested voice `.bin`, and compiled `misaki-en-us.lex` are installed.
    public func isKokoroBundleInstalled(voiceId: String = LocalVoiceCatalog.defaultVoiceId) -> Bool {
        guard let preset = LocalVoiceCatalog.kokoroVoice(id: voiceId), let voiceAsset = preset.asset else {
            return false
        }
        let modelURL = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.kokoro82mV10, baseDirectory: baseDirectory)
        let voiceURL = LocalVoiceCatalog.fileURL(for: voiceAsset, baseDirectory: baseDirectory)
        let lexURL = LocalVoiceCatalog.compiledMisakiLexiconURL(baseDirectory: baseDirectory)
        return Self.fileSize(at: modelURL) == LocalVoiceCatalog.kokoro82mV10.sizeBytes
            && Self.fileSize(at: voiceURL) == voiceAsset.sizeBytes
            && Self.fileSize(at: lexURL) == LocalVoiceCatalog.compiledMisakiLexiconSizeBytes
    }

    /// Downloads (or resumes) and SHA-256 verifies a single pinned voice asset.
    @discardableResult
    public func ensureAsset(
        _ asset: LocalVoiceAsset,
        onProgress: ProgressHandler? = nil
    ) async throws -> URL {
        if let existing = activeDownloads[asset.id] {
            return try await existing.value
        }

        let finalURL = LocalVoiceCatalog.fileURL(for: asset, baseDirectory: baseDirectory)
        let partialURL = finalURL.appendingPathExtension("partial")

        if FileManager.default.fileExists(atPath: finalURL.path) {
            if (try? Self.verifyFile(
                at: finalURL,
                assetId: asset.id,
                expectedSHA256: asset.sha256,
                expectedSizeBytes: asset.sizeBytes
            )) != nil {
                let done = LocalVoiceDownloadProgress(
                    assetId: asset.id,
                    bytesDownloaded: asset.sizeBytes,
                    totalBytes: asset.sizeBytes,
                    state: .completed,
                    message: "Already installed and SHA-256 verified"
                )
                latestProgress[asset.id] = done
                await onProgress?(done)
                return finalURL
            }
            try? FileManager.default.removeItem(at: finalURL)
        }

        guard let remoteURL = asset.url else {
            throw LocalVoiceModelStoreError.missingDownloadURL(asset.id)
        }

        let session = self.session
        let forwardProgress: @Sendable (LocalVoiceDownloadProgress) async -> Void = { [weak self] progress in
            await self?.recordProgress(progress)
            await onProgress?(progress)
        }
        let task = Task<URL, Error> {
            try await Self.downloadWithResume(
                asset: asset,
                remoteURL: remoteURL,
                partialURL: partialURL,
                finalURL: finalURL,
                session: session,
                onProgress: forwardProgress
            )
        }
        activeDownloads[asset.id] = task

        do {
            let result = try await task.value
            activeDownloads[asset.id] = nil
            return result
        } catch {
            activeDownloads[asset.id] = nil
            if Task.isCancelled || error is CancellationError {
                let partialBytes = Self.fileSize(at: partialURL)
                let cancelled = LocalVoiceDownloadProgress(
                    assetId: asset.id,
                    bytesDownloaded: partialBytes,
                    totalBytes: asset.sizeBytes,
                    state: .cancelled,
                    message: "Download paused"
                )
                latestProgress[asset.id] = cancelled
                await onProgress?(cancelled)
                throw LocalVoiceModelStoreError.cancelled(asset.id)
            }
            let failed = LocalVoiceDownloadProgress(
                assetId: asset.id,
                bytesDownloaded: Self.fileSize(at: partialURL),
                totalBytes: asset.sizeBytes,
                state: .failed,
                message: error.localizedDescription
            )
            latestProgress[asset.id] = failed
            await onProgress?(failed)
            throw error
        }
    }

    /// Ensures `silero-vad-v5.gguf` (620 KB, MIT) is downloaded and SHA-256 verified.
    @discardableResult
    public func ensureSileroVad(onProgress: ProgressHandler? = nil) async throws -> URL {
        try await ensureAsset(LocalVoiceCatalog.sileroVadV5, onProgress: onProgress)
    }

    /// Ensures Apache-2.0 `misaki-en-us.lex` is present and SHA-256 verified,
    /// downloading pinned `us_gold.json` + `us_silver.json` and compiling deterministically on-device if needed.
    @discardableResult
    public func ensureMisakiLexicon(onProgress: ProgressHandler? = nil) async throws -> URL {
        let lexURL = LocalVoiceCatalog.compiledMisakiLexiconURL(baseDirectory: baseDirectory)
        if FileManager.default.fileExists(atPath: lexURL.path) {
            if (try? Self.verifyFile(
                at: lexURL,
                assetId: "misaki-en-us.lex",
                expectedSHA256: LocalVoiceCatalog.compiledMisakiLexiconSHA256,
                expectedSizeBytes: LocalVoiceCatalog.compiledMisakiLexiconSizeBytes
            )) != nil {
                return lexURL
            }
            try? FileManager.default.removeItem(at: lexURL)
        }

        let goldURL = try await ensureAsset(LocalVoiceCatalog.misakiGoldJson, onProgress: onProgress)
        let silverURL = try await ensureAsset(LocalVoiceCatalog.misakiSilverJson, onProgress: onProgress)

        let compiling = LocalVoiceDownloadProgress(
            assetId: "misaki-en-us.lex",
            bytesDownloaded: 0,
            totalBytes: LocalVoiceCatalog.compiledMisakiLexiconSizeBytes,
            state: .compilingLexicon,
            message: "Compiling Apache-2.0 Misaki EN-US lexicon"
        )
        latestProgress["misaki-en-us.lex"] = compiling
        await onProgress?(compiling)

        try MisakiLexiconCompiler.compileFiles(
            goldURL: goldURL,
            silverURL: silverURL,
            outputURL: lexURL,
            expectedOutputSHA256: LocalVoiceCatalog.compiledMisakiLexiconSHA256
        )

        let done = LocalVoiceDownloadProgress(
            assetId: "misaki-en-us.lex",
            bytesDownloaded: LocalVoiceCatalog.compiledMisakiLexiconSizeBytes,
            totalBytes: LocalVoiceCatalog.compiledMisakiLexiconSizeBytes,
            state: .completed,
            message: "Compiled and SHA-256 verified misaki-en-us.lex"
        )
        latestProgress["misaki-en-us.lex"] = done
        await onProgress?(done)
        return lexURL
    }

    /// Ensures the full Kokoro-82M neural TTS bundle (model GGUF + voice `.bin` + `misaki-en-us.lex`)
    /// is downloaded, compiled, and SHA-256 verified.
    @discardableResult
    public func ensureKokoroBundle(
        voiceId: String = LocalVoiceCatalog.defaultVoiceId,
        onProgress: ProgressHandler? = nil
    ) async throws -> LocalTtsBundlePaths {
        guard let preset = LocalVoiceCatalog.kokoroVoice(id: voiceId),
              let voiceAsset = preset.asset else {
            throw LocalVoiceModelStoreError.unknownVoicePreset(voiceId)
        }

        let lexURL = try await ensureMisakiLexicon(onProgress: onProgress)
        let voiceURL = try await ensureAsset(voiceAsset, onProgress: onProgress)
        let modelURL = try await ensureAsset(LocalVoiceCatalog.kokoro82mV10, onProgress: onProgress)

        return LocalTtsBundlePaths(
            engine: .kokoro,
            voiceId: preset.id,
            modelURL: modelURL,
            voicePathOrName: voiceURL.path,
            lexiconURL: lexURL
        )
    }

    /// Stages a locally available Paradee-8M GGUF alongside the verified Misaki lexicon.
    @discardableResult
    public func stageLocalParadeeBundle(
        ggufURL: URL,
        voiceName: String = LocalVoiceCatalog.defaultVoiceId,
        verifyPinnedV12Checksum: Bool = false,
        onProgress: ProgressHandler? = nil
    ) async throws -> LocalTtsBundlePaths {
        let lexURL = try await ensureMisakiLexicon(onProgress: onProgress)
        let destURL = LocalVoiceCatalog.fileURL(for: LocalVoiceCatalog.paradee8mV12, baseDirectory: baseDirectory)
        let fm = FileManager.default
        if ggufURL.standardizedFileURL != destURL.standardizedFileURL {
            try fm.createDirectory(at: destURL.deletingLastPathComponent(), withIntermediateDirectories: true)
            if fm.fileExists(atPath: destURL.path) {
                try fm.removeItem(at: destURL)
            }
            try fm.copyItem(at: ggufURL, to: destURL)
        }
        if verifyPinnedV12Checksum {
            try Self.verifyFile(
                at: destURL,
                assetId: LocalVoiceCatalog.paradee8mV12.id,
                expectedSHA256: LocalVoiceCatalog.paradee8mV12.sha256,
                expectedSizeBytes: LocalVoiceCatalog.paradee8mV12.sizeBytes
            )
        }
        return LocalTtsBundlePaths(
            engine: .paradee,
            voiceId: voiceName,
            modelURL: destURL,
            voicePathOrName: voiceName,
            lexiconURL: lexURL
        )
    }

    /// Deletes all downloaded voice artifacts under `baseDirectory`.
    public func deleteAll() throws {
        for (_, task) in activeDownloads {
            task.cancel()
        }
        activeDownloads.removeAll()
        latestProgress.removeAll()
        if FileManager.default.fileExists(atPath: baseDirectory.path) {
            try FileManager.default.removeItem(at: baseDirectory)
        }
    }

    /// Streaming `CryptoKit.SHA256` file verification (constant memory footprint).
    public static func verifyFile(
        at url: URL,
        assetId: String,
        expectedSHA256: String,
        expectedSizeBytes: Int64? = nil
    ) throws {
        let actualSize = fileSize(at: url)
        if let expectedSize = expectedSizeBytes, expectedSize > 0, actualSize != expectedSize {
            throw LocalVoiceModelStoreError.fileSizeMismatch(
                assetId: assetId,
                expected: expectedSize,
                actual: actualSize
            )
        }

        let handle: FileHandle
        do {
            handle = try FileHandle(forReadingFrom: url)
        } catch {
            throw LocalVoiceModelStoreError.ioFailure("Failed to open \(url.path): \(error.localizedDescription)")
        }
        defer { try? handle.close() }

        var hasher = SHA256()
        while true {
            let chunk: Data?
            do {
                chunk = try handle.read(upToCount: 1024 * 1024)
            } catch {
                throw LocalVoiceModelStoreError.ioFailure("Failed reading \(url.path): \(error.localizedDescription)")
            }
            guard let data = chunk, !data.isEmpty else { break }
            hasher.update(data: data)
        }

        let actualHash = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        let normalizedExpected = expectedSHA256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard actualHash == normalizedExpected else {
            throw LocalVoiceModelStoreError.checksumMismatch(
                assetId: assetId,
                expected: normalizedExpected,
                actual: actualHash
            )
        }
    }

    // MARK: - Private

    private func recordProgress(_ progress: LocalVoiceDownloadProgress) {
        latestProgress[progress.assetId] = progress
    }

    private static func fileSize(at url: URL) -> Int64 {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? NSNumber else {
            return 0
        }
        return size.int64Value
    }

    private static func downloadWithResume(
        asset: LocalVoiceAsset,
        remoteURL: URL,
        partialURL: URL,
        finalURL: URL,
        session: URLSession,
        onProgress: @escaping @Sendable (LocalVoiceDownloadProgress) async -> Void
    ) async throws -> URL {
        let fm = FileManager.default
        try fm.createDirectory(at: finalURL.deletingLastPathComponent(), withIntermediateDirectories: true)

        var existingBytes = fileSize(at: partialURL)
        if existingBytes > asset.sizeBytes {
            try? fm.removeItem(at: partialURL)
            existingBytes = 0
        }

        var request = URLRequest(url: remoteURL)
        request.httpMethod = "GET"
        request.setValue("ElizaLocalVoice/1.0", forHTTPHeaderField: "User-Agent")
        if existingBytes > 0 {
            request.setValue("bytes=\(existingBytes)-", forHTTPHeaderField: "Range")
        }

        await onProgress(LocalVoiceDownloadProgress(
            assetId: asset.id,
            bytesDownloaded: existingBytes,
            totalBytes: asset.sizeBytes,
            state: .downloading,
            message: existingBytes > 0 ? "Resuming download" : "Starting download"
        ))

        let (asyncBytes, response) = try await session.bytes(for: request)
        guard let http = response as? HTTPURLResponse else {
            throw LocalVoiceModelStoreError.ioFailure("Non-HTTP response for \(remoteURL.absoluteString)")
        }

        let isResumed: Bool
        switch http.statusCode {
        case 206:
            isResumed = true
        case 200:
            isResumed = false
            existingBytes = 0
            try? fm.removeItem(at: partialURL)
        case 416:
            // Partial file may already hold all bytes; verify below.
            isResumed = true
        default:
            throw LocalVoiceModelStoreError.httpFailure(statusCode: http.statusCode, url: remoteURL.absoluteString)
        }

        if http.statusCode != 416 {
            if !isResumed || !fm.fileExists(atPath: partialURL.path) {
                fm.createFile(atPath: partialURL.path, contents: nil)
            }
            let handle = try FileHandle(forWritingTo: partialURL)
            defer { try? handle.close() }
            if isResumed {
                try handle.seekToEnd()
            } else {
                try handle.truncate(atOffset: 0)
            }

            var buffer = Data()
            buffer.reserveCapacity(256 * 1024)
            var downloaded = existingBytes
            var lastReportedBytes = existingBytes

            for try await byte in asyncBytes {
                if Task.isCancelled {
                    if !buffer.isEmpty {
                        try handle.write(contentsOf: buffer)
                    }
                    throw CancellationError()
                }
                buffer.append(byte)
                if buffer.count >= 256 * 1024 {
                    try handle.write(contentsOf: buffer)
                    downloaded += Int64(buffer.count)
                    buffer.removeAll(keepingCapacity: true)
                    if downloaded - lastReportedBytes >= 512 * 1024 || downloaded >= asset.sizeBytes {
                        lastReportedBytes = downloaded
                        await onProgress(LocalVoiceDownloadProgress(
                            assetId: asset.id,
                            bytesDownloaded: downloaded,
                            totalBytes: asset.sizeBytes,
                            state: .downloading,
                            message: "Downloading \(asset.displayName)"
                        ))
                    }
                }
            }
            if !buffer.isEmpty {
                try handle.write(contentsOf: buffer)
                downloaded += Int64(buffer.count)
            }
            try handle.synchronize()
        }

        await onProgress(LocalVoiceDownloadProgress(
            assetId: asset.id,
            bytesDownloaded: asset.sizeBytes,
            totalBytes: asset.sizeBytes,
            state: .verifying,
            message: "Verifying SHA-256 checksum"
        ))

        do {
            try verifyFile(
                at: partialURL,
                assetId: asset.id,
                expectedSHA256: asset.sha256,
                expectedSizeBytes: asset.sizeBytes
            )
        } catch {
            try? fm.removeItem(at: partialURL)
            throw error
        }

        if fm.fileExists(atPath: finalURL.path) {
            try fm.removeItem(at: finalURL)
        }
        try fm.moveItem(at: partialURL, to: finalURL)

        await onProgress(LocalVoiceDownloadProgress(
            assetId: asset.id,
            bytesDownloaded: asset.sizeBytes,
            totalBytes: asset.sizeBytes,
            state: .completed,
            message: "Verified \(asset.displayName)"
        ))
        return finalURL
    }
}

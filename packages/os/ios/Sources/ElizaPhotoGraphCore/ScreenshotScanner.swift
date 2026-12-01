import CryptoKit
import Foundation
import ImageIO
import Photos
import UIKit
import Vision
import ElizaMemoryGraphCore

public struct PickedPhotoInput: Sendable {
    public let id: String?
    public let imageData: Data
    public let capturedAt: Date?
    public let latitude: Double?
    public let longitude: Double?
    public let isScreenshot: Bool

    public init(
        id: String? = nil,
        imageData: Data,
        capturedAt: Date? = nil,
        latitude: Double? = nil,
        longitude: Double? = nil,
        isScreenshot: Bool = false
    ) {
        self.id = id
        self.imageData = imageData
        self.capturedAt = capturedAt
        self.latitude = latitude
        self.longitude = longitude
        self.isScreenshot = isScreenshot
    }
}

public struct ScreenshotScanProgress: Sendable, Equatable {
    public let totalInLibrary: Int
    public let batchTotal: Int
    public let scannedInBatch: Int
    public let newlyIndexed: Int
    public let skippedInBatch: Int
    public let remainingUnindexed: Int
    public let isScanning: Bool
    public let statusText: String
    public let wasCancelled: Bool

    public var totalAssets: Int { totalInLibrary }
    public var scannedAssets: Int { scannedInBatch }

    public init(
        totalInLibrary: Int,
        batchTotal: Int,
        scannedInBatch: Int,
        newlyIndexed: Int,
        skippedInBatch: Int = 0,
        remainingUnindexed: Int,
        isScanning: Bool,
        statusText: String,
        wasCancelled: Bool = false
    ) {
        self.totalInLibrary = totalInLibrary
        self.batchTotal = batchTotal
        self.scannedInBatch = scannedInBatch
        self.newlyIndexed = newlyIndexed
        self.skippedInBatch = skippedInBatch
        self.remainingUnindexed = remainingUnindexed
        self.isScanning = isScanning
        self.statusText = statusText
        self.wasCancelled = wasCancelled
    }
}

public struct ScreenshotScanBatchPlan: Sendable, Equatable {
    public let totalInLibrary: Int
    public let alreadyProcessedCount: Int
    public let batchIDs: [String]
    public let remainingAfterBatch: Int

    public init(
        totalInLibrary: Int,
        alreadyProcessedCount: Int,
        batchIDs: [String],
        remainingAfterBatch: Int
    ) {
        self.totalInLibrary = totalInLibrary
        self.alreadyProcessedCount = alreadyProcessedCount
        self.batchIDs = batchIDs
        self.remainingAfterBatch = remainingAfterBatch
    }
}

public struct ScreenshotLibraryOverview: Sendable, Equatable {
    public let authorizationStatus: PHAuthorizationStatus
    public let totalInLibrary: Int
    public let indexedCount: Int
    public let skippedCount: Int
    public let remainingUnindexed: Int

    public init(
        authorizationStatus: PHAuthorizationStatus,
        totalInLibrary: Int,
        indexedCount: Int,
        skippedCount: Int,
        remainingUnindexed: Int
    ) {
        self.authorizationStatus = authorizationStatus
        self.totalInLibrary = totalInLibrary
        self.indexedCount = indexedCount
        self.skippedCount = skippedCount
        self.remainingUnindexed = remainingUnindexed
    }
}

private final class AtomicScanControl: @unchecked Sendable {
    private let lock = NSLock()
    private var scanning = false
    private var cancelRequested = false
    private var latestProgress: ScreenshotScanProgress?

    var isScanning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return scanning
    }

    var isCancelled: Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelRequested
    }

    var currentProgress: ScreenshotScanProgress? {
        lock.lock()
        defer { lock.unlock() }
        return latestProgress
    }

    func setProgress(_ progress: ScreenshotScanProgress) {
        lock.lock()
        latestProgress = progress
        lock.unlock()
    }

    func beginScan() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if scanning { return false }
        scanning = true
        cancelRequested = false
        latestProgress = nil
        return true
    }

    func requestCancel() {
        lock.lock()
        cancelRequested = true
        lock.unlock()
    }

    func endScan() {
        lock.lock()
        scanning = false
        cancelRequested = false
        latestProgress = nil
        lock.unlock()
    }
}

public actor ScreenshotScanner {
    public static let shared = ScreenshotScanner()

    private let control = AtomicScanControl()
    private var sessionTimedOutIDs: Set<String> = []

    public init() {}

    public nonisolated var isScanningActive: Bool {
        control.isScanning
    }

    public nonisolated var currentScanProgress: ScreenshotScanProgress? {
        control.currentProgress
    }

    public nonisolated func cancelScan() {
        control.requestCancel()
    }

    public nonisolated func authorizationStatus() -> PHAuthorizationStatus {
        PHPhotoLibrary.authorizationStatus(for: .readWrite)
    }

    public func requestAuthorization() async -> PHAuthorizationStatus {
        let status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        if status == .authorized || status == .limited {
            await MainActor.run {
                PhotoLibraryChangeRelay.shared.ensureRegistered()
            }
        }
        return status
    }

    public func resetSkippedAssets(database: MemoryGraphDatabase = .shared) async {
        sessionTimedOutIDs.removeAll()
        try? await database.clearSkippedAssets()
    }

    public static func planBatch(
        libraryAssetIDs: [String],
        indexedIDs: Set<String>,
        skippedIDs: Set<String>,
        batchSize: Int = 40
    ) -> ScreenshotScanBatchPlan {
        let processed = indexedIDs.union(skippedIDs)
        let unindexed = libraryAssetIDs.filter { !processed.contains($0) }
        let effectiveLimit = batchSize <= 0 ? unindexed.count : batchSize
        let batch = Array(unindexed.prefix(effectiveLimit))
        let remaining = max(0, unindexed.count - batch.count)
        return ScreenshotScanBatchPlan(
            totalInLibrary: libraryAssetIDs.count,
            alreadyProcessedCount: libraryAssetIDs.count - unindexed.count,
            batchIDs: batch,
            remainingAfterBatch: remaining
        )
    }

    public nonisolated func libraryOverview(
        screenshotsOnly: Bool = true,
        database: MemoryGraphDatabase = .shared
    ) async -> ScreenshotLibraryOverview {
        let status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        let indexedIDs = (try? await database.indexedAssetIDs()) ?? []
        let skippedIDs = (try? await database.skippedAssetIDs()) ?? []
        guard status == .authorized || status == .limited else {
            return ScreenshotLibraryOverview(
                authorizationStatus: status,
                totalInLibrary: 0,
                indexedCount: indexedIDs.count,
                skippedCount: skippedIDs.count,
                remainingUnindexed: 0
            )
        }
        await MainActor.run {
            PhotoLibraryChangeRelay.shared.ensureRegistered()
        }

        if control.isScanning, let live = control.currentProgress, live.totalInLibrary > 0 {
            return ScreenshotLibraryOverview(
                authorizationStatus: status,
                totalInLibrary: live.totalInLibrary,
                indexedCount: indexedIDs.count,
                skippedCount: skippedIDs.count,
                remainingUnindexed: live.remainingUnindexed
            )
        }

        let processed = indexedIDs.union(skippedIDs)
        let counts: (total: Int, remaining: Int) = await Task.detached(priority: .utility) {
            let fetchResult = Self.fetchLibraryAssets(screenshotsOnly: screenshotsOnly)
            let total = fetchResult.count
            var remaining = 0
            let chunk = 512
            var start = 0
            while start < total {
                let end = min(start + chunk, total)
                autoreleasepool {
                    for idx in start..<end {
                        let asset = fetchResult.object(at: idx)
                        if !processed.contains(asset.localIdentifier) {
                            remaining += 1
                        }
                    }
                }
                start = end
            }
            return (total, remaining)
        }.value

        return ScreenshotLibraryOverview(
            authorizationStatus: status,
            totalInLibrary: counts.total,
            indexedCount: indexedIDs.count,
            skippedCount: skippedIDs.count,
            remainingUnindexed: counts.remaining
        )
    }

    public func scanLibrary(
        screenshotsOnly: Bool = true,
        limit: Int,
        database: MemoryGraphDatabase = .shared,
        onProgress: (@Sendable (ScreenshotScanProgress) -> Void)? = nil
    ) async throws -> ScreenshotScanProgress {
        try await scanLibrary(
            screenshotsOnly: screenshotsOnly,
            batchSize: limit,
            database: database,
            onProgress: onProgress,
            onRecordIndexed: nil
        )
    }

    public func scanLibrary(
        screenshotsOnly: Bool = true,
        batchSize: Int = 40,
        database: MemoryGraphDatabase = .shared,
        onProgress: (@Sendable (ScreenshotScanProgress) -> Void)? = nil,
        onRecordIndexed: (@Sendable (MemoryRecord) -> Void)? = nil
    ) async throws -> ScreenshotScanProgress {
        var acquired = control.beginScan()
        if !acquired && control.isCancelled {
            for _ in 0..<40 {
                try? await Task.sleep(nanoseconds: 50_000_000)
                if control.beginScan() {
                    acquired = true
                    break
                }
            }
        }
        guard acquired else {
            let busy = control.currentProgress ?? ScreenshotScanProgress(
                totalInLibrary: 0,
                batchTotal: 0,
                scannedInBatch: 0,
                newlyIndexed: 0,
                skippedInBatch: 0,
                remainingUnindexed: 0,
                isScanning: true,
                statusText: "A screenshot scan is already running."
            )
            return busy
        }
        defer { control.endScan() }

        let status = await requestAuthorization()
        guard status == .authorized || status == .limited else {
            let denied = ScreenshotScanProgress(
                totalInLibrary: 0,
                batchTotal: 0,
                scannedInBatch: 0,
                newlyIndexed: 0,
                skippedInBatch: 0,
                remainingUnindexed: 0,
                isScanning: false,
                statusText: "Photos permission not granted. Enable Full Photos access in Settings."
            )
            onProgress?(denied)
            return denied
        }

        let existingIDs = try await database.indexedAssetIDs()
        let skippedIDs = try await database.skippedAssetIDs()
        let processedIDs = existingIDs.union(skippedIDs)
        let timedOutSnapshot = sessionTimedOutIDs

        ElizaDiagnosticsLog.record("scanLibrary start screenshotsOnly=\(screenshotsOnly) batchSize=\(batchSize) indexed=\(existingIDs.count) skipped=\(skippedIDs.count)")

        let enumerated = await Task.detached(priority: .utility) { () -> (fetchResult: PHFetchResult<PHAsset>, total: Int, freshIndices: [Int], timedOutIndices: [Int]) in
            let fetchResult = Self.fetchLibraryAssets(screenshotsOnly: screenshotsOnly)
            let total = fetchResult.count
            var freshIndices: [Int] = []
            var timedOutIndices: [Int] = []
            let chunk = 512
            var start = 0
            while start < total {
                let end = min(start + chunk, total)
                autoreleasepool {
                    for idx in start..<end {
                        let asset = fetchResult.object(at: idx)
                        let id = asset.localIdentifier
                        if processedIDs.contains(id) { continue }
                        if timedOutSnapshot.contains(id) {
                            timedOutIndices.append(idx)
                        } else {
                            freshIndices.append(idx)
                        }
                    }
                }
                start = end
            }
            return (fetchResult, total, freshIndices, timedOutIndices)
        }.value

        let fetchResult = enumerated.fetchResult
        var unindexedIndices = enumerated.freshIndices
        let retryableTimedOutIndices = enumerated.timedOutIndices
        let didPromoteTimedOut = unindexedIndices.isEmpty && !retryableTimedOutIndices.isEmpty
        if didPromoteTimedOut {
            sessionTimedOutIDs.removeAll()
            unindexedIndices = retryableTimedOutIndices
        }

        let nounSingular = screenshotsOnly ? "screenshot" : "photo"
        let nounPlural = screenshotsOnly ? "screenshots" : "photos"
        let totalInLibrary = enumerated.total
        let totalUnindexedBeforeBatch = unindexedIndices.count + (didPromoteTimedOut ? 0 : retryableTimedOutIndices.count)
        let batchIndices: [Int] = batchSize <= 0
            ? unindexedIndices
            : Array(unindexedIndices.prefix(batchSize))
        let batchTotal = batchIndices.count
        ElizaDiagnosticsLog.record("scanLibrary enumerated total=\(totalInLibrary) unindexed=\(totalUnindexedBeforeBatch) batch=\(batchTotal)")

        if batchTotal == 0 {
            let statusMessage: String
            if totalInLibrary == 0 {
                if status == .limited {
                    statusMessage = screenshotsOnly
                        ? "No screenshots in your selected photos. Tap Select More Photos, switch to All Photos, or use Pick Photos."
                        : "No photos selected yet. Tap Select More Photos or Pick Photos to add images."
                } else {
                    statusMessage = screenshotsOnly
                        ? "No screenshots found. Switch to All Photos or tap Pick Photos to add images."
                        : "No photos found in your library yet."
                }
            } else if status == .limited {
                statusMessage = "All \(totalInLibrary) selected \(nounPlural) indexed · Tap Select More Photos or Pick Photos to add more."
            } else {
                statusMessage = "All \(totalInLibrary) \(nounPlural) are up to date."
            }
            let done = ScreenshotScanProgress(
                totalInLibrary: totalInLibrary,
                batchTotal: 0,
                scannedInBatch: 0,
                newlyIndexed: 0,
                skippedInBatch: 0,
                remainingUnindexed: 0,
                isScanning: false,
                statusText: statusMessage
            )
            onProgress?(done)
            return done
        }

        let startProgress = ScreenshotScanProgress(
            totalInLibrary: totalInLibrary,
            batchTotal: batchTotal,
            scannedInBatch: 0,
            newlyIndexed: 0,
            skippedInBatch: 0,
            remainingUnindexed: totalUnindexedBeforeBatch,
            isScanning: true,
            statusText: "Scanning \(batchTotal) of \(totalUnindexedBeforeBatch) remaining \(nounPlural)…"
        )
        control.setProgress(startProgress)
        onProgress?(startProgress)

        var scannedInBatch = 0
        var newlyIndexed = 0
        var skippedInBatch = 0
        var wasCancelled = false
        var geocodeQueue: [(MemoryRecord, String)] = []

        for assetIndex in batchIndices {
            if control.isCancelled || Task.isCancelled {
                wasCancelled = true
                break
            }

            let asset = autoreleasepool { fetchResult.object(at: assetIndex) }

            let cgImage = await AssetImageCache.loadDownsampledCGImage(
                for: asset,
                maxDimension: 1400,
                timeoutSeconds: 5.0
            )

            if control.isCancelled || Task.isCancelled {
                wasCancelled = true
                break
            }

            guard let cgImage else {
                sessionTimedOutIDs.insert(asset.localIdentifier)
                scannedInBatch += 1
                skippedInBatch += 1
                let remaining = max(0, totalUnindexedBeforeBatch - scannedInBatch)
                let step = ScreenshotScanProgress(
                    totalInLibrary: totalInLibrary,
                    batchTotal: batchTotal,
                    scannedInBatch: scannedInBatch,
                    newlyIndexed: newlyIndexed,
                    skippedInBatch: skippedInBatch,
                    remainingUnindexed: remaining,
                    isScanning: true,
                    statusText: "Scanned \(scannedInBatch)/\(batchTotal) · \(newlyIndexed) indexed (\(remaining) left)"
                )
                control.setProgress(step)
                onProgress?(step)
                continue
            }

            let ocrText = await recognizeText(in: cgImage)
            if control.isCancelled || Task.isCancelled {
                wasCancelled = true
                break
            }

            let meaningfulText = OnDeviceIntelligence.stripScreenshotChrome(ocrText)
            let hasReadableContent = meaningfulText.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.count >= 3
            guard !ocrText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && hasReadableContent else {
                try? await database.markAssetSkipped(asset.localIdentifier, reason: "no_text")
                scannedInBatch += 1
                skippedInBatch += 1
                let remaining = max(0, totalUnindexedBeforeBatch - scannedInBatch)
                let step = ScreenshotScanProgress(
                    totalInLibrary: totalInLibrary,
                    batchTotal: batchTotal,
                    scannedInBatch: scannedInBatch,
                    newlyIndexed: newlyIndexed,
                    skippedInBatch: skippedInBatch,
                    remainingUnindexed: remaining,
                    isScanning: true,
                    statusText: "Scanned \(scannedInBatch)/\(batchTotal) · \(newlyIndexed) indexed (\(remaining) left)"
                )
                control.setProgress(step)
                onProgress?(step)
                continue
            }

            let capturedAt = asset.creationDate ?? Date()
            let extracted = OnDeviceIntelligence.extractHeuristically(
                text: ocrText,
                titleHint: nil,
                urlHint: nil,
                capturedAt: capturedAt
            )
            let domain = extracted.url.flatMap { URL(string: $0)?.host }

            let assetSource: MemorySource = asset.mediaSubtypes.contains(.photoScreenshot) ? .screenshot : .photo
            let record = MemoryRecord(
                id: "asset:\(asset.localIdentifier)",
                source: assetSource,
                kind: extracted.kind,
                title: extracted.title,
                summary: extracted.summary,
                rawText: ocrText,
                url: extracted.url,
                domain: domain,
                localAssetId: asset.localIdentifier,
                latitude: asset.location?.coordinate.latitude,
                longitude: asset.location?.coordinate.longitude,
                placeName: extracted.placeName,
                merchant: extracted.merchant,
                amountText: extracted.amountText,
                deadlineAt: extracted.deadlineAt,
                tags: extracted.tags,
                entities: extracted.entities,
                capturedAt: capturedAt
            )

            autoreleasepool {
                AssetImageCache.shared.cacheThumbnail(from: cgImage, forAssetId: asset.localIdentifier)
            }
            try await database.upsert(record)
            newlyIndexed += 1
            scannedInBatch += 1

            if !record.hasLocation, let place = record.placeName, geocodeQueue.count < 8 {
                geocodeQueue.append((record, place))
            }

            onRecordIndexed?(record)

            let remaining = max(0, totalUnindexedBeforeBatch - scannedInBatch)
            let step = ScreenshotScanProgress(
                totalInLibrary: totalInLibrary,
                batchTotal: batchTotal,
                scannedInBatch: scannedInBatch,
                newlyIndexed: newlyIndexed,
                skippedInBatch: skippedInBatch,
                remainingUnindexed: remaining,
                isScanning: true,
                statusText: "Indexed \(newlyIndexed) · \(scannedInBatch)/\(batchTotal) scanned (\(remaining) left)"
            )
            control.setProgress(step)
            onProgress?(step)

            await Task.yield()
        }

        let remainingAfterBatch = max(0, totalUnindexedBeforeBatch - scannedInBatch)
        let finalStatus: String
        if wasCancelled {
            finalStatus = "Stopped at \(scannedInBatch)/\(batchTotal) · \(newlyIndexed) indexed (\(remainingAfterBatch) left)"
        } else if remainingAfterBatch > 0 {
            finalStatus = "Indexed \(newlyIndexed) \(newlyIndexed == 1 ? nounSingular : nounPlural) · \(remainingAfterBatch) more ready to scan"
        } else if status == .limited {
            finalStatus = "Indexed \(newlyIndexed) \(newlyIndexed == 1 ? nounSingular : nounPlural) · All \(totalInLibrary) selected \(nounPlural) indexed"
        } else {
            finalStatus = "Indexed \(newlyIndexed) \(newlyIndexed == 1 ? nounSingular : nounPlural) · All \(totalInLibrary) \(nounPlural) up to date"
        }

        let finalProgress = ScreenshotScanProgress(
            totalInLibrary: totalInLibrary,
            batchTotal: batchTotal,
            scannedInBatch: scannedInBatch,
            newlyIndexed: newlyIndexed,
            skippedInBatch: skippedInBatch,
            remainingUnindexed: remainingAfterBatch,
            isScanning: false,
            statusText: finalStatus,
            wasCancelled: wasCancelled
        )
        onProgress?(finalProgress)
        ElizaDiagnosticsLog.record("scanLibrary done scanned=\(scannedInBatch)/\(batchTotal) indexed=\(newlyIndexed) skipped=\(skippedInBatch) cancelled=\(wasCancelled)")

        let candidatesToGeocode = geocodeQueue
        Task.detached(priority: .utility) {
            for (record, placeQuery) in candidatesToGeocode {
                if let resolved = await PlaceGeofenceEngine.shared.geocode(placeQuery: placeQuery, timeoutSeconds: 3.0) {
                    let updated = record.withCoordinates(
                        latitude: resolved.latitude,
                        longitude: resolved.longitude,
                        placeName: resolved.displayName
                    )
                    try? await database.upsert(updated)
                }
            }
            await PlaceGeofenceEngine.shared.syncGeofencesAndDeadlines(database: database)
        }

        return finalProgress
    }

    public func indexPickedPhotos(
        _ items: [PickedPhotoInput],
        database: MemoryGraphDatabase = .shared,
        onProgress: (@Sendable (ScreenshotScanProgress) -> Void)? = nil,
        onRecordIndexed: (@Sendable (MemoryRecord) -> Void)? = nil
    ) async throws -> ScreenshotScanProgress {
        try await indexPickedStream(
            totalCount: items.count,
            database: database,
            nextItem: { index in items[index] },
            onProgress: onProgress,
            onRecordIndexed: onRecordIndexed
        )
    }

    public func indexPickedStream(
        totalCount: Int,
        database: MemoryGraphDatabase = .shared,
        nextItem: @Sendable (Int) async -> PickedPhotoInput?,
        onProgress: (@Sendable (ScreenshotScanProgress) -> Void)? = nil,
        onRecordIndexed: (@Sendable (MemoryRecord) -> Void)? = nil
    ) async throws -> ScreenshotScanProgress {
        guard totalCount > 0 else {
            return ScreenshotScanProgress(
                totalInLibrary: 0,
                batchTotal: 0,
                scannedInBatch: 0,
                newlyIndexed: 0,
                skippedInBatch: 0,
                remainingUnindexed: 0,
                isScanning: false,
                statusText: "No photos selected."
            )
        }
        guard control.beginScan() else {
            return ScreenshotScanProgress(
                totalInLibrary: totalCount,
                batchTotal: totalCount,
                scannedInBatch: 0,
                newlyIndexed: 0,
                skippedInBatch: 0,
                remainingUnindexed: totalCount,
                isScanning: true,
                statusText: "A photo import or scan is already running."
            )
        }
        defer { control.endScan() }

        let total = totalCount
        let initial = ScreenshotScanProgress(
            totalInLibrary: total,
            batchTotal: total,
            scannedInBatch: 0,
            newlyIndexed: 0,
            skippedInBatch: 0,
            remainingUnindexed: total,
            isScanning: true,
            statusText: "Adding \(total) picked photo\(total == 1 ? "" : "s")…"
        )
        control.setProgress(initial)
        onProgress?(initial)

        var scannedInBatch = 0
        var newlyIndexed = 0
        var skippedInBatch = 0
        var wasCancelled = false
        var geocodeQueue: [(MemoryRecord, String)] = []

        let dateFormatter = DateFormatter()
        dateFormatter.dateStyle = .medium
        dateFormatter.timeStyle = .none

        for idx in 0..<total {
            if control.isCancelled || Task.isCancelled {
                wasCancelled = true
                break
            }

            guard let item = await nextItem(idx) else {
                if control.isCancelled || Task.isCancelled {
                    wasCancelled = true
                    break
                }
                scannedInBatch += 1
                skippedInBatch += 1
                let remaining = max(0, total - scannedInBatch)
                let step = ScreenshotScanProgress(
                    totalInLibrary: total,
                    batchTotal: total,
                    scannedInBatch: scannedInBatch,
                    newlyIndexed: newlyIndexed,
                    skippedInBatch: skippedInBatch,
                    remainingUnindexed: remaining,
                    isScanning: true,
                    statusText: "Processed \(scannedInBatch)/\(total) picked photos…"
                )
                control.setProgress(step)
                onProgress?(step)
                continue
            }

            if control.isCancelled || Task.isCancelled {
                wasCancelled = true
                break
            }

            let prepared: (cgImage: CGImage, assetId: String, capturedAt: Date, lat: Double?, lon: Double?)? = autoreleasepool {
                guard let cgImage = AssetImageCache.downsampleCGImage(from: item.imageData, maxDimension: 1400) else {
                    return nil
                }
                let resolvedAssetId: String
                if let provided = item.id?.trimmingCharacters(in: .whitespacesAndNewlines), !provided.isEmpty {
                    resolvedAssetId = provided
                } else {
                    let digest = SHA256.hash(data: item.imageData)
                    let shortHash = digest.prefix(12).map { String(format: "%02x", $0) }.joined()
                    resolvedAssetId = "picked:\(shortHash)"
                }
                AssetImageCache.shared.storeJPEGData(item.imageData, forAssetId: resolvedAssetId)
                let exif = Self.extractEXIFMetadata(from: item.imageData)
                let capturedAt = item.capturedAt ?? exif.capturedAt ?? Date()
                let latitude = item.latitude ?? exif.latitude
                let longitude = item.longitude ?? exif.longitude
                return (cgImage, resolvedAssetId, capturedAt, latitude, longitude)
            }

            guard let prepared else {
                scannedInBatch += 1
                skippedInBatch += 1
                let remaining = max(0, total - scannedInBatch)
                let step = ScreenshotScanProgress(
                    totalInLibrary: total,
                    batchTotal: total,
                    scannedInBatch: scannedInBatch,
                    newlyIndexed: newlyIndexed,
                    skippedInBatch: skippedInBatch,
                    remainingUnindexed: remaining,
                    isScanning: true,
                    statusText: "Processed \(scannedInBatch)/\(total) picked photos…"
                )
                control.setProgress(step)
                onProgress?(step)
                continue
            }

            let ocrText = await recognizeText(in: prepared.cgImage)
            if control.isCancelled || Task.isCancelled {
                wasCancelled = true
                break
            }

            let meaningfulText = OnDeviceIntelligence.stripScreenshotChrome(ocrText)
            let hasReadableContent = meaningfulText.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.count >= 3

            let record: MemoryRecord
            if hasReadableContent {
                let extracted = OnDeviceIntelligence.extractHeuristically(
                    text: ocrText,
                    titleHint: nil,
                    urlHint: nil,
                    capturedAt: prepared.capturedAt
                )
                let domain = extracted.url.flatMap { URL(string: $0)?.host }
                record = MemoryRecord(
                    id: "asset:\(prepared.assetId)",
                    source: item.isScreenshot ? .screenshot : .photo,
                    kind: extracted.kind,
                    title: extracted.title,
                    summary: extracted.summary,
                    rawText: ocrText,
                    url: extracted.url,
                    domain: domain,
                    localAssetId: prepared.assetId,
                    latitude: prepared.lat,
                    longitude: prepared.lon,
                    placeName: extracted.placeName,
                    merchant: extracted.merchant,
                    amountText: extracted.amountText,
                    deadlineAt: extracted.deadlineAt,
                    tags: extracted.tags,
                    entities: extracted.entities,
                    capturedAt: prepared.capturedAt
                )
            } else {
                let formattedDate = dateFormatter.string(from: prepared.capturedAt)
                let hasGeo = prepared.lat != nil && prepared.lon != nil
                record = MemoryRecord(
                    id: "asset:\(prepared.assetId)",
                    source: item.isScreenshot ? .screenshot : .photo,
                    kind: hasGeo ? .place : .note,
                    title: item.isScreenshot ? "Screenshot · \(formattedDate)" : "Photo · \(formattedDate)",
                    summary: hasGeo
                        ? "Saved photo with location · Tap to view full image"
                        : "Saved from Photos · Tap to view full image",
                    rawText: ocrText.trimmingCharacters(in: .whitespacesAndNewlines),
                    localAssetId: prepared.assetId,
                    latitude: prepared.lat,
                    longitude: prepared.lon,
                    capturedAt: prepared.capturedAt
                )
            }

            try await database.upsert(record)
            newlyIndexed += 1
            scannedInBatch += 1

            if !record.hasLocation, let place = record.placeName, geocodeQueue.count < 8 {
                geocodeQueue.append((record, place))
            }

            onRecordIndexed?(record)

            let remaining = max(0, total - scannedInBatch)
            let step = ScreenshotScanProgress(
                totalInLibrary: total,
                batchTotal: total,
                scannedInBatch: scannedInBatch,
                newlyIndexed: newlyIndexed,
                skippedInBatch: skippedInBatch,
                remainingUnindexed: remaining,
                isScanning: true,
                statusText: "Added \(newlyIndexed) of \(total) picked photo\(total == 1 ? "" : "s")…"
            )
            control.setProgress(step)
            onProgress?(step)

            await Task.yield()
        }

        let remainingAfter = max(0, total - scannedInBatch)
        let finalStatus = wasCancelled
            ? "Stopped adding at \(scannedInBatch)/\(total) · \(newlyIndexed) added"
            : "Added \(newlyIndexed) picked photo\(newlyIndexed == 1 ? "" : "s") to Memory Graph"
        let finalProgress = ScreenshotScanProgress(
            totalInLibrary: total,
            batchTotal: total,
            scannedInBatch: scannedInBatch,
            newlyIndexed: newlyIndexed,
            skippedInBatch: skippedInBatch,
            remainingUnindexed: remainingAfter,
            isScanning: false,
            statusText: finalStatus,
            wasCancelled: wasCancelled
        )
        onProgress?(finalProgress)
        ElizaDiagnosticsLog.record("indexPickedStream done scanned=\(scannedInBatch)/\(total) indexed=\(newlyIndexed) skipped=\(skippedInBatch) cancelled=\(wasCancelled)")

        let candidatesToGeocode = geocodeQueue
        Task.detached(priority: .utility) {
            for (record, placeQuery) in candidatesToGeocode {
                if let resolved = await PlaceGeofenceEngine.shared.geocode(placeQuery: placeQuery, timeoutSeconds: 3.0) {
                    let updated = record.withCoordinates(
                        latitude: resolved.latitude,
                        longitude: resolved.longitude,
                        placeName: resolved.displayName
                    )
                    try? await database.upsert(updated)
                }
            }
            await PlaceGeofenceEngine.shared.syncGeofencesAndDeadlines(database: database)
        }

        return finalProgress
    }

    private static func extractEXIFMetadata(from data: Data) -> (capturedAt: Date?, latitude: Double?, longitude: Double?) {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else {
            return (nil, nil, nil)
        }
        var capturedAt: Date?
        if let exif = props[kCGImagePropertyExifDictionary] as? [CFString: Any],
           let dateString = (exif[kCGImagePropertyExifDateTimeOriginal] as? String) ?? (exif[kCGImagePropertyExifDateTimeDigitized] as? String) {
            let parser = DateFormatter()
            parser.locale = Locale(identifier: "en_US_POSIX")
            parser.dateFormat = "yyyy:MM:dd HH:mm:ss"
            capturedAt = parser.date(from: dateString)
        }
        var lat: Double?
        var lon: Double?
        if let gps = props[kCGImagePropertyGPSDictionary] as? [CFString: Any],
           let rawLat = gps[kCGImagePropertyGPSLatitude] as? Double,
           let rawLon = gps[kCGImagePropertyGPSLongitude] as? Double {
            let latRef = (gps[kCGImagePropertyGPSLatitudeRef] as? String) ?? "N"
            let lonRef = (gps[kCGImagePropertyGPSLongitudeRef] as? String) ?? "E"
            lat = latRef.uppercased() == "S" ? -abs(rawLat) : abs(rawLat)
            lon = lonRef.uppercased() == "W" ? -abs(rawLon) : abs(rawLon)
        }
        return (capturedAt, lat, lon)
    }

    private static func fetchLibraryAssets(screenshotsOnly: Bool) -> PHFetchResult<PHAsset> {
        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        if screenshotsOnly {
            options.predicate = NSPredicate(
                format: "(mediaSubtype & %d) != 0",
                PHAssetMediaSubtype.photoScreenshot.rawValue
            )
        }
        return PHAsset.fetchAssets(with: .image, options: options)
    }

    public func indexImage(
        _ image: UIImage,
        assetID: String? = nil,
        titleHint: String? = nil,
        source: MemorySource = .screenshot,
        capturedAt: Date = Date(),
        fallbackCoordinate: (latitude: Double, longitude: Double)? = nil,
        database: MemoryGraphDatabase = .shared
    ) async throws -> MemoryRecord? {
        guard let cgImage = image.cgImage else { return nil }
        let ocrText = await recognizeText(in: cgImage)
        guard !ocrText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }

        if let assetID {
            AssetImageCache.shared.storeImage(image, forAssetId: assetID)
        }

        let extracted = OnDeviceIntelligence.extractHeuristically(
            text: ocrText,
            titleHint: titleHint,
            urlHint: nil,
            capturedAt: capturedAt
        )
        let domain = extracted.url.flatMap { URL(string: $0)?.host }
        let record = MemoryRecord(
            id: assetID.map { "asset:\($0)" } ?? UUID().uuidString,
            source: source,
            kind: extracted.kind,
            title: extracted.title,
            summary: extracted.summary,
            rawText: ocrText,
            url: extracted.url,
            domain: domain,
            localAssetId: assetID,
            latitude: fallbackCoordinate?.latitude,
            longitude: fallbackCoordinate?.longitude,
            placeName: extracted.placeName,
            merchant: extracted.merchant,
            amountText: extracted.amountText,
            deadlineAt: extracted.deadlineAt,
            tags: extracted.tags,
            entities: extracted.entities,
            capturedAt: capturedAt
        )

        try await database.upsert(record)
        return record
    }

    public func runLiveVisionOCRSamplePack(
        database: MemoryGraphDatabase = .shared
    ) async throws -> Int {
        struct SampleCard {
            let id: String
            let title: String
            let iconName: String
            let accent: UIColor
            let body: [String]
            let daysAgo: Int
            let coordinate: (Double, Double)?
        }

        let samples: [SampleCard] = [
            SampleCard(
                id: "demo-ramen-nagi",
                title: "Ramen Nagi Palo Alto",
                iconName: "mappin.and.ellipse",
                accent: UIColor(red: 0.95, green: 0.34, blue: 0.26, alpha: 1),
                body: [
                    "Ramen Nagi Palo Alto",
                    "541 Bryant St, Palo Alto, CA",
                    "Must try: Black King Ramen & Green King",
                    "TikTok food find - hidden gem late night ramen",
                    "https://ramennagiusa.com"
                ],
                daysAgo: 18,
                coordinate: (37.4455, -122.1609)
            ),
            SampleCard(
                id: "demo-zara-receipt",
                title: "Zara Online Order Receipt",
                iconName: "receipt",
                accent: UIColor(red: 0.96, green: 0.62, blue: 0.14, alpha: 1),
                body: [
                    "Zara Order Confirmed #ZR-884120",
                    "Heavyweight Wool Overcoat - Size L",
                    "Total: $189.00",
                    "Return window: 14 days from delivery",
                    "https://www.zara.com/us"
                ],
                daysAgo: 11,
                coordinate: nil
            ),
            SampleCard(
                id: "demo-tartine-bakery",
                title: "Tartine Bakery",
                iconName: "cup.and.saucer.fill",
                accent: UIColor(red: 0.98, green: 0.45, blue: 0.18, alpha: 1),
                body: [
                    "Tartine Bakery",
                    "600 Guerrero St, San Francisco, CA",
                    "Best morning bun and country loaf cafe in the Mission",
                    "Go before 9am for fresh croissants"
                ],
                daysAgo: 42,
                coordinate: (37.7614, -122.4241)
            ),
            SampleCard(
                id: "demo-flight-itinerary",
                title: "ANA Flight NH7 Boarding Pass",
                iconName: "airplane",
                accent: UIColor(red: 0.76, green: 0.38, blue: 0.94, alpha: 1),
                body: [
                    "Boarding Pass - Flight NH7 SFO to NRT",
                    "Confirmation Code: K8X9LM",
                    "Departure Check-in opens in 6 days",
                    "Terminal I Gate G4 Seat 12A"
                ],
                daysAgo: 3,
                coordinate: nil
            ),
            SampleCard(
                id: "demo-crispy-chili-recipe",
                title: "10-Min Chili Crisp Noodles Recipe",
                iconName: "fork.knife",
                accent: UIColor(red: 0.22, green: 0.74, blue: 0.46, alpha: 1),
                body: [
                    "10-Min Chili Crisp Garlic Noodles Recipe",
                    "Ingredients: 2 tbsp chili crisp, 1 tbsp soy sauce, 1 tsp black vinegar",
                    "Simmer noodles 4 minutes, toss with scallions and soft egg"
                ],
                daysAgo: 9,
                coordinate: nil
            )
        ]

        var count = 0
        for sample in samples {
            let image = await renderSyntheticScreenshot(
                iconName: sample.iconName,
                accent: sample.accent,
                lines: sample.body
            )
            AssetImageCache.shared.storeImage(image, forAssetId: sample.id)
            let capturedAt = Calendar.current.date(byAdding: .day, value: -sample.daysAgo, to: Date()) ?? Date()
            if try await indexImage(
                image,
                assetID: sample.id,
                titleHint: sample.title,
                source: .screenshot,
                capturedAt: capturedAt,
                fallbackCoordinate: sample.coordinate,
                database: database
            ) != nil {
                count += 1
            }
        }
        await PlaceGeofenceEngine.shared.syncGeofencesAndDeadlines(database: database)
        return count
    }

    @MainActor
    private func renderSyntheticScreenshot(iconName: String, accent: UIColor, lines: [String]) -> UIImage {
        let size = CGSize(width: 720, height: 960)
        let renderer = UIGraphicsImageRenderer(size: size)
        return renderer.image { ctx in
            let cg = ctx.cgContext
            let bgColors = [
                UIColor(red: 0.08, green: 0.09, blue: 0.13, alpha: 1).cgColor,
                UIColor(red: 0.12, green: 0.14, blue: 0.20, alpha: 1).cgColor
            ] as CFArray
            if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: bgColors, locations: [0, 1]) {
                cg.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            } else {
                UIColor(red: 0.08, green: 0.09, blue: 0.13, alpha: 1).setFill()
                ctx.fill(CGRect(origin: .zero, size: size))
            }

            accent.setFill()
            UIBezierPath(roundedRect: CGRect(x: 44, y: 52, width: size.width - 88, height: 10), cornerRadius: 5).fill()

            let cardRect = CGRect(x: 36, y: 84, width: size.width - 72, height: size.height - 132)
            UIColor.white.withAlphaComponent(0.06).setFill()
            UIBezierPath(roundedRect: cardRect, cornerRadius: 28).fill()
            UIColor.white.withAlphaComponent(0.14).setStroke()
            let strokePath = UIBezierPath(roundedRect: cardRect, cornerRadius: 28)
            strokePath.lineWidth = 2
            strokePath.stroke()

            let iconBg = CGRect(x: 64, y: 114, width: 64, height: 64)
            accent.withAlphaComponent(0.22).setFill()
            UIBezierPath(roundedRect: iconBg, cornerRadius: 18).fill()
            let symConfig = UIImage.SymbolConfiguration(pointSize: 28, weight: .semibold)
            if let sym = UIImage(systemName: iconName, withConfiguration: symConfig)?
                .withTintColor(accent, renderingMode: .alwaysOriginal) {
                let symSize = sym.size
                let symOrigin = CGPoint(
                    x: iconBg.midX - symSize.width / 2,
                    y: iconBg.midY - symSize.height / 2
                )
                sym.draw(at: symOrigin)
            }

            var y: CGFloat = 204
            for (index, line) in lines.enumerated() {
                let font: UIFont = index == 0
                    ? .systemFont(ofSize: 42, weight: .bold)
                    : .systemFont(ofSize: 30, weight: .regular)
                let color: UIColor = index == 0 ? .white : UIColor(white: 0.92, alpha: 1)
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: font,
                    .foregroundColor: color
                ]
                let maxRect = CGRect(x: 64, y: y, width: size.width - 128, height: 140)
                let measured = NSString(string: line).boundingRect(
                    with: CGSize(width: maxRect.width, height: 220),
                    options: [.usesLineFragmentOrigin, .usesFontLeading],
                    attributes: attrs,
                    context: nil
                )
                NSString(string: line).draw(
                    in: CGRect(x: maxRect.minX, y: y, width: maxRect.width, height: ceil(measured.height) + 8),
                    withAttributes: attrs
                )
                y += ceil(measured.height) + (index == 0 ? 34 : 26)
            }
        }
    }

    public func recognizeText(in cgImage: CGImage) async -> String {
        await Task.detached(priority: .userInitiated) {
            autoreleasepool {
                var recognized = ""
                let request = VNRecognizeTextRequest { request, _ in
                    let observations = (request.results as? [VNRecognizedTextObservation]) ?? []
                    let lines = observations.compactMap { $0.topCandidates(1).first?.string }
                    recognized = lines.joined(separator: "\n")
                }
                request.recognitionLevel = .accurate
                request.usesLanguageCorrection = true
                let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
                try? handler.perform([request])
                return recognized
            }
        }.value
    }
}

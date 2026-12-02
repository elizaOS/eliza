#if os(iOS)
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
        let counts: (total: Int, remaining: Int, scopedSkipped: Int) = await Task.detached(priority: .utility) {
            let fetchResult = Self.fetchLibraryAssets(screenshotsOnly: screenshotsOnly)
            let total = fetchResult.count
            var remaining = 0
            var scopedSkipped = 0
            let chunk = 512
            var start = 0
            while start < total {
                let end = min(start + chunk, total)
                autoreleasepool {
                    for idx in start..<end {
                        let asset = fetchResult.object(at: idx)
                        let localId = asset.localIdentifier
                        if !processed.contains(localId) {
                            remaining += 1
                        } else if skippedIDs.contains(localId) && !indexedIDs.contains(localId) {
                            scopedSkipped += 1
                        }
                    }
                }
                start = end
            }
            return (total, remaining, scopedSkipped)
        }.value

        return ScreenshotLibraryOverview(
            authorizationStatus: status,
            totalInLibrary: counts.total,
            indexedCount: indexedIDs.count,
            skippedCount: counts.scopedSkipped,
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
            statusText: "Turbo scanning \(batchTotal) \(nounPlural)…"
        )
        control.setProgress(startProgress)
        onProgress?(startProgress)

        let scanStartedAt = Date().timeIntervalSinceReferenceDate
        let imageManager = PHImageManager.default()

        var scannedInBatch = 0
        var newlyIndexed = 0
        var skippedInBatch = 0
        var wasCancelled = false
        var geocodeQueue: [(MemoryRecord, String)] = []
        var pendingUpserts: [(record: MemoryRecord, vector: MemoryVectorEntry?)] = []
        var pendingSkipped: [(localAssetId: String, reason: String)] = []

        let flushThreshold = 24
        let prefetchDepth = 2

        func makeSnapshot(at offset: Int) -> AssetWorkSnapshot {
            let assetIndex = batchIndices[offset]
            return autoreleasepool {
                let asset = fetchResult.object(at: assetIndex)
                return AssetWorkSnapshot(
                    asset: asset,
                    localId: asset.localIdentifier,
                    isScreenshot: asset.mediaSubtypes.contains(.photoScreenshot),
                    capturedAt: asset.creationDate ?? Date(),
                    latitude: asset.location?.coordinate.latitude,
                    longitude: asset.location?.coordinate.longitude
                )
            }
        }

        // Producer-consumer pipeline: prefetch only 2 small local images ahead (max ~8 MB)
        // while running ONE serialized Vision Neural Engine pass at a time (flat ~100 MB RAM, zero Jetsam OOM!).
        var prefetchedTasks: [Task<(AssetWorkSnapshot, CGImage?), Never>] = []
        var nextPrefetchOffset = 0

        func enqueuePrefetch() {
            while prefetchedTasks.count < prefetchDepth && nextPrefetchOffset < batchTotal {
                let snap = makeSnapshot(at: nextPrefetchOffset)
                nextPrefetchOffset += 1
                let task = Task(priority: .userInitiated) { () -> (AssetWorkSnapshot, CGImage?) in
                    if Task.isCancelled { return (snap, nil) }
                    let dim: CGFloat = snap.isScreenshot ? 1100 : 800
                    var img = await AssetImageCache.loadFastScanCGImage(
                        for: snap.asset,
                        maxDimension: dim,
                        allowNetwork: false,
                        timeoutSeconds: 1.5,
                        imageManager: imageManager
                    )
                    if img == nil && snap.isScreenshot && !Task.isCancelled {
                        img = await AssetImageCache.loadFastScanCGImage(
                            for: snap.asset,
                            maxDimension: dim,
                            allowNetwork: true,
                            timeoutSeconds: 6.0,
                            imageManager: imageManager
                        )
                    }
                    return (snap, img)
                }
                prefetchedTasks.append(task)
            }
        }

        enqueuePrefetch()

        while !prefetchedTasks.isEmpty {
            if control.isCancelled || Task.isCancelled {
                wasCancelled = true
                for pending in prefetchedTasks { pending.cancel() }
                prefetchedTasks.removeAll()
                break
            }

            let currentTask = prefetchedTasks.removeFirst()
            enqueuePrefetch()

            let (snapshot, cgImage) = await currentTask.value
            if control.isCancelled || Task.isCancelled {
                wasCancelled = true
                for pending in prefetchedTasks { pending.cancel() }
                prefetchedTasks.removeAll()
                break
            }

            let outcome: ScannedAssetOutcome
            if let cgImage {
                outcome = await Task.detached(priority: .userInitiated) {
                    Self.analyzeLoadedAsset(snapshot: snapshot, cgImage: cgImage, includeFeaturePrint: false)
                }.value
            } else {
                outcome = .timedOut(snapshot.localId)
            }

            switch outcome {
            case .cancelled:
                wasCancelled = true
            case .timedOut(let assetId):
                sessionTimedOutIDs.insert(assetId)
                scannedInBatch += 1
                skippedInBatch += 1
            case .skipped(let assetId, let reason):
                pendingSkipped.append((assetId, reason))
                scannedInBatch += 1
                skippedInBatch += 1
            case .indexed(let record, let vector):
                pendingUpserts.append((record, vector))
                newlyIndexed += 1
                scannedInBatch += 1
                if !record.hasLocation, let place = record.placeName, geocodeQueue.count < 16 {
                    geocodeQueue.append((record, place))
                }
                onRecordIndexed?(record)
            }

            if pendingUpserts.count >= flushThreshold {
                let batch = pendingUpserts
                pendingUpserts.removeAll(keepingCapacity: true)
                try? await database.upsertBatch(batch)
            }
            if pendingSkipped.count >= 40 {
                let skipBatch = pendingSkipped
                pendingSkipped.removeAll(keepingCapacity: true)
                try? await database.markAssetsSkippedBatch(skipBatch)
            }

            let remaining = max(0, totalUnindexedBeforeBatch - scannedInBatch)
            let elapsed = max(0.5, Date().timeIntervalSinceReferenceDate - scanStartedAt)
            let ratePerSec = Double(scannedInBatch) / elapsed
            let ratePerMin = Int((ratePerSec * 60.0).rounded())
            let etaText: String
            if scannedInBatch >= 10 && ratePerSec > 0.1 && remaining > 0 {
                let etaSec = Int((Double(remaining) / ratePerSec).rounded())
                let etaLabel = etaSec >= 60 ? "~\(max(1, Int((Double(etaSec) / 60.0).rounded())))m left" : "~\(max(1, etaSec))s left"
                etaText = " · \(ratePerMin) photos/min · \(etaLabel)"
            } else {
                etaText = ""
            }
            let step = ScreenshotScanProgress(
                totalInLibrary: totalInLibrary,
                batchTotal: batchTotal,
                scannedInBatch: scannedInBatch,
                newlyIndexed: newlyIndexed,
                skippedInBatch: skippedInBatch,
                remainingUnindexed: remaining,
                isScanning: true,
                statusText: "Indexed \(newlyIndexed) · \(scannedInBatch)/\(batchTotal)\(etaText)"
            )
            control.setProgress(step)
            onProgress?(step)

            if scannedInBatch % 250 == 0 {
                ElizaDiagnosticsLog.record("scanLibrary progress \(scannedInBatch)/\(batchTotal) indexed=\(newlyIndexed) skipped=\(skippedInBatch) rate=\(ratePerMin)/min")
            }

            await Task.yield()
        }

        if !pendingUpserts.isEmpty {
            try? await database.upsertBatch(pendingUpserts)
            pendingUpserts.removeAll()
        }
        if !pendingSkipped.isEmpty {
            try? await database.markAssetsSkippedBatch(pendingSkipped)
            pendingSkipped.removeAll()
        }

        let totalElapsed = max(0.2, Date().timeIntervalSinceReferenceDate - scanStartedAt)
        let avgRate = Int((Double(scannedInBatch) / totalElapsed * 60.0).rounded())
        let remainingAfterBatch = max(0, totalUnindexedBeforeBatch - scannedInBatch)
        let finalStatus: String
        if wasCancelled {
            finalStatus = "Stopped at \(scannedInBatch)/\(batchTotal) · \(newlyIndexed) indexed (\(remainingAfterBatch) left)"
        } else if remainingAfterBatch > 0 {
            finalStatus = "Indexed \(newlyIndexed) \(newlyIndexed == 1 ? nounSingular : nounPlural) (\(avgRate) photos/min) · \(remainingAfterBatch) more ready"
        } else if status == .limited {
            finalStatus = "Indexed \(newlyIndexed) \(newlyIndexed == 1 ? nounSingular : nounPlural) · All \(totalInLibrary) selected \(nounPlural) indexed"
        } else {
            finalStatus = "Indexed \(newlyIndexed) \(newlyIndexed == 1 ? nounSingular : nounPlural) (\(avgRate) photos/min) · All \(totalInLibrary) \(nounPlural) up to date"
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
        ElizaDiagnosticsLog.record("scanLibrary done scanned=\(scannedInBatch)/\(batchTotal) indexed=\(newlyIndexed) skipped=\(skippedInBatch) rate=\(avgRate)/min cancelled=\(wasCancelled)")

        let candidatesToGeocode = geocodeQueue
        Task.detached(priority: .utility) {
            await PlaceGeofenceEngine.shared.reverseGeocodeEXIFClusters(database: database, maxClusters: 16)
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

            let vision = await Task.detached(priority: .userInitiated) {
                Self.analyzeVisionMultimodal(in: prepared.cgImage, isScreenshot: item.isScreenshot)
            }.value
            if control.isCancelled || Task.isCancelled {
                wasCancelled = true
                break
            }

            let ocrText = vision.ocrText
            let meaningfulText = OnDeviceIntelligence.stripScreenshotChrome(ocrText)
            let hasReadableContent = meaningfulText.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.count >= 3
            let qrURL = vision.qrPayloads.first(where: {
                let l = $0.lowercased()
                return l.hasPrefix("http://") || l.hasPrefix("https://")
            })

            let record: MemoryRecord
            if hasReadableContent {
                let extracted = OnDeviceIntelligence.extractHeuristically(
                    text: ocrText,
                    titleHint: nil,
                    urlHint: qrURL,
                    capturedAt: prepared.capturedAt
                )
                let resolvedURL = extracted.url ?? qrURL
                let domain = resolvedURL.flatMap { URL(string: $0)?.host }
                var mergedTags = Set(extracted.tags)
                for label in vision.visualLabels.prefix(5) { mergedTags.insert(label) }
                if !vision.qrPayloads.isEmpty { mergedTags.insert("qr-code") }
                var mergedEntities = extracted.entities
                for payload in vision.qrPayloads.prefix(3) {
                    mergedEntities.append(MemoryEntity(kind: "qr", value: String(payload.prefix(180))))
                }
                record = MemoryRecord(
                    id: "asset:\(prepared.assetId)",
                    source: item.isScreenshot ? .screenshot : .photo,
                    kind: extracted.kind,
                    title: extracted.title,
                    summary: extracted.summary,
                    rawText: ocrText,
                    url: resolvedURL,
                    domain: domain,
                    localAssetId: prepared.assetId,
                    latitude: prepared.lat,
                    longitude: prepared.lon,
                    placeName: extracted.placeName,
                    merchant: extracted.merchant,
                    amountText: extracted.amountText,
                    deadlineAt: extracted.deadlineAt,
                    tags: Array(mergedTags).sorted(),
                    entities: mergedEntities,
                    capturedAt: prepared.capturedAt
                )
            } else {
                let formattedDate = dateFormatter.string(from: prepared.capturedAt)
                let hasGeo = prepared.lat != nil && prepared.lon != nil
                let topLabels = Array(vision.visualLabels.prefix(5))
                let title: String
                if !topLabels.isEmpty {
                    title = "\(topLabels.prefix(2).map(\.capitalized).joined(separator: " & ")) · \(formattedDate)"
                } else {
                    title = item.isScreenshot ? "Screenshot · \(formattedDate)" : "Photo · \(formattedDate)"
                }
                let summary: String
                if !topLabels.isEmpty {
                    summary = "Visual photo · \(topLabels.joined(separator: ", "))"
                } else if hasGeo {
                    summary = "Saved photo with location · Tap to view full image"
                } else {
                    summary = "Saved from Photos · Tap to view full image"
                }
                record = MemoryRecord(
                    id: "asset:\(prepared.assetId)",
                    source: item.isScreenshot ? .screenshot : .photo,
                    kind: hasGeo ? .place : .note,
                    title: title,
                    summary: summary,
                    rawText: ocrText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        ? topLabels.joined(separator: ", ")
                        : ocrText.trimmingCharacters(in: .whitespacesAndNewlines),
                    url: qrURL,
                    domain: qrURL.flatMap { URL(string: $0)?.host },
                    localAssetId: prepared.assetId,
                    latitude: prepared.lat,
                    longitude: prepared.lon,
                    tags: topLabels,
                    entities: topLabels.map { MemoryEntity(kind: "visual", value: $0) },
                    capturedAt: prepared.capturedAt
                )
            }

            let emb = SemanticVectorEngine.embed(text: SemanticVectorEngine.embeddingText(for: record, visualLabels: vision.visualLabels))
            let vec = MemoryVectorEntry(
                id: record.id,
                textEmbedding: emb,
                featurePrint: vision.featurePrintData,
                visualLabels: vision.visualLabels,
                qrPayloads: vision.qrPayloads
            )
            try await database.upsert(record, vector: vec)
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
        let vision = await Task.detached(priority: .userInitiated) {
            Self.analyzeVisionMultimodal(in: cgImage, isScreenshot: source == .screenshot)
        }.value
        let ocrText = vision.ocrText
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

        let emb = SemanticVectorEngine.embed(text: SemanticVectorEngine.embeddingText(for: record, visualLabels: vision.visualLabels))
        let vector = MemoryVectorEntry(
            id: record.id,
            textEmbedding: emb,
            featurePrint: vision.featurePrintData,
            visualLabels: vision.visualLabels,
            qrPayloads: vision.qrPayloads
        )
        try await database.upsert(record, vector: vector)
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

    private struct AssetWorkSnapshot: @unchecked Sendable {
        let asset: PHAsset
        let localId: String
        let isScreenshot: Bool
        let capturedAt: Date
        let latitude: Double?
        let longitude: Double?
    }

    private enum ScannedAssetOutcome: Sendable {
        case cancelled
        case timedOut(String)
        case skipped(String, String)
        case indexed(MemoryRecord, MemoryVectorEntry)
    }

    public struct VisionMultimodalResult: Sendable {
        public let ocrText: String
        public let visualLabels: [String]
        public let qrPayloads: [String]
        public let featurePrintData: Data?
    }

    private static let genericVisualLabels: Set<String> = [
        "structure", "object", "material", "indoor", "outdoor", "adult", "people",
        "person", "crowd", "portrait", "selfie", "text", "screen", "screenshot",
        "snapshot", "photography", "image", "graphic", "design", "pattern",
        "color", "light", "dark", "day", "night", "sky", "wall", "floor", "room",
        "interior", "exterior", "clothing", "furniture", "wood", "metal", "glass",
        "plastic", "paper", "hand", "face", "smile", "eye", "hair", "skin"
    ]

    private static let foodAndPlaceVisualLabels: Set<String> = [
        "ramen", "sushi", "pizza", "burger", "taco", "pasta", "noodle", "soup",
        "salad", "steak", "seafood", "dessert", "cake", "pastry", "bakery",
        "coffee", "espresso", "latte", "matcha", "tea", "cocktail", "wine", "beer",
        "bar", "restaurant", "cafe", "dining", "menu", "beach", "ocean", "mountain",
        "park", "forest", "lake", "waterfall", "landmark", "museum", "temple",
        "bridge", "skyline", "hotel", "pool", "resort", "airport", "stadium", "concert"
    ]

    private static func cleanVisualLabel(_ rawIdentifier: String) -> String? {
        let normalized = rawIdentifier
            .replacingOccurrences(of: "_", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        guard normalized.count >= 3, !genericVisualLabels.contains(normalized) else {
            return nil
        }
        return normalized
    }

    private static func analyzeLoadedAsset(
        snapshot: AssetWorkSnapshot,
        cgImage: CGImage,
        includeFeaturePrint: Bool
    ) -> ScannedAssetOutcome {
        let vision = analyzeVisionMultimodal(
            in: cgImage,
            isScreenshot: snapshot.isScreenshot,
            includeFeaturePrint: includeFeaturePrint
        )

        let meaningfulText = OnDeviceIntelligence.stripScreenshotChrome(vision.ocrText)
        let alphaCount = meaningfulText.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.count
        let hasReadableText = !vision.ocrText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && alphaCount >= 3
        let qrURL = vision.qrPayloads.first(where: {
            let l = $0.lowercased()
            return l.hasPrefix("http://") || l.hasPrefix("https://")
        })
        let hasGeo = snapshot.latitude != nil && snapshot.longitude != nil

        let record: MemoryRecord
        if hasReadableText {
            let extracted = OnDeviceIntelligence.extractHeuristically(
                text: vision.ocrText,
                titleHint: nil,
                urlHint: qrURL,
                capturedAt: snapshot.capturedAt
            )
            let resolvedURL = extracted.url ?? qrURL
            let domain = resolvedURL.flatMap { URL(string: $0)?.host }
            var mergedTags = Set(extracted.tags)
            for label in vision.visualLabels.prefix(5) {
                mergedTags.insert(label)
            }
            if !vision.qrPayloads.isEmpty {
                mergedTags.insert("qr-code")
            }
            var mergedEntities = extracted.entities
            for payload in vision.qrPayloads.prefix(3) {
                mergedEntities.append(MemoryEntity(kind: "qr", value: String(payload.prefix(180))))
            }
            record = MemoryRecord(
                id: "asset:\(snapshot.localId)",
                source: snapshot.isScreenshot ? .screenshot : .photo,
                kind: extracted.kind,
                title: extracted.title,
                summary: extracted.summary,
                rawText: vision.ocrText,
                url: resolvedURL,
                domain: domain,
                localAssetId: snapshot.localId,
                latitude: snapshot.latitude,
                longitude: snapshot.longitude,
                placeName: extracted.placeName,
                merchant: extracted.merchant,
                amountText: extracted.amountText,
                deadlineAt: extracted.deadlineAt,
                tags: Array(mergedTags).sorted(),
                entities: mergedEntities,
                capturedAt: snapshot.capturedAt
            )
        } else if !vision.qrPayloads.isEmpty {
            let primaryQR = vision.qrPayloads[0]
            let domain = qrURL.flatMap { URL(string: $0)?.host }
            let kind: MemoryKind = qrURL != nil ? .link : .ticket
            let title = domain.map { "QR Link · \($0)" } ?? "Scanned QR / Barcode"
            let summary = String(primaryQR.prefix(140))
            var tags = ["qr-code", kind.rawValue]
            tags.append(contentsOf: vision.visualLabels.prefix(4))
            record = MemoryRecord(
                id: "asset:\(snapshot.localId)",
                source: snapshot.isScreenshot ? .screenshot : .photo,
                kind: kind,
                title: title,
                summary: summary,
                rawText: vision.qrPayloads.joined(separator: "\n"),
                url: qrURL,
                domain: domain,
                localAssetId: snapshot.localId,
                latitude: snapshot.latitude,
                longitude: snapshot.longitude,
                tags: Array(Set(tags)).sorted(),
                entities: vision.qrPayloads.prefix(3).map { MemoryEntity(kind: "qr", value: String($0.prefix(180))) },
                capturedAt: snapshot.capturedAt
            )
        } else if !vision.visualLabels.isEmpty || hasGeo {
            let topLabels = Array(vision.visualLabels.prefix(5))
            let displayLabels = topLabels.prefix(2).map { $0.capitalized }
            let isPlaceLike = topLabels.contains(where: { foodAndPlaceVisualLabels.contains($0) }) || hasGeo
            let dateStr = DateFormatter.localizedString(from: snapshot.capturedAt, dateStyle: .medium, timeStyle: .none)
            let noun = snapshot.isScreenshot ? "Screenshot" : "Photo"
            let title: String
            if !displayLabels.isEmpty {
                title = "\(displayLabels.joined(separator: " & ")) · \(dateStr)"
            } else {
                title = "\(noun) · \(dateStr)"
            }
            let summary: String
            if !topLabels.isEmpty {
                summary = "Visual \(noun.lowercased()) · \(topLabels.joined(separator: ", "))"
            } else {
                summary = "Location-tagged \(noun.lowercased()) · Tap to view full image"
            }
            var tags = topLabels
            tags.append("visual")
            if hasGeo { tags.append("geo-photo") }
            record = MemoryRecord(
                id: "asset:\(snapshot.localId)",
                source: snapshot.isScreenshot ? .screenshot : .photo,
                kind: isPlaceLike ? .place : .note,
                title: title,
                summary: summary,
                rawText: topLabels.joined(separator: ", "),
                localAssetId: snapshot.localId,
                latitude: snapshot.latitude,
                longitude: snapshot.longitude,
                tags: Array(Set(tags)).sorted(),
                entities: topLabels.map { MemoryEntity(kind: "visual", value: $0) },
                capturedAt: snapshot.capturedAt
            )
        } else {
            return .skipped(snapshot.localId, "no_text")
        }

        let embText = SemanticVectorEngine.embeddingText(for: record, visualLabels: vision.visualLabels)
        let textEmbedding = SemanticVectorEngine.embed(text: embText)
        let vector = MemoryVectorEntry(
            id: record.id,
            textEmbedding: textEmbedding,
            featurePrint: vision.featurePrintData,
            visualLabels: vision.visualLabels,
            qrPayloads: vision.qrPayloads
        )
        return .indexed(record, vector)
    }

    public static func analyzeVisionMultimodal(
        in cgImage: CGImage,
        isScreenshot: Bool,
        includeFeaturePrint: Bool = true
    ) -> VisionMultimodalResult {
        autoreleasepool {
            var recognizedText = ""
            var visualLabels: [String] = []
            var qrPayloads: [String] = []
            var featurePrintData: Data?

            let textReq = VNRecognizeTextRequest { req, _ in
                let obs = (req.results as? [VNRecognizedTextObservation]) ?? []
                recognizedText = obs.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
            }
            if isScreenshot {
                textReq.recognitionLevel = .accurate
                textReq.usesLanguageCorrection = true
            } else {
                // Stage 1: blazing-fast Neural Engine text check (~12-20 ms)
                textReq.recognitionLevel = .fast
                textReq.usesLanguageCorrection = false
            }

            let barcodeReq = VNDetectBarcodesRequest { req, _ in
                let obs = (req.results as? [VNBarcodeObservation]) ?? []
                qrPayloads = obs.compactMap { $0.payloadStringValue?.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
            }
            barcodeReq.symbologies = [.qr, .aztec, .pdf417]

            let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])

            // Run OCR independently first so an Espresso/ANE error in secondary models can never abort text extraction.
            try? handler.perform([textReq])

            let fastMeaningful = OnDeviceIntelligence.stripScreenshotChrome(recognizedText)
            let fastAlnum = fastMeaningful.unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.count

            // Stage 2 upgrade: if a regular camera photo actually contains real readable text (menu, sign, receipt),
            // re-run accurate OCR with language correction so every word & dollar amount is crisp!
            if !isScreenshot && fastAlnum >= 8 {
                var accurateText = ""
                let accurateReq = VNRecognizeTextRequest { req, _ in
                    let obs = (req.results as? [VNRecognizedTextObservation]) ?? []
                    accurateText = obs.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
                }
                accurateReq.recognitionLevel = .accurate
                accurateReq.usesLanguageCorrection = true
                try? handler.perform([accurateReq])
                if !accurateText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    recognizedText = accurateText
                }
            }

            // Only run QR/barcode detection when image didn't already yield long text (or on screenshots).
            if isScreenshot || fastAlnum < 40 {
                try? handler.perform([barcodeReq])
            }

            // Run scene/object classification for images without readable OCR text (screenshots & camera photos).
            if fastAlnum < 16 {
                let classifyReq = VNClassifyImageRequest { req, _ in
                    let obs = (req.results as? [VNClassificationObservation]) ?? []
                    var labels: [String] = []
                    for item in obs where item.confidence >= 0.28 {
                        if let clean = cleanVisualLabel(item.identifier), !labels.contains(clean) {
                            labels.append(clean)
                            if labels.count >= 5 { break }
                        }
                    }
                    visualLabels = labels
                }
                try? handler.perform([classifyReq])
            }

            // Run ScenePrint visual fingerprint only when explicitly requested (e.g., picked photos / on-demand),
            // never across 10,000+ bulk scan frames to keep iOS Jetsam RAM strictly flat (~100 MB).
            if includeFeaturePrint {
                let featureReq = VNGenerateImageFeaturePrintRequest { req, _ in
                    if let obs = req.results?.first as? VNFeaturePrintObservation {
                        featurePrintData = SemanticVectorEngine.archiveFeaturePrint(obs)
                    }
                }
                try? handler.perform([featureReq])
            }

            return VisionMultimodalResult(
                ocrText: recognizedText,
                visualLabels: visualLabels,
                qrPayloads: qrPayloads,
                featurePrintData: featurePrintData
            )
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
#endif

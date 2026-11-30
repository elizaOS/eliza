import Foundation
import UIKit
import XCTest
@testable import ElizaMemoryGraphCore
@testable import ElizaPhotoGraphCore

final class PhotoGraphScannerAndCacheTests: XCTestCase {
    private var tempDirectory: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        tempDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("eliza-photo-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDirectory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        if let tempDirectory {
            try? FileManager.default.removeItem(at: tempDirectory)
        }
        try super.tearDownWithError()
    }

    func testBatchPaginationReachesOlderScreenshotsAndSkipsBlankOnes() {
        let libraryIDs = (1...105).map { String(format: "ASSET-%03d/L0/001", $0) }
        var indexed = Set<String>()
        var skipped = Set<String>()

        // Batch 1: 105 unindexed -> takes newest 40, leaves 65
        let batch1 = ScreenshotScanner.planBatch(
            libraryAssetIDs: libraryIDs,
            indexedIDs: indexed,
            skippedIDs: skipped,
            batchSize: 40
        )
        XCTAssertEqual(batch1.totalInLibrary, 105)
        XCTAssertEqual(batch1.alreadyProcessedCount, 0)
        XCTAssertEqual(batch1.batchIDs.count, 40)
        XCTAssertEqual(batch1.batchIDs.first, "ASSET-001/L0/001")
        XCTAssertEqual(batch1.batchIDs.last, "ASSET-040/L0/001")
        XCTAssertEqual(batch1.remainingAfterBatch, 65)

        // Simulate 30 indexed + 10 blank skipped
        indexed.formUnion(batch1.batchIDs.prefix(30))
        skipped.formUnion(batch1.batchIDs.suffix(10))

        // Batch 2: must reach ASSET-041..080 (NOT stuck on ASSET-001..040!)
        let batch2 = ScreenshotScanner.planBatch(
            libraryAssetIDs: libraryIDs,
            indexedIDs: indexed,
            skippedIDs: skipped,
            batchSize: 40
        )
        XCTAssertEqual(batch2.alreadyProcessedCount, 40)
        XCTAssertEqual(batch2.batchIDs.count, 40)
        XCTAssertEqual(batch2.batchIDs.first, "ASSET-041/L0/001")
        XCTAssertEqual(batch2.batchIDs.last, "ASSET-080/L0/001")
        XCTAssertEqual(batch2.remainingAfterBatch, 25)

        indexed.formUnion(batch2.batchIDs)

        // Batch 3: remaining 25 (ASSET-081..105)
        let batch3 = ScreenshotScanner.planBatch(
            libraryAssetIDs: libraryIDs,
            indexedIDs: indexed,
            skippedIDs: skipped,
            batchSize: 40
        )
        XCTAssertEqual(batch3.alreadyProcessedCount, 80)
        XCTAssertEqual(batch3.batchIDs.count, 25)
        XCTAssertEqual(batch3.batchIDs.first, "ASSET-081/L0/001")
        XCTAssertEqual(batch3.batchIDs.last, "ASSET-105/L0/001")
        XCTAssertEqual(batch3.remainingAfterBatch, 0)

        indexed.formUnion(batch3.batchIDs)

        // Batch 4: 0 left
        let batch4 = ScreenshotScanner.planBatch(
            libraryAssetIDs: libraryIDs,
            indexedIDs: indexed,
            skippedIDs: skipped,
            batchSize: 40
        )
        XCTAssertTrue(batch4.batchIDs.isEmpty)
        XCTAssertEqual(batch4.remainingAfterBatch, 0)
        XCTAssertEqual(batch4.alreadyProcessedCount, 105)
    }

    @MainActor
    func testAssetImageCacheStoresDownsamplesAndReloadsFromDisk() async throws {
        let cacheDir = tempDirectory.appendingPathComponent("thumbs", isDirectory: true)
        let cache = AssetImageCache(directoryURL: cacheDir)
        let assetID = "F1B2C3D4-E5F6-7890-ABCD-1234567890AB/L0/001"

        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 1200, height: 1800))
        let synthetic = renderer.image { ctx in
            UIColor.systemIndigo.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 1200, height: 1800))
            UIColor.white.setFill()
            ctx.fill(CGRect(x: 100, y: 100, width: 1000, height: 400))
        }

        XCTAssertTrue(cache.storeImage(synthetic, forAssetId: assetID))

        // Immediate memory cache hit
        XCTAssertNotNil(cache.cachedImage(forAssetId: assetID, maxDimension: 220))

        // Cold instance reading from disk only
        let coldCache = AssetImageCache(directoryURL: cacheDir)
        let loadedThumb = await coldCache.thumbnail(forAssetId: assetID, maxDimension: 220)
        let thumb = try XCTUnwrap(loadedThumb)
        XCTAssertLessThanOrEqual(max(thumb.size.width, thumb.size.height), 230)

        let loadedFull = await coldCache.fullImage(forAssetId: assetID, maxDimension: 1400)
        let full = try XCTUnwrap(loadedFull)
        XCTAssertGreaterThan(max(full.size.width, full.size.height), 600)
        XCTAssertLessThanOrEqual(max(full.size.width, full.size.height), 1410)

        let loadedJpeg320 = await coldCache.jpegData(forAssetId: assetID, maxDimension: 320)
        let loadedJpeg1400 = await coldCache.jpegData(forAssetId: assetID, maxDimension: 1400)
        let jpeg320 = try XCTUnwrap(loadedJpeg320)
        let jpeg1400 = try XCTUnwrap(loadedJpeg1400)
        XCTAssertGreaterThan(jpeg320.count, 500)
        XCTAssertGreaterThan(jpeg1400.count, jpeg320.count)

        coldCache.removeCachedImages(forAssetId: assetID)
        XCTAssertNil(coldCache.cachedImage(forAssetId: assetID, maxDimension: 220))
        let missing = await coldCache.jpegData(forAssetId: assetID, maxDimension: 320)
        XCTAssertNil(missing)
    }

    func testLiveVisionOCRSamplePackIndexesAndPersistsImages() async throws {
        let db = MemoryGraphDatabase(
            databaseURL: tempDirectory.appendingPathComponent("demo_pack.sqlite")
        )
        let scanner = ScreenshotScanner()
        let count = try await scanner.runLiveVisionOCRSamplePack(database: db)
        XCTAssertEqual(count, 5)

        let records = try await db.list(sources: [.screenshot], limit: 50)
        XCTAssertEqual(records.count, 5)

        for record in records {
            let assetId = try XCTUnwrap(record.localAssetId)
            let data = await AssetImageCache.shared.jpegData(forAssetId: assetId, maxDimension: 320)
            XCTAssertNotNil(data, "Expected persisted demo screenshot JPEG for \(assetId)")
        }
    }
}

#if os(iOS)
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

    func testStaleDeadlineNotificationsAreTheOnesSyncNoLongerWants() {
        XCTAssertEqual(
            PlaceGeofenceEngine.staleDeadlineNotificationIds(
                ["eliza-deadline:keep", "eliza-deadline:gone", "eliza-arrive:gone", "other"],
                desired: ["eliza-deadline:keep"]
            ),
            ["eliza-deadline:gone"]
        )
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

    @MainActor
    func testPickedPhotosIndexBothTextAndVisualPhotosAndPersistOGImages() async throws {
        let db = MemoryGraphDatabase(
            databaseURL: tempDirectory.appendingPathComponent("picked_pack.sqlite")
        )
        let scanner = ScreenshotScanner()

        let textRenderer = UIGraphicsImageRenderer(size: CGSize(width: 720, height: 960))
        let textImage = textRenderer.image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 720, height: 960))
            let attrs: [NSAttributedString.Key: Any] = [
                .font: UIFont.systemFont(ofSize: 44, weight: .bold),
                .foregroundColor: UIColor.black
            ]
            NSString(string: "Blue Bottle Coffee\n66 Mint St, San Francisco, CA\nTotal: $14.50").draw(
                in: CGRect(x: 48, y: 120, width: 620, height: 400),
                withAttributes: attrs
            )
        }
        let blankRenderer = UIGraphicsImageRenderer(size: CGSize(width: 600, height: 800))
        let blankImage = blankRenderer.image { ctx in
            UIColor.systemTeal.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 600, height: 800))
        }

        let textData = try XCTUnwrap(textImage.jpegData(compressionQuality: 0.9))
        let blankData = try XCTUnwrap(blankImage.jpegData(compressionQuality: 0.9))

        let progress = try await scanner.indexPickedPhotos(
            [
                PickedPhotoInput(id: "picked-test-text", imageData: textData, isScreenshot: true),
                PickedPhotoInput(id: "picked-test-visual", imageData: blankData, latitude: 37.7825, longitude: -122.4079, isScreenshot: false)
            ],
            database: db
        )
        XCTAssertEqual(progress.batchTotal, 2)
        XCTAssertEqual(progress.newlyIndexed, 2)
        XCTAssertFalse(progress.isScanning)

        let records = try await db.list(limit: 10)
        XCTAssertEqual(records.count, 2)
        XCTAssertTrue(records.contains(where: { $0.localAssetId == "picked-test-text" }))
        let visualRecord = try XCTUnwrap(records.first(where: { $0.localAssetId == "picked-test-visual" }))
        XCTAssertEqual(visualRecord.kind, .place)
        XCTAssertTrue(visualRecord.hasLocation)

        let fullData = await AssetImageCache.shared.jpegData(forAssetId: "picked-test-visual", maxDimension: 1400)
        XCTAssertNotNil(fullData)
        AssetImageCache.shared.removeCachedImages(forAssetId: "picked-test-text")
        AssetImageCache.shared.removeCachedImages(forAssetId: "picked-test-visual")
    }

    func testScanAllPlanAndDynamicIslandChromeRepair() async throws {
        let ids = (1...120).map { "A-\($0)" }
        let allPlan = ScreenshotScanner.planBatch(
            libraryAssetIDs: ids,
            indexedIDs: Set(ids.prefix(20)),
            skippedIDs: [],
            batchSize: 0
        )
        XCTAssertEqual(allPlan.batchIDs.count, 100)
        XCTAssertEqual(allPlan.remainingAfterBatch, 0)

        let raw1 = "3:07 ·\n•ll 5Gč 58\nAction Required\nYou have a credit freeze in place."
        let ext1 = OnDeviceIntelligence.extractHeuristically(text: raw1)
        XCTAssertEqual(ext1.title, "Action Required")

        let raw2 = "12:09 A\n• Safari\nTransaction Details\nApple Store\n$4,299.47\nPending transaction"
        let ext2 = OnDeviceIntelligence.extractHeuristically(text: raw2)
        XCTAssertFalse(OnDeviceIntelligence.looksLikeChromeTitle(ext2.title))
        XCTAssertFalse(ext2.title.contains("12:09"))

        let db = MemoryGraphDatabase(databaseURL: tempDirectory.appendingPathComponent("repair.sqlite"))
        try await db.upsert(MemoryRecord(
            id: "asset:stale-chrome",
            source: .screenshot,
            kind: .note,
            title: "•ll 5Gč 58",
            summary: "•ll 5Gč 58",
            rawText: raw1
        ))
        let repaired = try await db.repairChromeTitlesIfNeeded()
        XCTAssertEqual(repaired, 1)
        let fixed = try await db.get(id: "asset:stale-chrome")
        XCTAssertEqual(fixed?.title, "Action Required")
    }

    func testTurboBatchUpsertInsightsSpendingAndStreamingAssistant() async throws {
        let db = MemoryGraphDatabase(databaseURL: tempDirectory.appendingPathComponent("turbo_ai.sqlite"))
        let r1 = MemoryRecord(
            id: "asset:receipt-1",
            source: .screenshot,
            kind: .receipt,
            title: "Zara Receipt ($189.00)",
            summary: "Wool coat order #ZR-1 · 14 day return window",
            rawText: "ZARA Order #ZR-1 Total: $189.00 Return within 14 days",
            merchant: "Zara",
            amountText: "$189.00",
            deadlineAt: Calendar.current.date(byAdding: .day, value: 5, to: Date()),
            tags: ["receipt", "return-window"]
        )
        let r2 = MemoryRecord(
            id: "asset:receipt-2",
            source: .photo,
            kind: .receipt,
            title: "Blue Bottle Coffee ($11.50)",
            summary: "Latte & pastry in San Francisco",
            rawText: "Blue Bottle Coffee Mint Plaza $11.50",
            placeName: "San Francisco, CA",
            merchant: "Blue Bottle",
            amountText: "$11.50",
            tags: ["receipt", "coffee"]
        )
        let r3 = MemoryRecord(
            id: "asset:spot-1",
            source: .photo,
            kind: .place,
            title: "Ramen Nagi Palo Alto",
            summary: "Tonkotsu black king ramen on Bryant St",
            rawText: "Ramen Nagi 541 Bryant St Palo Alto Tonkotsu",
            latitude: 37.4455,
            longitude: -122.1609,
            placeName: "Palo Alto, CA",
            tags: ["ramen", "noodles", "food"]
        )

        try await db.upsertBatch([
            (r1, nil),
            (r2, nil),
            (r3, nil)
        ])
        try await db.markAssetsSkippedBatch([("blank-1", "no_text"), ("blank-2", "no_text")])

        let skipped = try await db.skippedAssetIDs()
        XCTAssertEqual(skipped.count, 2)

        let spend = try await db.spendingSummary()
        XCTAssertEqual(spend.receiptCount, 2)
        XCTAssertEqual(spend.totalAmount, 200.50, accuracy: 0.01)

        let insights = try await db.computeInsights()
        XCTAssertEqual(insights.totalCount, 3)
        XCTAssertEqual(insights.receiptCount, 2)
        XCTAssertEqual(insights.geoPlacesCount, 1)
        XCTAssertEqual(insights.upcomingDeadlinesCount, 1)
        XCTAssertEqual(SemanticVectorEngine.parseDollarAmount(from: "$1,299.50"), 1299.50)

        let spendAnswer = await OnDeviceIntelligence.askMemory(
            question: "How much did I spend on receipts?",
            records: [],
            database: db
        )
        XCTAssertFalse(spendAnswer.answer.isEmpty)

        final class DeltaBox: @unchecked Sendable {
            let lock = NSLock()
            var chunks: [String] = []
            func append(_ s: String) {
                lock.lock()
                chunks.append(s)
                lock.unlock()
            }
        }
        let box = DeltaBox()
        let streamReply = await OnDeviceIntelligence.streamAssistantReply(
            userMessage: "Where is Ramen Nagi?",
            history: [ChatHistoryTurn(role: "user", text: "Hi Alpha")],
            database: db,
            onDelta: { delta, _ in box.append(delta) }
        )
        XCTAssertFalse(streamReply.fullText.isEmpty)
        XCTAssertFalse(box.chunks.isEmpty)
    }
}
#endif

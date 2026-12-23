import Foundation
import XCTest
@testable import ElizaMemoryGraphCore

final class MemoryGraphDatabaseTests: XCTestCase {
    private var tempDirectory: URL!
    private var database: MemoryGraphDatabase!

    override func setUpWithError() throws {
        try super.setUpWithError()
        tempDirectory = FileManager.default.temporaryDirectory
            .appendingPathComponent("eliza-memory-db-tests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDirectory, withIntermediateDirectories: true)
        database = MemoryGraphDatabase(
            databaseURL: tempDirectory.appendingPathComponent("test_memory_graph.sqlite")
        )
    }

    override func tearDownWithError() throws {
        database = nil
        if let tempDirectory {
            try? FileManager.default.removeItem(at: tempDirectory)
        }
        try super.tearDownWithError()
    }

    func testAppGroupIdentifierTrimsConfiguredValue() {
        XCTAssertEqual(
            AppGroupContainer.resolveAppGroupIdentifier(
                configured: "  group.ai.elizaos.memory\n",
                bundleIdentifier: "ai.elizaos.app"
            ),
            "group.ai.elizaos.memory"
        )
        XCTAssertEqual(
            AppGroupContainer.resolveAppGroupIdentifier(
                configured: " \n ",
                bundleIdentifier: "ai.elizaos.app.Extension"
            ),
            "group.ai.elizaos.app"
        )
        XCTAssertEqual(
            AppGroupContainer.resolveAppGroupIdentifier(
                configured: nil,
                bundleIdentifier: "ai.elizaos.app.SafariExtension"
            ),
            "group.ai.elizaos.app"
        )
        XCTAssertEqual(
            AppGroupContainer.resolveAppGroupIdentifier(configured: nil, bundleIdentifier: nil),
            "group.ai.elizaos.memory"
        )
    }

    func testUpsertListFindByURLAndStats() async throws {
        let now = Date()
        let safari = MemoryRecord(
            id: "rec-safari-1",
            source: .safariPage,
            kind: .product,
            title: "Sony WH-1000XM6",
            summary: "Wireless headphones $348.00",
            rawText: "Sony WH-1000XM6 headphones with 30 day return window",
            url: "https://www.amazon.com/dp/B0SONYWH1000",
            domain: "www.amazon.com",
            merchant: "Amazon",
            amountText: "$348.00",
            deadlineAt: now.addingTimeInterval(10 * 86_400),
            tags: ["product", "headphones"],
            entities: [MemoryEntity(kind: "price", value: "$348.00")],
            capturedAt: now.addingTimeInterval(-3600),
            createdAt: now.addingTimeInterval(-3600),
            pinned: false
        )
        let screenshot = MemoryRecord(
            id: "rec-shot-1",
            source: .screenshot,
            kind: .place,
            title: "Ramen Nagi Palo Alto",
            summary: "541 Bryant St, Palo Alto, CA",
            rawText: "Ramen Nagi Palo Alto Black King Ramen",
            localAssetId: "asset-ramen-1",
            latitude: 37.4455,
            longitude: -122.1609,
            placeName: "541 Bryant St, Palo Alto, CA",
            tags: ["place", "geo-candidate"],
            capturedAt: now.addingTimeInterval(-7200),
            createdAt: now.addingTimeInterval(-7200),
            pinned: true
        )

        try await database.upsert(safari)
        try await database.upsert(screenshot)

        let all = try await database.list()
        XCTAssertEqual(all.map(\.id), ["rec-shot-1", "rec-safari-1"])

        let safariOnly = try await database.list(sources: [.safariPage])
        XCTAssertEqual(safariOnly.map(\.id), ["rec-safari-1"])

        let placesOnly = try await database.list(kind: .place)
        XCTAssertEqual(placesOnly.map(\.id), ["rec-shot-1"])

        let foundByURL = try await database.findByURL("https://www.amazon.com/dp/B0SONYWH1000")
        XCTAssertEqual(foundByURL?.id, "rec-safari-1")
        XCTAssertEqual(foundByURL?.amountText, "$348.00")
        XCTAssertEqual(foundByURL?.tags, ["product", "headphones"])
        XCTAssertEqual(foundByURL?.entities.count, 1)

        let assetIDs = try await database.indexedAssetIDs()
        XCTAssertEqual(assetIDs, ["asset-ramen-1"])

        let stats = try await database.stats()
        XCTAssertEqual(stats.totalCount, 2)
        XCTAssertEqual(stats.safariCount, 1)
        XCTAssertEqual(stats.screenshotCount, 1)
        XCTAssertEqual(stats.placesCount, 1)
        XCTAssertEqual(stats.deadlinesCount, 1)

        XCTAssertTrue(AIProviderSettings().cloudBaseURL.isEmpty)
        let configuredProvider = AIProviderSettings(
            mode: .elizaCloud,
            cloudBaseURL: "https://workspace.test/example",
            cloudModel: "workspace-model"
        )
        let storedProvider = try JSONEncoder().encode(configuredProvider)
        XCTAssertEqual(try JSONDecoder().decode(AIProviderSettings.self, from: storedProvider), configuredProvider)
        let existingNote = try JSONDecoder().decode(MemorySource.self, from: Data(#""alpha_note""#.utf8))
        XCTAssertEqual(existingNote, .alphaNote)

        let pageAnswer = await OnDeviceIntelligence.analyzeWebPage(
            title: "Synthetic private Safari page",
            url: "https://private-page.test/example",
            text: "A private fixture includes a service fee.",
            question: "What are the fees?",
            relatedMemories: [screenshot]
        )
        let memoryAnswer = await OnDeviceIntelligence.askMemory(question: "Where was my saved restaurant?", records: [screenshot], database: database)
        let graphStream = await OnDeviceIntelligence.streamAssistantReply(
            userMessage: "What was in the graph?",
            history: [ChatHistoryTurn(role: "assistant", text: "Synthetic private graph history")],
            activeTabSummary: "Synthetic private graph tab",
            database: database,
            onDelta: { _, _ in }
        )
        for (answer, engine) in [(pageAnswer.answer, pageAnswer.engineUsed), (memoryAnswer.answer, memoryAnswer.engineUsed), (graphStream.fullText, graphStream.engineUsed)] {
            XCTAssertFalse(answer.isEmpty)
            XCTAssertTrue(engine.contains("On-Device") || engine.hasPrefix("Apple Intelligence"))
        }
    }

    func testUpsertReplacesRecordAndRefreshesFTS() async throws {
        let initial = MemoryRecord(
            id: "rec-update-1",
            source: .screenshot,
            kind: .note,
            title: "Old Draft Title",
            summary: "Contains obsoletetoken",
            rawText: "obsoletetoken in original screenshot"
        )
        try await database.upsert(initial)

        let beforeUpdate = try await database.search(query: "obsoletetoken")
        XCTAssertEqual(beforeUpdate.map(\.id), ["rec-update-1"])

        let updated = MemoryRecord(
            id: "rec-update-1",
            source: .screenshot,
            kind: .recipe,
            title: "Chili Crisp Garlic Noodles",
            summary: "Contains freshtoken",
            rawText: "freshtoken chili crisp noodles recipe"
        )
        try await database.upsert(updated)

        let all = try await database.list()
        XCTAssertEqual(all.count, 1)
        XCTAssertEqual(all.first?.title, "Chili Crisp Garlic Noodles")
        XCTAssertEqual(all.first?.kind, .recipe)

        let staleSearch = try await database.search(query: "obsoletetoken")
        XCTAssertTrue(staleSearch.isEmpty)

        let freshSearch = try await database.search(query: "freshtoken")
        XCTAssertEqual(freshSearch.map(\.id), ["rec-update-1"])
    }

    func testFTS5RankedSearchAndFiltering() async throws {
        let now = Date()
        let strongMatch = MemoryRecord(
            id: "ramen-strong",
            source: .screenshot,
            kind: .place,
            title: "Ramen Nagi Black King Ramen",
            summary: "Best ramen spot in Palo Alto ramen lovers must try",
            rawText: "Ramen Nagi serves tonkotsu ramen and black garlic ramen",
            placeName: "Ramen Nagi Palo Alto",
            tags: ["ramen", "place"],
            capturedAt: now.addingTimeInterval(-3600)
        )
        let weakMatch = MemoryRecord(
            id: "ramen-weak",
            source: .safariPage,
            kind: .article,
            title: "Weekend Travel Guide for California",
            summary: "Includes parks, museums, beaches, coffee shops, bakeries, bookstores, and a quick noodle stop",
            rawText: "Long itinerary covering Golden Gate Park, museums, coastal drives, hotels, beaches, hiking trails, galleries, and one mention of ramen at the end of a long travel article.",
            url: "https://example.com/california-guide",
            domain: "example.com",
            capturedAt: now
        )
        let unrelated = MemoryRecord(
            id: "receipt-unrelated",
            source: .screenshot,
            kind: .receipt,
            title: "Zara Wool Overcoat Receipt",
            summary: "Total $189.00",
            rawText: "Zara Order Confirmed #ZR-884120",
            merchant: "Zara",
            capturedAt: now
        )

        try await database.upsert(weakMatch)
        try await database.upsert(strongMatch)
        try await database.upsert(unrelated)

        let ranked = try await database.search(query: "ramen")
        XCTAssertEqual(ranked.map(\.id), ["ramen-strong", "ramen-weak"])

        let prefixSearch = try await database.search(query: "tonkot")
        XCTAssertEqual(prefixSearch.map(\.id), ["ramen-strong"])

        let safariFiltered = try await database.search(query: "ramen", sources: [.safariPage])
        XCTAssertEqual(safariFiltered.map(\.id), ["ramen-weak"])

        let kindFiltered = try await database.search(query: "ramen", kind: .place)
        XCTAssertEqual(kindFiltered.map(\.id), ["ramen-strong"])

        let blankFallback = try await database.search(query: "   ")
        XCTAssertEqual(blankFallback.count, 3)
    }

    func testUpcomingDeadlinesFilteringAndChronologicalOrder() async throws {
        let now = Date()
        let expired = MemoryRecord(
            id: "deadline-expired",
            source: .screenshot,
            kind: .receipt,
            title: "Old Return",
            summary: "Expired 5 days ago",
            rawText: "Return expired",
            deadlineAt: now.addingTimeInterval(-5 * 86_400)
        )
        let soonest = MemoryRecord(
            id: "deadline-soon",
            source: .screenshot,
            kind: .receipt,
            title: "Zara Return",
            summary: "Due in 3 days",
            rawText: "Return window 14 days",
            deadlineAt: now.addingTimeInterval(3 * 86_400)
        )
        let later = MemoryRecord(
            id: "deadline-later",
            source: .screenshot,
            kind: .ticket,
            title: "ANA Flight Check-in",
            summary: "Due in 12 days",
            rawText: "Flight NH7",
            deadlineAt: now.addingTimeInterval(12 * 86_400)
        )
        let beyondHorizon = MemoryRecord(
            id: "deadline-far",
            source: .safariPage,
            kind: .product,
            title: "Extended Warranty",
            summary: "Due in 90 days",
            rawText: "90 day window",
            deadlineAt: now.addingTimeInterval(90 * 86_400)
        )
        let noDeadline = MemoryRecord(
            id: "deadline-none",
            source: .screenshot,
            kind: .recipe,
            title: "Noodles",
            summary: "No deadline",
            rawText: "Recipe"
        )

        for record in [later, beyondHorizon, expired, noDeadline, soonest] {
            try await database.upsert(record)
        }

        let upcoming = try await database.upcomingDeadlines(withinDays: 30)
        XCTAssertEqual(upcoming.map(\.id), ["deadline-soon", "deadline-later"])
    }

    func testGeoTaggedQueriesAndSourceFilter() async throws {
        let shotPlace = MemoryRecord(
            id: "geo-shot",
            source: .screenshot,
            kind: .place,
            title: "Tartine Bakery",
            summary: "Mission District",
            rawText: "600 Guerrero St",
            latitude: 37.7614,
            longitude: -122.4241,
            placeName: "Tartine Bakery"
        )
        let safariPlace = MemoryRecord(
            id: "geo-safari",
            source: .safariPage,
            kind: .place,
            title: "Kyoto Machiya",
            summary: "Higashiyama",
            rawText: "Kyoto townhouse",
            url: "https://www.airbnb.com/rooms/1",
            latitude: 35.0037,
            longitude: 135.7785,
            placeName: "Higashiyama, Kyoto"
        )
        let nonGeo = MemoryRecord(
            id: "non-geo",
            source: .screenshot,
            kind: .receipt,
            title: "Online Receipt",
            summary: "No coordinates",
            rawText: "Receipt total $25.00"
        )

        try await database.upsert(shotPlace)
        try await database.upsert(safariPlace)
        try await database.upsert(nonGeo)

        let allGeo = try await database.geoTaggedRecords()
        XCTAssertEqual(Set(allGeo.map(\.id)), ["geo-shot", "geo-safari"])

        let shotGeoOnly = try await database.geoTaggedRecords(sources: [.screenshot])
        XCTAssertEqual(shotGeoOnly.map(\.id), ["geo-shot"])
    }

    func testDeleteRemovesRecordFromAllQueries() async throws {
        let record = MemoryRecord(
            id: "rec-delete-me",
            source: .screenshot,
            kind: .place,
            title: "Temporary Spot",
            summary: "UniqueTokenDeleteCheck",
            rawText: "UniqueTokenDeleteCheck at 100 Main St",
            url: "https://example.com/temp-spot",
            localAssetId: "asset-temp-delete",
            latitude: 37.7749,
            longitude: -122.4194,
            placeName: "100 Main St",
            deadlineAt: Date().addingTimeInterval(4 * 86_400)
        )

        try await database.upsert(record)
        let beforeList = try await database.list()
        let beforeSearch = try await database.search(query: "UniqueTokenDeleteCheck")
        let beforeURL = try await database.findByURL("https://example.com/temp-spot")
        XCTAssertEqual(beforeList.count, 1)
        XCTAssertEqual(beforeSearch.count, 1)
        XCTAssertNotNil(beforeURL)

        try await database.delete(id: "rec-delete-me")

        let afterList = try await database.list()
        let afterSearch = try await database.search(query: "UniqueTokenDeleteCheck")
        let afterURL = try await database.findByURL("https://example.com/temp-spot")
        let afterAssetIDs = try await database.indexedAssetIDs()
        let afterGeo = try await database.geoTaggedRecords()
        let afterDeadlines = try await database.upcomingDeadlines(withinDays: 30)
        XCTAssertTrue(afterList.isEmpty)
        XCTAssertTrue(afterSearch.isEmpty)
        XCTAssertNil(afterURL)
        XCTAssertTrue(afterAssetIDs.isEmpty)
        XCTAssertTrue(afterGeo.isEmpty)
        XCTAssertTrue(afterDeadlines.isEmpty)
    }

    func testUpsertAndDeletePostDidChangeNotificationOnMainActor() async throws {
        let upsertExpectation = expectation(description: "elizaMemoryGraphDidChange on upsert")
        var upsertOnMainThread = false
        let upsertToken = NotificationCenter.default.addObserver(
            forName: .elizaMemoryGraphDidChange,
            object: nil,
            queue: nil
        ) { _ in
            upsertOnMainThread = Thread.isMainThread
            upsertExpectation.fulfill()
        }

        let record = MemoryRecord(
            id: "rec-notify-1",
            source: .manual,
            kind: .note,
            title: "Reactive Note",
            summary: "Verifies change broadcast",
            rawText: "Reactive notification test"
        )
        try await database.upsert(record)
        await fulfillment(of: [upsertExpectation], timeout: 2.0)
        NotificationCenter.default.removeObserver(upsertToken)
        XCTAssertTrue(upsertOnMainThread)

        let deleteExpectation = expectation(description: "elizaMemoryGraphDidChange on delete")
        var deleteOnMainThread = false
        let deleteToken = NotificationCenter.default.addObserver(
            forName: .elizaMemoryGraphDidChange,
            object: nil,
            queue: nil
        ) { _ in
            deleteOnMainThread = Thread.isMainThread
            deleteExpectation.fulfill()
        }

        try await database.delete(id: "rec-notify-1")
        await fulfillment(of: [deleteExpectation], timeout: 2.0)
        NotificationCenter.default.removeObserver(deleteToken)
        XCTAssertTrue(deleteOnMainThread)

        let noOpExpectation = expectation(description: "no notification on missing id delete")
        noOpExpectation.isInverted = true
        let noOpToken = NotificationCenter.default.addObserver(
            forName: .elizaMemoryGraphDidChange,
            object: nil,
            queue: nil
        ) { _ in
            noOpExpectation.fulfill()
        }

        try await database.delete(id: "does-not-exist")
        await fulfillment(of: [noOpExpectation], timeout: 0.25)
        NotificationCenter.default.removeObserver(noOpToken)
    }

    func testScannedSkippedAssetsDedupAndClear() async throws {
        let indexed = MemoryRecord(
            id: "asset:shot-1",
            source: .screenshot,
            kind: .note,
            title: "Indexed Shot",
            summary: "Readable text",
            rawText: "Readable screenshot text",
            localAssetId: "shot-1"
        )
        try await database.upsert(indexed)
        try await database.markAssetSkipped("shot-blank-1", reason: "no_text")
        try await database.markAssetSkipped("shot-blank-2", reason: "no_text")
        // Duplicate insert should replace cleanly without throwing
        try await database.markAssetSkipped("shot-blank-1", reason: "no_text")

        let indexedIDs = try await database.indexedAssetIDs()
        let skippedIDs = try await database.skippedAssetIDs()
        let processedIDs = try await database.processedAssetIDs()

        XCTAssertEqual(indexedIDs, ["shot-1"])
        XCTAssertEqual(skippedIDs, ["shot-blank-1", "shot-blank-2"])
        XCTAssertEqual(processedIDs, ["shot-1", "shot-blank-1", "shot-blank-2"])

        try await database.clearSkippedAssets()
        let clearedSkipped = try await database.skippedAssetIDs()
        XCTAssertTrue(clearedSkipped.isEmpty)
        let remainingIndexed = try await database.indexedAssetIDs()
        XCTAssertEqual(remainingIndexed, ["shot-1"])
    }

    func testSetPinnedUpdatesSortOrderAndGet() async throws {
        let now = Date()
        let older = MemoryRecord(
            id: "rec-older",
            source: .screenshot,
            kind: .note,
            title: "Older Note",
            summary: "Old summary",
            rawText: "Older text",
            capturedAt: now.addingTimeInterval(-3600),
            pinned: false
        )
        let newer = MemoryRecord(
            id: "rec-newer",
            source: .screenshot,
            kind: .note,
            title: "Newer Note",
            summary: "New summary",
            rawText: "Newer text",
            capturedAt: now,
            pinned: false
        )
        try await database.upsert(older)
        try await database.upsert(newer)

        let before = try await database.list()
        XCTAssertEqual(before.map(\.id), ["rec-newer", "rec-older"])

        try await database.setPinned(id: "rec-older", pinned: true)
        let fetched = try await database.get(id: "rec-older")
        XCTAssertEqual(fetched?.pinned, true)

        let afterPin = try await database.list()
        XCTAssertEqual(afterPin.map(\.id), ["rec-older", "rec-newer"])

        try await database.setPinned(id: "rec-older", pinned: false)
        let afterUnpin = try await database.list()
        XCTAssertEqual(afterUnpin.map(\.id), ["rec-newer", "rec-older"])
    }
}

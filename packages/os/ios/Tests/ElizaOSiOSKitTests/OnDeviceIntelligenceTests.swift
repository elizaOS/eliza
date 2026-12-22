import Foundation
import XCTest
@testable import ElizaMemoryGraphCore

final class OnDeviceIntelligenceTests: XCTestCase {
    func testExtractRestaurantPlace() {
        let text = """
        Ramen Nagi Palo Alto
        541 Bryant St, Palo Alto, CA
        Must try: Black King Ramen & Green King
        TikTok food find - hidden gem late night ramen
        https://ramennagiusa.com
        """
        let signal = OnDeviceIntelligence.extractHeuristically(
            text: text,
            titleHint: nil,
            urlHint: nil,
            capturedAt: Date()
        )

        XCTAssertEqual(signal.kind, .place)
        XCTAssertEqual(signal.title, "Ramen Nagi Palo Alto")
        XCTAssertEqual(signal.url, "https://ramennagiusa.com")
        XCTAssertNotNil(signal.placeName)
        XCTAssertTrue(signal.placeName?.contains("541 Bryant St") ?? false)
        XCTAssertTrue(signal.tags.contains("place"))
        XCTAssertTrue(signal.tags.contains("geo-candidate"))
        let addressOccurrences = signal.summary.components(separatedBy: "541 Bryant St").count - 1
        XCTAssertEqual(addressOccurrences, 1)
    }

    func testExtractReceiptAndReturnWindow() throws {
        let capturedAt = Date(timeIntervalSince1970: 1_760_000_000)
        let text = """
        Zara Order Confirmed #ZR-884120
        Heavyweight Wool Overcoat - Size L
        Total: $189.00
        Return window: 14 days from delivery
        https://www.zara.com/us
        """
        let signal = OnDeviceIntelligence.extractHeuristically(
            text: text,
            titleHint: nil,
            urlHint: nil,
            capturedAt: capturedAt
        )

        XCTAssertEqual(signal.kind, .receipt)
        XCTAssertEqual(signal.amountText, "$189.00")
        XCTAssertEqual(signal.merchant, "Zara")
        XCTAssertTrue(signal.tags.contains("receipt"))
        XCTAssertTrue(signal.tags.contains("return-window"))

        let expectedDeadline = try XCTUnwrap(
            Calendar.current.date(byAdding: .day, value: 14, to: capturedAt)
        )
        let actualDeadline = try XCTUnwrap(signal.deadlineAt)
        XCTAssertEqual(actualDeadline.timeIntervalSince1970, expectedDeadline.timeIntervalSince1970, accuracy: 1.0)
        XCTAssertTrue(signal.entities.contains { $0.kind == "price" && $0.value == "$189.00" })
        XCTAssertTrue(signal.entities.contains { $0.kind == "deadline" })
    }

    func testExtractRecipe() {
        let text = """
        10-Min Chili Crisp Garlic Noodles Recipe
        Ingredients: 2 tbsp chili crisp, 1 tbsp soy sauce, 1 tsp black vinegar
        Simmer noodles 4 minutes, toss with scallions and soft egg
        """
        let signal = OnDeviceIntelligence.extractHeuristically(
            text: text,
            titleHint: nil,
            urlHint: nil,
            capturedAt: Date()
        )

        XCTAssertEqual(signal.kind, .recipe)
        XCTAssertEqual(signal.title, "10-Min Chili Crisp Garlic Noodles Recipe")
        XCTAssertTrue(signal.tags.contains("recipe"))
        XCTAssertNil(signal.amountText)
        XCTAssertNil(signal.deadlineAt)
    }

    func testExtractTicketWithFutureDepartureDate() {
        let futureDate = Calendar.current.date(byAdding: .day, value: 10, to: Date()) ?? Date()
        let dateFormatter = DateFormatter()
        dateFormatter.locale = Locale(identifier: "en_US_POSIX")
        dateFormatter.dateFormat = "MMMM d, yyyy"
        let formattedDate = dateFormatter.string(from: futureDate)

        let text = """
        Boarding Pass - Flight NH7 SFO to NRT
        Confirmation Code: K8X9LM
        Departure Check-in on \(formattedDate)
        Terminal I Gate G4 Seat 12A
        """
        let signal = OnDeviceIntelligence.extractHeuristically(
            text: text,
            titleHint: nil,
            urlHint: nil,
            capturedAt: Date()
        )

        XCTAssertEqual(signal.kind, .ticket)
        XCTAssertTrue(signal.tags.contains("ticket"))
        XCTAssertNotNil(signal.deadlineAt)
    }

    func testListingPagesWithReturnOrRefundTermsStayPlaceOrProduct() {
        let airbnb = OnDeviceIntelligence.extractHeuristically(
            text: "Private traditional machiya townhouse in Higashiyama, Kyoto. $245/night + $95 cleaning fee + $48 service fee. Non-refundable after 48 hours. 4.92 stars (118 reviews).",
            titleHint: "Kyoto Machiya Townhouse — Higashiyama",
            urlHint: "https://www.airbnb.com/rooms/kyoto-machia-4421",
            capturedAt: Date()
        )
        XCTAssertEqual(airbnb.kind, .place)

        let amazon = OnDeviceIntelligence.extractHeuristically(
            text: "Sony WH-1000XM6 Wireless Noise Canceling Over-Ear Headphones. Price: $348.00. Free shipping. Return window: 30 days. Sponsored comparison alternatives listed below.",
            titleHint: "Sony WH-1000XM6 Noise Canceling Headphones",
            urlHint: "https://www.amazon.com/dp/B0SONYWH1000",
            capturedAt: Date()
        )
        XCTAssertEqual(amazon.kind, .product)
    }

    func testExtractHeuristicallyAndDetectBSAndFeeFlags() {
        let flaggedText = """
        Luxury Stay Offer
        $245/night plus $95 cleaning fee and $48 service fee.
        Membership renews automatically unless cancelled.
        All bookings are non-refundable final sale.
        Sponsored affiliate recommendation.
        """
        let signal = OnDeviceIntelligence.extractHeuristically(
            text: flaggedText,
            titleHint: "Luxury Stay Offer",
            urlHint: "https://www.airbnb.com/rooms/flagged-99",
            capturedAt: Date()
        )

        XCTAssertTrue(signal.tags.contains("watch-out"))
        XCTAssertTrue(signal.tags.contains("auto-renew"))
        XCTAssertTrue(signal.tags.contains("extra-fees"))
        XCTAssertTrue(signal.tags.contains("non-refundable"))
        XCTAssertTrue(signal.tags.contains("sponsored"))

        let watchOutEntities = signal.entities.filter { $0.kind == "watch-out" }
        XCTAssertEqual(watchOutEntities.count, 4)

        let directFlags = OnDeviceIntelligence.detectWatchOutFlags(in: flaggedText)
        XCTAssertEqual(directFlags.count, 4)
        XCTAssertTrue(directFlags.contains { $0.contains("Auto-renewing") })
        XCTAssertTrue(directFlags.contains { $0.contains("service/resort/cleaning fee") })
        XCTAssertTrue(directFlags.contains { $0.contains("non-refundable") })
        XCTAssertTrue(directFlags.contains { $0.contains("Sponsored / affiliate") })

        let cleanText = "Simple sourdough bread recipe with flour, water, salt, and starter."
        let cleanSignal = OnDeviceIntelligence.extractHeuristically(
            text: cleanText,
            titleHint: nil,
            urlHint: nil,
            capturedAt: Date()
        )
        XCTAssertFalse(cleanSignal.tags.contains("watch-out"))
        XCTAssertTrue(OnDeviceIntelligence.detectWatchOutFlags(in: cleanText).isEmpty)
    }

    func testAnalyzeWebPageSurfacesWatchOutsAndRelatedMemories() async {
        let related = MemoryRecord(
            id: "mem-related-1",
            source: .screenshot,
            kind: .place,
            title: "Kyoto Ramen Alley",
            summary: "Saved spot near Higashiyama",
            rawText: "Kyoto ramen"
        )
        let answer = await OnDeviceIntelligence.analyzeWebPage(
            title: "Kyoto Machiya Townhouse",
            url: "https://www.airbnb.com/rooms/kyoto-1",
            text: "$245/night + $95 cleaning fee + $48 service fee. Non-refundable after 48 hours. Auto-renew add-on.",
            question: nil,
            relatedMemories: [related]
        )

        XCTAssertFalse(answer.answer.isEmpty)
        XCTAssertEqual(answer.citedRecords.map(\.id), ["mem-related-1"])
        if !OnDeviceIntelligence.appleIntelligenceAvailable {
            XCTAssertTrue(answer.answer.contains("Watch-outs:"))
            XCTAssertTrue(answer.answer.contains("cleaning fee"))
            XCTAssertTrue(answer.answer.contains("Kyoto Ramen Alley"))
        }
    }

    func testStripScreenshotChromeRemovesStatusBarAndSocialNoise() {
        let noisyOCR = """
        9:41
        12:55
        6:46 PM
        9:41 5G 100%
        LTE
        4G
        Wi-Fi
        100%
        < Back
        Done
        Cancel
        Following
        For You
        Following | For You
        Search or type URL
        Ramen Nagi Palo Alto
        541 Bryant St, Palo Alto, CA
        Must try: Black King Ramen & Green King
        Add comment
        Add comment...
        """

        let cleaned = OnDeviceIntelligence.stripScreenshotChrome(noisyOCR)
        let lines = cleaned.components(separatedBy: .newlines)

        XCTAssertEqual(lines, [
            "Ramen Nagi Palo Alto",
            "541 Bryant St, Palo Alto, CA",
            "Must try: Black King Ramen & Green King"
        ])
    }

    func testExtractHeuristicallyUsesChromeStrippedTitleAndSummary() {
        let realWorldOCR = """
        9:41
        5G 92%
        < Back
        Following
        For You
        Tartine Bakery
        600 Guerrero St, San Francisco, CA
        Best morning bun and country loaf in the Mission
        Add comment
        Done
        """

        let signal = OnDeviceIntelligence.extractHeuristically(
            text: realWorldOCR,
            titleHint: nil,
            urlHint: nil,
            capturedAt: Date()
        )

        XCTAssertEqual(signal.kind, .place)
        XCTAssertEqual(signal.title, "Tartine Bakery")
        XCTAssertFalse(signal.title.contains("9:41"))
        XCTAssertFalse(signal.title.contains("5G"))
        XCTAssertFalse(signal.summary.contains("9:41"))
        XCTAssertFalse(signal.summary.contains("5G"))
        XCTAssertFalse(signal.summary.contains("Following"))
        XCTAssertFalse(signal.summary.contains("Add comment"))
        XCTAssertTrue(signal.summary.contains("morning bun") || signal.summary.contains("600 Guerrero St"))
    }

    func testComputeStreamDeltaPrefixAndNonPrefixSnapshots() {
        // Initial chunk
        let s1 = OnDeviceIntelligence.computeStreamDelta(emitted: "", cumulative: "Hello")
        XCTAssertEqual(s1.delta, "Hello")
        XCTAssertEqual(s1.nextEmitted, "Hello")

        // Normal prefix append
        let s2 = OnDeviceIntelligence.computeStreamDelta(emitted: "Hello", cumulative: "Hello world.")
        XCTAssertEqual(s2.delta, " world.")
        XCTAssertEqual(s2.nextEmitted, "Hello world.")

        // Duplicate / empty snapshot emits no delta
        let sDup = OnDeviceIntelligence.computeStreamDelta(emitted: "Hello world.", cumulative: "Hello world.")
        XCTAssertEqual(sDup.delta, "")
        XCTAssertEqual(sDup.nextEmitted, "Hello world.")

        let sEmpty = OnDeviceIntelligence.computeStreamDelta(emitted: "Hello world.", cumulative: "")
        XCTAssertEqual(sEmpty.delta, "")
        XCTAssertEqual(sEmpty.nextEmitted, "Hello world.")

        // Trailing 1-char punctuation revision + continuation emits only new suffix, never whole string
        let sPunct = OnDeviceIntelligence.computeStreamDelta(
            emitted: "Hello world.",
            cumulative: "Hello world, how are you?"
        )
        XCTAssertEqual(sPunct.delta, " how are you?")
        XCTAssertEqual(sPunct.nextEmitted, "Hello world, how are you?")

        // Trailing 2-char smart-quote revision + continuation emits only new suffix
        let sQuote = OnDeviceIntelligence.computeStreamDelta(
            emitted: "I can't",
            cumulative: "I can\u{2019}t help"
        )
        XCTAssertEqual(sQuote.delta, " help")
        XCTAssertEqual(sQuote.nextEmitted, "I can\u{2019}t help")

        // Shrinking snapshot suppresses append and updates emitted for streamDone
        let sShrunk = OnDeviceIntelligence.computeStreamDelta(emitted: "Hello world", cumulative: "Hello")
        XCTAssertEqual(sShrunk.delta, "")
        XCTAssertEqual(sShrunk.nextEmitted, "Hello")

        // Complete rewrite (LCP == 0) NEVER emits the entire cumulative string as delta
        let sRewrite = OnDeviceIntelligence.computeStreamDelta(
            emitted: "Hello world",
            cumulative: "Goodbye world today"
        )
        XCTAssertEqual(sRewrite.delta, "")
        XCTAssertEqual(sRewrite.nextEmitted, "Goodbye world today")

        // Mid-string rewrite far back suppresses duplicate suffix and lets streamDone finalize
        let sMid = OnDeviceIntelligence.computeStreamDelta(
            emitted: "The quick brown fox",
            cumulative: "The slow brown fox jumps"
        )
        XCTAssertEqual(sMid.delta, "")
        XCTAssertEqual(sMid.nextEmitted, "The slow brown fox jumps")
    }

    func testExtractHeuristicallyKeywordSubstringsDoNotClassify() {
        let barcode = OnDeviceIntelligence.extractHeuristically(
            text: "Barcode scanner setup guide for inventory labels",
            titleHint: nil, urlHint: nil, capturedAt: Date()
        )
        XCTAssertEqual(barcode.kind, .note)
        let workshop = OnDeviceIntelligence.extractHeuristically(
            text: "Workshop safety checklist for the garage",
            titleHint: nil, urlHint: nil, capturedAt: Date()
        )
        XCTAssertEqual(workshop.kind, .note)
        let commercial = OnDeviceIntelligence.extractHeuristically(
            text: "Notes from amazon.commercial and a recheck-in reminder",
            titleHint: nil, urlHint: nil, capturedAt: Date()
        )
        XCTAssertEqual(commercial.kind, .note)
        let gate = OnDeviceIntelligence.extractHeuristically(
            text: "Gate A12 now boarding",
            titleHint: nil, urlHint: nil, capturedAt: Date()
        )
        XCTAssertEqual(gate.kind, .ticket)
        let passes = OnDeviceIntelligence.extractHeuristically(
            text: "Boarding passes for tomorrow",
            titleHint: nil, urlHint: nil, capturedAt: Date()
        )
        XCTAssertEqual(passes.kind, .ticket)
        let checkIns = OnDeviceIntelligence.extractHeuristically(
            text: "Check-ins are open",
            titleHint: nil, urlHint: nil, capturedAt: Date()
        )
        XCTAssertEqual(checkIns.kind, .ticket)
        // The keywords themselves still classify.
        let order = OnDeviceIntelligence.extractHeuristically(
            text: "Order #ABC123 shipped",
            titleHint: nil, urlHint: nil, capturedAt: Date()
        )
        XCTAssertEqual(order.kind, .receipt)
        let nights = OnDeviceIntelligence.extractHeuristically(
            text: "$120/nights for the cabin",
            titleHint: nil, urlHint: nil, capturedAt: Date()
        )
        XCTAssertEqual(nights.kind, .place)
        let bar = OnDeviceIntelligence.extractHeuristically(
            text: "Ramen bar downtown, must try the broth",
            titleHint: nil, urlHint: nil, capturedAt: Date()
        )
        XCTAssertEqual(bar.kind, .place)
    }
}

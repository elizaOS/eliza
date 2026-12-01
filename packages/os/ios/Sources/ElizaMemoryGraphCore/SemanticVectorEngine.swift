import Accelerate
import Foundation
import NaturalLanguage
import Vision

public struct MemoryVectorEntry: Sendable {
    public let id: String
    public let textEmbedding: Data?
    public let featurePrint: Data?
    public let visualLabels: [String]
    public let qrPayloads: [String]

    public init(
        id: String,
        textEmbedding: Data? = nil,
        featurePrint: Data? = nil,
        visualLabels: [String] = [],
        qrPayloads: [String] = []
    ) {
        self.id = id
        self.textEmbedding = textEmbedding
        self.featurePrint = featurePrint
        self.visualLabels = visualLabels
        self.qrPayloads = qrPayloads
    }
}

public struct MemoryGraphInsights: Sendable, Equatable {
    public let totalCount: Int
    public let receiptCount: Int
    public let totalSpendAmount: Double
    public let totalSpendFormatted: String
    public let placesCount: Int
    public let geoPlacesCount: Int
    public let upcomingDeadlinesCount: Int
    public let visualIndexedCount: Int
    public let vectorIndexedCount: Int
    public let appleIntelligenceAvailable: Bool
    public let activeModels: [String]

    public init(
        totalCount: Int = 0,
        receiptCount: Int = 0,
        totalSpendAmount: Double = 0,
        totalSpendFormatted: String = "$0",
        placesCount: Int = 0,
        geoPlacesCount: Int = 0,
        upcomingDeadlinesCount: Int = 0,
        visualIndexedCount: Int = 0,
        vectorIndexedCount: Int = 0,
        appleIntelligenceAvailable: Bool = false,
        activeModels: [String] = []
    ) {
        self.totalCount = totalCount
        self.receiptCount = receiptCount
        self.totalSpendAmount = totalSpendAmount
        self.totalSpendFormatted = totalSpendFormatted
        self.placesCount = placesCount
        self.geoPlacesCount = geoPlacesCount
        self.upcomingDeadlinesCount = upcomingDeadlinesCount
        self.visualIndexedCount = visualIndexedCount
        self.vectorIndexedCount = vectorIndexedCount
        self.appleIntelligenceAvailable = appleIntelligenceAvailable
        self.activeModels = activeModels
    }
}

public struct SimilarMemoryMatch: Sendable, Identifiable, Equatable {
    public let record: MemoryRecord
    public let score: Float
    public let matchKind: String

    public var id: String { record.id }

    public init(record: MemoryRecord, score: Float, matchKind: String) {
        self.record = record
        self.score = score
        self.matchKind = matchKind
    }
}

public struct SpendingSummaryReport: Sendable {
    public let receiptCount: Int
    public let totalAmount: Double
    public let formattedTotal: String
    public let topReceipts: [(title: String, merchant: String?, amountText: String?, amountValue: Double, date: Date)]

    public init(
        receiptCount: Int,
        totalAmount: Double,
        formattedTotal: String,
        topReceipts: [(title: String, merchant: String?, amountText: String?, amountValue: Double, date: Date)]
    ) {
        self.receiptCount = receiptCount
        self.totalAmount = totalAmount
        self.formattedTotal = formattedTotal
        self.topReceipts = topReceipts
    }
}

public enum SemanticVectorEngine {
    private static let lock = NSLock()
    private static var loadedSentence = false
    private static var cachedSentenceEmbedding: NLEmbedding?
    private static var loadedWord = false
    private static var cachedWordEmbedding: NLEmbedding?

    public static var isAvailable: Bool {
        sentenceEmbedding() != nil || wordEmbedding() != nil
    }

    public static var modeLabel: String {
        if sentenceEmbedding() != nil {
            return "NLEmbedding Sentence"
        }
        if wordEmbedding() != nil {
            return "NLEmbedding Word"
        }
        return "FTS5"
    }

    private static func sentenceEmbedding() -> NLEmbedding? {
        lock.lock()
        defer { lock.unlock() }
        if !loadedSentence {
            loadedSentence = true
            cachedSentenceEmbedding = NLEmbedding.sentenceEmbedding(for: .english)
        }
        return cachedSentenceEmbedding
    }

    private static func wordEmbedding() -> NLEmbedding? {
        lock.lock()
        defer { lock.unlock() }
        if !loadedWord {
            loadedWord = true
            cachedWordEmbedding = NLEmbedding.wordEmbedding(for: .english)
        }
        return cachedWordEmbedding
    }

    public static func embeddingText(for record: MemoryRecord, visualLabels: [String] = []) -> String {
        var parts: [String] = [record.title, record.summary]
        if let place = record.placeName, !place.isEmpty { parts.append(place) }
        if let merchant = record.merchant, !merchant.isEmpty { parts.append(merchant) }
        if let amount = record.amountText, !amount.isEmpty { parts.append(amount) }
        if !record.tags.isEmpty { parts.append(record.tags.joined(separator: " ")) }
        if !visualLabels.isEmpty { parts.append(visualLabels.joined(separator: " ")) }
        if !record.rawText.isEmpty { parts.append(String(record.rawText.prefix(400))) }
        return parts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func embed(text: String) -> Data? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2 else { return nil }
        let bounded = String(trimmed.prefix(800))

        if let sentenceModel = sentenceEmbedding(),
           let raw = sentenceModel.vector(for: bounded),
           !raw.isEmpty {
            return packNormalizedFloat32(raw)
        }

        if let wordModel = wordEmbedding() {
            let tokens = bounded
                .lowercased()
                .components(separatedBy: CharacterSet.alphanumerics.inverted)
                .filter { $0.count >= 2 }
                .prefix(48)
            var sum: [Double] = []
            var count = 0
            for token in tokens {
                if let vec = wordModel.vector(for: token), !vec.isEmpty {
                    if sum.isEmpty {
                        sum = vec
                    } else if sum.count == vec.count {
                        for i in 0..<sum.count {
                            sum[i] += vec[i]
                        }
                    }
                    count += 1
                }
            }
            if count > 0, !sum.isEmpty {
                return packNormalizedFloat32(sum)
            }
        }

        return nil
    }

    private static func packNormalizedFloat32(_ doubles: [Double]) -> Data? {
        var floats = doubles.map { Float($0) }
        var sumSq: Float = 0
        vDSP_svesq(floats, 1, &sumSq, vDSP_Length(floats.count))
        guard sumSq > 1e-12 else { return nil }
        var invNorm = 1.0 / sqrt(sumSq)
        vDSP_vsmul(floats, 1, &invNorm, &floats, 1, vDSP_Length(floats.count))
        return floats.withUnsafeBytes { Data($0) }
    }

    public static func cosineSimilarity(_ lhs: Data, _ rhs: Data) -> Float {
        guard lhs.count == rhs.count, lhs.count >= MemoryLayout<Float>.size else {
            return 0
        }
        let count = lhs.count / MemoryLayout<Float>.size
        var dot: Float = 0
        lhs.withUnsafeBytes { aBuf in
            rhs.withUnsafeBytes { bBuf in
                guard let aPtr = aBuf.bindMemory(to: Float.self).baseAddress,
                      let bPtr = bBuf.bindMemory(to: Float.self).baseAddress else {
                    return
                }
                vDSP_dotpr(aPtr, 1, bPtr, 1, &dot, vDSP_Length(count))
            }
        }
        return dot.isFinite ? dot : 0
    }

    public static func archiveFeaturePrint(_ observation: VNFeaturePrintObservation) -> Data? {
        try? NSKeyedArchiver.archivedData(withRootObject: observation, requiringSecureCoding: true)
    }

    public static func unarchiveFeaturePrint(_ data: Data) -> VNFeaturePrintObservation? {
        guard !data.isEmpty else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: VNFeaturePrintObservation.self, from: data)
    }

    public static func visualSimilarityScore(from a: VNFeaturePrintObservation, to b: VNFeaturePrintObservation) -> Float? {
        var distance: Float = 0
        do {
            try a.computeDistance(&distance, to: b)
            guard distance.isFinite else { return nil }
            // VNFeaturePrintObservation distance is typically 0.0 (identical) to ~2.0 (unrelated).
            return max(0, min(1.0, 1.0 - (distance / 1.6)))
        } catch {
            return nil
        }
    }

    public static func parseDollarAmount(from raw: String?) -> Double? {
        guard let raw else { return nil }
        let cleaned = raw
            .replacingOccurrences(of: "USD", with: "", options: .caseInsensitive)
            .replacingOccurrences(of: "$", with: "")
            .replacingOccurrences(of: ",", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let value = Double(cleaned), value.isFinite, value > 0, value < 500_000 else {
            return nil
        }
        return value
    }

    public static func formatCurrency(_ amount: Double) -> String {
        let formatter = NumberFormatter()
        formatter.numberStyle = .currency
        formatter.currencyCode = "USD"
        formatter.maximumFractionDigits = amount.truncatingRemainder(dividingBy: 1) == 0 ? 0 : 2
        return formatter.string(from: NSNumber(value: amount)) ?? String(format: "$%.2f", amount)
    }
}

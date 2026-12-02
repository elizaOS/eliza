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
    /// Synchronous external embedding provider hook (e.g., 384-d `bge-small-en-v1.5` via Apple Metal).
    /// Return `nil` or an empty vector to seamlessly fall back to Apple `NLEmbedding`.
    public typealias ExternalEmbedder = @Sendable (_ text: String) -> [Float]?

    /// Asynchronous external embedding provider hook (e.g., `LocalInferenceCoordinator.shared.embed(text:)`).
    /// Return `nil` or an empty vector to seamlessly fall back to synchronous external embedder / Apple `NLEmbedding`.
    public typealias AsyncExternalEmbedder = @Sendable (_ text: String) async -> [Float]?

    private static let lock = NSLock()
    private static var loadedSentence = false
    private static var cachedSentenceEmbedding: NLEmbedding?
    private static var loadedWord = false
    private static var cachedWordEmbedding: NLEmbedding?
    private static var externalEmbedder: ExternalEmbedder?
    private static var externalEmbedderLabel: String?
    private static var asyncExternalEmbedder: AsyncExternalEmbedder?
    private static var asyncExternalEmbedderLabel: String?

    /// Registers (or clears when `nil`) a thread-safe synchronous external embedder used before `NLEmbedding`.
    public static func registerExternalEmbedder(
        label: String = "BGE-Small (Local Metal)",
        _ handler: ExternalEmbedder?
    ) {
        lock.lock()
        externalEmbedder = handler
        let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        externalEmbedderLabel = handler == nil ? nil : (trimmedLabel.isEmpty ? "External Embedder" : trimmedLabel)
        lock.unlock()
    }

    /// Removes any registered synchronous external embedder, restoring default `NLEmbedding` priority.
    public static func clearExternalEmbedder() {
        registerExternalEmbedder(nil)
    }

    /// Registers (or clears when `nil`) a thread-safe async external embedder used by `embedAsync(text:)`.
    public static func registerAsyncExternalEmbedder(
        label: String = "BGE-Small (Local Metal)",
        _ handler: AsyncExternalEmbedder?
    ) {
        lock.lock()
        asyncExternalEmbedder = handler
        let trimmedLabel = label.trimmingCharacters(in: .whitespacesAndNewlines)
        asyncExternalEmbedderLabel = handler == nil ? nil : (trimmedLabel.isEmpty ? "External Embedder" : trimmedLabel)
        lock.unlock()
    }

    /// Removes any registered async external embedder.
    public static func clearAsyncExternalEmbedder() {
        registerAsyncExternalEmbedder(nil)
    }

    /// True when a synchronous or asynchronous external embedder hook is currently registered.
    public static var hasExternalEmbedder: Bool {
        lock.lock()
        defer { lock.unlock() }
        return externalEmbedder != nil || asyncExternalEmbedder != nil
    }

    public static var isAvailable: Bool {
        hasExternalEmbedder || sentenceEmbedding() != nil || wordEmbedding() != nil
    }

    public static var modeLabel: String {
        lock.lock()
        let extLabel = externalEmbedderLabel ?? asyncExternalEmbedderLabel
        lock.unlock()
        if let extLabel {
            return extLabel
        }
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

    private static func currentExternalEmbedder() -> ExternalEmbedder? {
        lock.withLock { externalEmbedder }
    }

    private static func currentAsyncExternalEmbedder() -> AsyncExternalEmbedder? {
        lock.withLock { asyncExternalEmbedder }
    }

    public static func embed(text: String) -> Data? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2 else { return nil }
        let bounded = String(trimmed.prefix(800))

        if let external = currentExternalEmbedder(),
           let rawFloats = external(bounded),
           !rawFloats.isEmpty,
           let packed = packNormalizedFloat32(rawFloats) {
            return packed
        }

        return embedWithAppleNaturalLanguage(bounded)
    }

    /// Async embedding entry point that prefers any registered async external embedder (such as
    /// `LocalInferenceCoordinator.shared.embed(text:)` using 384-d `bge-small-en-v1.5`) before
    /// falling back to the synchronous external embedder and Apple `NLEmbedding`.
    public static func embedAsync(text: String) async -> Data? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2 else { return nil }
        let bounded = String(trimmed.prefix(800))

        if let asyncExternal = currentAsyncExternalEmbedder(),
           let rawFloats = await asyncExternal(bounded),
           !rawFloats.isEmpty,
           let packed = packNormalizedFloat32(rawFloats) {
            return packed
        }

        return embed(text: bounded)
    }

    private static func embedWithAppleNaturalLanguage(_ bounded: String) -> Data? {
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

    public static func packNormalizedFloat32(_ floats: [Float]) -> Data? {
        guard !floats.isEmpty, floats.allSatisfy(\.isFinite) else { return nil }
        var normalized = floats
        var sumSq: Float = 0
        vDSP_svesq(normalized, 1, &sumSq, vDSP_Length(normalized.count))
        guard sumSq.isFinite, sumSq > 1e-12 else { return nil }
        var invNorm = 1.0 / sqrt(sumSq)
        vDSP_vsmul(normalized, 1, &invNorm, &normalized, 1, vDSP_Length(normalized.count))
        return normalized.withUnsafeBytes { Data($0) }
    }

    private static func packNormalizedFloat32(_ doubles: [Double]) -> Data? {
        guard !doubles.isEmpty, doubles.allSatisfy(\.isFinite) else { return nil }
        return packNormalizedFloat32(doubles.map { Float($0) })
    }

    /// Unpacks a packed Float32 embedding blob into `[Float]`. Returns `[]` for invalid or unaligned payloads.
    public static func unpackFloat32(_ data: Data) -> [Float] {
        guard data.count >= MemoryLayout<Float>.size,
              data.count % MemoryLayout<Float>.size == 0 else {
            return []
        }
        let count = data.count / MemoryLayout<Float>.size
        return data.withUnsafeBytes { raw in
            let ptr = raw.bindMemory(to: Float.self)
            return Array(ptr.prefix(count))
        }
    }

    /// Returns the vector dimensionality of a packed Float32 embedding blob, or `0` if invalid/nil.
    public static func embeddingDimension(of data: Data?) -> Int {
        guard let data,
              data.count >= MemoryLayout<Float>.size,
              data.count % MemoryLayout<Float>.size == 0 else {
            return 0
        }
        return data.count / MemoryLayout<Float>.size
    }

    /// Safe cosine similarity between two packed Float32 embedding blobs.
    /// Returns `0` safely when dimensions differ (e.g. legacy 512-d `NLEmbedding` vs 384-d BGE-small)
    /// or when payloads are unaligned, zero-norm, or contain non-finite values.
    public static func cosineSimilarity(_ lhs: Data, _ rhs: Data) -> Float {
        guard lhs.count == rhs.count,
              lhs.count >= MemoryLayout<Float>.size,
              lhs.count % MemoryLayout<Float>.size == 0 else {
            return 0
        }
        let count = lhs.count / MemoryLayout<Float>.size
        var dot: Float = 0
        var normA: Float = 0
        var normB: Float = 0
        lhs.withUnsafeBytes { aBuf in
            rhs.withUnsafeBytes { bBuf in
                guard let aPtr = aBuf.bindMemory(to: Float.self).baseAddress,
                      let bPtr = bBuf.bindMemory(to: Float.self).baseAddress else {
                    return
                }
                vDSP_dotpr(aPtr, 1, bPtr, 1, &dot, vDSP_Length(count))
                vDSP_svesq(aPtr, 1, &normA, vDSP_Length(count))
                vDSP_svesq(bPtr, 1, &normB, vDSP_Length(count))
            }
        }
        let denom = sqrt(normA * normB)
        guard dot.isFinite, denom.isFinite, denom > 1e-12 else { return 0 }
        let score = dot / denom
        return score.isFinite ? max(-1.0, min(1.0, score)) : 0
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

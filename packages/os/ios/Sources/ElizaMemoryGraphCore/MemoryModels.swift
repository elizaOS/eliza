import Foundation

public enum MemorySource: String, Codable, CaseIterable, Sendable, Identifiable {
    case safariPage = "safari_page"
    case screenshot = "screenshot"
    case photo = "photo"
    case alphaNote = "alpha_note"
    case manual = "manual"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .safariPage: return "Safari"
        case .screenshot: return "Screenshot"
        case .photo: return "Photo"
        case .alphaNote: return "Alpha"
        case .manual: return "Saved"
        }
    }

    public var systemImage: String {
        switch self {
        case .safariPage: return "safari"
        case .screenshot: return "camera.viewfinder"
        case .photo: return "photo"
        case .alphaNote: return "sparkles"
        case .manual: return "bookmark"
        }
    }
}

public enum MemoryKind: String, Codable, CaseIterable, Sendable, Identifiable {
    case place = "place"
    case receipt = "receipt"
    case recipe = "recipe"
    case product = "product"
    case article = "article"
    case ticket = "ticket"
    case link = "link"
    case note = "note"
    case other = "other"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .place: return "Spot"
        case .receipt: return "Receipt"
        case .recipe: return "Recipe"
        case .product: return "Product"
        case .article: return "Article"
        case .ticket: return "Ticket"
        case .link: return "Link"
        case .note: return "Note"
        case .other: return "Memory"
        }
    }

    public var systemImage: String {
        switch self {
        case .place: return "mappin.and.ellipse"
        case .receipt: return "receipt"
        case .recipe: return "fork.knife"
        case .product: return "bag"
        case .article: return "doc.text"
        case .ticket: return "airplane"
        case .link: return "link"
        case .note: return "note.text"
        case .other: return "square.stack"
        }
    }
}

public struct MemoryEntity: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let kind: String
    public let value: String

    public init(id: String = UUID().uuidString, kind: String, value: String) {
        self.id = id
        self.kind = kind
        self.value = value
    }
}

public struct MemoryRecord: Codable, Hashable, Sendable, Identifiable {
    public let id: String
    public let source: MemorySource
    public let kind: MemoryKind
    public let title: String
    public let summary: String
    public let rawText: String
    public let url: String?
    public let domain: String?
    public let localAssetId: String?
    public let latitude: Double?
    public let longitude: Double?
    public let placeName: String?
    public let merchant: String?
    public let amountText: String?
    public let deadlineAt: Date?
    public let tags: [String]
    public let entities: [MemoryEntity]
    public let capturedAt: Date
    public let createdAt: Date
    public let pinned: Bool

    public init(
        id: String = UUID().uuidString,
        source: MemorySource,
        kind: MemoryKind,
        title: String,
        summary: String,
        rawText: String,
        url: String? = nil,
        domain: String? = nil,
        localAssetId: String? = nil,
        latitude: Double? = nil,
        longitude: Double? = nil,
        placeName: String? = nil,
        merchant: String? = nil,
        amountText: String? = nil,
        deadlineAt: Date? = nil,
        tags: [String] = [],
        entities: [MemoryEntity] = [],
        capturedAt: Date = Date(),
        createdAt: Date = Date(),
        pinned: Bool = false
    ) {
        self.id = id
        self.source = source
        self.kind = kind
        self.title = title
        self.summary = summary
        self.rawText = rawText
        self.url = url
        self.domain = domain
        self.localAssetId = localAssetId
        self.latitude = latitude
        self.longitude = longitude
        self.placeName = placeName
        self.merchant = merchant
        self.amountText = amountText
        self.deadlineAt = deadlineAt
        self.tags = tags
        self.entities = entities
        self.capturedAt = capturedAt
        self.createdAt = createdAt
        self.pinned = pinned
    }

    public var hasLocation: Bool {
        latitude != nil && longitude != nil
    }

    public var daysUntilDeadline: Int? {
        guard let deadlineAt else { return nil }
        let start = Calendar.current.startOfDay(for: Date())
        let end = Calendar.current.startOfDay(for: deadlineAt)
        return Calendar.current.dateComponents([.day], from: start, to: end).day
    }

    public func withCoordinates(latitude: Double, longitude: Double, placeName: String? = nil) -> MemoryRecord {
        MemoryRecord(
            id: id,
            source: source,
            kind: kind,
            title: title,
            summary: summary,
            rawText: rawText,
            url: url,
            domain: domain,
            localAssetId: localAssetId,
            latitude: latitude,
            longitude: longitude,
            placeName: placeName ?? self.placeName,
            merchant: merchant,
            amountText: amountText,
            deadlineAt: deadlineAt,
            tags: tags,
            entities: entities,
            capturedAt: capturedAt,
            createdAt: createdAt,
            pinned: pinned
        )
    }

    public func withPinned(_ pinned: Bool) -> MemoryRecord {
        MemoryRecord(
            id: id,
            source: source,
            kind: kind,
            title: title,
            summary: summary,
            rawText: rawText,
            url: url,
            domain: domain,
            localAssetId: localAssetId,
            latitude: latitude,
            longitude: longitude,
            placeName: placeName,
            merchant: merchant,
            amountText: amountText,
            deadlineAt: deadlineAt,
            tags: tags,
            entities: entities,
            capturedAt: capturedAt,
            createdAt: createdAt,
            pinned: pinned
        )
    }
}

public struct MemoryGraphStats: Codable, Sendable, Equatable {
    public let totalCount: Int
    public let safariCount: Int
    public let screenshotCount: Int
    public let placesCount: Int
    public let deadlinesCount: Int

    public init(
        totalCount: Int = 0,
        safariCount: Int = 0,
        screenshotCount: Int = 0,
        placesCount: Int = 0,
        deadlinesCount: Int = 0
    ) {
        self.totalCount = totalCount
        self.safariCount = safariCount
        self.screenshotCount = screenshotCount
        self.placesCount = placesCount
        self.deadlinesCount = deadlinesCount
    }
}

public enum AIProviderMode: String, Codable, CaseIterable, Sendable, Identifiable {
    case onDevice = "on_device"
    case elizaCloud = "eliza_cloud"
    case customOpenAI = "custom_openai"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .onDevice: return "On-Device ($0 Private)"
        case .elizaCloud: return "Eliza / Alpha Cloud"
        case .customOpenAI: return "Custom OpenAI Endpoint"
        }
    }
}

public struct AIProviderSettings: Codable, Equatable, Sendable {
    public var mode: AIProviderMode
    public var cloudBaseURL: String
    public var cloudModel: String
    public var apiKey: String

    public init(
        mode: AIProviderMode = .onDevice,
        cloudBaseURL: String = "https://api.alphaphone.dev",
        cloudModel: String = "gpt-4o-mini",
        apiKey: String = ""
    ) {
        self.mode = mode
        self.cloudBaseURL = cloudBaseURL
        self.cloudModel = cloudModel
        self.apiKey = apiKey
    }
}

public struct MemoryAnswer: Sendable, Equatable {
    public let answer: String
    public let engineUsed: String
    public let citedRecords: [MemoryRecord]

    public init(answer: String, engineUsed: String, citedRecords: [MemoryRecord]) {
        self.answer = answer
        self.engineUsed = engineUsed
        self.citedRecords = citedRecords
    }
}

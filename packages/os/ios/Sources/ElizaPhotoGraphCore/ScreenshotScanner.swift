import Foundation
import Photos
import UIKit
import Vision
import ElizaMemoryGraphCore

public struct ScreenshotScanProgress: Sendable, Equatable {
    public let totalAssets: Int
    public let scannedAssets: Int
    public let newlyIndexed: Int
    public let statusText: String

    public init(totalAssets: Int, scannedAssets: Int, newlyIndexed: Int, statusText: String) {
        self.totalAssets = totalAssets
        self.scannedAssets = scannedAssets
        self.newlyIndexed = newlyIndexed
        self.statusText = statusText
    }
}

public actor ScreenshotScanner {
    public static let shared = ScreenshotScanner()

    public init() {}

    public func authorizationStatus() -> PHAuthorizationStatus {
        PHPhotoLibrary.authorizationStatus(for: .readWrite)
    }

    public func requestAuthorization() async -> PHAuthorizationStatus {
        await PHPhotoLibrary.requestAuthorization(for: .readWrite)
    }

    public func scanLibrary(
        screenshotsOnly: Bool = true,
        limit: Int = 250,
        database: MemoryGraphDatabase = .shared,
        onProgress: (@Sendable (ScreenshotScanProgress) -> Void)? = nil
    ) async throws -> ScreenshotScanProgress {
        let status = await requestAuthorization()
        guard status == .authorized || status == .limited else {
            return ScreenshotScanProgress(
                totalAssets: 0,
                scannedAssets: 0,
                newlyIndexed: 0,
                statusText: "Photos permission not granted. Enable Full Photos access in Settings."
            )
        }

        let options = PHFetchOptions()
        options.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        options.fetchLimit = limit
        if screenshotsOnly {
            options.predicate = NSPredicate(
                format: "(mediaSubtype & %d) != 0",
                PHAssetMediaSubtype.photoScreenshot.rawValue
            )
        }

        let fetchResult = PHAsset.fetchAssets(with: .image, options: options)
        let existingIDs = try await database.indexedAssetIDs()

        var assetsToScan: [PHAsset] = []
        fetchResult.enumerateObjects { asset, _, _ in
            if !existingIDs.contains(asset.localIdentifier) {
                assetsToScan.append(asset)
            }
        }

        let total = assetsToScan.count
        var indexed = 0

        if total == 0 {
            let done = ScreenshotScanProgress(
                totalAssets: fetchResult.count,
                scannedAssets: fetchResult.count,
                newlyIndexed: 0,
                statusText: fetchResult.count == 0
                    ? "No screenshots found in Photos yet. Take a screenshot or run Demo OCR Scan."
                    : "All \(fetchResult.count) screenshots are already indexed on-device."
            )
            onProgress?(done)
            return done
        }

        for (index, asset) in assetsToScan.enumerated() {
            onProgress?(ScreenshotScanProgress(
                totalAssets: total,
                scannedAssets: index,
                newlyIndexed: indexed,
                statusText: "Running Apple Vision OCR (\(index + 1)/\(total))…"
            ))

            guard let image = await loadCGImage(for: asset) else { continue }
            let ocrText = await recognizeText(in: image)
            guard !ocrText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }

            let capturedAt = asset.creationDate ?? Date()
            let extracted = await OnDeviceIntelligence.extract(text: ocrText, capturedAt: capturedAt)
            let domain = extracted.url.flatMap { URL(string: $0)?.host }

            var record = MemoryRecord(
                id: "asset:\(asset.localIdentifier)",
                source: screenshotsOnly ? .screenshot : .photo,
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

            if !record.hasLocation, let place = record.placeName {
                if let resolved = await PlaceGeofenceEngine.shared.geocode(placeQuery: place) {
                    record = record.withCoordinates(
                        latitude: resolved.latitude,
                        longitude: resolved.longitude,
                        placeName: resolved.displayName
                    )
                }
            }

            try await database.upsert(record)
            indexed += 1
        }

        await PlaceGeofenceEngine.shared.syncGeofencesAndDeadlines(database: database)

        let finalProgress = ScreenshotScanProgress(
            totalAssets: total,
            scannedAssets: total,
            newlyIndexed: indexed,
            statusText: "Indexed \(indexed) screenshot\(indexed == 1 ? "" : "s") on-device with Vision OCR."
        )
        onProgress?(finalProgress)
        return finalProgress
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

        let extracted = await OnDeviceIntelligence.extract(
            text: ocrText,
            titleHint: titleHint,
            capturedAt: capturedAt
        )
        let domain = extracted.url.flatMap { URL(string: $0)?.host }
        var record = MemoryRecord(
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

        if !record.hasLocation, let place = record.placeName {
            if let resolved = await PlaceGeofenceEngine.shared.geocode(placeQuery: place) {
                record = record.withCoordinates(
                    latitude: resolved.latitude,
                    longitude: resolved.longitude,
                    placeName: resolved.displayName
                )
            }
        }

        try await database.upsert(record)
        return record
    }

    public func runLiveVisionOCRSamplePack(
        database: MemoryGraphDatabase = .shared
    ) async throws -> Int {
        struct SampleCard {
            let id: String
            let title: String
            let body: [String]
            let daysAgo: Int
            let coordinate: (Double, Double)?
        }

        let samples: [SampleCard] = [
            SampleCard(
                id: "demo-ramen-nagi",
                title: "Ramen Nagi Palo Alto",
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
            let image = await renderSyntheticScreenshot(lines: sample.body)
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
    private func renderSyntheticScreenshot(lines: [String]) -> UIImage {
        let size = CGSize(width: 900, height: 640)
        let renderer = UIGraphicsImageRenderer(size: size)
        return renderer.image { ctx in
            UIColor(red: 0.08, green: 0.09, blue: 0.11, alpha: 1).setFill()
            ctx.fill(CGRect(origin: .zero, size: size))

            var y: CGFloat = 56
            for (index, line) in lines.enumerated() {
                let font: UIFont = index == 0
                    ? .systemFont(ofSize: 40, weight: .bold)
                    : .systemFont(ofSize: 28, weight: .regular)
                let color: UIColor = index == 0 ? .white : UIColor(white: 0.90, alpha: 1)
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: font,
                    .foregroundColor: color
                ]
                let rect = CGRect(x: 48, y: y, width: size.width - 96, height: 96)
                NSString(string: line).draw(in: rect, withAttributes: attrs)
                y += index == 0 ? 84 : 74
            }
        }
    }

    private func loadCGImage(for asset: PHAsset) async -> CGImage? {
        await withCheckedContinuation { continuation in
            let options = PHImageRequestOptions()
            options.deliveryMode = .highQualityFormat
            options.resizeMode = .fast
            options.isNetworkAccessAllowed = true
            options.isSynchronous = false
            let targetSize = CGSize(width: 1400, height: 1400)
            var resumed = false
            PHImageManager.default().requestImage(
                for: asset,
                targetSize: targetSize,
                contentMode: .aspectFit,
                options: options
            ) { image, info in
                let isDegraded = (info?[PHImageResultIsDegradedKey] as? Bool) ?? false
                if isDegraded { return }
                guard !resumed else { return }
                resumed = true
                continuation.resume(returning: image?.cgImage)
            }
        }
    }

    public func recognizeText(in cgImage: CGImage) async -> String {
        await withCheckedContinuation { continuation in
            let request = VNRecognizeTextRequest { request, _ in
                let observations = (request.results as? [VNRecognizedTextObservation]) ?? []
                let lines = observations.compactMap { $0.topCandidates(1).first?.string }
                continuation.resume(returning: lines.joined(separator: "\n"))
            }
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = true
            let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
            do {
                try handler.perform([request])
            } catch {
                continuation.resume(returning: "")
            }
        }
    }
}

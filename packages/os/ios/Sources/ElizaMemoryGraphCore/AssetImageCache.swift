import Foundation
#if os(iOS)
import CryptoKit
import ImageIO
import Photos
import UIKit

private final class LockedPhotoRequestState: @unchecked Sendable {
    private let lock = NSLock()
    private var requestID: PHImageRequestID = PHInvalidImageRequestID
    private var finished = false
    private var cancelledBeforeStart = false
    private var continuation: CheckedContinuation<Data?, Never>?
    private var timer: DispatchSourceTimer?

    func setContinuation(_ cont: CheckedContinuation<Data?, Never>) -> Bool {
        lock.lock()
        if finished {
            lock.unlock()
            cont.resume(returning: nil)
            return false
        }
        continuation = cont
        lock.unlock()
        return true
    }

    func setTimer(_ newTimer: DispatchSourceTimer) {
        lock.lock()
        if finished {
            lock.unlock()
            newTimer.cancel()
            return
        }
        timer = newTimer
        lock.unlock()
    }

    func setRequestID(_ id: PHImageRequestID) -> Bool {
        lock.lock()
        requestID = id
        let shouldCancel = cancelledBeforeStart
        lock.unlock()
        return shouldCancel
    }

    func finish(with data: Data?) {
        lock.lock()
        guard !finished else {
            lock.unlock()
            return
        }
        finished = true
        let cont = continuation
        continuation = nil
        let activeTimer = timer
        timer = nil
        lock.unlock()
        activeTimer?.cancel()
        cont?.resume(returning: data)
    }

    func cancelAndFinish() -> PHImageRequestID {
        lock.lock()
        cancelledBeforeStart = true
        let id = requestID
        if finished {
            lock.unlock()
            return PHInvalidImageRequestID
        }
        finished = true
        let cont = continuation
        continuation = nil
        let activeTimer = timer
        timer = nil
        lock.unlock()
        activeTimer?.cancel()
        cont?.resume(returning: nil)
        return id
    }
}

private final class LockedCGImageRequestState: @unchecked Sendable {
    private let lock = NSLock()
    private var requestID: PHImageRequestID = PHInvalidImageRequestID
    private var finished = false
    private var cancelledBeforeStart = false
    private var continuation: CheckedContinuation<CGImage?, Never>?
    private var timer: DispatchSourceTimer?

    func setContinuation(_ cont: CheckedContinuation<CGImage?, Never>) -> Bool {
        lock.lock()
        if finished {
            lock.unlock()
            cont.resume(returning: nil)
            return false
        }
        continuation = cont
        lock.unlock()
        return true
    }

    func setTimer(_ newTimer: DispatchSourceTimer) {
        lock.lock()
        if finished {
            lock.unlock()
            newTimer.cancel()
            return
        }
        timer = newTimer
        lock.unlock()
    }

    func setRequestID(_ id: PHImageRequestID) -> Bool {
        lock.lock()
        requestID = id
        let shouldCancel = cancelledBeforeStart
        lock.unlock()
        return shouldCancel
    }

    func finish(with image: CGImage?) {
        lock.lock()
        guard !finished else {
            lock.unlock()
            return
        }
        finished = true
        let cont = continuation
        continuation = nil
        let activeTimer = timer
        timer = nil
        lock.unlock()
        activeTimer?.cancel()
        cont?.resume(returning: image)
    }

    func cancelAndFinish() -> PHImageRequestID {
        lock.lock()
        cancelledBeforeStart = true
        let id = requestID
        if finished {
            lock.unlock()
            return PHInvalidImageRequestID
        }
        finished = true
        let cont = continuation
        continuation = nil
        let activeTimer = timer
        timer = nil
        lock.unlock()
        activeTimer?.cancel()
        cont?.resume(returning: nil)
        return id
    }
}

#endif

public enum ElizaDiagnosticsLog {
    private static let lock = NSLock()
    private static let maxBytes = 32 * 1024

    public static var logURL: URL {
        AppGroupContainer.sharedRootURL.appendingPathComponent("diagnostics.log", isDirectory: false)
    }

    public static func record(_ message: String) {
        let timestamp = ISO8601DateFormatter().string(from: Date())
        let line = "[\(timestamp)] \(message)\n"
        guard let lineData = line.data(using: .utf8) else { return }
        lock.lock()
        defer { lock.unlock() }
        let url = logURL
        let fm = FileManager.default
        try? fm.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        if let attrs = try? fm.attributesOfItem(atPath: url.path),
           let size = attrs[.size] as? Int,
           size > maxBytes,
           let existing = try? Data(contentsOf: url) {
            let tail = existing.suffix(maxBytes / 2)
            try? tail.write(to: url, options: .atomic)
        }
        if fm.fileExists(atPath: url.path),
           let handle = try? FileHandle(forWritingTo: url) {
            defer { try? handle.close() }
            _ = try? handle.seekToEnd()
            try? handle.write(contentsOf: lineData)
        } else {
            try? lineData.write(to: url, options: .atomic)
        }
    }
}

#if os(iOS)
public final class AssetImageCache: @unchecked Sendable {
    public static let shared = AssetImageCache()

    private let directoryURL: URL
    private let memoryCache = NSCache<NSString, UIImage>()
    private let fileManager = FileManager.default

    public init(directoryURL: URL = AppGroupContainer.thumbnailsDirectoryURL) {
        self.directoryURL = directoryURL
        memoryCache.countLimit = 160
        memoryCache.totalCostLimit = 64 * 1024 * 1024
        try? fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
    }

    public static func cacheKey(forAssetId assetID: String, maxDimension: CGFloat) -> String {
        let bucket = normalizedBucket(for: maxDimension)
        return "\(assetID)@\(bucket)"
    }

    private static func normalizedBucket(for maxDimension: CGFloat) -> Int {
        if maxDimension <= 240 { return 220 }
        if maxDimension <= 480 { return 360 }
        return max(600, min(1800, Int(maxDimension.rounded())))
    }

    private static func hashedFilePrefix(for assetID: String) -> String {
        let digest = SHA256.hash(data: Data(assetID.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private func persistedOriginalURL(forAssetId assetID: String) -> URL {
        directoryURL.appendingPathComponent("\(Self.hashedFilePrefix(for: assetID)).jpg", isDirectory: false)
    }

    private func persistedThumbURL(forAssetId assetID: String) -> URL {
        directoryURL.appendingPathComponent("\(Self.hashedFilePrefix(for: assetID))_thumb.jpg", isDirectory: false)
    }

    public func cachedImage(forAssetId assetID: String, maxDimension: CGFloat = 220) -> UIImage? {
        let key = Self.cacheKey(forAssetId: assetID, maxDimension: maxDimension) as NSString
        return memoryCache.object(forKey: key)
    }

    @discardableResult
    public func storeImage(_ image: UIImage, forAssetId assetID: String, compressionQuality: CGFloat = 0.86) -> Bool {
        guard let jpeg = image.jpegData(compressionQuality: compressionQuality) else {
            return false
        }
        return storeJPEGData(jpeg, forAssetId: assetID)
    }

    @discardableResult
    public func storeJPEGData(_ data: Data, forAssetId assetID: String) -> Bool {
        try? fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
        let originalURL = persistedOriginalURL(forAssetId: assetID)
        do {
            try data.write(to: originalURL, options: .atomic)
        } catch {
            return false
        }

        if let fullCG = Self.downsampleCGImage(from: data, maxDimension: 1400) {
            let fullImage = UIImage(cgImage: fullCG)
            setMemoryImage(fullImage, forAssetId: assetID, maxDimension: 1400)
        }
        if let thumbCG = Self.downsampleCGImage(from: data, maxDimension: 320) {
            let thumbImage = UIImage(cgImage: thumbCG)
            setMemoryImage(thumbImage, forAssetId: assetID, maxDimension: 220)
            setMemoryImage(thumbImage, forAssetId: assetID, maxDimension: 360)
            if let thumbData = thumbImage.jpegData(compressionQuality: 0.80) {
                try? thumbData.write(to: persistedThumbURL(forAssetId: assetID), options: .atomic)
            }
        }
        return true
    }

    public func cacheThumbnail(from cgImage: CGImage, forAssetId assetID: String, maxDimension: CGFloat = 320) {
        let width = CGFloat(cgImage.width)
        let height = CGFloat(cgImage.height)
        guard width > 0, height > 0 else { return }
        let longest = max(width, height)
        let scale = min(1.0, maxDimension / longest)
        let targetSize = CGSize(
            width: max(1, (width * scale).rounded()),
            height: max(1, (height * scale).rounded())
        )
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        let thumbImage = renderer.image { _ in
            UIImage(cgImage: cgImage).draw(in: CGRect(origin: .zero, size: targetSize))
        }
        setMemoryImage(thumbImage, forAssetId: assetID, maxDimension: 220)
        setMemoryImage(thumbImage, forAssetId: assetID, maxDimension: 360)
        if let thumbJPEG = thumbImage.jpegData(compressionQuality: 0.78) {
            try? fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
            try? thumbJPEG.write(to: persistedThumbURL(forAssetId: assetID), options: .atomic)
        }
    }

    public func removeCachedImages(forAssetId assetID: String) {
        // image(forAssetId:maxDimension:) trims the identifier and caches at
        // every normalized bucket (220, 360, and each size from 600 to 1800),
        // so removal must cover the same identifier and buckets; otherwise a
        // size such as 1000 stays in memory after its files are deleted.
        let trimmed = assetID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        for bucket in [220, 360] + Array(600...1800) {
            memoryCache.removeObject(forKey: Self.cacheKey(forAssetId: trimmed, maxDimension: CGFloat(bucket)) as NSString)
        }
        try? fileManager.removeItem(at: persistedOriginalURL(forAssetId: trimmed))
        try? fileManager.removeItem(at: persistedThumbURL(forAssetId: trimmed))
    }

    public func thumbnail(forAssetId assetID: String, maxDimension: CGFloat = 220) async -> UIImage? {
        await image(forAssetId: assetID, maxDimension: maxDimension)
    }

    public func fullImage(forAssetId assetID: String, maxDimension: CGFloat = 1400) async -> UIImage? {
        await image(forAssetId: assetID, maxDimension: maxDimension)
    }

    public func image(forAssetId assetID: String, maxDimension: CGFloat) async -> UIImage? {
        let trimmed = assetID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let bucket = CGFloat(Self.normalizedBucket(for: maxDimension))
        if let cached = cachedImage(forAssetId: trimmed, maxDimension: bucket) {
            return cached
        }

        if let diskImage = loadFromDisk(forAssetId: trimmed, maxDimension: bucket) {
            setMemoryImage(diskImage, forAssetId: trimmed, maxDimension: bucket)
            return diskImage
        }

        let authStatus = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard authStatus == .authorized || authStatus == .limited else {
            return nil
        }

        let fetch = PHAsset.fetchAssets(withLocalIdentifiers: [trimmed], options: nil)
        guard let asset = fetch.firstObject else {
            return nil
        }

        guard let cgImage = await Self.loadDownsampledCGImage(
            for: asset,
            maxDimension: bucket,
            timeoutSeconds: 5.0
        ) else {
            return nil
        }

        let loaded = UIImage(cgImage: cgImage)
        setMemoryImage(loaded, forAssetId: trimmed, maxDimension: bucket)

        if bucket <= 480, let thumbJPEG = loaded.jpegData(compressionQuality: 0.80) {
            try? fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
            try? thumbJPEG.write(to: persistedThumbURL(forAssetId: trimmed), options: .atomic)
        }
        return loaded
    }

    public func jpegData(
        forAssetId assetID: String,
        maxDimension: CGFloat = 320,
        compressionQuality: CGFloat = 0.82
    ) async -> Data? {
        let trimmed = assetID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        let bucket = CGFloat(Self.normalizedBucket(for: maxDimension))
        if bucket <= 480 {
            let thumbURL = persistedThumbURL(forAssetId: trimmed)
            if let diskData = try? Data(contentsOf: thumbURL), !diskData.isEmpty {
                return diskData
            }
        } else {
            let origURL = persistedOriginalURL(forAssetId: trimmed)
            if let diskData = try? Data(contentsOf: origURL), !diskData.isEmpty {
                return diskData
            }
        }

        guard let img = await image(forAssetId: trimmed, maxDimension: bucket) else {
            return nil
        }
        return img.jpegData(compressionQuality: compressionQuality)
    }

    private func loadFromDisk(forAssetId assetID: String, maxDimension: CGFloat) -> UIImage? {
        let origURL = persistedOriginalURL(forAssetId: assetID)
        if let origData = try? Data(contentsOf: origURL),
           let cg = Self.downsampleCGImage(from: origData, maxDimension: maxDimension) {
            return UIImage(cgImage: cg)
        }

        if maxDimension <= 480 {
            let thumbURL = persistedThumbURL(forAssetId: assetID)
            if let thumbData = try? Data(contentsOf: thumbURL),
               let cg = Self.downsampleCGImage(from: thumbData, maxDimension: maxDimension) {
                return UIImage(cgImage: cg)
            }
        }
        return nil
    }

    private func setMemoryImage(_ image: UIImage, forAssetId assetID: String, maxDimension: CGFloat) {
        let key = Self.cacheKey(forAssetId: assetID, maxDimension: maxDimension) as NSString
        let cost = Int(image.size.width * image.size.height * image.scale * image.scale * 4)
        memoryCache.setObject(image, forKey: key, cost: max(1, cost))
    }

    public static func downsampleCGImage(from data: Data, maxDimension: CGFloat) -> CGImage? {
        guard !data.isEmpty,
              let source = CGImageSourceCreateWithData(data as CFData, nil) else {
            return nil
        }
        let maxPixel = max(64, Int(maxDimension.rounded()))
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel
        ]
        if let thumb = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) {
            return thumb
        }
        return CGImageSourceCreateImageAtIndex(source, 0, nil)
    }

    public static func loadImageData(
        for asset: PHAsset,
        timeoutSeconds: TimeInterval = 5.0
    ) async -> Data? {
        let state = LockedPhotoRequestState()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Data?, Never>) in
                guard state.setContinuation(continuation) else {
                    return
                }

                let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
                timer.schedule(deadline: .now() + max(0.5, timeoutSeconds))
                timer.setEventHandler {
                    let id = state.cancelAndFinish()
                    if id != PHInvalidImageRequestID {
                        PHImageManager.default().cancelImageRequest(id)
                    }
                }
                state.setTimer(timer)
                timer.resume()

                let options = PHImageRequestOptions()
                options.version = .current
                options.deliveryMode = .highQualityFormat
                options.isNetworkAccessAllowed = true
                options.isSynchronous = false

                let reqID = PHImageManager.default().requestImageDataAndOrientation(
                    for: asset,
                    options: options
                ) { data, _, _, info in
                    let cancelled = (info?[PHImageCancelledKey] as? Bool) ?? false
                    let hasError = info?[PHImageErrorKey] != nil
                    if cancelled || hasError {
                        state.finish(with: nil)
                    } else {
                        state.finish(with: data)
                    }
                }

                if state.setRequestID(reqID), reqID != PHInvalidImageRequestID {
                    PHImageManager.default().cancelImageRequest(reqID)
                }
            }
        } onCancel: {
            let id = state.cancelAndFinish()
            if id != PHInvalidImageRequestID {
                PHImageManager.default().cancelImageRequest(id)
            }
        }
    }

    private static let sharedCIContext = CIContext(options: nil)

    public static func loadFastScanCGImage(
        for asset: PHAsset,
        maxDimension: CGFloat = 1024,
        allowNetwork: Bool = false,
        timeoutSeconds: TimeInterval = 2.0,
        imageManager: PHImageManager = .default()
    ) async -> CGImage? {
        let state = LockedCGImageRequestState()
        let pixelTarget = max(64, maxDimension)
        let targetSize = CGSize(width: pixelTarget, height: pixelTarget)
        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<CGImage?, Never>) in
                guard state.setContinuation(continuation) else {
                    return
                }

                let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
                timer.schedule(deadline: .now() + max(0.35, timeoutSeconds))
                timer.setEventHandler {
                    let id = state.cancelAndFinish()
                    if id != PHInvalidImageRequestID {
                        imageManager.cancelImageRequest(id)
                    }
                }
                state.setTimer(timer)
                timer.resume()

                let options = PHImageRequestOptions()
                options.version = .current
                options.deliveryMode = allowNetwork ? .highQualityFormat : .fastFormat
                options.resizeMode = .fast
                options.isNetworkAccessAllowed = allowNetwork
                options.isSynchronous = false

                let reqID = imageManager.requestImage(
                    for: asset,
                    targetSize: targetSize,
                    contentMode: .aspectFit,
                    options: options
                ) { image, info in
                    if allowNetwork {
                        let isDegraded = (info?[PHImageResultIsDegradedKey] as? Bool) ?? false
                        if isDegraded { return }
                    }
                    let cancelled = (info?[PHImageCancelledKey] as? Bool) ?? false
                    let hasError = info?[PHImageErrorKey] != nil
                    if cancelled || hasError {
                        state.finish(with: nil)
                        return
                    }
                    let cg: CGImage? = autoreleasepool {
                        guard let image else { return nil }
                        if image.imageOrientation == .up {
                            if let existingCG = image.cgImage {
                                return existingCG
                            }
                            if let ci = image.ciImage {
                                return sharedCIContext.createCGImage(ci, from: ci.extent)
                            }
                            return nil
                        }
                        let rawSize = image.size
                        guard rawSize.width > 0, rawSize.height > 0 else { return image.cgImage }
                        let longest = max(rawSize.width, rawSize.height)
                        let scale = min(1.0, pixelTarget / longest)
                        let drawSize = CGSize(
                            width: max(1, (rawSize.width * scale).rounded()),
                            height: max(1, (rawSize.height * scale).rounded())
                        )
                        let format = UIGraphicsImageRendererFormat()
                        format.scale = 1.0
                        format.opaque = true
                        let renderer = UIGraphicsImageRenderer(size: drawSize, format: format)
                        let normalized = renderer.image { _ in
                            image.draw(in: CGRect(origin: .zero, size: drawSize))
                        }
                        return normalized.cgImage
                    }
                    // Reject tiny blurry iCloud placeholder thumbnails when caller requested readable OCR resolution,
                    // so ScreenshotScanner knows to fetch the full image via iCloud instead of falsely marking it skipped.
                    if let cg, !allowNetwork && pixelTarget >= 800 {
                        let nativeMax = max(asset.pixelWidth, asset.pixelHeight)
                        let gotMax = max(cg.width, cg.height)
                        if nativeMax >= 600 && gotMax < 420 {
                            state.finish(with: nil)
                            return
                        }
                    }
                    state.finish(with: cg)
                }

                if state.setRequestID(reqID), reqID != PHInvalidImageRequestID {
                    imageManager.cancelImageRequest(reqID)
                }
            }
        } onCancel: {
            let id = state.cancelAndFinish()
            if id != PHInvalidImageRequestID {
                imageManager.cancelImageRequest(id)
            }
        }
    }

    public static func loadDownsampledCGImage(
        for asset: PHAsset,
        maxDimension: CGFloat = 1400,
        timeoutSeconds: TimeInterval = 5.0
    ) async -> CGImage? {
        // Use PHImageManager.requestImage with bounded targetSize so iOS serves local
        // downscaled derivatives (~2 MB) instead of pulling 48MP ProRAW/HEIC blobs (25-75 MB).
        let state = LockedCGImageRequestState()
        let pixelTarget = max(64, maxDimension)
        let targetSize = CGSize(width: pixelTarget, height: pixelTarget)
        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<CGImage?, Never>) in
                guard state.setContinuation(continuation) else {
                    return
                }

                let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
                timer.schedule(deadline: .now() + max(0.5, timeoutSeconds))
                timer.setEventHandler {
                    let id = state.cancelAndFinish()
                    if id != PHInvalidImageRequestID {
                        PHImageManager.default().cancelImageRequest(id)
                    }
                }
                state.setTimer(timer)
                timer.resume()

                let options = PHImageRequestOptions()
                options.version = .current
                options.deliveryMode = .highQualityFormat
                options.resizeMode = .fast
                options.isNetworkAccessAllowed = true
                options.isSynchronous = false

                let reqID = PHImageManager.default().requestImage(
                    for: asset,
                    targetSize: targetSize,
                    contentMode: .aspectFit,
                    options: options
                ) { image, info in
                    let isDegraded = (info?[PHImageResultIsDegradedKey] as? Bool) ?? false
                    if isDegraded {
                        return
                    }
                    let cancelled = (info?[PHImageCancelledKey] as? Bool) ?? false
                    let hasError = info?[PHImageErrorKey] != nil
                    if cancelled || hasError {
                        state.finish(with: nil)
                        return
                    }
                    let cg: CGImage? = autoreleasepool {
                        guard let image else { return nil }
                        if image.imageOrientation == .up {
                            if let existingCG = image.cgImage {
                                return existingCG
                            }
                            if let ci = image.ciImage {
                                return sharedCIContext.createCGImage(ci, from: ci.extent)
                            }
                            return nil
                        }
                        let rawSize = image.size
                        guard rawSize.width > 0, rawSize.height > 0 else { return image.cgImage }
                        let longest = max(rawSize.width, rawSize.height)
                        let scale = min(1.0, pixelTarget / longest)
                        let drawSize = CGSize(
                            width: max(1, (rawSize.width * scale).rounded()),
                            height: max(1, (rawSize.height * scale).rounded())
                        )
                        let format = UIGraphicsImageRendererFormat()
                        format.scale = 1.0
                        format.opaque = true
                        let renderer = UIGraphicsImageRenderer(size: drawSize, format: format)
                        let normalized = renderer.image { _ in
                            image.draw(in: CGRect(origin: .zero, size: drawSize))
                        }
                        return normalized.cgImage
                    }
                    state.finish(with: cg)
                }

                if state.setRequestID(reqID), reqID != PHInvalidImageRequestID {
                    PHImageManager.default().cancelImageRequest(reqID)
                }
            }
        } onCancel: {
            let id = state.cancelAndFinish()
            if id != PHInvalidImageRequestID {
                PHImageManager.default().cancelImageRequest(id)
            }
        }
    }
}
#endif

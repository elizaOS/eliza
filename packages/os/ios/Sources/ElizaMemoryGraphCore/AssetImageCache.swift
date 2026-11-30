import CryptoKit
import Foundation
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
        let sourceImage = UIImage(cgImage: cgImage)
        guard let data = sourceImage.jpegData(compressionQuality: 0.78),
              let thumbCG = Self.downsampleCGImage(from: data, maxDimension: maxDimension) else {
            return
        }
        let thumbImage = UIImage(cgImage: thumbCG)
        setMemoryImage(thumbImage, forAssetId: assetID, maxDimension: 220)
        setMemoryImage(thumbImage, forAssetId: assetID, maxDimension: 360)
        if let thumbJPEG = thumbImage.jpegData(compressionQuality: 0.78) {
            try? fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
            try? thumbJPEG.write(to: persistedThumbURL(forAssetId: assetID), options: .atomic)
        }
    }

    public func removeCachedImages(forAssetId assetID: String) {
        for dim: CGFloat in [220, 360, 1400] {
            memoryCache.removeObject(forKey: Self.cacheKey(forAssetId: assetID, maxDimension: dim) as NSString)
        }
        try? fileManager.removeItem(at: persistedOriginalURL(forAssetId: assetID))
        try? fileManager.removeItem(at: persistedThumbURL(forAssetId: assetID))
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

    public static func loadDownsampledCGImage(
        for asset: PHAsset,
        maxDimension: CGFloat = 1400,
        timeoutSeconds: TimeInterval = 5.0
    ) async -> CGImage? {
        guard let data = await loadImageData(for: asset, timeoutSeconds: timeoutSeconds) else {
            return nil
        }
        return downsampleCGImage(from: data, maxDimension: maxDimension)
    }
}

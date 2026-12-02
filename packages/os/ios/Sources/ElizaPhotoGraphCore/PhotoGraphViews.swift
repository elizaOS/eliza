#if os(iOS)
import MapKit
import Photos
import PhotosUI
import SwiftUI
import UIKit
import ElizaMemoryGraphCore

public enum PhotoScanScope: String, CaseIterable, Identifiable, Sendable {
    case screenshots
    case allPhotos

    public var id: String { rawValue }

    public var screenshotsOnly: Bool {
        self == .screenshots
    }

    public var title: String {
        switch self {
        case .screenshots: return "Screenshots"
        case .allPhotos: return "All Photos"
        }
    }

    public var itemPlural: String {
        switch self {
        case .screenshots: return "screenshots"
        case .allPhotos: return "photos"
        }
    }

    private static let defaultsKey = "eliza.photoGraph.scanScope"

    public static func loadSaved() -> PhotoScanScope {
        guard let raw = UserDefaults.standard.string(forKey: defaultsKey),
              let scope = PhotoScanScope(rawValue: raw) else {
            return .screenshots
        }
        return scope
    }

    public func save() {
        UserDefaults.standard.set(rawValue, forKey: Self.defaultsKey)
    }
}

@MainActor
public final class PhotoGraphViewModel: ObservableObject {
    @Published public var records: [MemoryRecord] = []
    @Published public var stats = MemoryGraphStats()
    @Published public var insights = MemoryGraphInsights()
    @Published public var isEnrichingAI = false
    @Published public var searchText = ""
    @Published public var selectedKind: MemoryKind?
    @Published public var scanScope: PhotoScanScope = PhotoScanScope.loadSaved() {
        didSet {
            guard scanScope != oldValue else { return }
            scanScope.save()
            reload()
        }
    }
    @Published public var authorizationStatus: PHAuthorizationStatus = PHPhotoLibrary.authorizationStatus(for: .readWrite)
    @Published public var isScanning = false
    @Published public var scanProgress: ScreenshotScanProgress?
    @Published public var remainingUnindexed = 0
    @Published public var totalInLibrary = 0
    @Published public var skippedCount = 0
    @Published public var statusBanner = "On-device Apple Vision OCR · 100% local SQLite FTS5"

    private let sourceFilter: [MemorySource]?
    private var reloadTask: Task<Void, Never>?
    private var scanTask: Task<Void, Never>?
    private var didRunTitleRepair = false
    private var lastProgressUIUpdateAt: TimeInterval = 0

    public init(sourceFilter: [MemorySource]? = [.screenshot, .photo]) {
        self.sourceFilter = sourceFilter
        PhotoLibraryChangeRelay.shared.ensureRegistered()
    }

    public func reload() {
        reloadTask?.cancel()
        reloadTask = Task {
            await reloadAsync()
        }
    }

    public func reloadAsync() async {
        if !didRunTitleRepair {
            didRunTitleRepair = true
            Task.detached(priority: .background) {
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                guard !ScreenshotScanner.shared.isScanningActive else { return }
                _ = try? await MemoryGraphDatabase.shared.repairChromeTitlesIfNeeded()
                guard !ScreenshotScanner.shared.isScanningActive else { return }
                _ = try? await MemoryGraphDatabase.shared.backfillMissingEmbeddings(limit: 400)
                guard !ScreenshotScanner.shared.isScanningActive else { return }
                await PlaceGeofenceEngine.shared.reverseGeocodeEXIFClusters(database: .shared, maxClusters: 8)
            }
        }
        let fetched: [MemoryRecord]
        if searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            fetched = (try? await MemoryGraphDatabase.shared.list(sources: sourceFilter, kind: selectedKind, limit: 1500)) ?? []
        } else {
            fetched = (try? await MemoryGraphDatabase.shared.search(query: searchText, sources: sourceFilter, kind: selectedKind, limit: 500)) ?? []
        }
        guard !Task.isCancelled else { return }
        let newStats = (try? await MemoryGraphDatabase.shared.stats()) ?? MemoryGraphStats()
        let newInsights = (try? await MemoryGraphDatabase.shared.computeInsights()) ?? MemoryGraphInsights()
        let overview = await ScreenshotScanner.shared.libraryOverview(screenshotsOnly: scanScope.screenshotsOnly)
        guard !Task.isCancelled else { return }
        self.records = fetched
        self.stats = newStats
        self.insights = newInsights
        self.authorizationStatus = overview.authorizationStatus
        self.skippedCount = overview.skippedCount
        if !isScanning {
            self.remainingUnindexed = overview.remainingUnindexed
            self.totalInLibrary = overview.totalInLibrary
        }
    }

    private func appendLiveRecord(_ record: MemoryRecord) {
        let matchesSource = sourceFilter?.contains(record.source) ?? true
        let matchesKind = selectedKind == nil || selectedKind == record.kind
        let matchesQuery = searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if matchesSource && matchesKind && matchesQuery {
            records.removeAll { $0.id == record.id }
            records.insert(record, at: 0)
            if records.count > 500 {
                records.removeLast(records.count - 500)
            }
        }
        let isPhotoSource = record.source == .screenshot || record.source == .photo
        stats = MemoryGraphStats(
            totalCount: stats.totalCount + 1,
            safariCount: stats.safariCount + (record.source == .safariPage ? 1 : 0),
            screenshotCount: stats.screenshotCount + (isPhotoSource ? 1 : 0),
            placesCount: stats.placesCount + (record.hasLocation ? 1 : 0),
            deadlinesCount: stats.deadlinesCount + (record.deadlineAt != nil ? 1 : 0)
        )
    }

    public func scanRealPhotos(batchSize: Int = 0) {
        guard !isScanning else { return }
        let scope = scanScope
        isScanning = true
        let plannedBatch = batchSize <= 0
            ? max(1, remainingUnindexed)
            : min(batchSize, max(1, remainingUnindexed > 0 ? remainingUnindexed : batchSize))
        scanProgress = ScreenshotScanProgress(
            totalInLibrary: totalInLibrary,
            batchTotal: plannedBatch,
            scannedInBatch: 0,
            newlyIndexed: 0,
            remainingUnindexed: remainingUnindexed,
            isScanning: true,
            statusText: "Preparing \(scope.itemPlural)…"
        )
        statusBanner = "Preparing \(scope.itemPlural)…"

        lastProgressUIUpdateAt = 0
        scanTask = Task {
            do {
                let result = try await ScreenshotScanner.shared.scanLibrary(
                    screenshotsOnly: scope.screenshotsOnly,
                    batchSize: batchSize,
                    onProgress: { progress in
                        Task { @MainActor in
                            let now = Date().timeIntervalSinceReferenceDate
                            if !progress.isScanning || progress.scannedInBatch <= 1 || (now - self.lastProgressUIUpdateAt) >= 0.15 {
                                self.lastProgressUIUpdateAt = now
                                self.scanProgress = progress
                                self.statusBanner = progress.statusText
                                self.remainingUnindexed = progress.remainingUnindexed
                                self.totalInLibrary = progress.totalInLibrary
                            }
                        }
                    },
                    onRecordIndexed: { record in
                        Task { @MainActor in
                            self.appendLiveRecord(record)
                        }
                    }
                )
                self.scanProgress = result
                self.statusBanner = result.statusText
                self.remainingUnindexed = result.remainingUnindexed
                self.totalInLibrary = result.totalInLibrary
            } catch {
                self.statusBanner = "Scan failed: \(error.localizedDescription)"
            }
            self.isScanning = false
            self.scanTask = nil
            await self.reloadAsync()
        }
    }

    public func importPickedItems(_ items: [PhotosPickerItem]) {
        guard !items.isEmpty, !isScanning else { return }
        isScanning = true
        let total = items.count
        scanProgress = ScreenshotScanProgress(
            totalInLibrary: total,
            batchTotal: total,
            scannedInBatch: 0,
            newlyIndexed: 0,
            remainingUnindexed: total,
            isScanning: true,
            statusText: "Adding \(total) picked photo\(total == 1 ? "" : "s")…"
        )
        statusBanner = "Adding \(total) picked photo\(total == 1 ? "" : "s")…"

        scanTask = Task {
            do {
                let result = try await ScreenshotScanner.shared.indexPickedStream(
                    totalCount: items.count,
                    nextItem: { index in
                        let item = items[index]
                        guard let data = try? await item.loadTransferable(type: Data.self), !data.isEmpty else {
                            return nil
                        }
                        var capturedAt: Date?
                        var lat: Double?
                        var lon: Double?
                        var isScreenshot = false
                        if let localId = item.itemIdentifier, !localId.isEmpty {
                            let fetch = PHAsset.fetchAssets(withLocalIdentifiers: [localId], options: nil)
                            if let asset = fetch.firstObject {
                                capturedAt = asset.creationDate
                                lat = asset.location?.coordinate.latitude
                                lon = asset.location?.coordinate.longitude
                                isScreenshot = asset.mediaSubtypes.contains(.photoScreenshot)
                            }
                        }
                        return PickedPhotoInput(
                            id: item.itemIdentifier,
                            imageData: data,
                            capturedAt: capturedAt,
                            latitude: lat,
                            longitude: lon,
                            isScreenshot: isScreenshot
                        )
                    },
                    onProgress: { progress in
                        Task { @MainActor in
                            self.scanProgress = progress
                            self.statusBanner = progress.statusText
                        }
                    },
                    onRecordIndexed: { record in
                        Task { @MainActor in
                            self.appendLiveRecord(record)
                        }
                    }
                )
                self.scanProgress = result
                self.statusBanner = result.statusText
            } catch {
                self.statusBanner = "Import failed: \(error.localizedDescription)"
            }
            self.isScanning = false
            self.scanTask = nil
            await self.reloadAsync()
        }
    }

    public func selectMorePhotos() {
        PhotoLibraryAccessHelper.presentLimitedLibraryPicker { _ in
            self.reload()
        }
    }

    public func openSettings() {
        PhotoLibraryAccessHelper.openAppSettings()
    }

    public func resetSkippedAssets() {
        guard !isScanning else { return }
        Task {
            await ScreenshotScanner.shared.resetSkippedAssets()
            self.statusBanner = "Cleared skipped photos — ready to re-scan."
            await self.reloadAsync()
        }
    }

    public func enrichWithAppleIntelligence() {
        guard !isEnrichingAI else { return }
        isEnrichingAI = true
        statusBanner = "Upgrading memory cards with Apple Intelligence…"
        Task {
            let count = await OnDeviceIntelligence.enrichPendingRecords(database: .shared, limit: 15)
            self.isEnrichingAI = false
            self.statusBanner = count > 0
                ? "Enriched \(count) memory cards with Apple Intelligence."
                : "Recent memory cards are already enriched."
            await self.reloadAsync()
        }
    }

    public func stopScan() {
        ScreenshotScanner.shared.cancelScan()
        scanTask?.cancel()
        statusBanner = "Stopping…"
    }

    public func runDemoVisionOCRPack() {
        guard !isScanning else { return }
        isScanning = true
        scanProgress = nil
        statusBanner = "Running Apple Vision OCR on sample pack…"
        scanTask = Task {
            do {
                let count = try await ScreenshotScanner.shared.runLiveVisionOCRSamplePack()
                self.statusBanner = "Added \(count) sample screenshots with places and deadlines."
            } catch {
                self.statusBanner = "Sample pack failed: \(error.localizedDescription)"
            }
            self.isScanning = false
            self.scanTask = nil
            await self.reloadAsync()
        }
    }

    public func delete(_ record: MemoryRecord) {
        Task {
            try? await MemoryGraphDatabase.shared.delete(id: record.id)
            if let assetId = record.localAssetId {
                AssetImageCache.shared.removeCachedImages(forAssetId: assetId)
            }
            await reloadAsync()
        }
    }
}

public struct PhotoAccessNoticeBanner: View {
    public let authorizationStatus: PHAuthorizationStatus
    public let totalInLibrary: Int
    public let scopePlural: String
    public let onSelectMore: () -> Void
    public let onOpenSettings: () -> Void

    public init(
        authorizationStatus: PHAuthorizationStatus,
        totalInLibrary: Int,
        scopePlural: String,
        onSelectMore: @escaping () -> Void,
        onOpenSettings: @escaping () -> Void
    ) {
        self.authorizationStatus = authorizationStatus
        self.totalInLibrary = totalInLibrary
        self.scopePlural = scopePlural
        self.onSelectMore = onSelectMore
        self.onOpenSettings = onOpenSettings
    }

    public var body: some View {
        if authorizationStatus == .limited {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Image(systemName: "photo.on.rectangle.angled")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.orange)
                    Text("Limited Photos Access · \(totalInLibrary) \(scopePlural) accessible")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                }
                HStack(spacing: 8) {
                    Button {
                        onSelectMore()
                    } label: {
                        Label("Select More Photos", systemImage: "plus.circle.fill")
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(.orange)
                    .controlSize(.small)

                    Button {
                        onOpenSettings()
                    } label: {
                        Label("Full Access", systemImage: "gear")
                            .font(.caption.weight(.semibold))
                            .lineLimit(1)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(Color.orange.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(Color.orange.opacity(0.28), lineWidth: 0.5)
            )
        } else if authorizationStatus == .denied || authorizationStatus == .restricted {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Photos Library Access Off")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.primary)
                    Text("Use Pick Photos anytime, or enable Full Access in Settings.")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 6)
                Button("Settings") {
                    onOpenSettings()
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            .padding(10)
            .background(Color.secondary.opacity(0.10), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
    }
}

public struct PhotoGraphDashboardView: View {
    @StateObject private var vm: PhotoGraphViewModel
    @State private var selectedRecord: MemoryRecord?
    @State private var showingAsk = false
    @State private var pickerItems: [PhotosPickerItem] = []

    public init(sourceFilter: [MemorySource]? = [.screenshot, .photo]) {
        _vm = StateObject(wrappedValue: PhotoGraphViewModel(sourceFilter: sourceFilter))
    }

    private var primaryScanButtonLabel: String {
        if vm.remainingUnindexed > 0 {
            return "Scan All (\(vm.remainingUnindexed) left)"
        }
        return vm.scanScope == .screenshots ? "Scan Screenshots" : "Scan All Photos"
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 10) {
                    MemoryMetricPill(
                        value: "\(vm.stats.screenshotCount)",
                        label: "Indexed",
                        icon: "camera.viewfinder",
                        tint: Color.accentColor
                    )
                    MemoryMetricPill(
                        value: "\(vm.stats.placesCount)",
                        label: "Spots",
                        icon: "mappin.and.ellipse",
                        tint: .red
                    )
                    MemoryMetricPill(
                        value: "\(vm.stats.deadlinesCount)",
                        label: "Deadlines",
                        icon: "clock.badge.exclamationmark",
                        tint: .orange
                    )
                }

                MemoryInsightsStripView(
                    insights: vm.insights,
                    isEnriching: vm.isEnrichingAI,
                    onEnrich: { vm.enrichWithAppleIntelligence() }
                )

                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 8) {
                        Label(vm.isScanning ? "Indexing Photos…" : "Photo Library", systemImage: "viewfinder.circle.fill")
                            .font(.subheadline.weight(.semibold))
                        Spacer()
                        if vm.isScanning, let progress = vm.scanProgress, progress.batchTotal > 0 {
                            Text("\(progress.scannedInBatch)/\(progress.batchTotal)")
                                .font(.caption.weight(.bold).monospacedDigit())
                                .foregroundStyle(Color.accentColor)
                        } else if vm.isScanning {
                            ProgressView()
                                .controlSize(.small)
                        } else {
                            Picker("Scope", selection: $vm.scanScope) {
                                ForEach(PhotoScanScope.allCases) { scope in
                                    Text(scope.title).tag(scope)
                                }
                            }
                            .pickerStyle(.segmented)
                            .frame(maxWidth: 196)
                            .controlSize(.small)
                        }
                    }

                    PhotoAccessNoticeBanner(
                        authorizationStatus: vm.authorizationStatus,
                        totalInLibrary: vm.totalInLibrary,
                        scopePlural: vm.scanScope.itemPlural,
                        onSelectMore: { vm.selectMorePhotos() },
                        onOpenSettings: { vm.openSettings() }
                    )

                    if vm.isScanning, let progress = vm.scanProgress, progress.batchTotal > 0 {
                        ProgressView(
                            value: Double(min(progress.scannedInBatch, progress.batchTotal)),
                            total: Double(max(1, progress.batchTotal))
                        )
                        .tint(Color.accentColor)
                    }

                    Text(vm.statusBanner)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)

                    HStack(spacing: 10) {
                        if vm.isScanning {
                            Button(role: .destructive) {
                                vm.stopScan()
                            } label: {
                                Label("Stop Scan", systemImage: "stop.circle.fill")
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(1)
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(.red)
                        } else {
                            Button {
                                vm.scanRealPhotos(batchSize: 0)
                            } label: {
                                Label(primaryScanButtonLabel, systemImage: "photo.stack")
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.75)
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(Color.accentColor)

                            PhotosPicker(
                                selection: $pickerItems,
                                maxSelectionCount: nil,
                                matching: .images,
                                photoLibrary: .shared()
                            ) {
                                Label("Pick Photos", systemImage: "photo.badge.plus")
                                    .font(.subheadline.weight(.semibold))
                                    .lineLimit(1)
                                    .minimumScaleFactor(0.82)
                                    .frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered)
                            .tint(Color.accentColor)
                        }
                    }
                }
                .padding(14)
                .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                )

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        filterChip(title: "All", kind: nil)
                        filterChip(title: "Spots", kind: .place)
                        filterChip(title: "Receipts", kind: .receipt)
                        filterChip(title: "Recipes", kind: .recipe)
                        filterChip(title: "Tickets", kind: .ticket)
                        filterChip(title: "Links", kind: .link)
                    }
                    .padding(.horizontal, 16)
                }
                .padding(.horizontal, -16)

                if vm.records.isEmpty {
                    let isSearching = !vm.searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || vm.selectedKind != nil
                    VStack(spacing: 10) {
                        Image(systemName: isSearching ? "magnifyingglass" : "camera.viewfinder")
                            .font(.largeTitle)
                            .foregroundStyle(Color.accentColor)
                        Text(isSearching ? "No Matching Photos" : "No Photos Indexed Yet")
                            .font(.headline)
                        Text(
                            isSearching
                                ? "Try another keyword or clear the category filter above."
                                : "Scan your library or tap Pick Photos to index screenshots, receipts, menus, and saved spots locally on your iPhone."
                        )
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(24)
                    .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                    )
                } else {
                    LazyVStack(spacing: 12) {
                        ForEach(vm.records) { record in
                            Button {
                                selectedRecord = record
                            } label: {
                                MemoryRecordCard(record: record)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding()
        }
        .background(ElizaTheme.background)
        .navigationTitle("Photo Graph")
        .searchable(text: $vm.searchText, prompt: "Search OCR text, spots, receipts…")
        .onChange(of: vm.searchText) { _, _ in vm.reload() }
        .onChange(of: vm.selectedKind) { _, _ in vm.reload() }
        .onChange(of: pickerItems) { _, selected in
            guard !selected.isEmpty else { return }
            let batch = selected
            pickerItems = []
            vm.importPickedItems(batch)
        }
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    showingAsk = true
                } label: {
                    Label("Ask", systemImage: "sparkles")
                }

                Menu {
                    if vm.authorizationStatus == .limited {
                        Button {
                            vm.selectMorePhotos()
                        } label: {
                            Label("Select More Photos…", systemImage: "photo.on.rectangle.angled")
                        }
                    }
                    Button {
                        vm.openSettings()
                    } label: {
                        Label("Photos Access Settings", systemImage: "gear")
                    }
                    if vm.skippedCount > 0 {
                        Button {
                            vm.resetSkippedAssets()
                        } label: {
                            Label("Re-scan Skipped (\(vm.skippedCount))", systemImage: "arrow.clockwise")
                        }
                    }
                    Divider()
                    Button {
                        vm.runDemoVisionOCRPack()
                    } label: {
                        Label("Load Sample Pack", systemImage: "wand.and.stars")
                    }
                    .disabled(vm.isScanning)
                } label: {
                    Label("More", systemImage: "ellipsis.circle")
                }
            }
        }
        .sheet(item: $selectedRecord) { rec in
            MemoryDetailSheet(
                record: rec,
                onDelete: { vm.delete(rec) },
                onTogglePin: { _ in vm.reload() }
            )
        }
        .sheet(isPresented: $showingAsk) {
            AskMemorySheet(sources: [.screenshot, .photo])
        }
        .refreshable {
            await vm.reloadAsync()
        }
        .onAppear { vm.reload() }
        .onReceive(NotificationCenter.default.publisher(for: .elizaMemoryGraphDidChange)) { _ in
            if !vm.isScanning {
                vm.reload()
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: .elizaPhotoLibraryDidChange)) { _ in
            vm.reload()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in
            vm.reload()
        }
    }

    private func filterChip(title: String, kind: MemoryKind?) -> some View {
        let active = vm.selectedKind == kind
        return Button {
            vm.selectedKind = kind
        } label: {
            Text(title)
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 12)
                .padding(.vertical, 7)
                .background(active ? Color.accentColor : ElizaTheme.surface, in: Capsule())
                .overlay(
                    Capsule()
                        .strokeBorder(active ? Color.clear : Color.primary.opacity(0.08), lineWidth: 0.5)
                )
                .foregroundStyle(active ? .white : .primary)
        }
    }
}

public struct PlacesAndDeadlinesView: View {
    public let sources: [MemorySource]?
    @State private var geoRecords: [MemoryRecord] = []
    @State private var deadlines: [MemoryRecord] = []
    @State private var selectedRecord: MemoryRecord?
    @State private var geofenceStatus = "Enable Always Location for nearby spot pings"

    public init(sources: [MemorySource]? = nil) {
        self.sources = sources
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Map {
                    ForEach(geoRecords) { record in
                        if let lat = record.latitude, let lon = record.longitude {
                            Marker(
                                record.title,
                                systemImage: "fork.knife.circle.fill",
                                coordinate: CLLocationCoordinate2D(latitude: lat, longitude: lon)
                            )
                            .tint(Color.accentColor)
                        }
                    }
                }
                .frame(height: 240)
                .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 18, style: .continuous)
                        .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                )

                HStack {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Geofence Radar (\(geoRecords.count) spots)")
                            .font(.subheadline.weight(.semibold))
                        Text(geofenceStatus)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Arm Alerts") {
                        Task {
                            await PlaceGeofenceEngine.shared.requestPermissions()
                            await PlaceGeofenceEngine.shared.syncGeofencesAndDeadlines()
                            geofenceStatus = "Monitoring \(min(geoRecords.count, 18)) regions (250m radius) + CLVisit"
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Color.accentColor)
                }
                .padding(14)
                .background(ElizaTheme.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
                )

                if !deadlines.isEmpty {
                    Text("Upcoming Deadlines & Return Windows")
                        .font(.headline)
                    ForEach(deadlines) { rec in
                        Button { selectedRecord = rec } label: {
                            MemoryRecordCard(record: rec)
                        }
                        .buttonStyle(.plain)
                    }
                }

                if !geoRecords.isEmpty {
                    Text("Saved Places")
                        .font(.headline)
                    ForEach(geoRecords) { rec in
                        Button { selectedRecord = rec } label: {
                            MemoryRecordCard(record: rec)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding()
        }
        .background(ElizaTheme.background)
        .navigationTitle("Spots & Alerts")
        .sheet(item: $selectedRecord) { rec in
            MemoryDetailSheet(
                record: rec,
                onDelete: {
                    Task {
                        try? await MemoryGraphDatabase.shared.delete(id: rec.id)
                        await reload()
                    }
                },
                onTogglePin: { _ in
                    Task { await reload() }
                }
            )
        }
        .refreshable {
            await reload()
        }
        .onAppear {
            Task { await reload() }
        }
        .onReceive(NotificationCenter.default.publisher(for: .elizaMemoryGraphDidChange)) { _ in
            Task { await reload() }
        }
    }

    private func reload() async {
        var loadedGeo = (try? await MemoryGraphDatabase.shared.geoTaggedRecords(sources: sources)) ?? []
        if let userCoord = PlaceGeofenceEngine.shared.lastKnownCoordinate {
            loadedGeo.sort { a, b in
                guard let aLat = a.latitude, let aLon = a.longitude,
                      let bLat = b.latitude, let bLon = b.longitude else {
                    return a.capturedAt > b.capturedAt
                }
                let distA = PlaceGeofenceEngine.distanceMeters(from: userCoord, to: (aLat, aLon))
                let distB = PlaceGeofenceEngine.distanceMeters(from: userCoord, to: (bLat, bLon))
                return distA < distB
            }
        }
        let loadedDeadlines = (try? await MemoryGraphDatabase.shared.upcomingDeadlines(withinDays: 45)) ?? []
        geoRecords = loadedGeo
        deadlines = loadedDeadlines
    }
}
#endif

import MapKit
import SwiftUI
import ElizaMemoryGraphCore

@MainActor
public final class PhotoGraphViewModel: ObservableObject {
    @Published public var records: [MemoryRecord] = []
    @Published public var stats = MemoryGraphStats()
    @Published public var searchText = ""
    @Published public var selectedKind: MemoryKind?
    @Published public var isScanning = false
    @Published public var statusBanner = "100% on-device Vision OCR + local SQLite FTS5"

    private let sourceFilter: [MemorySource]?
    private var reloadTask: Task<Void, Never>?

    public init(sourceFilter: [MemorySource]? = [.screenshot, .photo]) {
        self.sourceFilter = sourceFilter
    }

    public func reload() {
        reloadTask?.cancel()
        reloadTask = Task {
            await reloadAsync()
        }
    }

    public func reloadAsync() async {
        let fetched: [MemoryRecord]
        if searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            fetched = (try? await MemoryGraphDatabase.shared.list(sources: sourceFilter, kind: selectedKind, limit: 200)) ?? []
        } else {
            fetched = (try? await MemoryGraphDatabase.shared.search(query: searchText, sources: sourceFilter, kind: selectedKind, limit: 100)) ?? []
        }
        guard !Task.isCancelled else { return }
        let newStats = (try? await MemoryGraphDatabase.shared.stats()) ?? MemoryGraphStats()
        guard !Task.isCancelled else { return }
        self.records = fetched
        self.stats = newStats
    }

    public func scanRealPhotos() {
        guard !isScanning else { return }
        isScanning = true
        Task {
            do {
                let result = try await ScreenshotScanner.shared.scanLibrary(screenshotsOnly: true, limit: 250) { progress in
                    Task { @MainActor in
                        self.statusBanner = progress.statusText
                    }
                }
                self.statusBanner = result.statusText
            } catch {
                self.statusBanner = "Scan failed: \(error.localizedDescription)"
            }
            self.isScanning = false
            self.reload()
        }
    }

    public func runDemoVisionOCRPack() {
        guard !isScanning else { return }
        isScanning = true
        statusBanner = "Rendering synthetic screenshots & running live Apple Vision OCR…"
        Task {
            do {
                let count = try await ScreenshotScanner.shared.runLiveVisionOCRSamplePack()
                self.statusBanner = "Vision OCR indexed \(count) screenshots + geocoded spots + return deadlines."
            } catch {
                self.statusBanner = "Demo OCR failed: \(error.localizedDescription)"
            }
            self.isScanning = false
            self.reload()
        }
    }

    public func delete(_ record: MemoryRecord) {
        Task {
            try? await MemoryGraphDatabase.shared.delete(id: record.id)
            reload()
        }
    }
}

public struct PhotoGraphDashboardView: View {
    @StateObject private var vm: PhotoGraphViewModel
    @State private var selectedRecord: MemoryRecord?
    @State private var showingAsk = false

    public init(sourceFilter: [MemorySource]? = [.screenshot, .photo]) {
        _vm = StateObject(wrappedValue: PhotoGraphViewModel(sourceFilter: sourceFilter))
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 10) {
                    MemoryMetricPill(
                        value: "\(vm.stats.screenshotCount)",
                        label: "Screenshots",
                        icon: "camera.viewfinder",
                        tint: Color.accentColor
                    )
                    MemoryMetricPill(
                        value: "\(vm.stats.placesCount)",
                        label: "Saved Spots",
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

                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Label(vm.isScanning ? "Scanning…" : "On-Device OCR Engine", systemImage: "viewfinder.circle.fill")
                            .font(.subheadline.weight(.semibold))
                        Spacer()
                        if vm.isScanning {
                            ProgressView()
                                .controlSize(.small)
                        }
                    }
                    Text(vm.statusBanner)
                        .font(.caption)
                        .foregroundStyle(.secondary)

                    HStack(spacing: 10) {
                        Button {
                            vm.scanRealPhotos()
                        } label: {
                            Label("Scan Photos", systemImage: "photo.stack")
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Color.accentColor)
                        .disabled(vm.isScanning)

                        Button {
                            vm.runDemoVisionOCRPack()
                        } label: {
                            Label("Live OCR Demo", systemImage: "sparkles")
                                .font(.subheadline.weight(.semibold))
                                .lineLimit(1)
                                .minimumScaleFactor(0.85)
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .tint(Color.accentColor)
                        .disabled(vm.isScanning)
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
                    VStack(spacing: 12) {
                        Image(systemName: "camera.viewfinder")
                            .font(.largeTitle)
                            .foregroundStyle(Color.accentColor)
                        Text("Zero Cold-Start Screenshot Graph")
                            .font(.headline)
                        Text("Scan your iPhone screenshots 100% locally — or tap Live OCR Demo to run Apple Vision OCR on sample restaurants, receipts, and flights right now.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(28)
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
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showingAsk = true
                } label: {
                    Label("Ask", systemImage: "sparkles")
                }
            }
        }
        .sheet(item: $selectedRecord) { rec in
            MemoryDetailSheet(record: rec) {
                vm.delete(rec)
            }
        }
        .sheet(isPresented: $showingAsk) {
            AskMemorySheet(sources: [.screenshot, .photo])
        }
        .refreshable {
            await vm.reloadAsync()
        }
        .onAppear { vm.reload() }
        .onReceive(NotificationCenter.default.publisher(for: .elizaMemoryGraphDidChange)) { _ in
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
            MemoryDetailSheet(record: rec)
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
        let loadedGeo = (try? await MemoryGraphDatabase.shared.geoTaggedRecords(sources: sources)) ?? []
        let loadedDeadlines = (try? await MemoryGraphDatabase.shared.upcomingDeadlines(withinDays: 45)) ?? []
        geoRecords = loadedGeo
        deadlines = loadedDeadlines
    }
}

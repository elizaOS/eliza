#if os(iOS)
import BackgroundTasks
import CoreLocation
import Foundation
import MapKit
import UserNotifications
import ElizaMemoryGraphCore

public struct ResolvedPlace: Sendable {
    public let latitude: Double
    public let longitude: Double
    public let displayName: String
}

public final class PlaceGeofenceEngine: NSObject, CLLocationManagerDelegate, @unchecked Sendable {
    public static let shared = PlaceGeofenceEngine()
    public static let backgroundScanTaskIdentifier = "ai.elizaos.photograph.overnight-scan"

    private let locationManager = CLLocationManager()
    private let defaultMonitoredRegions = 18
    private let maxMonitoredRegions = 20

    public var lastKnownCoordinate: (latitude: Double, longitude: Double)? {
        guard let coord = locationManager.location?.coordinate,
              coord.latitude.isFinite, coord.longitude.isFinite else {
            return nil
        }
        return (coord.latitude, coord.longitude)
    }

    public static func distanceMeters(
        from a: (latitude: Double, longitude: Double),
        to b: (latitude: Double, longitude: Double)
    ) -> Double {
        let locA = CLLocation(latitude: a.latitude, longitude: a.longitude)
        let locB = CLLocation(latitude: b.latitude, longitude: b.longitude)
        return locA.distance(from: locB)
    }

    /// Pending deadline alerts that a sync no longer wants: only this
    /// engine's deadline identifiers, never arrival or foreign alerts.
    static func staleDeadlineNotificationIds(
        _ pending: [String],
        desired: Set<String>
    ) -> [String] {
        pending.filter { $0.hasPrefix("eliza-deadline:") && !desired.contains($0) }
    }

    public func reverseGeocodeEXIFClusters(
        database: MemoryGraphDatabase = .shared,
        maxClusters: Int = 18
    ) async {
        let geoRecords = (try? await database.geoTaggedRecords()) ?? []
        let needsPlace = geoRecords.filter {
            ($0.placeName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                && $0.latitude != nil && $0.longitude != nil
        }
        guard !needsPlace.isEmpty else { return }

        struct GridKey: Hashable {
            let latBucket: Int
            let lonBucket: Int
        }
        var buckets: [GridKey: [MemoryRecord]] = [:]
        for rec in needsPlace {
            guard let lat = rec.latitude, let lon = rec.longitude else { continue }
            let key = GridKey(latBucket: Int((lat * 100).rounded()), lonBucket: Int((lon * 100).rounded()))
            buckets[key, default: []].append(rec)
        }

        let sortedBuckets = buckets.values.sorted { $0.count > $1.count }.prefix(maxClusters)
        let geocoder = CLGeocoder()
        for group in sortedBuckets {
            if Task.isCancelled { break }
            guard let sample = group.first, let lat = sample.latitude, let lon = sample.longitude else { continue }
            let location = CLLocation(latitude: lat, longitude: lon)
            if let placemark = try? await geocoder.reverseGeocodeLocation(location).first {
                let parts = [placemark.subLocality, placemark.locality, placemark.administrativeArea]
                    .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .filter { !$0.isEmpty }
                var deduped: [String] = []
                for p in parts where !deduped.contains(p) {
                    deduped.append(p)
                }
                let display = deduped.prefix(2).joined(separator: ", ")
                if !display.isEmpty {
                    for rec in group {
                        try? await database.updatePlaceName(id: rec.id, placeName: display)
                    }
                }
            }
            try? await Task.sleep(nanoseconds: 250_000_000)
        }
    }

    private override init() {
        super.init()
        locationManager.delegate = self
    }

    public func registerBackgroundTask() {
        BGTaskScheduler.shared.register(
            forTaskWithIdentifier: Self.backgroundScanTaskIdentifier,
            using: nil
        ) { task in
            guard let processingTask = task as? BGProcessingTask else {
                task.setTaskCompleted(success: false)
                return
            }
            self.handleOvernightScan(task: processingTask)
        }
    }

    public func scheduleOvernightScan() {
        let request = BGProcessingTaskRequest(identifier: Self.backgroundScanTaskIdentifier)
        request.requiresExternalPower = true
        request.requiresNetworkConnectivity = false
        try? BGTaskScheduler.shared.submit(request)
    }

    private func handleOvernightScan(task: BGProcessingTask) {
        scheduleOvernightScan()
        let scanTask = Task {
            _ = try? await ScreenshotScanner.shared.scanLibrary(screenshotsOnly: true, batchSize: 120)
            task.setTaskCompleted(success: true)
        }
        task.expirationHandler = {
            ScreenshotScanner.shared.cancelScan()
            scanTask.cancel()
            task.setTaskCompleted(success: false)
        }
    }

    private static var hasAppBundleProxy: Bool {
        let ext = Bundle.main.bundleURL.pathExtension.lowercased()
        return ext == "app" || ext == "appex"
    }

    public func requestPermissions() async {
        if Self.hasAppBundleProxy {
            _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        }
        await MainActor.run {
            locationManager.requestAlwaysAuthorization()
        }
    }

    public func geocode(placeQuery: String, timeoutSeconds: TimeInterval = 3.0) async -> ResolvedPlace? {
        let trimmed = placeQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        final class LockedSearchState: @unchecked Sendable {
            private let lock = NSLock()
            private var finished = false
            private var continuation: CheckedContinuation<ResolvedPlace?, Never>?
            private var timer: DispatchSourceTimer?
            private var search: MKLocalSearch?

            func attach(search: MKLocalSearch, continuation: CheckedContinuation<ResolvedPlace?, Never>, timer: DispatchSourceTimer) -> Bool {
                lock.lock()
                if finished {
                    lock.unlock()
                    timer.cancel()
                    continuation.resume(returning: nil)
                    return false
                }
                self.search = search
                self.continuation = continuation
                self.timer = timer
                lock.unlock()
                return true
            }

            func finish(with place: ResolvedPlace?) {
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
                search = nil
                lock.unlock()
                activeTimer?.cancel()
                cont?.resume(returning: place)
            }

            func cancel() {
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
                let activeSearch = search
                search = nil
                lock.unlock()
                activeTimer?.cancel()
                activeSearch?.cancel()
                cont?.resume(returning: nil)
            }
        }

        let state = LockedSearchState()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<ResolvedPlace?, Never>) in
                let request = MKLocalSearch.Request()
                request.naturalLanguageQuery = trimmed
                let search = MKLocalSearch(request: request)

                let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
                timer.schedule(deadline: .now() + max(0.5, timeoutSeconds))
                timer.setEventHandler {
                    state.cancel()
                }

                guard state.attach(search: search, continuation: continuation, timer: timer) else {
                    return
                }
                timer.resume()

                search.start { response, _ in
                    guard let first = response?.mapItems.first else {
                        state.finish(with: nil)
                        return
                    }
                    let coord = first.placemark.coordinate
                    let name = first.name ?? trimmed
                    let locality = first.placemark.locality
                    let displayName = locality.map { "\(name), \($0)" } ?? name
                    state.finish(with: ResolvedPlace(
                        latitude: coord.latitude,
                        longitude: coord.longitude,
                        displayName: displayName
                    ))
                }
            }
        } onCancel: {
            state.cancel()
        }
    }

    @discardableResult
    public func syncGeofencesAndDeadlines(
        database: MemoryGraphDatabase = .shared,
        maxRegions: Int? = nil,
        regionIds: [String]? = nil
    ) async -> [String] {
        let geoRecords = (try? await database.geoTaggedRecords()) ?? []
        // A failed deadline read is not an empty deadline list: keep the
        // pending alerts rather than reconciling them away on an error.
        let deadlineRecords = try? await database.upcomingDeadlines(withinDays: 30)
        let effectiveCap = min(max(0, maxRegions ?? defaultMonitoredRegions), maxMonitoredRegions)

        let selectedRecords: [MemoryRecord]
        if let regionIds {
            var recordsById: [String: MemoryRecord] = [:]
            for record in geoRecords where record.latitude != nil && record.longitude != nil {
                if recordsById[record.id] == nil {
                    recordsById[record.id] = record
                }
            }
            var seen = Set<String>()
            var ordered: [MemoryRecord] = []
            for rawId in regionIds {
                if ordered.count >= effectiveCap { break }
                let id = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !id.isEmpty, seen.insert(id).inserted, let match = recordsById[id] else { continue }
                ordered.append(match)
            }
            selectedRecords = ordered
        } else {
            selectedRecords = Array(
                geoRecords
                    .filter { $0.latitude != nil && $0.longitude != nil }
                    .prefix(effectiveCap)
            )
        }

        let armedIds: [String] = await MainActor.run {
            for region in locationManager.monitoredRegions {
                if region.identifier.hasPrefix("eliza-spot:") {
                    locationManager.stopMonitoring(for: region)
                }
            }
            var started: [String] = []
            if CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) {
                for record in selectedRecords {
                    guard let lat = record.latitude, let lon = record.longitude else { continue }
                    let region = CLCircularRegion(
                        center: CLLocationCoordinate2D(latitude: lat, longitude: lon),
                        radius: 250,
                        identifier: "eliza-spot:\(record.id)"
                    )
                    region.notifyOnEntry = true
                    region.notifyOnExit = false
                    locationManager.startMonitoring(for: region)
                    started.append(record.id)
                }
            }
            locationManager.startMonitoringVisits()
            return started
        }

        guard Self.hasAppBundleProxy, let deadlineRecords else { return armedIds }
        let center = UNUserNotificationCenter.current()
        let desired: [(record: MemoryRecord, alertDate: Date)] = deadlineRecords.prefix(10).compactMap { record in
            guard let deadline = record.deadlineAt else { return nil }
            let alertDate = Calendar.current.date(byAdding: .day, value: -2, to: deadline) ?? deadline
            return alertDate > Date() ? (record: record, alertDate: alertDate) : nil
        }
        // Sync means reconcile: an alert for a record that was deleted,
        // completed, or pushed out of the upcoming window must not fire.
        let stale = Self.staleDeadlineNotificationIds(
            await center.pendingNotificationRequests().map(\.identifier),
            desired: Set(desired.map { "eliza-deadline:\($0.record.id)" })
        )
        if !stale.isEmpty {
            center.removePendingNotificationRequests(withIdentifiers: stale)
        }
        for (record, alertDate) in desired {

            let content = UNMutableNotificationContent()
            content.title = "Deadline approaching: \(record.title)"
            content.body = record.amountText.map {
                "\($0) — captured via \(record.source.label). Tap to review."
            } ?? "Captured via \(record.source.label). Tap to review."
            content.sound = .default

            let components = Calendar.current.dateComponents([.year, .month, .day, .hour], from: alertDate)
            let trigger = UNCalendarNotificationTrigger(dateMatching: components, repeats: false)
            let req = UNNotificationRequest(
                identifier: "eliza-deadline:\(record.id)",
                content: content,
                trigger: trigger
            )
            try? await center.add(req)
        }
        return armedIds
    }

    public func locationManager(_ manager: CLLocationManager, didEnterRegion region: CLRegion) {
        guard region.identifier.hasPrefix("eliza-spot:") else { return }
        let recordID = String(region.identifier.dropFirst("eliza-spot:".count))
        Task {
            let all = (try? await MemoryGraphDatabase.shared.geoTaggedRecords()) ?? []
            guard let match = all.first(where: { $0.id == recordID }) else { return }
            let content = UNMutableNotificationContent()
            content.title = "Saved spot right nearby"
            content.body = "\(match.title) — you saved this via \(match.source.label). \(match.summary)"
            content.sound = .default
            let req = UNNotificationRequest(
                identifier: "eliza-arrive:\(recordID)",
                content: content,
                trigger: nil
            )
            try? await UNUserNotificationCenter.current().add(req)
        }
    }
}
#endif

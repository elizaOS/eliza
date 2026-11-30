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
    private let maxMonitoredRegions = 18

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
            _ = try? await ScreenshotScanner.shared.scanLibrary(screenshotsOnly: true, limit: 300)
            task.setTaskCompleted(success: true)
        }
        task.expirationHandler = {
            scanTask.cancel()
            task.setTaskCompleted(success: false)
        }
    }

    public func requestPermissions() async {
        _ = try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])
        await MainActor.run {
            locationManager.requestAlwaysAuthorization()
        }
    }

    public func geocode(placeQuery: String) async -> ResolvedPlace? {
        let request = MKLocalSearch.Request()
        request.naturalLanguageQuery = placeQuery
        let search = MKLocalSearch(request: request)
        guard let response = try? await search.start(),
              let first = response.mapItems.first else {
            return nil
        }
        let coord = first.placemark.coordinate
        let name = first.name ?? placeQuery
        let locality = first.placemark.locality
        let displayName = locality.map { "\(name), \($0)" } ?? name
        return ResolvedPlace(latitude: coord.latitude, longitude: coord.longitude, displayName: displayName)
    }

    public func syncGeofencesAndDeadlines(database: MemoryGraphDatabase = .shared) async {
        let geoRecords = (try? await database.geoTaggedRecords()) ?? []
        let deadlineRecords = (try? await database.upcomingDeadlines(withinDays: 30)) ?? []

        await MainActor.run {
            for region in locationManager.monitoredRegions {
                if region.identifier.hasPrefix("eliza-spot:") {
                    locationManager.stopMonitoring(for: region)
                }
            }
            if CLLocationManager.isMonitoringAvailable(for: CLCircularRegion.self) {
                for record in geoRecords.prefix(maxMonitoredRegions) {
                    guard let lat = record.latitude, let lon = record.longitude else { continue }
                    let region = CLCircularRegion(
                        center: CLLocationCoordinate2D(latitude: lat, longitude: lon),
                        radius: 250,
                        identifier: "eliza-spot:\(record.id)"
                    )
                    region.notifyOnEntry = true
                    region.notifyOnExit = false
                    locationManager.startMonitoring(for: region)
                }
            }
            locationManager.startMonitoringVisits()
        }

        let center = UNUserNotificationCenter.current()
        for record in deadlineRecords.prefix(10) {
            guard let deadline = record.deadlineAt else { continue }
            let alertDate = Calendar.current.date(byAdding: .day, value: -2, to: deadline) ?? deadline
            guard alertDate > Date() else { continue }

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

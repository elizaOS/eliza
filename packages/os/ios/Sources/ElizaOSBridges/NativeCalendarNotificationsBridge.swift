import EventKit
import Foundation
import UserNotifications
import ElizaMemoryGraphCore

// MARK: - Native Notification Scheduler (UNUserNotificationCenter)

public struct ValidatedNotificationRequest: Sendable, Equatable {
    public let id: String
    public let title: String
    public let body: String
    public let delaySeconds: TimeInterval

    public init(id: String, title: String, body: String, delaySeconds: TimeInterval) {
        self.id = id
        self.title = title
        self.body = body
        self.delaySeconds = delaySeconds
    }
}

/// Schedules real local OS notifications (`UNUserNotificationCenter`) for timers, alarms,
/// and reminders so alerts fire reliably even when the app is backgrounded or locked.
public final class NativeNotificationScheduler: @unchecked Sendable {
    public static let shared = NativeNotificationScheduler()

    /// Maximum supported schedule horizon (100 years) to reject corrupted epoch timestamps.
    internal static let maxScheduleHorizonSeconds: TimeInterval = 100.0 * 365.0 * 24.0 * 60.0 * 60.0
    /// Minimum positive interval handed to `UNTimeIntervalNotificationTrigger` after validating `fireAtMs > nowMs`.
    internal static let minTriggerIntervalSeconds: TimeInterval = 0.1

    public init() {}

    /// Pure deterministic validation for scheduling payloads and future timestamps.
    public static func validateScheduleRequest(
        id: String,
        title: String,
        body: String,
        fireAtMs: Double,
        nowMs: Double = Date().timeIntervalSince1970 * 1000.0
    ) -> ValidatedNotificationRequest? {
        let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty else { return nil }

        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty || !trimmedBody.isEmpty else { return nil }

        guard fireAtMs.isFinite, nowMs.isFinite, fireAtMs > nowMs else {
            return nil
        }

        let rawDelaySeconds = (fireAtMs - nowMs) / 1000.0
        guard rawDelaySeconds.isFinite,
              rawDelaySeconds > 0,
              rawDelaySeconds <= maxScheduleHorizonSeconds else {
            return nil
        }

        let resolvedTitle = trimmedTitle.isEmpty ? "Alpha" : trimmedTitle
        let triggerDelay = max(minTriggerIntervalSeconds, rawDelaySeconds)

        return ValidatedNotificationRequest(
            id: trimmedId,
            title: resolvedTitle,
            body: trimmedBody,
            delaySeconds: triggerDelay
        )
    }

    /// `UNUserNotificationCenter.current()` throws an Objective-C `NSInternalInconsistencyException`
    /// when invoked outside a valid `.app` or `.appex` bundle (such as bare SwiftPM `xctest` runners).
    private static var hasNotificationAppBundle: Bool {
        guard let bundleId = Bundle.main.bundleIdentifier, !bundleId.isEmpty else {
            return false
        }
        let ext = Bundle.main.bundleURL.pathExtension.lowercased()
        return ext == "app" || ext == "appex"
    }

    public func requestPermission() async -> Bool {
        guard Self.hasNotificationAppBundle else {
            return false
        }
        let center = UNUserNotificationCenter.current()
        do {
            return try await center.requestAuthorization(options: [.alert, .sound, .badge])
        } catch {
            ElizaDiagnosticsLog.record("NativeNotificationScheduler requestPermission error: \(error.localizedDescription)")
            return false
        }
    }

    public func scheduleNotification(
        id: String,
        title: String,
        body: String,
        fireAtMs: Double
    ) async -> Bool {
        guard let validated = Self.validateScheduleRequest(
            id: id,
            title: title,
            body: body,
            fireAtMs: fireAtMs
        ) else {
            return false
        }

        guard Self.hasNotificationAppBundle else {
            return false
        }

        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        switch settings.authorizationStatus {
        case .authorized, .provisional:
            break
        case .notDetermined:
            let granted = await requestPermission()
            guard granted else { return false }
        case .denied:
            return false
        #if os(iOS)
        case .ephemeral:
            break
        #endif
        @unknown default:
            return false
        }

        let content = UNMutableNotificationContent()
        content.title = validated.title
        content.body = validated.body
        content.sound = .default

        let trigger = UNTimeIntervalNotificationTrigger(
            timeInterval: validated.delaySeconds,
            repeats: false
        )
        let request = UNNotificationRequest(
            identifier: validated.id,
            content: content,
            trigger: trigger
        )

        // Replace any existing pending notification with the same identifier cleanly.
        center.removePendingNotificationRequests(withIdentifiers: [validated.id])

        do {
            try await center.add(request)
            return true
        } catch {
            ElizaDiagnosticsLog.record("NativeNotificationScheduler schedule error id=\(validated.id): \(error.localizedDescription)")
            return false
        }
    }

    public func cancelNotification(id: String) async -> Bool {
        let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedId.isEmpty else {
            return false
        }
        guard Self.hasNotificationAppBundle else {
            return false
        }

        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [trimmedId])
        center.removeDeliveredNotifications(withIdentifiers: [trimmedId])
        return true
    }
}

// MARK: - Native Calendar Bridge (EventKit)

/// Safe, cross-platform (`iOS 17+` / `macOS 14+`) EventKit calendar bridge for listing and creating
/// calendar events with graceful permission handling and zero privacy-violation crashes.
public final class NativeCalendarBridge: @unchecked Sendable {
    public static let shared = NativeCalendarBridge()

    private let lock = NSLock()
    private let eventStore = EKEventStore()

    public init() {}

    /// Pure deterministic validator for millisecond event ranges.
    internal static func validateEventTimeRange(
        startMs: Double,
        endMs: Double,
        requirePositiveDuration: Bool
    ) -> (start: Date, end: Date)? {
        guard startMs.isFinite, endMs.isFinite else { return nil }
        if requirePositiveDuration {
            guard endMs > startMs else { return nil }
        } else {
            guard endMs >= startMs else { return nil }
        }
        return (
            start: Date(timeIntervalSince1970: startMs / 1000.0),
            end: Date(timeIntervalSince1970: endMs / 1000.0)
        )
    }

    /// Pure deterministic serializer matching the `ElizaNativeCalendar` JS bridge contract.
    internal static func serializeEvent(
        id: String?,
        title: String?,
        startDate: Date?,
        endDate: Date?,
        location: String?,
        notes: String?,
        isAllDay: Bool
    ) -> [String: Any]? {
        guard let startDate, let endDate else { return nil }
        let resolvedId = (id?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? UUID().uuidString
        var payload: [String: Any] = [
            "id": resolvedId,
            "title": title ?? "",
            "startMs": Int64((startDate.timeIntervalSince1970 * 1000.0).rounded()),
            "endMs": Int64((endDate.timeIntervalSince1970 * 1000.0).rounded()),
            "allDay": isAllDay,
        ]
        if let location = location?.trimmingCharacters(in: .whitespacesAndNewlines), !location.isEmpty {
            payload["location"] = location
        }
        if let notes = notes?.trimmingCharacters(in: .whitespacesAndNewlines), !notes.isEmpty {
            payload["notes"] = notes
        }
        return payload
    }

    /// Prevents fatal TCC privacy crashes (`__CRASHING_DUE_TO_PRIVACY_VIOLATION__`) when the host
    /// process (e.g. unit test runner or unconfigured bundle) lacks a Calendar usage description.
    private static var hasCalendarUsageDescription: Bool {
        guard let info = Bundle.main.infoDictionary else { return false }
        let keys = [
            "NSCalendarsFullAccessUsageDescription",
            "NSCalendarsUsageDescription",
        ]
        return keys.contains { key in
            if let value = info[key] as? String, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return true
            }
            return false
        }
    }

    private func ensureCalendarAccess(requireRead: Bool) async -> Bool {
        let status = EKEventStore.authorizationStatus(for: .event)
        switch status {
        case .fullAccess:
            return true
        case .writeOnly:
            if !requireRead {
                return true
            }
            return await requestFullAccessSafely()
        case .denied, .restricted:
            return false
        case .notDetermined:
            return await requestFullAccessSafely()
        @unknown default:
            return false
        }
    }

    private func requestFullAccessSafely() async -> Bool {
        guard Self.hasCalendarUsageDescription else {
            return false
        }
        do {
            let granted = try await eventStore.requestFullAccessToEvents()
            if granted {
                lock.withLock {
                    eventStore.reset()
                }
            }
            return granted
        } catch {
            ElizaDiagnosticsLog.record("NativeCalendarBridge requestFullAccessToEvents error: \(error.localizedDescription)")
            return false
        }
    }

    public func listEvents(
        startMs: Double,
        endMs: Double,
        limit: Int = 50
    ) async -> (available: Bool, events: [[String: Any]]) {
        guard let range = Self.validateEventTimeRange(
            startMs: startMs,
            endMs: endMs,
            requirePositiveDuration: false
        ) else {
            return (available: false, events: [])
        }

        guard await ensureCalendarAccess(requireRead: true) else {
            return (available: false, events: [])
        }

        let boundedLimit = max(1, min(limit, 500))
        let matched: [EKEvent] = lock.withLock {
            let predicate = eventStore.predicateForEvents(
                withStart: range.start,
                end: range.end,
                calendars: nil
            )
            return eventStore.events(matching: predicate)
        }

        let sorted = matched.sorted { lhs, rhs in
            let lDate = lhs.startDate ?? .distantFuture
            let rDate = rhs.startDate ?? .distantFuture
            if lDate != rDate {
                return lDate < rDate
            }
            return (lhs.title ?? "") < (rhs.title ?? "")
        }

        let serialized: [[String: Any]] = sorted.prefix(boundedLimit).compactMap { event in
            Self.serializeEvent(
                id: event.eventIdentifier,
                title: event.title,
                startDate: event.startDate,
                endDate: event.endDate,
                location: event.location,
                notes: event.notes,
                isAllDay: event.isAllDay
            )
        }

        return (available: true, events: serialized)
    }

    public func createEvent(
        title: String,
        startMs: Double,
        endMs: Double,
        location: String? = nil,
        notes: String? = nil
    ) async -> (ok: Bool, id: String?, error: String?) {
        let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedTitle.isEmpty else {
            return (ok: false, id: nil, error: "missing-title")
        }

        guard let range = Self.validateEventTimeRange(
            startMs: startMs,
            endMs: endMs,
            requirePositiveDuration: true
        ) else {
            return (ok: false, id: nil, error: "invalid-time-range")
        }

        guard await ensureCalendarAccess(requireRead: false) else {
            return (ok: false, id: nil, error: "calendar-access-denied")
        }

        return lock.withLock {
            guard let calendar = eventStore.defaultCalendarForNewEvents else {
                return (ok: false, id: nil, error: "no-default-calendar")
            }

            let event = EKEvent(eventStore: eventStore)
            event.calendar = calendar
            event.title = trimmedTitle
            event.startDate = range.start
            event.endDate = range.end
            if let trimmedLocation = location?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedLocation.isEmpty {
                event.location = trimmedLocation
            }
            if let trimmedNotes = notes?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmedNotes.isEmpty {
                event.notes = trimmedNotes
            }

            do {
                try eventStore.save(event, span: .thisEvent, commit: true)
                return (ok: true, id: event.eventIdentifier, error: nil)
            } catch {
                ElizaDiagnosticsLog.record("NativeCalendarBridge createEvent error: \(error.localizedDescription)")
                return (ok: false, id: nil, error: error.localizedDescription)
            }
        }
    }
}

import Foundation
import Capacitor
import ElizaMemoryGraphCore
import ElizaPhotoGraphCore

@objc(ElizaPhotoGraphPlugin)
public class ElizaPhotoGraphPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "ElizaPhotoGraphPlugin"
    public let jsName = "ElizaPhotoGraph"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "scanScreenshots", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "runDemoOCR", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "searchMemory", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getSavedPlaces", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getUpcomingDeadlines", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "armGeofences", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "askMemory", returnType: CAPPluginReturnPromise),
    ]

    @objc func scanScreenshots(_ call: CAPPluginCall) {
        let screenshotsOnly = call.getBool("screenshotsOnly") ?? true
        let limit = call.getInt("limit") ?? 250
        guard limit > 0 else {
            call.reject("Screenshot scan limit must be a positive integer")
            return
        }
        Task {
            do {
                let res = try await ScreenshotScanner.shared.scanLibrary(
                    screenshotsOnly: screenshotsOnly,
                    limit: limit
                )
                call.resolve([
                    "totalAssets": res.totalAssets,
                    "scannedAssets": res.scannedAssets,
                    "newlyIndexed": res.newlyIndexed,
                    "statusText": res.statusText,
                ])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func runDemoOCR(_ call: CAPPluginCall) {
        Task {
            do {
                let indexed = try await ScreenshotScanner.shared.runLiveVisionOCRSamplePack()
                call.resolve(["indexed": indexed])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func searchMemory(_ call: CAPPluginCall) {
        let query = call.getString("query") ?? ""
        let limit = call.getInt("limit") ?? 50
        Task {
            do {
                let records = try await MemoryGraphDatabase.shared.search(query: query, limit: limit)
                call.resolve(["records": records.map(serializeRecord)])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func getSavedPlaces(_ call: CAPPluginCall) {
        Task {
            do {
                let places = try await MemoryGraphDatabase.shared.geoTaggedRecords()
                call.resolve(["places": places.map(serializeRecord)])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func getUpcomingDeadlines(_ call: CAPPluginCall) {
        let days = call.getInt("withinDays") ?? 45
        Task {
            do {
                let deadlines = try await MemoryGraphDatabase.shared.upcomingDeadlines(withinDays: days)
                call.resolve(["deadlines": deadlines.map(serializeRecord)])
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    @objc func armGeofences(_ call: CAPPluginCall) {
        let requestedCap = call.getInt("maxRegions") ?? 20
        let maxRegions = min(max(0, requestedCap), 20)
        let requestedIdsArg = call.getArray("regionIds")
        let requestedIds = (requestedIdsArg ?? [])
            .compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        var seen = Set<String>()
        var boundedIds: [String] = []
        for id in requestedIds {
            if boundedIds.count >= maxRegions { break }
            if seen.insert(id).inserted {
                boundedIds.append(id)
            }
        }
        Task {
            await PlaceGeofenceEngine.shared.requestPermissions()
            let armedIds = await PlaceGeofenceEngine.shared.syncGeofencesAndDeadlines(
                maxRegions: maxRegions,
                regionIds: requestedIdsArg != nil ? boundedIds : nil
            )
            call.resolve([
                "ok": true,
                "maxRegions": maxRegions,
                "regionIds": armedIds,
            ])
        }
    }

    @objc func askMemory(_ call: CAPPluginCall) {
        guard let question = call.getString("question"), !question.isEmpty else {
            call.reject("Missing question")
            return
        }
        Task {
            let matches: [MemoryRecord]
            do {
                matches = try await MemoryGraphDatabase.shared.search(query: question, limit: 8)
            } catch {
                call.reject(error.localizedDescription)
                return
            }
            let answer = await OnDeviceIntelligence.askMemory(question: question, records: matches)
            call.resolve([
                "answer": answer.answer,
                "engine": answer.engineUsed,
            ])
        }
    }

    private func serializeRecord(_ rec: MemoryRecord) -> [String: Any] {
        let iso = ISO8601DateFormatter()
        return [
            "id": rec.id,
            "source": rec.source.rawValue,
            "kind": rec.kind.rawValue,
            "title": rec.title,
            "summary": rec.summary,
            "url": rec.url ?? NSNull(),
            "placeName": rec.placeName ?? NSNull(),
            "merchant": rec.merchant ?? NSNull(),
            "amountText": rec.amountText ?? NSNull(),
            "latitude": rec.latitude ?? NSNull(),
            "longitude": rec.longitude ?? NSNull(),
            "deadlineAt": rec.deadlineAt.map { iso.string(from: $0) } ?? NSNull(),
            "capturedAt": iso.string(from: rec.capturedAt),
        ]
    }
}

# Native photo graph

The native boundary indexes iOS screenshots and photos on-device with Apple Vision OCR and monitors saved places with CoreLocation geofences.

## Story: Index device screenshots once with incremental deduplication

> As the owner, I want screenshot scanning to run only with granted photo access and to skip assets that are already indexed in my local memory graph.

### Scanning requires granted photo access and skips assets already indexed

Denied photo access or a non-positive scan limit cannot start a scan. Each non-empty asset identifier is indexed at most once, and previously indexed identifiers remain in the index across scans.

```quint
type PhotoAccess = PhotosDenied | PhotosLimited | PhotosAuthorized
type PhotoGraphIndex = {
  indexedAssets: Set[str],
  monitoredRegions: Set[str],
  totalScans: int
}
pure val maxGeofenceRegions: int = 20
pure val initial: PhotoGraphIndex = {
  indexedAssets: Set(),
  monitoredRegions: Set(),
  totalScans: 0
}
pure def mayScanPhotos(access: PhotoAccess, limit: int): bool =
  (access == PhotosAuthorized or access == PhotosLimited) and limit > 0
pure def needsAssetOCR(assetId: str, indexedAssets: Set[str]): bool =
  assetId != "" and not(indexedAssets.contains(assetId))
pure def canIndexAsset(s: PhotoGraphIndex, access: PhotoAccess, assetId: str): bool =
  (access == PhotosAuthorized or access == PhotosLimited) and needsAssetOCR(assetId, s.indexedAssets)
pure def indexAsset(s: PhotoGraphIndex, access: PhotoAccess, assetId: str): PhotoGraphIndex = {
  ...s,
  indexedAssets: s.indexedAssets.union(Set(assetId)),
  totalScans: s.totalScans + 1
}
pure def alwaysIndexedAssetsNonEmptyIds(s: PhotoGraphIndex): bool =
  not(s.indexedAssets.contains(""))
pure def alwaysScanCountMatchesIndexedAssets(s: PhotoGraphIndex): bool =
  s.totalScans == s.indexedAssets.size()
pure def stepIndexedAssetsMonotonic(before: PhotoGraphIndex, after: PhotoGraphIndex): bool =
  before.indexedAssets.subseteq(after.indexedAssets)
pure def lawDeniedAccessNeverScans(limit: int): bool =
  not(mayScanPhotos(PhotosDenied, limit))
pure def lawIndexedAssetSkippedOnRescan(assetId: str, indexedAssets: Set[str]): bool =
  indexedAssets.contains(assetId) implies not(needsAssetOCR(assetId, indexedAssets))
```

## Story: Monitor saved places within Apple CoreLocation geofence limits

> As the owner, I want nearby spot alerts to stay within the platform cap of 20 monitored geofence regions so location alerts remain reliable.

### Monitored geofence regions never exceed the platform limit of 20

Adding a monitored region requires a non-empty, unmonitored region identifier and room below the 20-region platform limit. Any requested geofence budget is clamped to the inclusive range from 0 to 20.

```quint
pure def mayRegisterGeofence(monitoredCount: int, maxRegions: int): bool =
  monitoredCount >= 0 and maxRegions > 0 and maxRegions <= maxGeofenceRegions and monitoredCount < maxRegions
pure def geofenceBudgetCount(candidateCount: int, configuredCap: int): int =
  if (candidateCount <= 0 or configuredCap <= 0) 0
  else if (configuredCap > maxGeofenceRegions) (if (candidateCount < maxGeofenceRegions) candidateCount else maxGeofenceRegions)
  else (if (candidateCount < configuredCap) candidateCount else configuredCap)
pure def canArmGeofence(s: PhotoGraphIndex, regionId: str): bool =
  regionId != "" and not(s.monitoredRegions.contains(regionId)) and s.monitoredRegions.size() < maxGeofenceRegions
pure def armGeofence(s: PhotoGraphIndex, regionId: str): PhotoGraphIndex = {
  ...s,
  monitoredRegions: s.monitoredRegions.union(Set(regionId))
}
pure def canDisarmGeofence(s: PhotoGraphIndex, regionId: str): bool =
  s.monitoredRegions.contains(regionId)
pure def disarmGeofence(s: PhotoGraphIndex, regionId: str): PhotoGraphIndex = {
  ...s,
  monitoredRegions: s.monitoredRegions.exclude(Set(regionId))
}
pure def alwaysGeofencesWithinAppleLimit(s: PhotoGraphIndex): bool =
  s.monitoredRegions.size() <= maxGeofenceRegions
pure def alwaysMonitoredRegionsNonEmptyIds(s: PhotoGraphIndex): bool =
  not(s.monitoredRegions.contains(""))
pure def lawGeofenceBudgetNeverExceedsCap(candidateCount: int, configuredCap: int): bool =
  geofenceBudgetCount(candidateCount, configuredCap) >= 0 and geofenceBudgetCount(candidateCount, configuredCap) <= maxGeofenceRegions
pure def sometimesAssetIndexedAndGeofenced(s: PhotoGraphIndex): bool =
  s.indexedAssets.size() > 0 and s.monitoredRegions.size() > 0
pure val assetIdValues = Set("", "asset-1", "asset-2")
pure val regionIdValues = Set("", "spot-1", "spot-2")
pure val limitValues = Set(-1, 0, 1, 250)
pure val candidateCountValues = Set(-1, 0, 5, 18, 25)
pure val configuredCapValues = Set(-1, 0, 18, 20, 50)
pure val monitoredCountValues = Set(-1, 0, 18, 20, 21)
pure val maxRegionsValues = Set(0, 18, 20, 25)
pure val indexedAssetsValues = Set(Set(), Set("asset-1"))
```

## Story: Ask my screenshot memory

> As the owner, I want to search, list and ask about what my indexed
> screenshots hold, so that a saved place, a receipt or a deadline is one
> question away.

### The Photo Graph actions search, list and answer for the owner

`PHOTO_GRAPH_SEARCH` searches the indexed screenshots for a query, and may be
told how many records to return. `PHOTO_GRAPH_SAVED_PLACES` lists the saved
places, and may be told how many of them a geofence may watch.
`PHOTO_GRAPH_UPCOMING_DEADLINES` lists the deadlines within a number of days.
`PHOTO_GRAPH_ASK` answers a question from the graph. Each is offered to the
owner alone, in the general and memory contexts and in the plugin's own
`photos` context, and none of them files a receipt: each reads the graph and
changes nothing in it.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type PhotoGraphSearchInput = SearchPhotos({ query: str, limit: O::MaybeInt })
type PhotoGraphSavedPlacesInput = ListSavedPlaces({ geofenceCap: O::MaybeInt })
type PhotoGraphDeadlinesInput = ListDeadlines({ withinDays: O::MaybeInt })
type PhotoGraphAskInput = AskGraph({ question: str })
pure val photoGraphSearch: Action = { name: "PHOTO_GRAPH_SEARCH", contexts: Set(C::General, C::Memory), ownContexts: Set("photos"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val photoGraphSavedPlaces: Action = { name: "PHOTO_GRAPH_SAVED_PLACES", contexts: Set(C::General, C::Memory), ownContexts: Set("photos"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val photoGraphDeadlines: Action = { name: "PHOTO_GRAPH_UPCOMING_DEADLINES", contexts: Set(C::General, C::Memory), ownContexts: Set("photos"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val photoGraphAsk: Action = { name: "PHOTO_GRAPH_ASK", contexts: Set(C::General, C::Memory), ownContexts: Set("photos"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
```

## Story: Ground the agent in my saved places and deadlines

> As an owner, I want the agent to know the places and deadlines my
> screenshots hold when I talk to it alone, and no one else to hear them.

### Saved places and upcoming deadlines are offered to the owner alone, and only where the owner alone hears them

The geo-tagged saved places and the upcoming return or travel deadlines
extracted on the device are offered to the owner, in the general and memory
contexts and the `photos` context the Photo Graph plugin registers, and reach
a turn only where the owner alone will hear the reply.

```quint
pure val photoGraphMemoryProvider: Provider = { name: "PHOTO_GRAPH_MEMORY_CONTEXT", contexts: Set(C::General, C::Memory), ownContexts: Set("photos"), role: Z::Owner, ownerOnly: true }
```

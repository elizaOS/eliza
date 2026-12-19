# Native location

The bridge reads an immediate fix or subscribes to updates from Android's location provider.

## Story: Use a fresh device location and stop updates when I close the view

> As the person, I want location fixes to respect permission, valid coordinates, and allowed cache age, and a removed watch to stop publishing.

### A fix is usable only with permission, valid coordinates, and allowed cache age

The adapter parses coordinates to millionths of a degree with nonnegative horizontal accuracy; Android precision policy is in [Android system](../os/android/system.md). Optional altitude, speed and heading stay in the provider observation. A current fix allows zero age. A cached fix needs explicit positive age allowance.

```quint
type LocationGrant = NoLocation | ApproximateLocation | PreciseLocation
type LocationFix = {
  latitudeMillionths: int, longitudeMillionths: int, accuracyMm: int, measuredAtMs: int, fromCache: bool
}
pure def validLocationFix(fix: LocationFix): bool =
  fix.latitudeMillionths >= -90000000 and fix.latitudeMillionths <= 90000000 and
  fix.longitudeMillionths >= -180000000 and fix.longitudeMillionths <= 180000000 and
  fix.accuracyMm >= 0 and fix.measuredAtMs >= 0
pure def mayUseLocation(grant: LocationGrant, fix: LocationFix, nowMs: int, maxAgeMs: int): bool =
  grant != NoLocation and validLocationFix(fix) and nowMs >= fix.measuredAtMs and
  (not(fix.fromCache) or (maxAgeMs > 0 and nowMs - fix.measuredAtMs <= maxAgeMs))
pure def lawCachedFixNeedsAgeAllowance(grant: LocationGrant, fix: LocationFix, nowMs: int, maxAgeMs: int): bool =
  (fix.fromCache and maxAgeMs <= 0) implies not(mayUseLocation(grant, fix, nowMs, maxAgeMs))
```

### A watch reports under the identifier it acquired until that watch is cleared

Opening and leaving a view never wait for a location provider. A watch
acquires its identifier when registration succeeds. A cached answer may
arrive before the first live fix. Clearing the watch retires it immediately
while Android removes the listener in the background.

```quint
type LocationWatch = { watchId: str, watching: bool }
pure val initial: LocationWatch = { watchId: "", watching: false }
pure def canRegisterWatch(s: LocationWatch, watchId: str, grant: LocationGrant): bool =
  not(s.watching) and watchId != "" and grant != NoLocation
pure def registerWatch(s: LocationWatch, watchId: str, grant: LocationGrant): LocationWatch =
  { watchId: watchId, watching: true }
pure def canClearWatch(s: LocationWatch, watchId: str): bool = s.watching and s.watchId == watchId
pure def clearWatch(s: LocationWatch, watchId: str): LocationWatch = { ...s, watching: false }
pure def mayPublishWatch(s: LocationWatch, watchId: str, grant: LocationGrant): bool =
  s.watching and s.watchId == watchId and grant != NoLocation
pure def alwaysWatchHasIdentity(s: LocationWatch): bool = s.watching implies s.watchId != ""
pure def sometimesLocationWatchRuns(s: LocationWatch): bool = s.watching
pure val watchIdValues = Set("", "first", "second")
pure val fixValues = Set(
  { latitudeMillionths: 40712800, longitudeMillionths: -74006000, accuracyMm: 12000, measuredAtMs: 1000, fromCache: true },
  { latitudeMillionths: 40712800, longitudeMillionths: -74006000, accuracyMm: 12000, measuredAtMs: 2000, fromCache: false },
  { latitudeMillionths: 90000001, longitudeMillionths: 0, accuracyMm: 12000, measuredAtMs: 2000, fromCache: false })
pure val nowMsValues = Set(0, 1000, 2000)
pure val maxAgeMsValues = Set(-1, 0, 999, 1000)
```

### An active watch keeps its identity until cleared

While a watch is active, no transition can replace its watch identifier in place; clearing stops publishing while preserving the retired identifier until a new watch is registered.

```quint
pure def stepActiveWatchKeepsIdentity(before: LocationWatch, after: LocationWatch): bool =
  before.watching implies after.watchId == before.watchId
```

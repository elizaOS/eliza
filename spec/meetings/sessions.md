# Meeting session orchestration

## Story: Enforce single-bot attendance, capture policy, and monotonic session lifecycle

> As the owner, I can dispatch a notetaker bot to Google Meet, Microsoft Teams, or Zoom under organization capture policy and duration caps, prevent duplicate bots in the same meeting, advance through a monotonic lifecycle, stop gracefully, and evict finished sessions into a bounded history.

### Capture policy fails closed for cloud or organization-managed runtimes and duration caps stay strictly bounded

Local self-hosted runtimes permit opt-in joins when policy is unset and deny them when explicitly blocked. Cloud or organization-managed runtimes permit joins only when policy is explicitly allowed. Requested duration caps must be positive and cannot exceed the configured maximum.

```quint
type CapturePolicySetting = PolicyUnset | PolicyAllow | PolicyDeny | PolicyInvalid
type SessionLifecycle = Requested | Joining | AwaitingAdmission | Active | Leaving | Ended | Failed
type MeetingChannel = GoogleMeetChannel | TeamsChannel | ZoomChannel

pure def capturePolicyAllows(policy: CapturePolicySetting, orgManaged: bool): bool =
  match policy {
    | PolicyAllow => true
    | PolicyDeny => false
    | PolicyInvalid => false
    | PolicyUnset => not(orgManaged)
  }

pure def lawOrgManagedPolicyFailsClosed(policy: CapturePolicySetting): bool =
  capturePolicyAllows(policy, true) iff (policy == PolicyAllow)

pure def lawExplicitDenyAlwaysBlocks(orgManaged: bool): bool =
  not(capturePolicyAllows(PolicyDeny, orgManaged))

pure def durationCapAllowed(requestedMs: int, maxMs: int): bool =
  maxMs > 0 and requestedMs > 0 and requestedMs <= maxMs

pure def lawDurationCapWithinBounds(requestedMs: int, maxMs: int): bool =
  durationCapAllowed(requestedMs, maxMs) implies (requestedMs >= 1 and requestedMs <= maxMs)
```

### Each active meeting slot progresses monotonically and terminal states never reopen

A single meeting slot begins idle or starts a new session with a higher session id once capture policy, duration cap, and duplicate-bot checks pass. Status transitions move strictly forward from `Requested` through `Joining`, `AwaitingAdmission`, `Active`, `Leaving`, to `Ended` or `Failed`. Once terminal, a session stays terminal until evicted into the bounded completed history.

```quint
type SessionSlot = {
  hasLive: bool,
  liveId: int,
  liveKey: str,
  liveStatus: SessionLifecycle,
  nextId: int,
  completedCount: int,
  retainedHistory: int,
  historyCap: int
}

pure val initial: SessionSlot = {
  hasLive: false,
  liveId: 0,
  liveKey: "",
  liveStatus: Ended,
  nextId: 1,
  completedCount: 0,
  retainedHistory: 0,
  historyCap: 2
}

pure def lifecycleRank(phase: SessionLifecycle): int =
  match phase {
    | Requested => 0
    | Joining => 1
    | AwaitingAdmission => 2
    | Active => 3
    | Leaving => 4
    | Ended => 5
    | Failed => 5
  }

pure def isTerminalLifecycle(phase: SessionLifecycle): bool =
  phase == Ended or phase == Failed

pure def canStartSession(
  s: SessionSlot,
  meetingKey: str,
  policy: CapturePolicySetting,
  orgManaged: bool,
  requestedMs: int,
  maxMs: int
): bool =
  not(s.hasLive) and meetingKey != "" and
  capturePolicyAllows(policy, orgManaged) and
  durationCapAllowed(requestedMs, maxMs)

pure def startSession(
  s: SessionSlot,
  meetingKey: str,
  policy: CapturePolicySetting,
  orgManaged: bool,
  requestedMs: int,
  maxMs: int
): SessionSlot = {
  ...s,
  hasLive: true,
  liveId: s.nextId,
  liveKey: meetingKey,
  liveStatus: Requested,
  nextId: s.nextId + 1
}

pure def canAdvanceStatus(s: SessionSlot, nextStatus: SessionLifecycle): bool =
  s.hasLive and not(isTerminalLifecycle(s.liveStatus)) and
  not(isTerminalLifecycle(nextStatus)) and
  lifecycleRank(nextStatus) > lifecycleRank(s.liveStatus)

pure def advanceStatus(s: SessionSlot, nextStatus: SessionLifecycle): SessionSlot = {
  ...s,
  liveStatus: nextStatus
}

pure def canRequestStop(s: SessionSlot): bool =
  s.hasLive and not(isTerminalLifecycle(s.liveStatus)) and s.liveStatus != Leaving

pure def requestStop(s: SessionSlot): SessionSlot = {
  ...s,
  liveStatus: Leaving
}

pure def canFinishSession(s: SessionSlot, succeeded: bool): bool =
  s.hasLive and not(isTerminalLifecycle(s.liveStatus))

pure def finishSession(s: SessionSlot, succeeded: bool): SessionSlot = {
  ...s,
  hasLive: false,
  liveStatus: if (succeeded) Ended else Failed,
  completedCount: s.completedCount + 1,
  retainedHistory: if (s.retainedHistory < s.historyCap) s.retainedHistory + 1 else s.historyCap
}

pure def canRollbackSetup(s: SessionSlot): bool =
  s.hasLive and s.liveStatus == Requested

pure def rollbackSetup(s: SessionSlot): SessionSlot = {
  ...s,
  hasLive: false,
  liveKey: "",
  liveStatus: Failed
}
```

### Session slot invariants preserve monotonicity, clean eviction, and bounded history

Session ids never decrease, completed history never exceeds its cap, a live session is never terminal and carries a non-empty key, and a non-live slot always rests in a terminal status.

```quint
pure def alwaysSlotCountersValid(s: SessionSlot): bool =
  s.nextId >= 1 and s.liveId >= 0 and s.liveId < s.nextId and
  s.completedCount >= 0 and s.historyCap > 0 and
  s.retainedHistory >= 0 and s.retainedHistory <= s.historyCap and
  s.retainedHistory <= s.completedCount

pure def alwaysLiveStatusMatchesFlag(s: SessionSlot): bool =
  if (s.hasLive) (not(isTerminalLifecycle(s.liveStatus)) and s.liveKey != "" and s.liveId >= 1)
  else isTerminalLifecycle(s.liveStatus)

pure def stepIdsAndCompletedMonotonic(before: SessionSlot, after: SessionSlot): bool =
  after.nextId >= before.nextId and after.completedCount >= before.completedCount

pure def stepLiveSessionRankNeverRegresses(before: SessionSlot, after: SessionSlot): bool =
  (before.hasLive and after.hasLive and before.liveId == after.liveId) implies
    lifecycleRank(after.liveStatus) >= lifecycleRank(before.liveStatus)

pure def sometimesActiveStoppedAndEvicted(s: SessionSlot): bool =
  not(s.hasLive) and s.completedCount >= 1 and s.liveStatus == Ended

pure def sometimesHistoryBoundedAtCap(s: SessionSlot): bool =
  s.completedCount >= 3 and s.retainedHistory == s.historyCap

pure def sometimesSetupRolledBack(s: SessionSlot): bool =
  not(s.hasLive) and s.liveId >= 1 and s.liveStatus == Failed and s.completedCount == 0

pure val meetingKeyValues = Set("", "meet:abc-defg-hij", "zoom:84512339087")
pure val requestedMsValues = Set(0, 60000, 3600000, 7200000)
pure val maxMsValues = Set(0, 3600000)
pure val eval_witness_sometimesActiveStoppedAndEvicted = (("startSession", "meet:abc-defg-hij", PolicyAllow, true, 60000, 3600000), ("advanceStatus", Joining), ("advanceStatus", AwaitingAdmission), ("advanceStatus", Active), "requestStop", ("finishSession", true))
pure val eval_witness_sometimesHistoryBoundedAtCap = (("startSession", "meet:abc-defg-hij", PolicyAllow, true, 60000, 3600000), ("finishSession", true), ("startSession", "zoom:84512339087", PolicyAllow, true, 60000, 3600000), ("finishSession", true), ("startSession", "meet:abc-defg-hij", PolicyUnset, false, 60000, 3600000), ("finishSession", false))
pure val eval_witness_sometimesSetupRolledBack = (("startSession", "meet:abc-defg-hij", PolicyAllow, true, 60000, 3600000), "rollbackSetup")
```

### The meetings service owns the `"meetings"` service key and drives session slots

A single `MeetingService` registers under `"meetings"`, drives `startSession` through `requestJoin` and `requestStop` through `stopSession`, and exposes read-only inspection and import operations to callers holding its service key.

```quint
import service.* from "../kinds/service"
pure val meetingsService: Service = {
  key: "meetings",
  allowsMultiple: false,
  drives: Map("requestJoin" -> "startSession", "stopSession" -> "requestStop"),
  reads: Set("listSessions", "getSession", "importZoomMeeting", "pendingSessionWorkCount", "waitForSessionCompletion", "getRuntime", "stop"),
  machine: reflected
}
```

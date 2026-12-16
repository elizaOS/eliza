# Coding backend routing, Pi-agent isolation, multi-lane waves, and context compaction

This specification defines deterministic coding-backend selection, Pi-agent credential isolation, multi-lane parallel DAG readiness and wave supervision, and context-window compaction bounds.

## Story: Route coding tasks to authorized adapters, coordinate parallel lanes safely, and compact context within budget

> As an owner, I want coding tasks routed deterministically to allowed adapters including Pi Agent and Cerebras, parallel lanes guarded against file-scope collisions and budget overruns, and context compaction guaranteed to keep prompts within token limits.

### Backend routing follows strict precedence while honoring operator allow-lists

Explicit user selection, character policy, environment policy, pinned adapter, and planner guess are evaluated in precedence order. An operator allow-list applies even when character preferences are configured. If both supply allow-lists, the selected candidate must be in both.

```quint
type BackendId = BackendNone | BackendElizaOs | BackendPiAgent | BackendClaude | BackendCodex | BackendKimi | BackendGrok
pure def allowedBackend(candidate: BackendId, allowConfigured: bool, allowSet: Set[BackendId]): BackendId =
  if (candidate == BackendNone) BackendNone
  else if (allowConfigured and not(allowSet.contains(candidate))) BackendNone
  else candidate
pure def resolveBackendPrecedence(
  explicitChoice: BackendId,
  policyTag: BackendId,
  policyDefault: BackendId,
  pinned: BackendId,
  plannerGuess: BackendId,
  allowConfigured: bool,
  allowSet: Set[BackendId]
): BackendId = {
  val e = allowedBackend(explicitChoice, allowConfigured, allowSet)
  val t = allowedBackend(policyTag, allowConfigured, allowSet)
  val d = allowedBackend(policyDefault, allowConfigured, allowSet)
  val p = allowedBackend(pinned, allowConfigured, allowSet)
  val g = allowedBackend(plannerGuess, allowConfigured, allowSet)
  if (e != BackendNone) e
  else if (t != BackendNone) t
  else if (d != BackendNone) d
  else if (p != BackendNone) p
  else g
}
pure def lawAllowListNeverEscaped(
  explicitChoice: BackendId,
  policyTag: BackendId,
  policyDefault: BackendId,
  pinned: BackendId,
  plannerGuess: BackendId,
  allowSet: Set[BackendId]
): bool = {
  val chosen = resolveBackendPrecedence(explicitChoice, policyTag, policyDefault, pinned, plannerGuess, true, allowSet)
  chosen == BackendNone or allowSet.contains(chosen)
}
pure def lawExplicitWinsWhenAllowed(
  explicitChoice: BackendId,
  policyTag: BackendId,
  policyDefault: BackendId,
  pinned: BackendId,
  plannerGuess: BackendId
): bool =
  (explicitChoice != BackendNone) implies
    resolveBackendPrecedence(explicitChoice, policyTag, policyDefault, pinned, plannerGuess, false, Set()) == explicitChoice
pure val allowSetValues = Set(Set(), Set(BackendPiAgent), Set(BackendElizaOs, BackendPiAgent, BackendClaude))
```

### Multi-lane wave execution prevents scope collisions and enforces concurrency and budget caps

A wave tracks active lanes, completed lanes, spent budget, and budget ceiling. The plan sets the lane count and concurrency limit independently from one through eight. The initial four-lane plan with three slots is one valid example. No wave can exceed twenty cents of estimated lane cost. A lane is ready only when all its dependencies are satisfied and its file scope does not collide with another active lane. A launched lane counts as satisfied only once its agent ended its turn itself; a lane that was queued, refused or cut off stays active for scope checks, and the lanes waiting on it are reported as not launched. Launching a lane requires available concurrency headroom and remaining budget; every lane a create launches goes through the wave supervisor, whose budget is the owner's `budgetCents` when given and otherwise the plan's estimated cost, and a lane that would exceed it is reported as refused, not launched. A lane whose session could not be started fails and gives its concurrency slot back; it is not completed, so the lanes waiting on it are not launched. If a session starts and its first prompt fails after dispatch, the owner retains the task and session identifiers and sees that delivery is unconfirmed. The lane still blocks dependent and overlapping work. A mixed result identifies which lanes started and which were refused or have unknown delivery. The owner can inspect changes before retrying. A lane that waits for a free concurrency slot is reported as held by the wave's concurrency cap. Cancelling a task or all work in its room, or archiving the task, closes its current wave to new launches before stopping any sessions. Already dispatched lanes can settle. Remaining lanes are reported as unlaunched because of cancellation. Cancelling one session or queue ticket leaves unrelated lanes eligible. A wave lives only as long as the create that opened it: once that create has reported every lane, the wave supervisor forgets the wave.

```quint
type LaneReadyState = LaneReady | LaneWaitingDeps | LaneScopeCollision | LaneDoneState
type WaveState = {
  cancelled: bool,
  activeLanes: int,
  maxParallel: int,
  completedLanes: int,
  failedLanes: int,
  totalLanes: int,
  spentCents: int,
  budgetCapCents: int
}
pure def newWave(parallelism: int, lanes: int, budget: int): WaveState = {
  cancelled: false,
  activeLanes: 0,
  maxParallel: parallelism,
  completedLanes: 0,
  failedLanes: 0,
  totalLanes: lanes,
  spentCents: 0,
  budgetCapCents: if (budget > 20) 20 else budget
}
pure val initial: WaveState = newWave(3, 4, 10)
pure def evaluateLaneReadiness(done: bool, depsSatisfied: bool, scopeOverlaps: bool): LaneReadyState =
  if (done) LaneDoneState
  else if (not(depsSatisfied)) LaneWaitingDeps
  else if (scopeOverlaps) LaneScopeCollision
  else LaneReady
pure def canLaunchLane(w: WaveState, laneCost: int): bool =
  not(w.cancelled) and laneCost >= 0 and w.activeLanes < w.maxParallel and w.activeLanes + w.completedLanes + w.failedLanes < w.totalLanes and w.spentCents + laneCost <= w.budgetCapCents
pure def launchLane(w: WaveState, laneCost: int): WaveState =
  { ...w, activeLanes: w.activeLanes + 1, spentCents: w.spentCents + laneCost }
pure def canCancelWave(w: WaveState): bool =
  not(w.cancelled)
pure def cancelWave(w: WaveState): WaveState =
  { ...w, cancelled: true }
pure def canCompleteLane(w: WaveState): bool =
  w.activeLanes > 0
pure def completeLane(w: WaveState): WaveState =
  { ...w, activeLanes: w.activeLanes - 1, completedLanes: w.completedLanes + 1 }
pure def canFailLane(w: WaveState): bool =
  w.activeLanes > 0
pure def failLane(w: WaveState): WaveState =
  { ...w, activeLanes: w.activeLanes - 1, failedLanes: w.failedLanes + 1 }
pure def canApproveBudget(w: WaveState, extraCents: int): bool =
  extraCents > 0 and w.budgetCapCents + extraCents <= 20
pure def approveBudget(w: WaveState, extraCents: int): WaveState =
  { ...w, budgetCapCents: w.budgetCapCents + extraCents }
pure def alwaysWaveBoundsHold(w: WaveState): bool =
  w.activeLanes >= 0 and w.activeLanes <= w.maxParallel and w.maxParallel >= 1 and w.maxParallel <= 8 and w.completedLanes >= 0 and w.failedLanes >= 0 and w.activeLanes + w.completedLanes + w.failedLanes <= w.totalLanes and w.totalLanes >= 1 and w.totalLanes <= 8 and w.spentCents >= 0 and w.spentCents <= w.budgetCapCents and w.budgetCapCents <= 20
pure def lawPlannedWaveStartsInBounds(parallelism: int, lanes: int, budget: int): bool =
  (parallelism >= 1 and parallelism <= 8 and lanes >= 1 and lanes <= 8 and budget >= 0)
    implies alwaysWaveBoundsHold(newWave(parallelism, lanes, budget))
pure def lawCancelledWaveCannotLaunch(w: WaveState, laneCost: int): bool =
  not(canLaunchLane(cancelWave(w), laneCost))
pure def stepCancellationIsFinal(before: WaveState, via: str, after: WaveState): bool =
  (before.cancelled or via == "cancelWave") implies after.cancelled
pure def lawOverlappingScopeNeverReady(depsSatisfied: bool): bool =
  evaluateLaneReadiness(false, depsSatisfied, true) != LaneReady
pure def sometimesParallelLanesRunning(w: WaveState): bool =
  w.activeLanes >= 2
pure val eval_witness_sometimesParallelLanesRunning = (("launchLane", 1), ("launchLane", 1))
pure def sometimesWaveCompleted(w: WaveState): bool =
  w.completedLanes == w.totalLanes
pure val eval_witness_sometimesWaveCompleted = (("launchLane", 1), "completeLane", ("launchLane", 1), "completeLane", ("launchLane", 1), "completeLane", ("launchLane", 1), "completeLane")
pure def sometimesFailedLaneReleasedItsSlot(w: WaveState): bool =
  w.failedLanes > 0 and w.activeLanes < w.maxParallel
pure val eval_witness_sometimesFailedLaneReleasedItsSlot = (("launchLane", 1), "failLane")
pure def stepFailedLaneNeverCompletes(before: WaveState, via: str, after: WaveState): bool =
  via == "failLane" implies (after.completedLanes == before.completedLanes and after.activeLanes == before.activeLanes - 1)
pure val laneCostValues = Set(0, 1, 2, 3)
pure val extraCentsValues = Set(1, 2, 5)
```

### Output truncation and shift-handoff compaction keep context within token budgets

Bounded truncation caps emitted lines and bytes while preserving a reference handle to the spilled artifact. The recent coding changes context is never cut to a budget: it carries the latest captured change set's complete diff. Context compaction triggers when prompt tokens exceed the usable budget (80% of the context window, reserving 20% for completion) and reduces historical turns into a fixed-size shift-handoff digest plus retained active tail.

```quint
pure def usableTokenBudget(windowTokens: int): int =
  if (windowTokens <= 0) 0 else (windowTokens * 4) / 5
pure def needsCompaction(currentTokens: int, windowTokens: int): bool =
  currentTokens > usableTokenBudget(windowTokens)
pure def boundedOutputBytes(rawBytes: int, maxBytes: int): int =
  if (rawBytes <= 0 or maxBytes <= 0) 0
  else if (rawBytes <= maxBytes) rawBytes
  else maxBytes
pure def lawBoundedOutputNeverExceedsCap(rawBytes: int, maxBytes: int): bool =
  maxBytes >= 0 implies boundedOutputBytes(rawBytes, maxBytes) <= maxBytes
pure def lawUsableBudgetLeavesReserve(windowTokens: int): bool =
  windowTokens >= 0 implies usableTokenBudget(windowTokens) <= windowTokens
```

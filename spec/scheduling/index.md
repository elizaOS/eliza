# Scheduled task delivery

The [agent's scheduled-task model](../agent/schedule/scheduledTasks.md) owns the task state, recurrence, revision and delivery result. This package owns the admission record that protects the host anchor before the agent task runner applies that policy.

## Story: Automatically run an eligible task without consuming its anchor during a manual run

> As the owner, I can let a host activity anchor admit my next scheduled task. If another runner already claimed that occurrence, the losing runner does not dispatch it.

### An automatic claim must match both revisions and the waiting occurrence

```quint
import scheduledTasks as TaskPolicy from "../agent/schedule/scheduledTasks"
type AnchorState = { anchorTask: str, anchorRevision: int, anchorOccurrence: int, eligible: bool, consumed: bool }
type ClaimDecision = RunManually | ClaimAnchor | AnchorIneligible | ClaimRaced
pure def classifyManualRun(task: TaskPolicy::ScheduledTask, seenTaskRevision: int, now: int): ClaimDecision =
  if (task.revision != seenTaskRevision) ClaimRaced
  else if (TaskPolicy::fireable(task, true, now)) RunManually else AnchorIneligible
pure def classifyAnchor(task: TaskPolicy::ScheduledTask, taskId: str, anchor: AnchorState, seenTaskRevision: int, seenAnchorRevision: int, manual: bool, now: int): ClaimDecision =
  if (manual) classifyManualRun(task, seenTaskRevision, now)
  else if (task.revision != seenTaskRevision or anchor.anchorTask != taskId or anchor.anchorOccurrence != task.pending) ClaimRaced
  else if (not(TaskPolicy::fireable(task, false, now))) AnchorIneligible
  else if (anchor.anchorRevision != seenAnchorRevision or anchor.consumed) ClaimRaced
  else if (anchor.eligible) ClaimAnchor else AnchorIneligible
pure def lawStaleTaskCannotConsumeAnchor(task: TaskPolicy::ScheduledTask, taskId: str, anchor: AnchorState, seenTaskRevision: int, seenAnchorRevision: int, manual: bool, now: int): bool =
  (task.revision != seenTaskRevision) implies classifyAnchor(task, taskId, anchor, seenTaskRevision, seenAnchorRevision, manual, now) == ClaimRaced
pure def lawManualRunNeverConsumesAnchor(task: TaskPolicy::ScheduledTask, taskId: str, anchor: AnchorState, seenTaskRevision: int, seenAnchorRevision: int, now: int): bool =
  classifyAnchor(task, taskId, anchor, seenTaskRevision, seenAnchorRevision, true, now) != ClaimAnchor
```

### A claimed anchor advances its revision without changing task or occurrence

The store reserves the anchor by compare-and-swap. The existing task runner consumes the typed result of the delivery effect. It never treats the reservation alone as evidence that a connector sent anything.

```quint
pure def nextAnchor(anchor: AnchorState, claim: ClaimDecision): AnchorState =
  if (claim == ClaimAnchor and not(anchor.consumed)) { ...anchor, consumed: true, anchorRevision: anchor.anchorRevision + 1 } else anchor
pure def lawAnchorClaimIsIdempotent(anchor: AnchorState, claim: ClaimDecision): bool =
  nextAnchor(nextAnchor(anchor, claim), claim) == nextAnchor(anchor, claim)
pure def lawClaimPreservesOccurrence(anchor: AnchorState, claim: ClaimDecision): bool =
  nextAnchor(anchor, claim).anchorOccurrence == anchor.anchorOccurrence and nextAnchor(anchor, claim).anchorTask == anchor.anchorTask
pure val taskValues = Set(TaskPolicy::initial, { ...TaskPolicy::initial, revision: 2, pending: 2 })
pure val anchorValues = Set({ anchorTask: "dossier", anchorRevision: 1, anchorOccurrence: 1, eligible: true, consumed: false }, { anchorTask: "dossier", anchorRevision: 2, anchorOccurrence: 1, eligible: true, consumed: true })
```

### Every trigger kind evaluates due state and next fire time deterministically

The scheduling spine evaluates seven trigger kinds (`cron`, `interval`, `once`, `event`, `after_task`, `relative_to_anchor`, `during_window`). One-time triggers never fire twice, window triggers fire only within their bounds, and interval triggers require a positive interval and advance strictly past their prior fire instant.

```quint
type TriggerKind = CronTrigger | IntervalTrigger | OnceTrigger | EventTrigger | AfterTaskTrigger | RelativeToAnchorTrigger | DuringWindowTrigger
type TriggerInput = {
  kind: TriggerKind,
  now: int,
  scheduledAt: int,
  lastFiredAt: int,
  intervalMs: int,
  windowStart: int,
  windowEnd: int,
  eventMatched: bool,
  dependencyCompleted: bool,
  anchorTime: int,
  offsetMs: int,
}
pure def triggerDue(input: TriggerInput): bool = {
  val kind = input.kind
  match kind {
    | CronTrigger => input.scheduledAt > 0 and input.now >= input.scheduledAt
    | IntervalTrigger => input.intervalMs > 0 and (input.lastFiredAt <= 0 or input.now >= input.lastFiredAt + input.intervalMs)
    | OnceTrigger => input.scheduledAt > 0 and input.lastFiredAt == 0 and input.now >= input.scheduledAt
    | EventTrigger => input.eventMatched
    | AfterTaskTrigger => input.dependencyCompleted
    | RelativeToAnchorTrigger => input.anchorTime > 0 and input.now >= input.anchorTime + input.offsetMs
    | DuringWindowTrigger => input.windowStart <= input.windowEnd and input.now >= input.windowStart and input.now <= input.windowEnd
  }
}
pure def nextIntervalFireAt(lastFiredAt: int, intervalMs: int, now: int): int =
  if (intervalMs <= 0) 0 else if (lastFiredAt <= 0) now + intervalMs else lastFiredAt + intervalMs
pure def lawOnceTriggerNeverFiresTwice(input: TriggerInput): bool =
  (input.kind == OnceTrigger and input.lastFiredAt != 0) implies not(triggerDue(input))
pure def lawDuringWindowRequiresBounds(input: TriggerInput): bool =
  (input.kind == DuringWindowTrigger and (input.now < input.windowStart or input.now > input.windowEnd)) implies not(triggerDue(input))
pure def lawIntervalTriggerRequiresPositiveInterval(input: TriggerInput): bool =
  (input.kind == IntervalTrigger and input.intervalMs <= 0) implies not(triggerDue(input))
pure def lawNextIntervalAdvancesPastAnchor(lastFiredAt: int, intervalMs: int, now: int): bool =
  (intervalMs > 0 and lastFiredAt > 0) implies nextIntervalFireAt(lastFiredAt, intervalMs, now) > lastFiredAt
pure val inputValues = Set(
  { kind: OnceTrigger, now: 100, scheduledAt: 50, lastFiredAt: 0, intervalMs: 0, windowStart: 0, windowEnd: 0, eventMatched: false, dependencyCompleted: false, anchorTime: 0, offsetMs: 0 },
  { kind: OnceTrigger, now: 100, scheduledAt: 50, lastFiredAt: 60, intervalMs: 0, windowStart: 0, windowEnd: 0, eventMatched: false, dependencyCompleted: false, anchorTime: 0, offsetMs: 0 },
  { kind: IntervalTrigger, now: 200, scheduledAt: 0, lastFiredAt: 100, intervalMs: 50, windowStart: 0, windowEnd: 0, eventMatched: false, dependencyCompleted: false, anchorTime: 0, offsetMs: 0 },
  { kind: DuringWindowTrigger, now: 150, scheduledAt: 0, lastFiredAt: 0, intervalMs: 0, windowStart: 100, windowEnd: 200, eventMatched: false, dependencyCompleted: false, anchorTime: 0, offsetMs: 0 },
)
```

### The scheduling spine enforces exclusive ticks, CAS anchor claims, and typed port registries

Only one tick runs at a time, advancing the tick epoch monotonically. Automatic anchor claims occur inside an active tick and advance the anchor revision by compare-and-swap; anchor refreshes and tick-hook registrations happen outside active ticks, while the five registries (gates, completion checks, escalation ladders, anchor providers, consolidation policies) remain tracked monotonically.

```quint
type RegistryKind = GateRegistry | CompletionCheckRegistry | EscalationLadderRegistry | AnchorRegistry | ConsolidationRegistry
type SchedulerSpine = {
  anchor: AnchorState,
  tickRunning: bool,
  tickEpoch: int,
  tickHooksRegistered: int,
  gateCount: int,
  completionCheckCount: int,
  escalationLadderCount: int,
  anchorProviderCount: int,
  consolidationPolicyCount: int,
}
pure val initial: SchedulerSpine = {
  anchor: { anchorTask: "dossier", anchorRevision: 1, anchorOccurrence: 1, eligible: true, consumed: false },
  tickRunning: false,
  tickEpoch: 0,
  tickHooksRegistered: 0,
  gateCount: 0,
  completionCheckCount: 0,
  escalationLadderCount: 0,
  anchorProviderCount: 0,
  consolidationPolicyCount: 0,
}
pure val taskIdValues = Set("dossier", "other")
pure val seenTaskRevisionValues = Set(0, 1, 2)
pure val seenAnchorRevisionValues = Set(1, 2, 3)
pure val nowValues = Set(1, 10)
pure val nextOccurrenceValues = Set(1, 2, 3)
pure def canBeginTick(s: SchedulerSpine): bool = not(s.tickRunning)
pure def beginTick(s: SchedulerSpine): SchedulerSpine = { ...s, tickRunning: true, tickEpoch: s.tickEpoch + 1 }
pure def canEndTick(s: SchedulerSpine): bool = s.tickRunning
pure def endTick(s: SchedulerSpine): SchedulerSpine = { ...s, tickRunning: false }
pure def canClaimTaskAnchor(s: SchedulerSpine, task: TaskPolicy::ScheduledTask, taskId: str, seenTaskRevision: int, seenAnchorRevision: int, manual: bool, now: int): bool =
  s.tickRunning and classifyAnchor(task, taskId, s.anchor, seenTaskRevision, seenAnchorRevision, manual, now) == ClaimAnchor
pure def claimTaskAnchor(s: SchedulerSpine, task: TaskPolicy::ScheduledTask, taskId: str, seenTaskRevision: int, seenAnchorRevision: int, manual: bool, now: int): SchedulerSpine =
  { ...s, anchor: nextAnchor(s.anchor, ClaimAnchor) }
pure def canRefreshAnchor(s: SchedulerSpine, nextOccurrence: int, eligible: bool): bool =
  not(s.tickRunning) and nextOccurrence > s.anchor.anchorOccurrence
pure def refreshAnchor(s: SchedulerSpine, nextOccurrence: int, eligible: bool): SchedulerSpine =
  { ...s, anchor: { ...s.anchor, anchorOccurrence: nextOccurrence, anchorRevision: s.anchor.anchorRevision + 1, eligible: eligible, consumed: false } }
pure def canRegisterTickHook(s: SchedulerSpine): bool = not(s.tickRunning)
pure def registerTickHook(s: SchedulerSpine): SchedulerSpine = { ...s, tickHooksRegistered: s.tickHooksRegistered + 1 }
pure def canRegisterPort(s: SchedulerSpine, registry: RegistryKind): bool = not(s.tickRunning)
pure def registerPort(s: SchedulerSpine, registry: RegistryKind): SchedulerSpine = match registry {
  | GateRegistry => { ...s, gateCount: s.gateCount + 1 }
  | CompletionCheckRegistry => { ...s, completionCheckCount: s.completionCheckCount + 1 }
  | EscalationLadderRegistry => { ...s, escalationLadderCount: s.escalationLadderCount + 1 }
  | AnchorRegistry => { ...s, anchorProviderCount: s.anchorProviderCount + 1 }
  | ConsolidationRegistry => { ...s, consolidationPolicyCount: s.consolidationPolicyCount + 1 }
}
pure def alwaysTickEpochIsNonNegative(s: SchedulerSpine): bool = s.tickEpoch >= 0
pure def alwaysAnchorRevisionIsPositive(s: SchedulerSpine): bool = s.anchor.anchorRevision >= 1
pure def alwaysRegistryCountsAreNonNegative(s: SchedulerSpine): bool =
  s.tickHooksRegistered >= 0 and s.gateCount >= 0 and s.completionCheckCount >= 0 and
  s.escalationLadderCount >= 0 and s.anchorProviderCount >= 0 and s.consolidationPolicyCount >= 0
pure def stepAnchorClaimRequiresActiveTick(before: SchedulerSpine, via: str, after: SchedulerSpine): bool =
  via == "claimTaskAnchor" implies (before.tickRunning and after.anchor.consumed and after.anchor.anchorRevision == before.anchor.anchorRevision + 1)
pure def stepTickEpochNeverDecreases(before: SchedulerSpine, after: SchedulerSpine): bool =
  after.tickEpoch >= before.tickEpoch
pure def sometimesAnchorClaimedDuringTick(s: SchedulerSpine): bool =
  s.tickRunning and s.anchor.consumed and s.anchor.anchorRevision >= 2
pure val eval_witness_sometimesAnchorClaimedDuringTick = (
  "beginTick",
  ("claimTaskAnchor", TaskPolicy::initial, "dossier", TaskPolicy::initial.revision, 1, false, 10),
)
pure def sometimesRefreshedAfterClaim(s: SchedulerSpine): bool =
  not(s.anchor.consumed) and s.anchor.anchorOccurrence >= 2 and s.tickHooksRegistered >= 1
pure val eval_witness_sometimesRefreshedAfterClaim = (
  "beginTick",
  ("claimTaskAnchor", TaskPolicy::initial, "dossier", TaskPolicy::initial.revision, 1, false, 10),
  "endTick",
  ("refreshAnchor", 2, true),
  "registerTickHook",
)
```

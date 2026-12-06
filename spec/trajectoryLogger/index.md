# Trajectory inspector

## Story: Inspect the phases of an agent turn

> As a developer with access to an agent run, I can inspect the current or completed turn and drill into its handle, plan, action and evaluate phases.

### Known calls and events are assigned to their canonical phase

The boundary normalizes a model call's step type, falling back to its purpose. Provider reads and tool/evaluator events carry their source kind. The inspector applies the same projection to the desktop view and the detail view.

```quint
type TurnPhase = HandlePhase | PlanPhase | ActionPhase | EvaluatePhase | UnknownPhase
type TraceKind = ModelCall({ label: str }) | ProviderRead | ToolInvocation | EvaluationRecord
pure def phaseOfModelCall(label: str): TurnPhase =
  if (Set("should_respond", "compose_state").contains(label)) HandlePhase
  else if (Set("reasoning", "response", "action").contains(label)) PlanPhase
  else if (Set("evaluation", "evaluator", "observation_extraction", "turn_complete").contains(label)) EvaluatePhase
  else UnknownPhase
pure def phaseOfRecord(record: TraceKind): TurnPhase = match record {
  | ModelCall(call) => phaseOfModelCall(call.label)
  | ProviderRead => HandlePhase
  | ToolInvocation => ActionPhase
  | EvaluationRecord => EvaluatePhase
}
pure def phaseRecords(items: List[TraceKind], phase: TurnPhase): List[TraceKind] = items.select(record => phaseOfRecord(record) == phase)
pure def lawPhaseProjectionKeepsOnlyItsOwnRecords(items: List[TraceKind], phase: TurnPhase): bool =
  phaseRecords(items, phase).every(record => phaseOfRecord(record) == phase)
```

### An active turn highlights only its latest completed phase before evaluation

The inspector starts from pre-highlight statuses; idle, skipped, or failed phases retain their status, and a completed turn returns the supplied phase statuses unchanged.

```quint
type PhaseProgress = PhaseIdle | PhaseDone | PhaseSkipped | PhaseErrored | PhaseActive
type TurnProgress = { handling: PhaseProgress, planning: PhaseProgress, acting: PhaseProgress, evaluating: PhaseProgress }
pure def showProgress(progress: TurnProgress, running: bool): TurnProgress =
  if (not(running) or progress.evaluating != PhaseIdle) progress
  else if (progress.acting != PhaseIdle)
    if (progress.acting == PhaseDone) { ...progress, acting: PhaseActive } else progress
  else if (progress.planning != PhaseIdle)
    if (progress.planning == PhaseDone) { ...progress, planning: PhaseActive } else progress
  else if (progress.handling == PhaseDone) { ...progress, handling: PhaseActive } else progress
pure def lawCompletedTurnKeepsPhaseProgress(progress: TurnProgress): bool = showProgress(progress, false) == progress
pure def lawEvaluationStatusDoesNotChange(progress: TurnProgress, running: bool): bool =
  showProgress(progress, running).evaluating == progress.evaluating
pure val itemsValues = Set(List(), List(ModelCall({ label: "reasoning" }), ProviderRead, ToolInvocation, EvaluationRecord))
pure val progressValues = Set({ handling: PhaseDone, planning: PhaseDone, acting: PhaseIdle, evaluating: PhaseIdle }, { handling: PhaseDone, planning: PhaseDone, acting: PhaseDone, evaluating: PhaseDone })
```

### Captured trajectories flow through bounded active and completed buffers

The logger tracks in-flight turns up to its active capacity and moves finished turns into a bounded completed ring buffer, evicting the oldest completed turn when full. Active runs stay unfinished, completed runs stay finished, and eviction counts only advance.

```quint
type TrajectoryEntry = { runId: str, agentId: str, records: List[TraceKind], finished: bool, errored: bool }
type TrajectoryBuffer = { maxActive: int, maxCompleted: int, active: List[TrajectoryEntry], completed: List[TrajectoryEntry], totalEvicted: int }
pure val initial: TrajectoryBuffer = { maxActive: 2, maxCompleted: 2, active: List(), completed: List(), totalEvicted: 0 }
pure val runIdValues = Set("", "run-1", "run-2", "run-3")
pure val agentIdValues = Set("", "agent-1")
pure val kindValues = Set(ModelCall({ label: "reasoning" }), ProviderRead, ToolInvocation, EvaluationRecord)
pure def hasActiveRun(s: TrajectoryBuffer, runId: str): bool = s.active.some(e => e.runId == runId)
pure def canStartRun(s: TrajectoryBuffer, runId: str, agentId: str): bool =
  runId != "" and agentId != "" and not(hasActiveRun(s, runId)) and s.active.length() < s.maxActive
pure def startRun(s: TrajectoryBuffer, runId: str, agentId: str): TrajectoryBuffer =
  { ...s, active: s.active.append({ runId: runId, agentId: agentId, records: List(), finished: false, errored: false }) }
pure def canRecordTrace(s: TrajectoryBuffer, runId: str, kind: TraceKind): bool = hasActiveRun(s, runId)
pure def recordTrace(s: TrajectoryBuffer, runId: str, kind: TraceKind): TrajectoryBuffer =
  { ...s, active: s.active.listMap(e => if (e.runId == runId) { ...e, records: e.records.append(kind) } else e) }
pure def canFinishRun(s: TrajectoryBuffer, runId: str, errored: bool): bool = hasActiveRun(s, runId)
pure def finishRun(s: TrajectoryBuffer, runId: str, errored: bool): TrajectoryBuffer = {
  val remaining = s.active.select(e => e.runId != runId)
  val found = s.active.select(e => e.runId == runId)
  val entry = if (found.length() > 0) { ...found[0], finished: true, errored: errored } else { runId: runId, agentId: "", records: List(), finished: true, errored: errored }
  val full = s.completed.length() >= s.maxCompleted and s.completed.length() > 0
  val nextCompleted = if (full) s.completed.tail().append(entry) else s.completed.append(entry)
  { ...s, active: remaining, completed: nextCompleted, totalEvicted: s.totalEvicted + (if (full) 1 else 0) }
}
pure def canClearCompleted(s: TrajectoryBuffer): bool = s.completed.length() > 0
pure def clearCompleted(s: TrajectoryBuffer): TrajectoryBuffer = { ...s, completed: List() }
pure def alwaysActiveWithinCapacity(s: TrajectoryBuffer): bool = s.active.length() <= s.maxActive and s.maxActive > 0
pure def alwaysCompletedWithinCapacity(s: TrajectoryBuffer): bool = s.completed.length() <= s.maxCompleted and s.maxCompleted > 0
pure def alwaysActiveRunsAreUnfinished(s: TrajectoryBuffer): bool = s.active.every(e => not(e.finished))
pure def alwaysCompletedRunsAreFinished(s: TrajectoryBuffer): bool = s.completed.every(e => e.finished)
pure def alwaysEvictionsAreNonNegative(s: TrajectoryBuffer): bool = s.totalEvicted >= 0
pure def stepEvictionsNeverDecrease(before: TrajectoryBuffer, after: TrajectoryBuffer): bool = after.totalEvicted >= before.totalEvicted
pure def sometimesRunRecordedAndCompleted(s: TrajectoryBuffer): bool = s.completed.some(e => e.records.length() >= 1)
pure val eval_witness_sometimesRunRecordedAndCompleted = (
  ("startRun", "run-1", "agent-1"),
  ("recordTrace", "run-1", ProviderRead),
  ("finishRun", "run-1", false),
)
pure def sometimesRingBufferEvicted(s: TrajectoryBuffer): bool = s.totalEvicted >= 1 and s.completed.length() == s.maxCompleted
pure val eval_witness_sometimesRingBufferEvicted = (
  ("startRun", "run-1", "agent-1"),
  ("finishRun", "run-1", false),
  ("startRun", "run-2", "agent-1"),
  ("finishRun", "run-2", false),
  ("startRun", "run-3", "agent-1"),
  ("finishRun", "run-3", false),
)
```

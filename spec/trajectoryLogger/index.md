# Trajectory inspector

[Turn trajectories](../core/trajectories.md) owns trajectory recording and the canonical eight semantic stage kinds. This inspector projects those recorded stages and turn progress into the handle, plan, action and evaluate phases.

## Story: Inspect the phases of an agent turn

> As a developer with access to an agent run, I can inspect the current or completed turn and drill into its handle, plan, action and evaluate phases.

### Known calls and events are assigned to their canonical phase

The boundary supplies recorded stage kinds from the kernel's shared eight-kind vocabulary (`messageHandler`, `planner`, `tool`, `toolSearch`, `evaluation`, `subPlanner`, `compaction`, `factsAndRelationships`). Provider reads, tool invocations and evaluator records carry their source kind. Any stage kind outside the kernel's eight-kind vocabulary maps to `UnknownPhase`. The inspector applies the same projection to the desktop view and the detail view.

```quint
import trajectories as CoreTrajectories from "../core/trajectories"
type TurnPhase = HandlePhase | PlanPhase | ActionPhase | EvaluatePhase | UnknownPhase
type TraceKind = SemanticStage({ stageKind: str }) | ProviderRead | ToolInvocation | EvaluationRecord
pure def phaseOfStage(stageKind: str): TurnPhase =
  if (not(CoreTrajectories::recordedStageKinds.contains(stageKind))) UnknownPhase
  else if (stageKind == "messageHandler") HandlePhase
  else if (stageKind == "planner" or stageKind == "subPlanner" or stageKind == "compaction") PlanPhase
  else if (stageKind == "tool" or stageKind == "toolSearch") ActionPhase
  else EvaluatePhase
pure def phaseOfRecord(record: TraceKind): TurnPhase = match record {
  | SemanticStage(stage) => phaseOfStage(stage.stageKind)
  | ProviderRead => HandlePhase
  | ToolInvocation => ActionPhase
  | EvaluationRecord => EvaluatePhase
}
pure def phaseRecords(items: List[TraceKind], phase: TurnPhase): List[TraceKind] = items.select(record => phaseOfRecord(record) == phase)
pure def lawPhaseProjectionKeepsOnlyItsOwnRecords(items: List[TraceKind], phase: TurnPhase): bool =
  phaseRecords(items, phase).every(record => phaseOfRecord(record) == phase)
pure def lawCanonicalStageHasKnownPhase(stageKind: str): bool =
  CoreTrajectories::recordedStageKinds.contains(stageKind) iff phaseOfStage(stageKind) != UnknownPhase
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
pure val itemsValues = Set(List(), List(SemanticStage({ stageKind: "planner" }), SemanticStage({ stageKind: "tool" }), ProviderRead, ToolInvocation, EvaluationRecord))
pure val progressValues = Set({ handling: PhaseDone, planning: PhaseDone, acting: PhaseIdle, evaluating: PhaseIdle }, { handling: PhaseDone, planning: PhaseDone, acting: PhaseDone, evaluating: PhaseDone })
```

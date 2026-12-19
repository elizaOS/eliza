# Orchestrator task lifecycle

This specification defines the durable 9-status task state machine, coordinator completion authority, crash-retry and auto-verification budgets, and explicit lifecycle control transitions.

## Story: Track an orchestrated coding task from creation through verified completion

> As an owner, I want each orchestrated task to follow explicit lifecycle transitions, require elected coordinator completion and verification before reaching done, and bound automatic retries so runaway sessions fail cleanly.

### A task transitions only along valid lifecycle edges and respects coordinator authority

Tasks begin in `TaskOpen` with zero retries and zero verification attempts. Reopening clears the prior coordinator. The first worker to occupy that role in the new generation can submit the corrected work for verification. Only the elected coordinator session may submit a task into `TaskValidating`; contributor receipts never advance the task into validation. Terminal states (`TaskDone`, `TaskFailed`, `TaskArchived`) never resume work directly without an explicit reopen or restart transition.

A new contributor needs the same live coordinator when requested and when a queued request starts. An original contributor can resume a paused wave using its completed coordinator’s saved report in the same generation. If a replacement coordinator is needed, the owner reviews interrupted edits and commits any to keep before asking a new worker to edit those files. [Verification](./verification.md) excludes files already dirty at the new baseline. The owner archives and reopens the task to elect a new coordinator.

Resuming a task paused before election returns it to `TaskOpen` in the same generation. A queue ticket alone cannot elect a coordinator. Resuming an already open task without a coordinator is refused. An archive acknowledged during setup survives even when no worker started.

A task bound to a project keeps that directory across retries and reopening. The shell checks the directory before attaching or dispatching a worker and before taking its coordinator’s evidence. An owner working in a different project starts a separate task. For a native multi-lane change, the coordinator submits the combined work only after all planned lanes finish their turns. Queued workers keep their lane assignments and the original comparison baseline. Cancelling a lane cannot certify the remaining subset.

```quint
type TaskStatus = TaskOpen | TaskActive | TaskWaitingOnUser | TaskBlocked | TaskValidating | TaskDone | TaskFailed | TaskArchived | TaskInterrupted
type TaskRole = CoordinatorRole | ContributorRole
type TaskLifecycle = {
  status: TaskStatus,
  paused: bool,
  archived: bool,
  hasCoordinator: bool,
  retryCount: int,
  maxRetries: int,
  autoVerifyAttempts: int,
  maxAutoVerify: int,
  validated: bool,
  generation: int
}
pure val initial: TaskLifecycle = {
  status: TaskOpen,
  paused: false,
  archived: false,
  hasCoordinator: false,
  retryCount: 0,
  maxRetries: 3,
  autoVerifyAttempts: 0,
  maxAutoVerify: 3,
  validated: false,
  generation: 1
}
pure def isTerminalTaskStatus(st: TaskStatus): bool =
  st == TaskDone or st == TaskFailed or st == TaskArchived
pure def isInFlightTaskStatus(st: TaskStatus): bool =
  st == TaskOpen or st == TaskActive or st == TaskWaitingOnUser or st == TaskBlocked or st == TaskValidating or st == TaskInterrupted
pure def canActivateTask(t: TaskLifecycle): bool =
  (t.status == TaskOpen or t.status == TaskWaitingOnUser or t.status == TaskBlocked or (t.status == TaskInterrupted and t.hasCoordinator)) and not(t.archived)
pure def activateTask(t: TaskLifecycle): TaskLifecycle =
  { ...t, status: TaskActive, paused: false, hasCoordinator: true }
pure def canBlockTask(t: TaskLifecycle): bool =
  t.status == TaskActive
pure def blockTask(t: TaskLifecycle): TaskLifecycle =
  { ...t, status: TaskBlocked }
pure def canAwaitUser(t: TaskLifecycle): bool =
  t.status == TaskActive or t.status == TaskBlocked
pure def awaitUser(t: TaskLifecycle): TaskLifecycle =
  { ...t, status: TaskWaitingOnUser }
pure def canPauseTask(t: TaskLifecycle): bool =
  (t.status == TaskOpen or t.status == TaskActive or t.status == TaskWaitingOnUser or t.status == TaskBlocked) and not(t.archived)
pure def pauseTask(t: TaskLifecycle): TaskLifecycle =
  { ...t, status: TaskInterrupted, paused: true }
pure def canResumeUnassignedTask(t: TaskLifecycle): bool =
  t.status == TaskInterrupted and t.paused and not(t.hasCoordinator) and not(t.archived)
pure def resumeUnassignedTask(t: TaskLifecycle): TaskLifecycle =
  { ...t, status: TaskOpen, paused: false }
pure def stepResumeBeforeElectionPreservesAssignment(before: TaskLifecycle, via: str, after: TaskLifecycle): bool =
  via == "resumeUnassignedTask" implies (after.status == TaskOpen and not(after.paused) and not(after.hasCoordinator) and after.generation == before.generation)
pure def canReportCompletion(t: TaskLifecycle, role: TaskRole): bool =
  (t.status == TaskActive or t.status == TaskWaitingOnUser or t.status == TaskBlocked) and t.hasCoordinator and role == CoordinatorRole
pure def reportCompletion(t: TaskLifecycle, role: TaskRole): TaskLifecycle =
  { ...t, status: TaskValidating, paused: false }
pure def alwaysArchivedMatchesStatus(t: TaskLifecycle): bool =
  t.archived == (t.status == TaskArchived)
pure def alwaysDoneRequiresValidation(t: TaskLifecycle): bool =
  (t.status == TaskDone) implies t.validated
pure def alwaysValidatingHasCoordinator(t: TaskLifecycle): bool =
  (t.status == TaskValidating) implies t.hasCoordinator
pure def alwaysBudgetsBounded(t: TaskLifecycle): bool =
  t.retryCount >= 0 and t.retryCount <= t.maxRetries and t.maxRetries == 3 and t.autoVerifyAttempts >= 0 and t.autoVerifyAttempts <= t.maxAutoVerify and t.maxAutoVerify == 3 and t.generation >= 1
pure def alwaysPausedNotTerminal(t: TaskLifecycle): bool =
  t.paused implies not(isTerminalTaskStatus(t.status))
pure def sometimesValidating(t: TaskLifecycle): bool =
  t.status == TaskValidating
pure val eval_witness_sometimesValidating = ("activateTask", ("reportCompletion", CoordinatorRole))
pure def sometimesInterrupted(t: TaskLifecycle): bool =
  t.status == TaskInterrupted
pure val eval_witness_sometimesInterrupted = ("activateTask", "pauseTask")
```

### Verification and crash retries are strictly bounded and archive or reopen preserve generation monotonicity

Validation passes move a `TaskValidating` task to `TaskDone`. Validation failure either returns the task to `TaskActive` while under `maxAutoVerify` or transitions to `TaskFailed` once the budget is exhausted. A human override with evidence may pass or fail validation explicitly. Crash retries increment `retryCount` up to `maxRetries` before transitioning to `TaskFailed`. Archiving moves any non-archived task to `TaskArchived`; reopening or restarting increments the task generation and clears terminal validation so stale evidence cannot apply. Reopening clears the coordinator election. A late review cannot change a later generation or verification attempt, and validation cannot use the evidence of a failed review.

Archiving through the task controls withdraws the task’s queue entries and stops its live workers. The owner can still inspect their history. Ordinary history hides archived tasks. A request for their status includes them unless the owner explicitly excludes them. Looking up an archived task or its session in detail still shows it. An invalid status filter is refused. If an owner cancels a participating session during evaluation, or the reviewed files change before a passing verdict is applied, the current attempt follows the failed-validation transition. The stale result supplies no decision or evidence. A caller disconnecting after a completed turn can leave its independent review running.

```quint
pure def canPassValidation(t: TaskLifecycle): bool =
  t.status == TaskValidating
pure def passValidation(t: TaskLifecycle): TaskLifecycle =
  { ...t, status: TaskDone, validated: true, paused: false }
pure def canFailValidation(t: TaskLifecycle): bool =
  t.status == TaskValidating
pure def failValidation(t: TaskLifecycle): TaskLifecycle =
  if (t.autoVerifyAttempts < t.maxAutoVerify)
    { ...t, status: TaskActive, autoVerifyAttempts: t.autoVerifyAttempts + 1, validated: false, paused: false }
  else
    { ...t, status: TaskFailed, validated: false, paused: false }
pure def canHumanOverrideValidation(t: TaskLifecycle, passed: bool, hasEvidence: bool): bool =
  t.status == TaskValidating and hasEvidence
pure def humanOverrideValidation(t: TaskLifecycle, passed: bool, hasEvidence: bool): TaskLifecycle =
  if (passed) { ...t, status: TaskDone, validated: true, paused: false }
  else { ...t, status: TaskFailed, validated: false, paused: false }
pure def canRecordCrashRetry(t: TaskLifecycle): bool =
  t.status == TaskActive or t.status == TaskBlocked or t.status == TaskInterrupted
pure def recordCrashRetry(t: TaskLifecycle): TaskLifecycle =
  if (t.retryCount < t.maxRetries)
    { ...t, status: TaskActive, retryCount: t.retryCount + 1, paused: false, hasCoordinator: true }
  else
    { ...t, status: TaskFailed, paused: false }
pure def canArchiveTask(t: TaskLifecycle): bool =
  not(t.archived)
pure def archiveTask(t: TaskLifecycle): TaskLifecycle =
  { ...t, status: TaskArchived, archived: true, paused: false }
pure def canReopenTask(t: TaskLifecycle): bool =
  isTerminalTaskStatus(t.status)
pure def reopenTask(t: TaskLifecycle): TaskLifecycle =
  { ...t, status: TaskOpen, archived: false, paused: false, hasCoordinator: false, validated: false, retryCount: 0, autoVerifyAttempts: 0, generation: t.generation + 1 }
pure def canRestartTask(t: TaskLifecycle): bool =
  t.status != TaskArchived
pure def restartTask(t: TaskLifecycle): TaskLifecycle =
  { ...t, status: TaskActive, archived: false, paused: false, validated: false, retryCount: 0, autoVerifyAttempts: 0, hasCoordinator: true, generation: t.generation + 1 }
pure def stepReopenRequiresNewCoordinator(before: TaskLifecycle, via: str, after: TaskLifecycle): bool =
  via == "reopenTask" implies not(after.hasCoordinator)
pure def stepGenerationNeverDecreases(before: TaskLifecycle, after: TaskLifecycle): bool =
  after.generation >= before.generation
pure def lawContributorNeverEntersValidation(t: TaskLifecycle): bool =
  not(canReportCompletion(t, ContributorRole))
pure def lawHumanOverrideRequiresEvidence(t: TaskLifecycle, passed: bool): bool =
  not(canHumanOverrideValidation(t, passed, false))
pure def sometimesTaskDone(t: TaskLifecycle): bool =
  t.status == TaskDone
pure val eval_witness_sometimesTaskDone = ("activateTask", ("reportCompletion", CoordinatorRole), "passValidation")
pure def sometimesTaskFailed(t: TaskLifecycle): bool =
  t.status == TaskFailed
pure val eval_witness_sometimesTaskFailed = ("activateTask", ("reportCompletion", CoordinatorRole), ("humanOverrideValidation", false, true))
pure def sometimesTaskArchived(t: TaskLifecycle): bool =
  t.status == TaskArchived
pure val eval_witness_sometimesTaskArchived = ("activateTask", "archiveTask")
pure def sometimesTaskReopened(t: TaskLifecycle): bool =
  t.status == TaskOpen and t.generation > 1
pure val eval_witness_sometimesTaskReopened = ("activateTask", "archiveTask", "reopenTask")
```

### The TASKS action is offered in coding and connector contexts to the owner alone

```quint
import agent.* from "../kinds/agent"
type TasksActionInput = | RunTasks
pure val tasksAction: Action = {
  name: "TASKS",
  contexts: Set(C::Code, C::Automation, C::AgentInternal, C::Connectors),
  ownContexts: Set(),
  role: Z::Owner,
  via: Map(),
  machine: reflected,
  effects: List(),
}
```

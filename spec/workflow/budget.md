# Workflow budgets, context compaction and model routing

A workflow run uses token, model-call and cost ceilings to admit calls, bounds step context
so multi-step chains do not grow quadratically, schedules independent DAG steps
in parallel waves without crossing approval or control barriers, and routes fast
evaluations and short drafts to the fast model tier. [Execution](./execution.md)
owns the worker slot and wakeups; [generated code](./generated.md) owns the
replay journal.

## Story: Bound workflow tokens, model calls and cost across multi-step runs

> As the owner, I want a workflow to stop sending model calls once it uses my
> budget so a multi-step or looped workflow does not keep spending.

### Every model call is admitted only within remaining run and step ceilings

A run starts with a 32-model-call ceiling. The owner can set ceilings for
run tokens, step tokens, and estimated cost before the first model call.
Zero represents an absent ceiling. The workflow checks the estimated
prompt tokens and cost and one model call before dispatching a draft
with full completion capacity. A caller can supply a completion limit
explicitly. A known reservation that would exceed a ceiling refuses the
call and exhausts the budget.

A run with a token or cost ceiling records that it used a model-call
slot and is awaiting usage before dispatch. It settles the provider's
reported prompt and completion tokens and the estimate based on those
tokens before dispatching any later draft, including in a batch. A
failed completion also counts when the provider reports both counts.
An eligible local refusal can use the normal fallback when the adapter
proves it sent no generation request. Once an attempt may have spent
tokens, settlement is for that one attempt. The current call can
exceed a ceiling when its actual usage arrives. Reaching or exceeding a
run ceiling exhausts the budget for later calls. The completed reply is
still available to the current step. A step ceiling applies
to that step's reservation. An admitted call that reaches only the step
ceiling leaves the budget open for later steps. Missing usage blocks
the budget.
A restart that finds a pending reservation also blocks later dispatch
because the earlier call may already have occurred. Halting is permanent.
Stored runs in `BudgetUsageOverage` remain blocked and retain their
separately recorded provider usage in the execution view.

```quint
type BudgetPhase = BudgetOpen | BudgetAwaitingUsage | BudgetUsageUnknown | BudgetUsageOverage | BudgetExhausted | BudgetHalted
type RunBudget = {
  phase: BudgetPhase,
  maxRunTokens: int,
  maxStepTokens: int,
  maxModelCalls: int,
  maxCostMicros: int,
  tokensUsed: int,
  modelCallsUsed: int,
  costMicrosUsed: int
}
pure val defaultMaxRunTokens: int = 0
pure val defaultMaxStepTokens: int = 0
pure val defaultMaxModelCalls: int = 32
pure val defaultMaxCostMicros: int = 0
pure def costPerTokenFifths(tier: ModelTier): int = if (tier == FastEvalTier) 3 else 15
pure def estimatedWorkflowCost(tokens: int, tier: ModelTier): int =
  if (tokens <= 0) 0 else (tokens * costPerTokenFifths(tier) + 4) / 5
pure def withinCeiling(used: int, ceiling: int): bool = ceiling == 0 or used <= ceiling
pure def reachesCeiling(used: int, ceiling: int): bool = ceiling != 0 and used >= ceiling
pure def requiresModelUsage(b: RunBudget): bool =
  b.maxRunTokens != 0 or b.maxStepTokens != 0 or b.maxCostMicros != 0
pure def awaitingModelUsage(b: RunBudget): bool = b.phase == BudgetAwaitingUsage
pure val initial: RunBudget = {
  phase: BudgetOpen,
  maxRunTokens: defaultMaxRunTokens,
  maxStepTokens: defaultMaxStepTokens,
  maxModelCalls: defaultMaxModelCalls,
  maxCostMicros: defaultMaxCostMicros,
  tokensUsed: 0,
  modelCallsUsed: 0,
  costMicrosUsed: 0
}
pure def canConfigureBudget(b: RunBudget, maxRunTokens: int, maxStepTokens: int, maxModelCalls: int, maxCostMicros: int): bool =
  b.phase == BudgetOpen and b.tokensUsed == 0 and b.modelCallsUsed == 0 and b.costMicrosUsed == 0 and
    maxRunTokens >= 0 and maxStepTokens >= 0 and maxModelCalls >= 1 and maxCostMicros >= 0
pure def configureBudget(b: RunBudget, maxRunTokens: int, maxStepTokens: int, maxModelCalls: int, maxCostMicros: int): RunBudget = {
  ...b, maxRunTokens: maxRunTokens, maxStepTokens: maxStepTokens, maxModelCalls: maxModelCalls, maxCostMicros: maxCostMicros
}
pure def withinBudget(b: RunBudget, tokens: int, costMicros: int): bool =
  tokens >= 0 and costMicros >= 0 and withinCeiling(tokens, b.maxStepTokens) and
    withinCeiling(b.tokensUsed + tokens, b.maxRunTokens) and
    b.modelCallsUsed + 1 <= b.maxModelCalls and
    withinCeiling(b.costMicrosUsed + costMicros, b.maxCostMicros)
pure def canAdmitModelCall(b: RunBudget, tokens: int, costMicros: int): bool =
  b.phase == BudgetOpen and withinBudget(b, tokens, costMicros)
pure def usageRecorded(tokens: int, b: RunBudget, costMicros: int): RunBudget = {
  val nextTokens = b.tokensUsed + tokens
  val nextCost = b.costMicrosUsed + costMicros
  val exhausted = reachesCeiling(nextTokens, b.maxRunTokens) or b.modelCallsUsed == b.maxModelCalls or reachesCeiling(nextCost, b.maxCostMicros)
  { ...b, phase: if (exhausted) BudgetExhausted else BudgetOpen, tokensUsed: nextTokens, costMicrosUsed: nextCost }
}
pure def admitModelCall(b: RunBudget, tokens: int, costMicros: int): RunBudget = {
  val called = { ...b, modelCallsUsed: b.modelCallsUsed + 1 }
  if (requiresModelUsage(b)) { ...called, phase: BudgetAwaitingUsage }
  else usageRecorded(tokens, called, costMicros)
}
pure def canSettleModelUsage(b: RunBudget, tokens: int, costMicros: int): bool =
  awaitingModelUsage(b) and tokens >= 0 and costMicros >= 0
pure def settleModelUsage(b: RunBudget, tokens: int, costMicros: int): RunBudget = usageRecorded(tokens, b, costMicros)
pure def canLoseModelUsage(b: RunBudget): bool = awaitingModelUsage(b)
pure def loseModelUsage(b: RunBudget): RunBudget = { ...b, phase: BudgetUsageUnknown }
pure def canRefuseOverBudget(b: RunBudget, tokens: int, costMicros: int): bool =
  b.phase == BudgetOpen and tokens >= 0 and costMicros >= 0 and not(withinBudget(b, tokens, costMicros))
pure def refuseOverBudget(b: RunBudget, tokens: int, costMicros: int): RunBudget = { ...b, phase: BudgetExhausted }
pure def canHaltBudget(b: RunBudget): bool = b.phase != BudgetHalted
pure def haltBudget(b: RunBudget): RunBudget = { ...b, phase: BudgetHalted }
pure val maxRunTokensValues = Set(0, 10, 100)
pure val maxStepTokensValues = Set(0, 10, 50)
pure val maxModelCallsValues = Set(0, 1, 3)
pure val maxCostMicrosValues = Set(0, 10, 100)
pure val tokensValues = Set(0, 5, 10, 20000)
pure val costMicrosValues = Set(0, 5, 10, 6000000)
pure def alwaysBudgetBounds(b: RunBudget): bool =
  b.maxRunTokens >= 0 and b.maxStepTokens >= 0 and
    b.maxModelCalls >= 1 and b.maxCostMicros >= 0 and
    b.tokensUsed >= 0 and b.modelCallsUsed >= 0 and b.modelCallsUsed <= b.maxModelCalls and b.costMicrosUsed >= 0
pure def alwaysPendingUsageHasCall(b: RunBudget): bool =
  awaitingModelUsage(b) implies (requiresModelUsage(b) and b.modelCallsUsed > 0)
pure def alwaysOpenHasRemainingCapacity(b: RunBudget): bool =
  b.phase == BudgetOpen implies (withinCeiling(b.tokensUsed + 1, b.maxRunTokens) and b.modelCallsUsed < b.maxModelCalls and withinCeiling(b.costMicrosUsed + 1, b.maxCostMicros))
pure def stepBudgetMonotonic(before: RunBudget, after: RunBudget): bool =
  after.tokensUsed >= before.tokensUsed and after.modelCallsUsed >= before.modelCallsUsed and after.costMicrosUsed >= before.costMicrosUsed
pure def stepHaltedStaysHalted(before: RunBudget, after: RunBudget): bool =
  before.phase == BudgetHalted implies after.phase == BudgetHalted
pure def stepUnresolvedUsageStaysBlocked(before: RunBudget, after: RunBudget): bool =
  (before.phase == BudgetUsageUnknown or before.phase == BudgetUsageOverage) implies
    (after.phase == before.phase or after.phase == BudgetHalted)
pure def sometimesBudgetUsageUnknown(b: RunBudget): bool = b.phase == BudgetUsageUnknown
pure def sometimesSettledAboveCeiling(b: RunBudget): bool =
  b.phase == BudgetExhausted and not(withinCeiling(b.tokensUsed, b.maxRunTokens))
pure def sometimesModelCallAdmitted(b: RunBudget): bool = b.modelCallsUsed > 0 and b.phase == BudgetOpen
pure def sometimesBudgetExhausted(b: RunBudget): bool = b.phase == BudgetExhausted
pure def sometimesBudgetHalted(b: RunBudget): bool = b.phase == BudgetHalted
```

## Story: Compact step context, batch independent DAG steps and route fast evaluations

> As the owner, I want multi-step workflows to compact oversized step outputs,
> execute independent steps in parallel waves without crossing approval barriers,
> and route fast evaluations and short drafts to the fast model tier.

### Step context compaction bounds every prompt input to the configured window

When a prior step output fits within the context window, it is passed through
unchanged. When it exceeds the window, compaction preserves a bounded head and
tail so the prompt input never exceeds the window, preventing quadratic context
growth across multi-step workflows.

```quint
pure val defaultContextWindowChars: int = 12000
pure def compactedLength(inputChars: int, windowChars: int): int =
  if (windowChars <= 0 or inputChars <= 0) 0 else if (inputChars <= windowChars) inputChars else windowChars
pure val inputCharsValues = Set(0, 500, 2000, 12000, 65536)
pure val windowCharsValues = Set(0, 512, 12000)
pure def lawCompactionNeverExceedsWindow(inputChars: int, windowChars: int): bool =
  windowChars >= 0 implies compactedLength(inputChars, windowChars) <= windowChars
pure def lawShortOutputStaysWhole(inputChars: int, windowChars: int): bool =
  (inputChars >= 0 and inputChars <= windowChars) implies compactedLength(inputChars, windowChars) == inputChars
```

### Parallel DAG waves batch only ready non-barrier steps

An execution wave includes a step only when all of its predecessor steps have
completed, the step is not already done, and it is neither a device approval
barrier nor a conditional control-flow barrier.

```quint
pure def waveAdmitsStep(depsReady: bool, alreadyDone: bool, approvalBarrier: bool, controlBarrier: bool): bool =
  depsReady and not(alreadyDone) and not(approvalBarrier) and not(controlBarrier)
pure def lawApprovalBarrierStopsBatching(depsReady: bool, alreadyDone: bool, controlBarrier: bool): bool =
  not(waveAdmitsStep(depsReady, alreadyDone, true, controlBarrier))
pure def lawUnsatisfiedDependencyNeverBatches(alreadyDone: bool, approvalBarrier: bool, controlBarrier: bool): bool =
  not(waveAdmitsStep(false, alreadyDone, approvalBarrier, controlBarrier))
```

### Fast evaluations and short step drafts route to the fast model tier

Code synthesis always uses the large model tier. Fast evaluation scoring,
compaction summaries, and short step drafts up to 2,000 characters route to the
fast model tier for low-latency Cerebras-compatible execution; larger step drafts
use the large model tier.

```quint
type ModelTier = FastEvalTier | LargeDraftTier
type CallPurpose = DraftWorkflowCode | ModelDraftStep | FastEvaluation | CompactSummary
pure val fastDraftThresholdChars: int = 2000
pure def routeModelTier(purpose: CallPurpose, inputChars: int): ModelTier =
  match purpose {
    | DraftWorkflowCode => LargeDraftTier
    | FastEvaluation => FastEvalTier
    | CompactSummary => FastEvalTier
    | ModelDraftStep => if (inputChars <= fastDraftThresholdChars) FastEvalTier else LargeDraftTier
  }
pure def lawCodeSynthesisUsesLargeTier(inputChars: int): bool =
  routeModelTier(DraftWorkflowCode, inputChars) == LargeDraftTier
pure def lawFastEvalUsesFastTier(inputChars: int): bool =
  routeModelTier(FastEvaluation, inputChars) == FastEvalTier
pure def lawShortDraftUsesFastTier(inputChars: int): bool =
  inputChars <= fastDraftThresholdChars implies routeModelTier(ModelDraftStep, inputChars) == FastEvalTier
```

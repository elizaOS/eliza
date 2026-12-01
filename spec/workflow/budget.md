# Workflow budgets, context compaction and model routing

A workflow run enforces token, model-call and cost ceilings, bounds step context
so multi-step chains do not grow quadratically, schedules independent DAG steps
in parallel waves without crossing approval or control barriers, and routes fast
evaluations and short drafts to the fast model tier. [Execution](./execution.md)
owns the worker slot and wakeups; [generated code](./generated.md) owns the
replay journal.

## Story: Bound workflow tokens, model calls and cost across multi-step runs

> As the owner, I want every workflow run to stay within explicit token,
> model-call and cost ceilings so a multi-step or looped workflow never runs
> away with my budget.

### Every model call is admitted only within remaining run and step ceilings

A run starts with a 32-model-call ceiling. The owner can also give it
run-token, step-token and estimated cost ceilings before its first model
call. Zero represents an absent ceiling. With any owner token or cost
ceiling, a draft reserves its estimated prompt tokens plus completion
tokens. The smallest remaining ceiling determines the maximum completion
sent to the provider. A smaller caller limit still applies. When no
completion fits, the budget refuses the call and exhausts the budget.
Without an owner token or cost ceiling a draft has its full completion
capacity, subject to any caller limit; the run records estimated prompt
tokens.

For a bounded draft, the workflow records that it used a model-call slot
and is awaiting usage before dispatch. An eligible local refusal can use
the normal fallback when the adapter proves it sent no generation request.
Once an attempt may have spent tokens, settlement is for that one attempt.
A reported prompt and completion count settles the call and determines
the estimated cost, even if the answer was incomplete. The workflow waits
for settlement before dispatching another bounded draft, including in a
batch. Measured use within the remaining ceilings counts against them.
A larger report is kept separately as provider overage and blocks later
dispatch. Missing usage blocks the budget, including after recovery of a
pending reservation that may already have reached the provider. Reaching a
run ceiling exhausts the budget. An admitted call that reaches only a step
ceiling leaves the budget open for later steps. Halting is permanent.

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
type DraftOutput = FullCompletion | LimitedCompletion({ tokens: int }) | NoOutputRoom
pure def costPerTokenFifths(tier: ModelTier): int = if (tier == FastEvalTier) 3 else 15
pure def estimatedWorkflowCost(tokens: int, tier: ModelTier): int =
  if (tokens <= 0) 0 else (tokens * costPerTokenFifths(tier) + 4) / 5
pure def withinCeiling(used: int, ceiling: int): bool = ceiling == 0 or used <= ceiling
pure def reachesCeiling(used: int, ceiling: int): bool = ceiling != 0 and used >= ceiling
pure def withDraftCeiling(bound: DraftOutput, ceiling: int, used: int): DraftOutput =
  if (ceiling == 0) bound
  else if (used >= ceiling) NoOutputRoom
  else match bound {
    | NoOutputRoom => NoOutputRoom
    | FullCompletion => LimitedCompletion({ tokens: ceiling - used })
    | LimitedCompletion(prior) => if (prior.tokens <= ceiling - used) bound else LimitedCompletion({ tokens: ceiling - used })
  }
pure def draftOutputBound(b: RunBudget, promptTokens: int, tier: ModelTier): DraftOutput = {
  val stepRoom = withDraftCeiling(FullCompletion, b.maxStepTokens, promptTokens)
  val runRoom = withDraftCeiling(stepRoom, b.maxRunTokens, b.tokensUsed + promptTokens)
  val budgetedTokens = (b.maxCostMicros - b.costMicrosUsed) * 5 / costPerTokenFifths(tier)
  if (b.maxCostMicros == 0) runRoom
  else if (budgetedTokens <= promptTokens) NoOutputRoom
  else withDraftCeiling(runRoom, budgetedTokens, promptTokens)
}
pure def lawDraftOutputBoundFitsCeilings(b: RunBudget, promptTokens: int, tier: ModelTier): bool = {
  val output = draftOutputBound(b, promptTokens, tier)
  promptTokens >= 0 implies (match output {
    | FullCompletion => b.maxRunTokens == 0 and b.maxStepTokens == 0 and b.maxCostMicros == 0
    | LimitedCompletion(bound) => withinCeiling(promptTokens + bound.tokens, b.maxStepTokens)
      and withinCeiling(b.tokensUsed + promptTokens + bound.tokens, b.maxRunTokens)
      and withinCeiling(b.costMicrosUsed + estimatedWorkflowCost(promptTokens + bound.tokens, tier), b.maxCostMicros)
    | NoOutputRoom => true
  })
}
pure val promptTokensValues = Set(0, 10, 4000, 16000, 20000)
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
pure def withinUsageBudget(b: RunBudget, tokens: int, costMicros: int): bool =
  tokens >= 0 and costMicros >= 0 and withinCeiling(tokens, b.maxStepTokens) and
    withinCeiling(b.tokensUsed + tokens, b.maxRunTokens) and withinCeiling(b.costMicrosUsed + costMicros, b.maxCostMicros)
pure def withinBudget(b: RunBudget, tokens: int, costMicros: int): bool =
  b.modelCallsUsed + 1 <= b.maxModelCalls and withinUsageBudget(b, tokens, costMicros)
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
pure def settleModelUsage(b: RunBudget, tokens: int, costMicros: int): RunBudget =
  if (withinUsageBudget(b, tokens, costMicros)) usageRecorded(tokens, b, costMicros)
  else { ...b, phase: BudgetUsageOverage }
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
    b.tokensUsed >= 0 and withinCeiling(b.tokensUsed, b.maxRunTokens) and
    b.modelCallsUsed >= 0 and b.modelCallsUsed <= b.maxModelCalls and
    b.costMicrosUsed >= 0 and withinCeiling(b.costMicrosUsed, b.maxCostMicros)
pure def alwaysPendingUsageHasCall(b: RunBudget): bool =
  awaitingModelUsage(b) implies (requiresModelUsage(b) and b.modelCallsUsed > 0)
pure def alwaysOpenHasRemainingCapacity(b: RunBudget): bool =
  b.phase == BudgetOpen implies (withinCeiling(b.tokensUsed + 1, b.maxRunTokens) and b.modelCallsUsed < b.maxModelCalls and withinCeiling(b.costMicrosUsed + 1, b.maxCostMicros))
pure def stepBudgetMonotonic(before: RunBudget, after: RunBudget): bool =
  after.tokensUsed >= before.tokensUsed and after.modelCallsUsed >= before.modelCallsUsed and after.costMicrosUsed >= before.costMicrosUsed
pure def stepHaltedStaysHalted(before: RunBudget, after: RunBudget): bool =
  before.phase == BudgetHalted implies after.phase == BudgetHalted
pure def stepUnsettledUsageStaysBlocked(before: RunBudget, after: RunBudget): bool =
  (before.phase == BudgetUsageUnknown or before.phase == BudgetUsageOverage) implies
    (after.phase == before.phase or after.phase == BudgetHalted)
pure def sometimesBudgetUsageUnknown(b: RunBudget): bool = b.phase == BudgetUsageUnknown
pure def sometimesBudgetUsageOverage(b: RunBudget): bool = b.phase == BudgetUsageOverage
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

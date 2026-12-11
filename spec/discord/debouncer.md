# Discord debouncer and turn drain

## Story: Batch inbound Discord bursts and drain active turns cleanly on shutdown

> As a Discord operator, I want rapid inbound messages batched within strict caps, rolling unaddressed pointer context bounded, turn delivery tracked without infinite retries, and shutdown drain to settle or abandon active turns and status reactions cleanly.

### Channel batching, pointer context, and turn drain obey strict capacity and shutdown bounds

Before shutdown cordon, a channel accepts queued messages up to `maxBatch` and tracks rolling unaddressed messages up to `maxRecent`. Flushing delivers the queued batch and clears the pending count. Tracking a turn and its status reaction keeps their lifetimes decoupled: a handler or its reaction can finish independently. Cordoning ingress blocks new batches and new turns; draining settles or abandons every remaining handler and reaction.

```quint
type DrainMachine = {
  cordoned: bool,
  maxBatch: int,
  maxRecent: int,
  pendingBatch: int,
  recentBuffer: int,
  activeHandlers: int,
  activeReactions: int,
  flushedBatches: int,
  abandonedCount: int
}

pure val initial: DrainMachine = {
  cordoned: false,
  maxBatch: 5,
  maxRecent: 50,
  pendingBatch: 0,
  recentBuffer: 0,
  activeHandlers: 0,
  activeReactions: 0,
  flushedBatches: 0,
  abandonedCount: 0
}

pure def canEnqueueMessage(m: DrainMachine): bool =
  not(m.cordoned) and m.pendingBatch < m.maxBatch

pure def enqueueMessage(m: DrainMachine): DrainMachine =
  { ...m, pendingBatch: m.pendingBatch + 1 }

pure def canBufferUnaddressed(m: DrainMachine): bool =
  not(m.cordoned)

pure def bufferUnaddressed(m: DrainMachine): DrainMachine =
  { ...m, recentBuffer: if (m.recentBuffer < m.maxRecent) m.recentBuffer + 1 else m.maxRecent }

pure def canFlushBatch(m: DrainMachine): bool =
  m.pendingBatch > 0

pure def flushBatch(m: DrainMachine): DrainMachine =
  { ...m, pendingBatch: 0, recentBuffer: 0, flushedBatches: m.flushedBatches + 1 }

pure def canTrackTurn(m: DrainMachine): bool =
  not(m.cordoned)

pure def trackTurn(m: DrainMachine): DrainMachine =
  { ...m, activeHandlers: m.activeHandlers + 1 }

pure def canTrackReaction(m: DrainMachine): bool =
  not(m.cordoned) and m.activeHandlers > 0

pure def trackReaction(m: DrainMachine): DrainMachine =
  { ...m, activeReactions: m.activeReactions + 1 }

pure def canFinishHandler(m: DrainMachine): bool =
  m.activeHandlers > 0

pure def finishHandler(m: DrainMachine): DrainMachine =
  { ...m, activeHandlers: m.activeHandlers - 1 }

pure def canFinishReaction(m: DrainMachine): bool =
  m.activeReactions > 0

pure def finishReaction(m: DrainMachine): DrainMachine =
  { ...m, activeReactions: m.activeReactions - 1 }

pure def canCordonIngress(m: DrainMachine): bool =
  not(m.cordoned)

pure def cordonIngress(m: DrainMachine): DrainMachine =
  { ...m, cordoned: true, pendingBatch: 0, recentBuffer: 0 }

pure def canDrainAbandon(m: DrainMachine): bool =
  m.cordoned and (m.activeHandlers > 0 or m.activeReactions > 0)

pure def drainAbandon(m: DrainMachine): DrainMachine =
  {
    ...m,
    activeHandlers: 0,
    activeReactions: 0,
    abandonedCount: m.abandonedCount + m.activeHandlers + m.activeReactions
  }

pure def alwaysBatchAndBufferBounded(m: DrainMachine): bool =
  m.maxBatch > 0 and m.maxRecent > 0 and m.pendingBatch >= 0 and m.pendingBatch <= m.maxBatch and m.recentBuffer >= 0 and m.recentBuffer <= m.maxRecent

pure def alwaysActiveCountsNonNegative(m: DrainMachine): bool =
  m.activeHandlers >= 0 and m.activeReactions >= 0 and m.flushedBatches >= 0 and m.abandonedCount >= 0

pure def alwaysCordonedHasEmptyBuffers(m: DrainMachine): bool =
  m.cordoned implies m.pendingBatch == 0 and m.recentBuffer == 0

pure def stepCordonedNeverAdmitsWork(before: DrainMachine, after: DrainMachine): bool =
  before.cordoned implies (after.cordoned and after.activeHandlers <= before.activeHandlers and after.activeReactions <= before.activeReactions)

pure def sometimesFlushedAndDrained(m: DrainMachine): bool =
  m.cordoned and m.flushedBatches > 0 and m.abandonedCount > 0

pure val eval_witness_sometimesFlushedAndDrained = (
  "enqueueMessage",
  "flushBatch",
  "trackTurn",
  "trackReaction",
  "cordonIngress",
  "drainAbandon"
)

pure val eval_witness_canBufferUnaddressed = ("bufferUnaddressed")
pure val eval_witness_canFinishHandler = ("trackTurn", "finishHandler")
pure val eval_witness_canFinishReaction = ("trackTurn", "trackReaction", "finishReaction")
```

### Turn state transitions are monotonic and never exceed the attempt limit

A turn starts claimed with attempt 1, moves to dispatched, and finishes as replied or failed. Terminal turns cannot be re-claimed or re-dispatched, and attempts never exceed `DISCORD_TURN_MAX_ATTEMPTS`.

```quint
type TurnLifecycle = TurnIdle | TurnClaimed | TurnDispatched | TurnReplied | TurnFailed

pure val DISCORD_TURN_MAX_ATTEMPTS = 3

pure def turnIsTerminal(status: TurnLifecycle): bool =
  status == TurnReplied or status == TurnFailed

pure def turnClaimAllowed(status: TurnLifecycle, attempts: int): bool =
  not(turnIsTerminal(status)) and attempts >= 0 and attempts < DISCORD_TURN_MAX_ATTEMPTS

pure def lawTerminalTurnCannotBeClaimed(status: TurnLifecycle, attempts: int): bool =
  turnIsTerminal(status) implies not(turnClaimAllowed(status, attempts))
```

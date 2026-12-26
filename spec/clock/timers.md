# Timers

The owner's countdown timers, kept by the agent: several at once, each with
its label and a preset or custom duration, pause and resume, +1 minute
extension (even while ringing), reset, ringing dismissal and restart recovery.
The agent passes the time into every event that needs it; what a running
timer has left is its end less the time it is read at, never a clock kept by
a screen.

## Story: Run multiple countdown timers

> As the owner, I want to start multiple countdown timers at once, pause or
> resume them, add a minute at any time, and stop a ringing timer cleanly,
> from the Clock screen or by asking the agent.

### Timers are bounded and keep positive durations, non-negative remaining times, and coherent endpoints

```quint
type TimerStatus = Ready | Running | Paused | Ringing
type Timer = {
  id: int, durationMs: int, remainingMs: int, status: TimerStatus,
  startedAt: int, endAt: int, ringStartedAt: int, revision: int, label: str,
}
type Timers = { issued: int, items: List[Timer] }

pure val maxTimers = 16
pure val maxDurationMs = 86400000

pure val noTimer: Timer = {
  id: 0, durationMs: 60000, remainingMs: 60000, status: Ready,
  startedAt: 0, endAt: 0, ringStartedAt: 0, revision: 0, label: "",
}

pure val initial: Timers = { issued: 0, items: List() }

pure def validTimer(t: Timer): bool =
  t.id > 0 and t.durationMs > 0 and t.durationMs <= maxDurationMs
    and t.remainingMs >= 0 and t.startedAt >= 0 and t.endAt >= 0 and t.ringStartedAt >= 0 and t.revision >= 0
    and (t.status == Ready implies t.remainingMs == t.durationMs)
    and (t.status == Running implies (t.endAt >= t.startedAt and t.remainingMs > 0))
    and (t.status == Paused implies t.remainingMs > 0)
    and (t.status == Ringing implies t.remainingMs == 0)

pure def hasTimer(items: List[Timer], id: int): bool = items.some(t => t.id == id)

pure def uniqueTimerIds(items: List[Timer]): bool =
  items.every(t => items.select(u => u.id == t.id).length() == 1)

pure def timerOf(items: List[Timer], id: int): Timer =
  items.select(t => t.id == id).nthOr(0, noTimer)

pure val idValues = 1.to(25)
pure val durationMsValues = Set(60000, 300000)
pure val deltaMsValues = Set(60000)
pure val atValues = Set(1000, 30000)
pure val nowValues = Set(1000, 30000, 61000, 121000, 400000, 2000000)
pure val labelValues = Set("", "Tea")
```

### Creating a timer adds a ready or running countdown with its label under the limit

```quint
pure val weight_create = 5

pure def canCreate(s: Timers, durationMs: int, at: int): bool =
  s.items.length() < maxTimers and durationMs > 0 and durationMs <= maxDurationMs and at >= 0

pure def create(s: Timers, durationMs: int, autoStart: bool, label: str, at: int): Timers =
  val nextId = s.issued + 1
  val created = {
    id: nextId, durationMs: durationMs, remainingMs: durationMs,
    status: if (autoStart) Running else Ready,
    startedAt: if (autoStart) at else 0,
    endAt: if (autoStart) at + durationMs else 0,
    ringStartedAt: 0, revision: 1, label: label,
  }
  { issued: nextId, items: s.items.append(created) }
```

### Starting, pausing, and resuming preserve remaining time accurately

```quint
pure val weight_pause = 3
pure val weight_resume = 3

pure def canStart(s: Timers, id: int, at: int): bool =
  hasTimer(s.items, id) and timerOf(s.items, id).status == Ready and at >= 0

pure def start(s: Timers, id: int, at: int): Timers =
  { ...s, items: s.items.listMap(t =>
      if (t.id != id) t
      else { ...t, status: Running, startedAt: at, endAt: at + t.durationMs,
        remainingMs: t.durationMs, ringStartedAt: 0, revision: t.revision + 1 }) }

pure def pausedRemaining(t: Timer, now: int): int =
  if (now < t.startedAt) t.endAt - t.startedAt else t.endAt - now

pure def canPause(s: Timers, id: int, now: int): bool =
  hasTimer(s.items, id) and timerOf(s.items, id).status == Running
    and now >= 0 and now < timerOf(s.items, id).endAt
    and timerOf(s.items, id).endAt > timerOf(s.items, id).startedAt

pure def pause(s: Timers, id: int, now: int): Timers =
  { ...s, items: s.items.listMap(t =>
      if (t.id != id) t
      else { ...t, status: Paused, remainingMs: pausedRemaining(t, now), startedAt: 0, endAt: 0, revision: t.revision + 1 }) }

pure def stepPausePreservesRemaining(before: Timers, via: str, after: Timers): bool =
  via == "pause" implies after.items.every(t =>
    (before.items.some(b => b.id == t.id and b.status == Running) and t.status == Paused)
      implies (t.remainingMs > 0 and before.items.some(b => b.id == t.id and t.remainingMs <= b.endAt - b.startedAt)))

pure def canResume(s: Timers, id: int, at: int): bool =
  hasTimer(s.items, id) and timerOf(s.items, id).status == Paused and at >= 0

pure def resume(s: Timers, id: int, at: int): Timers =
  { ...s, items: s.items.listMap(t =>
      if (t.id != id) t
      else { ...t, status: Running, startedAt: at, endAt: at + t.remainingMs, revision: t.revision + 1 }) }
```

### Adding time extends a running or paused timer and restarts a ringing timer

```quint
pure val weight_addTime = 3

pure def canAddTime(s: Timers, id: int, deltaMs: int, at: int): bool =
  hasTimer(s.items, id) and timerOf(s.items, id).status != Ready and deltaMs > 0 and at >= 0

pure def addTime(s: Timers, id: int, deltaMs: int, at: int): Timers =
  { ...s, items: s.items.listMap(t =>
      if (t.id != id) t
      else if (t.status == Running)
        { ...t, endAt: t.endAt + deltaMs, remainingMs: t.remainingMs + deltaMs, revision: t.revision + 1 }
      else if (t.status == Paused)
        { ...t, remainingMs: t.remainingMs + deltaMs, revision: t.revision + 1 }
      else
        { ...t, status: Running, startedAt: at, endAt: at + deltaMs, remainingMs: deltaMs,
          ringStartedAt: 0, revision: t.revision + 1 }) }
```

### A running timer finishes only at or after its end time, and dismissing or resetting returns it to ready

A finished timer rings until the owner dismisses, resets, extends or removes
it: unlike an alarm, it never silences itself, as the phone's own timer
alert does not.

```quint
pure val weight_finish = 5

pure def canFinish(s: Timers, id: int, now: int): bool =
  hasTimer(s.items, id) and timerOf(s.items, id).status == Running and now >= timerOf(s.items, id).endAt

pure def finish(s: Timers, id: int, now: int): Timers =
  { ...s, items: s.items.listMap(t =>
      if (t.id != id) t
      else { ...t, status: Ringing, remainingMs: 0, ringStartedAt: now, revision: t.revision + 1 }) }

pure def stepFinishNeverEarly(before: Timers, via: str, after: Timers): bool =
  via == "finish" implies after.items.every(t =>
    (before.items.some(b => b.id == t.id and b.status == Running) and t.status == Ringing)
      implies before.items.some(b => b.id == t.id and t.ringStartedAt >= b.endAt))

pure def canDismiss(s: Timers, id: int): bool =
  hasTimer(s.items, id) and timerOf(s.items, id).status == Ringing

pure def dismiss(s: Timers, id: int): Timers =
  { ...s, items: s.items.listMap(t =>
      if (t.id != id) t
      else { ...t, status: Ready, remainingMs: t.durationMs, startedAt: 0, endAt: 0,
        ringStartedAt: 0, revision: t.revision + 1 }) }

pure def canReset(s: Timers, id: int): bool =
  hasTimer(s.items, id) and timerOf(s.items, id).status != Ready

pure def reset(s: Timers, id: int): Timers =
  { ...s, items: s.items.listMap(t =>
      if (t.id != id) t
      else { ...t, status: Ready, remainingMs: t.durationMs, startedAt: 0, endAt: 0,
        ringStartedAt: 0, revision: t.revision + 1 }) }

pure def canRemove(s: Timers, id: int): bool = hasTimer(s.items, id)

pure def remove(s: Timers, id: int): Timers =
  { ...s, items: s.items.select(t => t.id != id) }
```

### What a timer has left at a time is its end less that time while it runs, and what it kept otherwise

The device shows a running timer's countdown from the time it is read at,
which the shell passes in; nothing keeps a second clock.

```quint
pure def remainingAt(t: Timer, now: int): int =
  if (t.status != Running) t.remainingMs
  else if (now >= t.endAt) 0
  else if (now < t.startedAt) t.remainingMs
  else t.endAt - now
```

### Reopening after a restart finishes elapsed running timers and updates live remaining times

The agent also wakes at the earliest end of a running timer, zero when none
runs, and sends `finish` at the time it woke for each timer the rules then
allow to finish.

```quint
pure def canReopen(s: Timers, now: int): bool = now >= 0

pure def reopen(s: Timers, now: int): Timers =
  { ...s, items: s.items.listMap(t =>
      if (t.status != Running) t
      else if (now >= t.endAt) { ...t, status: Ringing, remainingMs: 0, ringStartedAt: now }
      else { ...t, remainingMs: if (now < t.startedAt) t.remainingMs else t.endAt - now }) }

pure def nextTimerWake(s: Timers): int =
  s.items.foldl(0, (w, t) =>
    if (t.status != Running) w else if (w == 0 or t.endAt < w) t.endAt else w)
```

### Safety invariants, reachability, and liveness hold for all timers

```quint
pure def alwaysPositiveDuration(s: Timers): bool =
  s.issued >= 0 and s.items.every(t => validTimer(t) and t.id <= s.issued)

pure def alwaysRemainingBounded(s: Timers): bool =
  s.items.every(t => t.remainingMs >= 0 and (t.status == Ringing implies t.remainingMs == 0))

pure def alwaysRunningHasEndAt(s: Timers): bool =
  s.items.every(t => t.status == Running implies t.endAt >= t.startedAt)

pure def alwaysUniqueTimerIds(s: Timers): bool = uniqueTimerIds(s.items)

pure def alwaysBoundedTimers(s: Timers): bool = s.items.length() <= maxTimers

pure def sometimesConcurrentRunning(s: Timers): bool =
  s.items.select(t => t.status == Running).length() >= 2

pure def sometimesRinging(s: Timers): bool = s.items.some(t => t.status == Ringing)

pure def sometimesPausedAndResumed(s: Timers): bool =
  s.items.some(t => t.status == Running and t.revision >= 3)

pure def sometimesExtendedWhileRinging(s: Timers): bool =
  s.items.some(t => t.status == Running and t.endAt - t.startedAt == 60000 and t.revision >= 3)

pure def leadsToRunningTimerEnds(s: Timers, later: Timers): bool =
  s.items.some(t => t.status == Running) implies later.items.every(t => t.status != Running)

pure val fair_finish = "weak"
```

### CLOCK_TIMER starts, pauses, resumes, extends, resets, cancels, dismisses and lists my timers for me

The owner's agent offers `CLOCK_TIMER` to the owner alone, in the general
context. Starting runs a new timer for a number of seconds, and may be told
its label. Each later change uses a timer's id or a label that matches one
active timer, or, when several active timers share the label, the one timer
the change can act on: the running one to pause, the paused one to resume,
the ringing one to dismiss. Without either, it uses the only active timer, or
the one timer the change can act on. Adding time takes a positive number
of seconds. Omitting the amount adds one minute. Listing
reads the timers and changes nothing. Each change files the receipt of its
effect on the timer, as a debt until the keeper returns the proof of the
event it sends to this machine.

```quint
import agent.* from "../kinds/agent"
import actionInput as AI from "../core/actionInput"
type ClockTimerInput = Start({ durationSeconds: AI::MaybeInt, label: AI::MaybeText })
  | Pause({ id: AI::MaybeInt, label: AI::MaybeText })
  | Resume({ id: AI::MaybeInt, label: AI::MaybeText })
  | AddTime({ id: AI::MaybeInt, label: AI::MaybeText, durationSeconds: AI::MaybeInt })
  | Reset({ id: AI::MaybeInt, label: AI::MaybeText })
  | Cancel({ id: AI::MaybeInt, label: AI::MaybeText })
  | Dismiss({ id: AI::MaybeInt, label: AI::MaybeText })
  | ListTimers
pure val keeperKeepsNoProof = "the keeper sends this event and returns its snapshot, not the event's proof"
pure val clockTimer: Action = { name: "CLOCK_TIMER", contexts: Set(C::General), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [
  { name: "timer.start", on: "Start", resource: "clock.timer", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "timer.pause", on: "Pause", resource: "clock.timer", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "timer.resume", on: "Resume", resource: "clock.timer", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "timer.add_time", on: "AddTime", resource: "clock.timer", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "timer.reset", on: "Reset", resource: "clock.timer", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "timer.cancel", on: "Cancel", resource: "clock.timer", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "timer.dismiss", on: "Dismiss", resource: "clock.timer", binding: Unmodeled(keeperKeepsNoProof), commit: Durable } ] }
```

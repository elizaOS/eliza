# Alarms

The owner's alarms, kept by the agent: create, edit, toggle, delete with an
Undo window, ring on time, snooze, dismiss, auto-silence into a missed state,
and recover across restarts. The agent passes the time into every event that
needs it, and works out each next fire time on the device's wall clock: the
next minute of the alarm's hour, on one of its repeat days when it has any.
Each alarm carries the owner's label and the sound it rings with.

## Story: Manage my alarms

> As the owner, I want to create, edit, enable, disable, and undoably delete
> alarms, with valid wall times, repeat days, labels, sounds and snooze
> durations, from the Clock screen or by asking the agent.

### Alarms are bounded and keep valid wall times, repeat masks, snooze lengths, and ringing phases

A wall time and a snooze length are valid exactly when the device's Clock
handoff would admit them, so an alarm kept here and one handed to a device's
own Clock follow one set of bounds; the label's bounds are the handoff's too,
and the agent checks them where a label arrives.

```quint
import undo as U from "../core/undo"
import operations as O from "../agent/deviceActions/operations"

type Phase = Idle | Ringing | Snoozed
type Sound = Radar | Chime | Pulse | Gentle | Classic
type Alarm = {
  id: int, hour: int, minute: int, daysMask: int, enabled: bool,
  snoozeMinutes: int, vibrate: bool, phase: Phase, fireAt: int,
  snoozeUntil: int, missed: bool, revision: int, label: str, sound: Sound,
}
type Alarms = {
  issued: int, items: List[Alarm], hidden: Alarm, hasHidden: bool, undo: U::Undo,
}

pure val maxAlarms = 64
pure val undoWindow = 5000
pure val ringTimeout = 600000

pure val noAlarm: Alarm = {
  id: 0, hour: 0, minute: 0, daysMask: 0, enabled: false,
  snoozeMinutes: defaultSnooze, vibrate: true, phase: Idle, fireAt: 0,
  snoozeUntil: 0, missed: false, revision: 0, label: "", sound: Radar,
}

pure val initial: Alarms = {
  issued: 0, items: List(), hidden: noAlarm, hasHidden: false, undo: U::free,
}

pure def validWall(hour: int, minute: int, daysMask: int, snoozeMinutes: int): bool =
  O::clockTimeAdmitted(hour, minute)
    and 0 <= daysMask and daysMask <= 127
    and O::clockSnoozeAdmitted(snoozeMinutes)

pure def validAlarm(a: Alarm): bool =
  a.id > 0 and validWall(a.hour, a.minute, a.daysMask, a.snoozeMinutes)
    and a.fireAt >= 0 and a.snoozeUntil >= 0 and a.revision >= 0
    and (not(a.enabled) implies a.phase == Idle)
    and (a.phase == Snoozed implies a.snoozeUntil > 0)

pure def hasAlarm(items: List[Alarm], id: int): bool = items.some(a => a.id == id)

pure def uniqueIds(items: List[Alarm]): bool =
  items.every(a => items.select(b => b.id == a.id).length() == 1)

pure def alarmOf(items: List[Alarm], id: int): Alarm =
  items.select(a => a.id == id).nthOr(0, noAlarm)

pure def dueAtOf(a: Alarm): int =
  if (a.phase == Snoozed) a.snoozeUntil else a.fireAt

pure val idValues = Set(1, 2)
pure val hourValues = Set(6, 7)
pure val minuteValues = Set(0, 30)
pure val daysMaskValues = Set(0, 62)
pure val snoozeMinutesValues = Set(5, defaultSnooze)
pure val fireAtValues = Set(1000, 2000)
pure val nextFireAtValues = Set(700000, 900000)
pure val nowValues = Set(500, 1000, 2000, 6000, 7000, 602000)
pure val labelValues = Set("", "Wake")
pure val soundValues = Set(Radar, Chime)
```

### A new alarm snoozes for ten minutes until the owner picks another length

```quint
pure val defaultSnooze = 10
```

### Creating an alarm assigns the next id and schedules it enabled when under the limit

```quint
pure val weight_create = 4

pure def canCreate(s: Alarms, hour: int, minute: int, daysMask: int, snoozeMinutes: int, fireAt: int): bool =
  s.items.length() < maxAlarms and validWall(hour, minute, daysMask, snoozeMinutes) and fireAt > 0
    and (s.hasHidden implies s.hidden.id != s.issued + 1)

pure def create(s: Alarms, hour: int, minute: int, daysMask: int, snoozeMinutes: int, vibrate: bool, label: str, sound: Sound, fireAt: int): Alarms =
  val nextId = s.issued + 1
  val created = {
    id: nextId, hour: hour, minute: minute, daysMask: daysMask, enabled: true,
    snoozeMinutes: snoozeMinutes, vibrate: vibrate, phase: Idle, fireAt: fireAt,
    snoozeUntil: 0, missed: false, revision: 1, label: label, sound: sound,
  }
  { ...s, issued: nextId, items: s.items.append(created) }
```

### Editing an alarm replaces its wall settings, label and sound, clears ringing or snooze state, and bumps its revision

```quint
pure def canUpdate(s: Alarms, id: int, hour: int, minute: int, daysMask: int, snoozeMinutes: int, fireAt: int): bool =
  hasAlarm(s.items, id) and validWall(hour, minute, daysMask, snoozeMinutes) and fireAt >= 0

pure def update(s: Alarms, id: int, hour: int, minute: int, daysMask: int, snoozeMinutes: int, vibrate: bool, label: str, sound: Sound, fireAt: int): Alarms =
  { ...s, items: s.items.listMap(a =>
      if (a.id != id) a
      else { ...a, hour: hour, minute: minute, daysMask: daysMask, snoozeMinutes: snoozeMinutes,
        vibrate: vibrate, label: label, sound: sound, phase: Idle, fireAt: if (a.enabled) fireAt else 0, snoozeUntil: 0, missed: false,
        revision: a.revision + 1 }) }
```

### Toggling an alarm enables it for its next fire time or disables it cleanly to idle

```quint
pure def canToggle(s: Alarms, id: int, on: bool, fireAt: int): bool =
  hasAlarm(s.items, id) and alarmOf(s.items, id).enabled != on and (on implies fireAt > 0)

pure def toggle(s: Alarms, id: int, on: bool, fireAt: int): Alarms =
  { ...s, items: s.items.listMap(a =>
      if (a.id != id) a
      else { ...a, enabled: on, phase: Idle, fireAt: if (on) fireAt else 0,
        snoozeUntil: 0, missed: false, revision: a.revision + 1 }) }
```

### Deleting an alarm holds it for a five-second Undo window before committing removal

Deleting a second alarm while an earlier deletion is still held commits the earlier deletion and holds the newer one.

```quint
pure def canRequestDelete(s: Alarms, id: int, now: int): bool =
  hasAlarm(s.items, id) and now >= 0

pure def requestDelete(s: Alarms, id: int, now: int): Alarms =
  val target = alarmOf(s.items, id)
  { ...s, items: s.items.select(a => a.id != id), hidden: target, hasHidden: true, undo: U::hold(now, undoWindow) }

pure def canUndoDelete(s: Alarms, now: int): bool =
  s.hasHidden and U::canUndo(s.undo, now) and s.items.length() < maxAlarms and not(hasAlarm(s.items, s.hidden.id))

pure def undoDelete(s: Alarms, now: int): Alarms =
  { ...s, items: s.items.append(s.hidden), hidden: noAlarm, hasHidden: false, undo: U::undo(s.undo) }

pure def canCommitDelete(s: Alarms, now: int): bool =
  s.hasHidden and U::canRelease(s.undo, now)

pure def commitDelete(s: Alarms, now: int): Alarms =
  { ...s, hidden: noAlarm, hasHidden: false, undo: U::release(s.undo) }

pure def stepUndoRestoresDeleted(before: Alarms, via: str, after: Alarms): bool =
  via == "undoDelete" implies (before.hasHidden and not(after.hasHidden) and hasAlarm(after.items, before.hidden.id))
```

## Story: Ring, snooze, dismiss, and recover alarms

> As the owner, I want an enabled alarm to ring only at or after its due time,
> snooze for its configured duration, disable a one-off alarm on dismiss while
> advancing a repeating alarm, and surface missed alarms cleanly.

### An enabled alarm rings only once its scheduled or snoozed time has come

It rings within the ten minutes after that time. Where the agent could not
ring it then, because its host was asleep or suspended, it is missed instead
of ringing late.

```quint
pure val weight_trigger = 4

pure def canTrigger(s: Alarms, id: int, now: int): bool =
  hasAlarm(s.items, id) and alarmOf(s.items, id).enabled and alarmOf(s.items, id).phase != Ringing
    and dueAtOf(alarmOf(s.items, id)) > 0 and now >= dueAtOf(alarmOf(s.items, id))
    and now < dueAtOf(alarmOf(s.items, id)) + ringTimeout

pure def trigger(s: Alarms, id: int, now: int): Alarms =
  { ...s, items: s.items.listMap(a =>
      if (a.id != id) a
      else { ...a, phase: Ringing, fireAt: now, snoozeUntil: 0, missed: false }) }

pure def stepTriggerOnlyAtOrAfterDue(before: Alarms, via: str, after: Alarms): bool =
  via == "trigger" implies before.items.some(a => a.enabled and a.phase != Ringing and dueAtOf(a) > 0)
```

### Snoozing a ringing alarm schedules it for its snooze duration in the future

```quint
pure val weight_snooze = 3

pure def canSnooze(s: Alarms, id: int, now: int): bool =
  hasAlarm(s.items, id) and alarmOf(s.items, id).phase == Ringing and now > 0

pure def snooze(s: Alarms, id: int, now: int): Alarms =
  { ...s, items: s.items.listMap(a =>
      if (a.id != id) a
      else { ...a, phase: Snoozed, snoozeUntil: now + a.snoozeMinutes * 60000, revision: a.revision + 1 }) }
```

### Dismissing disables a one-off alarm and advances a repeating alarm to its next occurrence

```quint
pure val weight_dismiss = 4

pure def canDismiss(s: Alarms, id: int, nextFireAt: int, now: int): bool =
  hasAlarm(s.items, id) and alarmOf(s.items, id).phase != Idle and now >= 0
    and (alarmOf(s.items, id).daysMask > 0 implies nextFireAt > now)

pure def dismiss(s: Alarms, id: int, nextFireAt: int, now: int): Alarms =
  { ...s, items: s.items.listMap(a =>
      if (a.id != id) a
      else if (a.daysMask == 0)
        { ...a, enabled: false, phase: Idle, fireAt: 0, snoozeUntil: 0, missed: false, revision: a.revision + 1 }
      else
        { ...a, enabled: true, phase: Idle, fireAt: nextFireAt, snoozeUntil: 0, missed: false, revision: a.revision + 1 }) }

pure def stepDismissOneOffDisables(before: Alarms, via: str, after: Alarms): bool =
  via == "dismiss" implies after.items.every(a =>
    (before.items.some(b => b.id == a.id and b.phase != Idle and b.daysMask == 0) and a.phase == Idle)
      implies not(a.enabled))
```

### A ringing alarm that goes unanswered for ten minutes auto-silences and is marked missed

So does an enabled alarm ten minutes past its scheduled or snoozed time that
never rang, which settles the same way.

```quint
pure val weight_autoSilence = 3

pure def timedOutAt(a: Alarm, now: int): bool =
  (a.phase == Ringing and now >= a.fireAt + ringTimeout)
    or (a.enabled and a.phase != Ringing and dueAtOf(a) > 0 and now >= dueAtOf(a) + ringTimeout)

pure def canAutoSilence(s: Alarms, id: int, nextFireAt: int, now: int): bool =
  hasAlarm(s.items, id) and timedOutAt(alarmOf(s.items, id), now)
    and (alarmOf(s.items, id).daysMask > 0 implies nextFireAt > now)

pure def autoSilence(s: Alarms, id: int, nextFireAt: int, now: int): Alarms =
  { ...s, items: s.items.listMap(a =>
      if (a.id != id) a
      else if (a.daysMask == 0)
        { ...a, enabled: false, phase: Idle, fireAt: 0, snoozeUntil: 0, missed: true, revision: a.revision + 1 }
      else
        { ...a, enabled: true, phase: Idle, fireAt: nextFireAt, snoozeUntil: 0, missed: true, revision: a.revision + 1 }) }

pure def canAckMissed(s: Alarms, id: int): bool =
  hasAlarm(s.items, id) and alarmOf(s.items, id).missed

pure def ackMissed(s: Alarms, id: int): Alarms =
  { ...s, items: s.items.listMap(a => if (a.id != id) a else { ...a, missed: false }) }
```

### Reopening after a restart clears pending Undo and settles timed-out rings and missed alarms without double-firing

Timed-out repeating alarms settle to `Idle` with `fireAt: 0` so they never double-fire on restart; `reschedule` arms their next future fire time while preserving `missed`.

```quint
pure def reopen(s: Alarms, now: int): Alarms =
  { ...s, hidden: noAlarm, hasHidden: false, undo: U::free,
    items: s.items.listMap(a =>
      if (timedOutAt(a, now))
        { ...a, enabled: a.daysMask > 0, phase: Idle, fireAt: 0, snoozeUntil: 0, missed: true }
      else a) }

pure def canReschedule(s: Alarms, id: int, nextFireAt: int, now: int): bool =
  hasAlarm(s.items, id) and alarmOf(s.items, id).enabled and alarmOf(s.items, id).daysMask > 0
    and alarmOf(s.items, id).phase == Idle and alarmOf(s.items, id).fireAt == 0
    and now >= 0 and nextFireAt > now

pure def reschedule(s: Alarms, id: int, nextFireAt: int, now: int): Alarms =
  { ...s, items: s.items.listMap(a =>
      if (a.id != id) a
      else { ...a, fireAt: nextFireAt }) }
```

### An alarm waiting to ring moves to its wall time in the agent's new time zone

An alarm is set for a time of day. When the agent's time zone changes, it
works out again when each waiting alarm next rings where it now is.
A ringing or snoozed alarm keeps its time, and one whose time has already
come rings. A time of day the clocks skip that night rings as much later as
they skip, as Android's alarm scheduler and the phone ring it.

```quint
pure def canRezone(s: Alarms, id: int, fireAt: int, now: int): bool =
  hasAlarm(s.items, id) and alarmOf(s.items, id).enabled and alarmOf(s.items, id).phase == Idle
    and now >= 0 and alarmOf(s.items, id).fireAt > now and fireAt > now
    and fireAt != alarmOf(s.items, id).fireAt

pure def rezone(s: Alarms, id: int, fireAt: int, now: int): Alarms =
  { ...s, items: s.items.listMap(a => if (a.id != id) a else { ...a, fireAt: fireAt }) }
```

### The agent wakes when an alarm comes due, when a ring times out, and when a held deletion's Undo window ends

A ringing alarm's next instant is the end of its ten minutes; an enabled
alarm's is its scheduled or snoozed time; a deletion held for Undo ends at
its window. Zero means there is nothing to wake for. At each wake the agent
sends, at the time it woke, every event the rules then allow among
`trigger`, `autoSilence`, `commitDelete`, `reschedule` and `rezone`.

```quint
pure def earlierWake(a: int, b: int): int =
  if (a == 0) b else if (b == 0) a else if (a <= b) a else b

pure def wakeOf(a: Alarm): int =
  if (a.phase == Ringing) a.fireAt + ringTimeout
  else if (a.enabled and dueAtOf(a) > 0) dueAtOf(a)
  else 0

pure def nextWake(s: Alarms): int =
  s.items.foldl(if (s.hasHidden and s.undo.holding == U::Held) s.undo.until else 0, (w, a) => earlierWake(w, wakeOf(a)))

pure def lawEarlierWakeIsTheSoonerOfTwo(a: int, b: int): bool =
  val w = earlierWake(a, b)
  (a > 0 and b > 0) implies (w <= a and w <= b and (w == a or w == b))
```

### Safety invariants hold in every reachable state

```quint
pure def alwaysValidAlarmTimes(s: Alarms): bool =
  s.issued >= 0 and s.items.every(a => validAlarm(a) and a.id <= s.issued)
    and (s.hasHidden implies (validAlarm(s.hidden) and s.hidden.id <= s.issued))

pure def alwaysUniqueIds(s: Alarms): bool =
  uniqueIds(s.items) and (s.hasHidden implies not(hasAlarm(s.items, s.hidden.id)))

pure def alwaysBoundedCount(s: Alarms): bool = s.items.length() <= maxAlarms

pure def alwaysDisabledAlarmNeverRings(s: Alarms): bool =
  s.items.every(a => not(a.enabled) implies a.phase == Idle)

pure def alwaysRingingOnlyWhenEnabled(s: Alarms): bool =
  s.items.every(a => a.phase == Ringing implies a.enabled)

pure def alwaysSnoozedHasFutureTarget(s: Alarms): bool =
  s.items.every(a => a.phase == Snoozed implies a.snoozeUntil > 0)
```

### Ringing, snoozing, missing, repeating dismissal, and undoable delete are reachable, and ringing settles

```quint
pure def sometimesRinging(s: Alarms): bool = s.items.some(a => a.phase == Ringing)

pure def sometimesSnoozed(s: Alarms): bool = s.items.some(a => a.phase == Snoozed)

pure def sometimesMissed(s: Alarms): bool = s.items.some(a => a.missed)

pure def sometimesRepeatingDismissed(s: Alarms): bool =
  s.items.some(a => a.daysMask > 0 and a.enabled and a.phase == Idle and a.revision >= 2)

pure def sometimesDeletedAndUndone(s: Alarms): bool = s.undo.holding == U::Undone and s.items.length() > 0

pure def leadsToRingingSettles(s: Alarms, later: Alarms): bool =
  s.items.some(a => a.phase == Ringing) implies later.items.every(a => a.phase != Ringing)

pure val fair_dismiss = "weak"
pure val fair_autoSilence = "weak"
```

### CLOCK_ALARM creates, changes, rings off, deletes and lists my alarms for me

The owner's agent offers `CLOCK_ALARM` to the owner alone, in the general
context. It creates an alarm at an hour, and may be told its minute, repeat
days, label and snooze length. With no days the alarm rings once. An update
uses the alarm's id, or the only alarm when there is one, and treats its
label and time as the new values. To toggle, snooze, dismiss or delete,
an id identifies the alarm. A label, a time, or both must match one alarm
when there is no id. With none of those, it uses the only alarm, or for
snooze and dismiss, the only ringing alarm if there is one. Listing reads
the alarms and changes nothing. Each change files the receipt of its effect
on the alarm. The keeper sends the change's event to this machine and keeps
the state it leads to, but returns its snapshot, not the event's proof, so
each effect is filed as a debt until it does.

```quint
import agent.* from "../kinds/agent"
import actionInput as AI from "../core/actionInput"
type ClockAlarmInput = Create({ hour: AI::MaybeInt, minute: AI::MaybeInt, days: AI::MaybeTexts, label: AI::MaybeText, snoozeMinutes: AI::MaybeInt })
  | Update({ id: AI::MaybeInt, hour: AI::MaybeInt, minute: AI::MaybeInt, days: AI::MaybeTexts, label: AI::MaybeText, snoozeMinutes: AI::MaybeInt })
  | Toggle({ id: AI::MaybeInt, hour: AI::MaybeInt, minute: AI::MaybeInt, label: AI::MaybeText, enabled: AI::MaybeFlag })
  | Snooze({ id: AI::MaybeInt, hour: AI::MaybeInt, minute: AI::MaybeInt, label: AI::MaybeText })
  | Dismiss({ id: AI::MaybeInt, hour: AI::MaybeInt, minute: AI::MaybeInt, label: AI::MaybeText })
  | Delete({ id: AI::MaybeInt, hour: AI::MaybeInt, minute: AI::MaybeInt, label: AI::MaybeText })
  | ListAlarms
pure val keeperKeepsNoProof = "the keeper sends this event and returns its snapshot, not the event's proof"
pure val clockAlarm: Action = { name: "CLOCK_ALARM", contexts: Set(C::General), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [
  { name: "alarm.create", on: "Create", resource: "clock.alarm", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "alarm.update", on: "Update", resource: "clock.alarm", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "alarm.toggle", on: "Toggle", resource: "clock.alarm", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "alarm.snooze", on: "Snooze", resource: "clock.alarm", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "alarm.dismiss", on: "Dismiss", resource: "clock.alarm", binding: Unmodeled(keeperKeepsNoProof), commit: Durable },
  { name: "alarm.delete", on: "Delete", resource: "clock.alarm", binding: Unmodeled(keeperKeepsNoProof), commit: Durable } ] }
```

# Clock

The owner's Clock: [Alarms](./alarms.md), [Timers](./timers.md),
[Stopwatch](./stopwatch.md) and [World Clock](./world.md), with the
[Undo](../core/undo.md) window an alarm's deletion is held in.

The agent keeps the alarms, timers and world cities, one copy of each, under
its state directory, and the owner changes them from the device's Clock
screen or by asking the agent. Each is written whole or not at all; one of
these kept files the agent cannot read is set aside beside it, and Clock
starts without it rather than keeping the agent from starting. When a host
supplies a snapshot to import, the agent saves only the parts it does not yet
keep. An unreadable snapshot stops import. Once all three parts are saved,
the agent opens its saved state without reading the snapshot file. The agent's Clock actions are
`CLOCK_ALARM`, `CLOCK_TIMER` and `CLOCK_WORLD`, and its `CLOCK_CONTEXT`
provider tells the model the device's local time, what is ringing, the
alarms, the running timers and the pinned cities; only the owner reaches
them. The device reads the three from the agent's `/api/clock` routes and
changes them by sending the agent an event the rules allow, without the
time: the agent passes in the time it received the event, and each next fire
time on the wall clock of the device's time zone, which the host gives the
agent when it starts it. The agent wakes when an alarm or timer comes due,
and posts a notice of each alarm or timer that starts ringing, or that an
imported snapshot holds ringing, opening Clock, and withdraws it once
it stops, after a restart too. After each change it
keeps, whether the device, the agent or the time made it, the agent
publishes `clock:state-updated`. The device re-reads the Clock when it
starts, when it comes back to the front, and on each such event, so a timer
cancelled or an alarm set in chat changes Home, Clock and the device's own
deadlines at once. The device keeps the stopwatch and this screen.

This spec owns the screen's navigation between its four tabs, the editor or
picker sheet over it, Back priority, and the ringing alert priority between
alarms and timers. Before Clock has its first answer, it shows its row of
tabs, never a blank screen.

## Story: Move between Clock tabs and sheets

> As the owner, I want to switch cleanly between Alarms, Timers, Stopwatch and
> World Clock, open one editor sheet at a time, and have Back close the sheet
> before leaving Clock.

### Clock holds its active tab, the sheet showing over it, any ringing alarm or timer, and whether alert audio is active

```quint
type Tab = Alarms | Timers | Stopwatch | World
type Sheet = NoSheet | NewAlarm | EditAlarm({ alarmId: int }) | NewTimer | AddCity
type AlertKind = NoAlert | AlarmRing({ id: int }) | TimerRing({ id: int })
type ClockView = {
  tab: Tab, sheet: Sheet, ringingAlarm: int, ringingTimer: int, soundOn: bool, muted: bool,
}

pure val initial: ClockView = {
  tab: Alarms, sheet: NoSheet, ringingAlarm: 0, ringingTimer: 0, soundOn: false, muted: false,
}

pure val tabValues = Set(Alarms, Timers, Stopwatch, World)
pure val sheetValues = Set(NoSheet, NewAlarm, EditAlarm({ alarmId: 1 }), NewTimer, AddCity)
pure val alarmIdValues = Set(0, 1, 2)
pure val timerIdValues = Set(0, 1, 2)
```

### Switching tabs happens when no sheet is open

```quint
pure def canSelectTab(s: ClockView, tab: Tab): bool = s.sheet == NoSheet and tab != s.tab

pure def selectTab(s: ClockView, tab: Tab): ClockView = { ...s, tab: tab }
```

### One sheet opens at a time, and editing an alarm requires a positive alarm id

```quint
pure def validSheet(sheet: Sheet): bool = match sheet {
  | EditAlarm(e) => e.alarmId > 0
  | _ => true
}

pure def canOpenSheet(s: ClockView, sheet: Sheet): bool =
  s.sheet == NoSheet and sheet != NoSheet and validSheet(sheet)

pure def openSheet(s: ClockView, sheet: Sheet): ClockView = { ...s, sheet: sheet }

pure def canCloseSheet(s: ClockView): bool = s.sheet != NoSheet

pure def closeSheet(s: ClockView): ClockView = { ...s, sheet: NoSheet }
```

### Back closes an open sheet before leaving Clock

```quint
pure def canBack(s: ClockView): bool = s.sheet != NoSheet

pure def back(s: ClockView): ClockView = { ...s, sheet: NoSheet }

pure def stepBackClosesSheet(before: ClockView, via: str, after: ClockView): bool =
  via == "back" implies (before.sheet != NoSheet and after.sheet == NoSheet)
```

### An edit-alarm sheet always names a positive alarm id

```quint
pure def alwaysValidEditAlarmSheet(s: ClockView): bool = validSheet(s.sheet)
```

## Story: Hear and prioritize ringing alerts

> As the owner, I want a ringing alarm to take priority over a ringing timer,
> alert audio to play only while something is ringing and unmuted, and muting
> to silence only the current ring.

The device keeps the next enabled alarm and each running timer while Clock
is closed. Pausing, editing, deleting and dismissing update those deadlines.
Its scheduler is the `clock` Android module, reached through the
`ElizaClockAlerts` bridge: it is given each enabled alarm at its due time,
each running or ringing timer, and every alarm and timer the agent keeps, so
it drops a deadline the agent no longer has. It keeps them sealed on the
device and arms them again after a restart or an update; a kept set it
cannot read is dropped, and the next set the agent gives arms them again.
Each alarm comes with the agent's time zone, and the device rings a repeating
alarm again on its next day on that zone's wall clock, so the device and the
agent ring it at the same instant wherever the phone is. It rings an alarm
or timer the agent says is ringing even when it never armed it, repeats the
sound until the owner opens or dismisses the notice, and, as the agent does,
never rings an alarm ten minutes or more after its due time.
Tapping a posted notice opens its Clock tab and selects the matching ringing
alert within its kind. If an alarm has priority, a tapped timer opens after
the alarm settles. Clock shows when the device's notification or exact alarm
access limits delivery.

### A ringing alarm takes priority over a ringing timer

```quint
pure def activeAlert(s: ClockView): AlertKind =
  if (s.ringingAlarm > 0) AlarmRing({ id: s.ringingAlarm })
  else if (s.ringingTimer > 0) TimerRing({ id: s.ringingTimer })
  else NoAlert

pure def lawAlarmRingPriority(s: ClockView, alarmId: int, timerId: int): bool =
  alarmId > 0 implies activeAlert({ ...s, ringingAlarm: alarmId, ringingTimer: timerId }) == AlarmRing({ id: alarmId })
```

### Syncing ringing alerts updates playback and clears mute when a new ring starts or all rings end

```quint
pure def hasAlert(alarmId: int, timerId: int): bool = alarmId > 0 or timerId > 0

pure def canSyncAlerts(s: ClockView, alarmId: int, timerId: int): bool =
  alarmId >= 0 and timerId >= 0 and (alarmId != s.ringingAlarm or timerId != s.ringingTimer)

pure def syncAlerts(s: ClockView, alarmId: int, timerId: int): ClockView =
  val ringing = hasAlert(alarmId, timerId)
  val freshRing = (alarmId > 0 and alarmId != s.ringingAlarm) or (timerId > 0 and timerId != s.ringingTimer)
  val nextMuted = if (not(ringing) or freshRing) false else s.muted
  { ...s, ringingAlarm: alarmId, ringingTimer: timerId, muted: nextMuted, soundOn: ringing and not(nextMuted) }
```

### Muting silences alert audio while keeping the alert visible

```quint
pure def canMuteAlert(s: ClockView): bool = hasAlert(s.ringingAlarm, s.ringingTimer) and not(s.muted)

pure def muteAlert(s: ClockView): ClockView = { ...s, muted: true, soundOn: false }
```

### Alert ids are never negative, and audio or mute state holds only while an alert is ringing

```quint
pure def alwaysValidAlertIds(s: ClockView): bool = s.ringingAlarm >= 0 and s.ringingTimer >= 0

pure def alwaysSoundOnlyWhenRinging(s: ClockView): bool =
  s.soundOn implies (hasAlert(s.ringingAlarm, s.ringingTimer) and not(s.muted))

pure def alwaysMutedOnlyWhenRinging(s: ClockView): bool =
  s.muted implies hasAlert(s.ringingAlarm, s.ringingTimer)
```

### Every tab, sheet, ringing priority, and muted state is reachable

```quint
pure def sometimesAlarmsTab(s: ClockView): bool = s.tab == Alarms
pure val eval_witness_sometimesAlarmsTab = (("selectTab", Timers), ("selectTab", Alarms))

pure def sometimesTimersTab(s: ClockView): bool = s.tab == Timers
pure val eval_witness_sometimesTimersTab = ("selectTab", Timers)

pure def sometimesStopwatchTab(s: ClockView): bool = s.tab == Stopwatch
pure val eval_witness_sometimesStopwatchTab = ("selectTab", Stopwatch)

pure def sometimesWorldTab(s: ClockView): bool = s.tab == World

pure def sometimesNoSheet(s: ClockView): bool = s.sheet == NoSheet
pure val eval_witness_sometimesNoSheet = (("openSheet", NewAlarm), "closeSheet")

pure def sometimesNewAlarm(s: ClockView): bool = s.tab == Alarms and s.sheet == NewAlarm
pure val eval_witness_sometimesNewAlarm = ("openSheet", NewAlarm)

pure def sometimesEditingAlarm(s: ClockView): bool =
  val sh = s.sheet
  match sh {
    | EditAlarm(e) => e.alarmId > 0
    | _ => false
  }

pure def sometimesNewTimer(s: ClockView): bool = s.tab == Timers and s.sheet == NewTimer
pure val eval_witness_sometimesNewTimer = (("selectTab", Timers), ("openSheet", NewTimer))

pure def sometimesAddCity(s: ClockView): bool = s.tab == World and s.sheet == AddCity
pure val eval_witness_sometimesAddCity = (("selectTab", World), ("openSheet", AddCity))

pure def sometimesAlarmPriorityOverTimer(s: ClockView): bool =
  s.ringingAlarm > 0 and s.ringingTimer > 0 and activeAlert(s) == AlarmRing({ id: s.ringingAlarm })

pure def sometimesMutedAlert(s: ClockView): bool = s.muted and not(s.soundOn)
```

### The owner's Clock is offered to the owner in the Clock context

The device's local time, the alarms ringing or coming up, the running timers
and the pinned world clock cities are offered to the owner, in the `clock`
context the Clock plugin registers.

```quint
import agent.* from "../kinds/agent"
pure val clockContextProvider: Provider = { name: "CLOCK_CONTEXT", contexts: Set(), ownContexts: Set("clock"), role: Z::Owner, ownerOnly: false }
```

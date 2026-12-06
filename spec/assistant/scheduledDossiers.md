# Scheduled dossiers

The daily dossier is a managed scheduled task that prepares the owner's
day. It fires automatically at most once per owner day, and only after the
owner was actually active that day: the owner's device reports a
foreground or unlock signal, the server authenticates it as the owner's,
and the signal is admitted against the dossier's control state. The
control state is written in the same conditional write as each edit,
dismissal or reopening of the task, and the automatic fire
consumes the admission in the same claim that fires it. A manual refresh
or a read consumes nothing.

The owner day is the civil day in the owner's zone with its own boundary
minute: activity before the boundary counts for the day before. Times
here are minutes on the owner's clock, and days are numbered from 1.
When the owner's clock moves to another zone, the stored times are
renumbered onto the new clock, so a day already consumed stays the day
of its fire under the new numbering. The clock and last fire are kept
with the control state, so a retry reads the same clock and fire together.
This spec owns when the daily digest fires; [hosted digests](../workflow/hostedDigest.md)
own its delivery and the offer of a missed run.

## Story: Prepare my day once, after I am up

> As an owner, I want my daily dossier ready once a day after I first use
> my device, never fired by a signal that was not mine, and never twice
> for the same day.

### A change of the dossier's control starts a new generation and drops any admission

The dossier is enabled unless its trigger is manual or the task was
dismissed. Turning it on or off, changing the day boundary, or reopening
a finished task starts a new generation from now. The admission of the
old generation is dropped, and the last consumed day is kept.

```quint
pure val dayMinutes = 1440
type DossierControl = { dossierOn: bool, generation: int, enabledAt: int, boundary: int, admittedDay: int, admittedAt: int, consumedDay: int, now: int, fires: int }
type DossierSnapshot = { control: DossierControl, clockZone: str, clockOffset: int, lastFireEpoch: int }
pure val initial: DossierSnapshot = {
  control: { dossierOn: false, generation: 0, enabledAt: 0, boundary: 0, admittedDay: 0, admittedAt: 0, consumedDay: 0, now: 0, fires: 0 },
  clockZone: "", clockOffset: 0, lastFireEpoch: -1 }
pure def ownerDay(at: int, boundary: int): int = (at + dayMinutes - boundary) / dayMinutes
pure val boundaryValues = Set(0, 360)
pure def canSetDossierControl(s: DossierSnapshot, turnOn: bool, boundary: int, reopened: bool): bool =
  boundary >= 0 and boundary < dayMinutes and (s.control.generation == 0 or turnOn != s.control.dossierOn or boundary != s.control.boundary or reopened)
pure def setDossierControl(s: DossierSnapshot, turnOn: bool, boundary: int, reopened: bool): DossierSnapshot =
  { ...s, control: { ...s.control, dossierOn: turnOn, boundary: boundary, generation: s.control.generation + 1, enabledAt: s.control.now, admittedDay: 0, admittedAt: 0 } }
pure val minutesValues = Set(60, 600, 1440)
pure def canPassTime(s: DossierSnapshot, minutes: int): bool = minutes > 0
pure def passTime(s: DossierSnapshot, minutes: int): DossierSnapshot = { ...s, control: { ...s.control, now: s.control.now + minutes } }
pure def alwaysTimeIsOrdered(s: DossierSnapshot): bool = {
  val c = s.control
  c.now >= 0 and c.enabledAt >= 0 and c.enabledAt <= c.now and c.boundary >= 0 and c.boundary < dayMinutes and c.consumedDay >= 0
}
```

### Only the owner's own foreground or unlock activity is admitted, once per owner day

The activity must be authenticated as the owner's, be a foreground or
unlock signal, arrive while the dossier is enabled and not before its
generation began, and fall on an owner day later than both the consumed
day and any day already admitted.

```quint
type ActivityKind = ForegroundActivity | UnlockActivity | OtherActivity
pure def canAdmitActivity(s: DossierSnapshot, fromOwner: bool, kind: ActivityKind): bool = {
  val c = s.control
  c.dossierOn and fromOwner and kind != OtherActivity and c.now >= c.enabledAt and
  ownerDay(c.now, c.boundary) > c.consumedDay and ownerDay(c.now, c.boundary) > c.admittedDay
}
pure def admitActivity(s: DossierSnapshot, fromOwner: bool, kind: ActivityKind): DossierSnapshot =
  { ...s, control: { ...s.control, admittedDay: ownerDay(s.control.now, s.control.boundary), admittedAt: s.control.now } }
pure def alwaysAdmissionMatchesItsControl(s: DossierSnapshot): bool = {
  val c = s.control
  c.admittedDay != 0 implies (c.dossierOn and c.admittedAt >= c.enabledAt and c.admittedAt <= c.now and ownerDay(c.admittedAt, c.boundary) == c.admittedDay and c.admittedDay > c.consumedDay)
}
```

### A move of the owner's clock renumbers the stored times onto the new clock

When the owner's clock moves to a different zone, the kept clock times
shift by the offset change. The consumed day is the owner day of the last
fire at its actual instant in the destination zone. An admission keeps
the day of its activity under the new numbering while that day is later
than the consumed day. Otherwise the admission is dropped. A record from
before the fire instant was kept retains its consumed day until a new
fire records an instant. A daylight-saving change in the same zone keeps
the consumed day and any waiting admission.

```quint
pure val zoneValues = Set("West", "East")
pure val offsetValues = Set(-60, 0, 60)
pure val fireWallValues = Set(0, 600, 1440)
pure def nonnegative(minute: int): int = if (minute >= 0) minute else 0
pure def canReadDossierClock(s: DossierSnapshot, zone: str, offset: int, fireWall: int): bool =
  zone != "" and fireWall >= 0 and (s.clockZone != zone or s.clockOffset != offset)
pure def readDossierClock(s: DossierSnapshot, zone: str, offset: int, fireWall: int): DossierSnapshot = {
  val clock = { ...s, clockZone: zone, clockOffset: offset }
  val c = s.control
  val delta = offset - s.clockOffset
  val consumed = if (s.lastFireEpoch < 0 or c.consumedDay == 0) c.consumedDay else ownerDay(fireWall, c.boundary)
  val admittedAt = nonnegative(c.admittedAt + delta)
  val admittedDay = ownerDay(admittedAt, c.boundary)
  val keepAdmission = c.admittedDay != 0 and admittedDay > consumed
  if (s.clockZone == "" or s.clockZone == zone) clock
  else
    { ...clock, control: { ...c, now: nonnegative(c.now + delta), enabledAt: nonnegative(c.enabledAt + delta), consumedDay: consumed,
      admittedAt: if (keepAdmission) admittedAt else 0, admittedDay: if (keepAdmission) admittedDay else 0 } }
}
```

### The dossier fires automatically only on the day of a current admission, and consumes it

The same write keeps the last firing instant. If an admission survives
an interrupted attempt to fire, another activity from the owner can
finish it on its day.

```quint
pure val epochValues = Set(0, 60, 600, 1440, 1500, 2880)
pure def canFireDossier(s: DossierSnapshot, epoch: int): bool = {
  val c = s.control
  epoch >= 0 and epoch > s.lastFireEpoch and c.dossierOn and c.admittedDay != 0 and c.admittedDay == ownerDay(c.now, c.boundary) and c.admittedAt <= c.now
}
pure def fireDossier(s: DossierSnapshot, epoch: int): DossierSnapshot =
  { ...s, lastFireEpoch: epoch, control: { ...s.control, consumedDay: s.control.admittedDay, admittedDay: 0, admittedAt: 0, fires: s.control.fires + 1 } }
pure def stepFiresOncePerOwnerDay(before: DossierSnapshot, via: str, after: DossierSnapshot): bool =
  (via == "readDossierClock" or after.control.consumedDay >= before.control.consumedDay) and
  (if (via == "fireDossier") after.control.consumedDay > before.control.consumedDay and after.lastFireEpoch > before.lastFireEpoch
    else after.lastFireEpoch == before.lastFireEpoch)
```

### A dossier can fire on two days, and a control change can drop a pending admission

```quint
pure def sometimesFiredOnTwoDays(s: DossierSnapshot): bool = s.control.fires == 2
pure def sometimesAdmissionDroppedByControlChange(s: DossierSnapshot): bool =
  s.control.generation >= 2 and s.control.dossierOn and s.control.admittedDay == 0 and s.control.consumedDay == 0 and s.control.now > s.control.enabledAt
pure def sometimesDisabledAfterFiring(s: DossierSnapshot): bool = not(s.control.dossierOn) and s.control.consumedDay > 0
```

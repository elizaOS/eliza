# The listener

The always-on [wake listener](../../os/voice/listener.md) of a device
image, as the device's screen shows it. The listener is part of the image,
not of the screen: it is turned on only in its own consent screen, holds
the microphone only with the owner's consent and a fresh lease on the
microphone indicator, and wakes the agent when it hears it named. The
screen reads its status and can pause it or turn it off. On stock Android
there is no listener.

## Story: See and control the listener

> As the owner, I want to see whether the phone is listening, pause it or
> turn it off from the phone's settings, and be told plainly when it may still be
> listening.

### The screen keeps whether this is a listener image, its read of the listener's status and the last report, an action in flight, a lost indicator, and a stop it could not confirm

The listener reports whether it is on, holds the microphone, has the
owner's consent, has a fresh indicator lease, lost its indicator, or is
paused. The screen shows the corresponding reason beside the Listening switch.

```quint
import read as Rd from "../../core/read"

type Report = { on: bool, mic: bool, consent: bool, fresh: bool, lost: bool, paused: bool, reason: str }
type Act = NoAct | Pausing | TurningOff
type Listener = { image: bool, reads: Rd::Read, consentScreen: Rd::Read, report: Report, known: bool, acting: Act, lost: bool, mayBeOn: bool }

pure val quietReport: Report = { on: false, mic: false, consent: false, fresh: false, lost: false, paused: false, reason: "" }

pure val initial: Listener =
  { image: false, reads: Rd::unread, consentScreen: Rd::unread, report: quietReport, known: false, acting: NoAct, lost: false, mayBeOn: false }

type Effect = ReadStatus({ ticket: int }) | Pause({ pausing: int }) | TurnOff({ stopping: int }) | OpenConsent({ opening: int })

type Asked = { state: Listener, out: List[Effect] }

pure val reportValues: Set[Report] =
  Set(quietReport)
    .union(Set({ ...quietReport, on: true, mic: true, consent: true, fresh: true }))
    .union(Set({ ...quietReport, on: true, consent: true, fresh: true, paused: true }))
    .union(Set({ ...quietReport, on: true, consent: true, lost: true }))
    .union(Set({ ...quietReport, on: true, mic: true, consent: true }))
    .union(Set({ ...quietReport, on: true, consent: true }))
pure val ticketValues = Set(1, 2, 3, 4)
pure val openingValues = ticketValues
```

### The screen shows the listener as unavailable, unknown, off, listening, waiting, paused, stopped for a lost indicator, or "The microphone may be on"

Listening is shown only when the listener holds the microphone with the
owner's consent and a fresh indicator lease; a listener that holds it
without them is shown as possibly on.

```quint
type Shown = Unavailable | Unknown | Off | Listening | Waiting | Paused | IndicatorLost | MayBeOn

pure def shown(l: Listener): Shown =
  if (l.mayBeOn) MayBeOn
  else if (not(l.image)) Unavailable
  else if (l.known and l.report.mic and not(l.report.consent and l.report.fresh and not(l.report.paused))) MayBeOn
  else if (l.lost) IndicatorLost
  else if (l.reads.status == Rd::Failed) Unavailable
  else if (not(l.known)) Unknown
  else if (not(l.report.on)) Off
  else if (l.report.paused) Paused
  else if (l.report.mic and l.report.consent and l.report.fresh) Listening
  else if (l.report.mic) MayBeOn
  else Waiting

pure def alwaysListeningIsShownOnlyWithConsentAndAFreshLease(l: Listener): bool =
  shown(l) == Listening implies (l.report.mic and l.report.consent and l.report.fresh and not(l.lost) and l.image)
```

### Only a listener image has a listener

```quint
pure def canAdmit(l: Listener, image: bool): bool = l.image != image

pure def admit(l: Listener, image: bool): Listener = { ...l, image: image }
```

### The screen reads the status when Privacy is opened or returns to the foreground, never during a stop, and shows only the newest answer

When Privacy leaves the foreground, the screen retires its status read. An
explicit stop in flight still settles, and its warning is available on
Settings' first page. The warning opens Android settings.

```quint
pure def canRefresh(l: Listener): bool = l.image and l.acting == NoAct and l.reads.status != Rd::Loading

pure def refresh(l: Listener): Asked =
  val reads = Rd::ask(l.reads)
  { state: { ...l, reads: reads, known: false }, out: List(ReadStatus({ ticket: reads.ticket })) }

pure def canLeave(l: Listener): bool =
  l.acting == NoAct and (l.known or l.reads.status != Rd::Idle)

pure def leave(l: Listener): Listener =
  { ...l, known: false, reads: { ...l.reads, status: Rd::Idle } }

pure def canAnswered(l: Listener, ticket: int, report: Report): bool = Rd::canAnswer(l.reads, ticket)

pure def answered(l: Listener, ticket: int, report: Report): Listener =
  { ...l, reads: Rd::answer(l.reads, true), report: report, known: true, lost: l.lost or report.lost,
    mayBeOn: if (l.acting != NoAct) report.mic else l.mayBeOn, acting: NoAct }

pure def canFailed(l: Listener, ticket: int): bool = Rd::canAnswer(l.reads, ticket)

pure def failed(l: Listener, ticket: int): Listener =
  { ...l, reads: Rd::answer(l.reads, false), known: l.acting != NoAct and l.known, mayBeOn: l.mayBeOn or l.acting != NoAct, acting: NoAct }

pure def alwaysAnActionAwaitsItsOwnAnswer(l: Listener): bool =
  l.acting != NoAct implies l.reads.status == Rd::Loading
```

### The screen can pause the listener or turn it off, and never turns it on

Turning it back on, or resuming it, happens only in the listener's own
screen. Choosing the off switch's on position or opening Listening
settings asks Android to open that screen. Only the newest handoff's
answer says whether it opened. What the screen shows of listening changes
only with what the listener reports.

```quint
pure def canPause(l: Listener): bool = l.image and l.acting == NoAct and l.consentScreen.status != Rd::Loading and l.known and l.report.mic

pure def pause(l: Listener): Asked =
  val reads = Rd::ask(l.reads)
  { state: { ...l, reads: reads, acting: Pausing }, out: List(Pause({ pausing: reads.ticket })) }

pure def canTurnOff(l: Listener): bool = l.image and l.acting == NoAct and l.consentScreen.status != Rd::Loading and (l.mayBeOn or (l.known and l.report.on))

pure def turnOff(l: Listener): Asked =
  val reads = Rd::ask(l.reads)
  { state: { ...l, reads: reads, acting: TurningOff }, out: List(TurnOff({ stopping: reads.ticket })) }

pure def canOpenConsent(l: Listener): bool =
  l.image and l.acting == NoAct and l.consentScreen.status != Rd::Loading

pure def openConsent(l: Listener): Asked =
  val consentScreen = Rd::ask(l.consentScreen)
  { state: { ...l, consentScreen: consentScreen }, out: List(OpenConsent({ opening: consentScreen.ticket })) }

pure def canConsentAnswer(l: Listener, opening: int, opened: bool): bool = Rd::canAnswer(l.consentScreen, opening)

pure def consentAnswer(l: Listener, opening: int, opened: bool): Listener =
  { ...l, consentScreen: Rd::answer(l.consentScreen, opened) }

pure def stepOnlyTheListenerSaysWhatItIsDoing(before: Listener, via: str, after: Listener): bool =
  after.report != before.report implies via == "answered"
```

### A pause or turn-off that is not confirmed by the listener shows "The microphone may be on" until a later one is

An answer that still holds the microphone, a failed call, or no answer in
time all leave it unconfirmed.

```quint
pure def stepAnUnconfirmedStopSaysTheMicrophoneMayBeOn(before: Listener, via: str, after: Listener): bool =
  ((via == "failed" and before.acting != NoAct) implies after.mayBeOn)
    and ((before.mayBeOn and not(after.mayBeOn)) implies (via == "answered" and before.acting != NoAct and not(after.report.mic)))

pure def sometimesMayBeOn(l: Listener): bool = shown(l) == MayBeOn and l.mayBeOn
```

### A lost microphone indicator stays shown until the owner acknowledges it

```quint
pure def canAcknowledge(l: Listener): bool = l.lost

pure def acknowledge(l: Listener): Listener = { ...l, lost: false }

pure def stepALostIndicatorLatchesUntilAcknowledged(before: Listener, via: str, after: Listener): bool =
  (before.lost and not(after.lost)) implies via == "acknowledge"

pure def alwaysALostIndicatorIsNeverShownAsListening(l: Listener): bool = l.lost implies shown(l) != Listening
```

### The listener can be shown listening, paused, or stopped for a lost indicator

```quint
pure def sometimesListening(l: Listener): bool = shown(l) == Listening

pure def sometimesPaused(l: Listener): bool = shown(l) == Paused and l.reads.ticket >= 2

pure def sometimesIndicatorLost(l: Listener): bool = shown(l) == IndicatorLost and l.report.on
```

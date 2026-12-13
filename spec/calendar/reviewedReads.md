# Reviewed Calendar reads

A selected event and an availability answer reach the agent only through
a current result receipt of a read the owner reviewed. A reviewed read
never edits the calendar. [Workflow admission](../workflow/admission.md)
owns workflow authority and schedule.

## Story: Share only the exact current Calendar information I reviewed

> As the owner, I want the agent to see only the calendar information I
> reviewed, and only while it is still what I reviewed.

### A named read opens Share for the owner's existing selected event

The active context must be Calendar, nonsensitive and hold a valid
selected event, identified by source and event with their revisions. The
operation requires both the named-read and the scoped Calendar
capability. It shares the whole event only from an applied receipt for
the exact selected target, from a complete feed, whose fresh title
matches the request (normalized, case-insensitive containment). A stale
or non-applied receipt, a partial feed, a new search, an inferred target
or a substituted provider shares nothing, and nothing is written.
Switching owner or cancelling retires the read. The model proposes it only
to share what the owner's screen does not show of the event, such as its
guests: what an event open in Calendar shows on the screen the turn
carries is answered from that screen with no proposal.

```quint
type EventTarget = { sourceId: str, sourceVersion: int, eventId: str, eventVersion: int }
type NamedRequest = { calendarView: bool, sensitive: bool, namedCapability: bool, scopedCapability: bool, ownSelection: bool, target: EventTarget }
type ReadPhase = Idle | Sharing | Shared | Refused | Retired
pure val noTarget: EventTarget = { sourceId: "", sourceVersion: 0, eventId: "", eventVersion: 0 }
pure val chosenTarget: EventTarget = { sourceId: "personal", sourceVersion: 1, eventId: "event", eventVersion: 2 }
pure val amendedTarget: EventTarget = { ...chosenTarget, eventVersion: 3 }
pure val targetValues = Set(noTarget, chosenTarget, amendedTarget)
pure val requestValues = Set({ calendarView: true, sensitive: false, namedCapability: true, scopedCapability: true, ownSelection: true, target: chosenTarget }, { calendarView: true, sensitive: true, namedCapability: true, scopedCapability: true, ownSelection: true, target: chosenTarget }, { calendarView: false, sensitive: false, namedCapability: true, scopedCapability: false, ownSelection: false, target: noTarget })
type NamedRead = { owner: int, requestId: int, selected: EventTarget, delivered: EventTarget, phase: ReadPhase }
pure val initial: NamedRead = { owner: 0, requestId: 0, selected: noTarget, delivered: noTarget, phase: Idle }
pure def validNamedRequest(request: NamedRequest): bool = request.calendarView and not(request.sensitive) and request.namedCapability and request.scopedCapability and request.ownSelection and request.target.sourceId != "" and request.target.eventId != ""
pure def canStart(s: NamedRead, ownerId: int, request: NamedRequest): bool = s.phase != Sharing and ownerId > 0 and validNamedRequest(request)
pure def start(s: NamedRead, ownerId: int, request: NamedRequest): NamedRead =
  { owner: ownerId, requestId: s.requestId + 1, selected: request.target, delivered: noTarget, phase: Sharing }
pure def canAccept(s: NamedRead, ownerId: int, requestId: int): bool = s.phase == Sharing and ownerId == s.owner and requestId == s.requestId
pure def accept(s: NamedRead, ownerId: int, requestId: int, target: EventTarget, applied: bool, titleMatches: bool, feedComplete: bool): NamedRead = {
  val admitted = applied and titleMatches and feedComplete and target == s.selected
  { ...s, delivered: if (admitted) target else noTarget, phase: if (admitted) Shared else Refused }
}
pure def canCancel(s: NamedRead): bool = s.phase == Sharing
pure def cancel(s: NamedRead): NamedRead = { ...s, phase: Retired, delivered: noTarget }
pure val ownerIdValues = Set(1, 2)
pure val requestIdValues = Set(1, 2, 3, 4)
pure def alwaysSharedHasSelectedIdentity(s: NamedRead): bool = s.phase == Shared implies s.delivered == s.selected and s.selected.sourceId != "" and s.selected.eventId != ""
pure def alwaysUnsharedHasNoResult(s: NamedRead): bool = s.phase == Shared or s.delivered == noTarget
pure def alwaysActiveHasSelectedIdentity(s: NamedRead): bool = s.phase == Sharing implies s.owner > 0 and s.selected.sourceId != "" and s.selected.eventId != ""
pure def stepOnlyOwnedReceiptShares(before: NamedRead, via: str, after: NamedRead): bool =
  before.phase != Shared and after.phase == Shared implies via == "accept" and before.phase == Sharing and before.owner == after.owner and before.requestId == after.requestId
pure def sometimesShared(s: NamedRead): bool = s.phase == Shared
pure def sometimesRefused(s: NamedRead): bool = s.phase == Refused
```

### The read window covers the whole second around the selected start

The provider filters by whole seconds, so the read window runs from the
second before the start's second to the second after it, and an event
with a fractional start or a one-millisecond duration is never lost. The
window only finds the record; it grants no authority to read.

```quint
pure def wholeSecond(ms: int): int = (ms / 1000) * 1000
pure def windowIncludes(startMs: int, durationMs: int): bool =
  startMs < wholeSecond(startMs + 1000) and startMs + durationMs > wholeSecond(startMs - 1000)
pure def lawWholeSecondWindowIncludesSelection(startMs: int, durationMs: int): bool =
  startMs >= 1000 and durationMs >= 1 implies windowIncludes(startMs, durationMs)
pure val startMsValues = Set(10000, 10500, 10999)
pure val durationMsValues = Set(1, 1000)
```

### Availability publishes only a reviewed projection with matching fresh readback

The coordinator captures the requested dates and time zone, checks
context and device zone before reads, explicitly gets read permission,
and lists available source IDs and revisions. Retry on unavailable source
listing is retried a bounded number of times. The owner chooses unique offered calendars within the contract limit.
Only a fresh local read of those exact sources produces an availability
projection. Confirmation is for that projection. The second read repeats
the same request and compares the full serialized result. A changed zone,
selection, session, source or projection returns an explicit failure or
cancellation. [Availability](./availability.md) owns the projection itself.

```quint
type AvailabilityEvidence = { zoneMatches: bool, exactChosenSources: bool, freshLocal: bool, sameReviewedProjection: bool, stillCurrent: bool, confirmed: bool }
pure val evidenceValues = Set({ zoneMatches: true, exactChosenSources: true, freshLocal: true, sameReviewedProjection: true, stillCurrent: true, confirmed: true }, { zoneMatches: true, exactChosenSources: true, freshLocal: true, sameReviewedProjection: false, stillCurrent: true, confirmed: true }, { zoneMatches: false, exactChosenSources: true, freshLocal: true, sameReviewedProjection: true, stillCurrent: true, confirmed: true })
pure def shareAvailability(evidence: AvailabilityEvidence): bool = evidence.zoneMatches and evidence.exactChosenSources and evidence.freshLocal and evidence.sameReviewedProjection and evidence.stillCurrent and evidence.confirmed
pure def lawChangedReadbackDoesNotPublish(evidence: AvailabilityEvidence): bool = shareAvailability(evidence) implies evidence.sameReviewedProjection and evidence.freshLocal and evidence.confirmed and evidence.stillCurrent
```

## Story: Propose on my phone only the Calendar request I made

> As the owner, I want a chat request about my phone's calendar to become a
> phone review only for the event, source, name and time that my own words
> and my screen give, and never for one the agent chose.

### A phone Calendar proposal is offered only where its record may be proposed

The turn's screen decides whose calendar records a request is about. A
sensitive screen, or a Calendar screen whose selection is malformed or a
calendar record of another kind, is about no records the agent may name.
A Calendar screen with a phone event or phone calendar selected is about
the phone's records; any other screen is about the app's records. The next
event read, a read of the days the owner asked about, a new event, which
only opens Calendar's new-event form, and a change to an event the owner
pointed at, which only opens that event's edit form, may
be proposed from any screen; a named event and an availability check from
Home or Calendar;
a selected read, delete or new event in a chosen calendar only with that
phone record selected. Where the phone offers them, the owner's next event
and whether the owner is free at a time are those phone reads, never the
agent's own calendar action, which reads only the calendars connected to
the agent and never the phone's own. The next event the owner shares
completes their message in fixed words built from the phone's answer: the
event's title, time and day in the phone's zone, or that nothing is on the
phone's calendar in the next thirty days. A selected app calendar record is
never proposed to the phone. The tool form for a new event is advertised wherever the phone
negotiated `calendar.draft.v1`: there every new event the owner asks for,
in whichever calendar, is that form, and the owner chooses the calendar
and saves it in Calendar's own form.

```quint
type CalendarView = HomeView | CalendarAppView | OtherView
type RecordSource = AppRecords | PhoneRecords | UnknownRecords
type ProposalReach = AnyView | HomeOrCalendar | SelectedOnPhone
pure def recordSource(view: CalendarView, sensitive: bool, phoneSelected: bool, otherCalendarSelected: bool): RecordSource =
  if (sensitive) UnknownRecords
  else if (view != CalendarAppView) AppRecords
  else if (phoneSelected) PhoneRecords
  else if (otherCalendarSelected) UnknownRecords
  else AppRecords
pure def reachAdmits(reach: ProposalReach, view: CalendarView, source: RecordSource): bool = match reach {
  | AnyView => true
  | HomeOrCalendar => view != OtherView
  | SelectedOnPhone => source == PhoneRecords
}
pure def calendarProposalAdmitted(reach: ProposalReach, view: CalendarView, source: RecordSource, appSelected: bool): bool =
  source != UnknownRecords and not(appSelected) and reachAdmits(reach, view, source)
pure def lawASelectedProposalNeedsAPhoneRecord(view: CalendarView, source: RecordSource, appSelected: bool): bool =
  calendarProposalAdmitted(SelectedOnPhone, view, source, appSelected) implies source == PhoneRecords
pure def lawAnAppSelectionIsNeverProposed(reach: ProposalReach, view: CalendarView, source: RecordSource): bool =
  not(calendarProposalAdmitted(reach, view, source, true))
pure def lawASensitiveScreenProposesNothing(view: CalendarView, phoneSelected: bool, otherCalendarSelected: bool): bool =
  recordSource(view, true, phoneSelected, otherCalendarSelected) == UnknownRecords
```

### A selected target, a chosen calendar and a named event are the ones the owner gave

A selected read or delete names exactly the event selected on the phone
screen, by source and event with their revisions, and a new event in a
chosen calendar names exactly the selected calendar; a target the model
wrote that differs offers nothing. A named delete or change names an event
whose name is in the owner's own words: its words appear whole and in order
among theirs, so "dentist" is not named in "dentistry". Chinese and
Japanese write no space between words and Korean joins a particle to the
word, so a name in Han, Hiragana, Katakana or Hangul script is also named
when the owner's whole request is that exact name with the delete verb
("删除牙医预约", "歯医者を削除して", "치과를 삭제해줘"); a longer name that only
holds it ("小児歯医者を削除して") does not name it. A named read is the first
step of a change, so it is offered only when [the change can follow
it](#a-change-after-a-shared-read-is-the-edit-the-model-read-from-the-owners-request-keeping-every-other-field).
Whether the owner asked to delete, or turned a delete down, is the model's
reading of the request; code matches no delete or decline words, and
every phone delete, selected or named, is a review the owner approves on
the phone.

```quint
pure def targetGrounded(selectionKnown: bool, sameAsSelected: bool): bool = selectionKnown and sameAsSelected
pure def nameSaid(wholeWordsSaid: bool, denseScriptName: bool, wholeDenseDelete: bool): bool =
  wholeWordsSaid or (denseScriptName and wholeDenseDelete)
pure def namedGrounded(nameInOwnerWords: bool, changeCanFollow: bool): bool = nameInOwnerWords and changeCanFollow
pure def lawAnUnselectedTargetIsNeverProposed(sameAsSelected: bool): bool = not(targetGrounded(false, sameAsSelected))
pure def lawAnUnnamedEventIsNeverProposed(changeCanFollow: bool): bool = not(namedGrounded(false, changeCanFollow))
pure def lawASpacedNameNeedsItsWholeWords(wholeDenseDelete: bool): bool = not(nameSaid(false, false, wholeDenseDelete))
pure def lawADenseNameIsNamedByItsWholeDelete(wholeWordsSaid: bool): bool = nameSaid(wholeWordsSaid, true, true)
```

### A new phone event is the timed event the model read, at a clock time the owner's words do not contradict, on the phone's clock

A new event (`calendar_create_local`) opens Calendar's new-event form on the
phone filled with only the title, start and end the model read from the
owner's request, any of them or none, so a bare "create an event" is
proposed at once; the owner checks and saves it there, and the agent learns
only that the form opened, or that another unsaved event held Calendar so
it did not, never that an event was saved: that answer follows the reply. Code reads no day
or time from the words. A start is proposed only when the phone reported its zone for the turn and the model
placed the event on that zone (a time in another zone the owner named,
"3pm Tokyo time", offers nothing and asks for the phone's clock), its
start on that clock is no time the owner's words contradict, as a
[stated clock is
checked](./readClock.md#a-stated-clock-time-is-refused-only-where-the-owners-words-give-another),
and a title only when its words are among the owner's. Its start is still
ahead of the turn, unless the form is the owner's to save and their words
name its day ("5pm today", asked that evening): then the form opens at
that time, already past, for the owner to check. A past start whose day
the owner did not say ("add lunch at noon", asked at four) still offers
nothing and asks which day, and so does any past start of an event the
phone would save at once (`calendar_create`). Code reads only whether the
words name a day, never which; a start comes with its end after it and its zone. The
form opens with no repeat, guests or all-day time, which the owner sets
there before saving, so a person the request names ("lunch with Sam")
stays in the title and the model asks for no guest, email or contact
before proposing. A description or location is kept only when its
words are among the owner's, and is otherwise left empty. A start or end
in a new-event form is read from the owner's request as a civil date and
wall-clock time (`YYYY-MM-DDTHH:mm`) with the phone's IANA time zone.
Calendar converts it to the unique instant in that zone before checking the
operation. A nonexistent or ambiguous local time does not open a form.
A stated end is resolved on its own. When the planner sends only a start
or also sends the owner's requested duration in minutes, the form derives
its end by adding the duration or a default hour to the resolved start.
The elapsed length holds across a daylight saving transition, using
[Calendar's duration rule](./actions.md#a-new-event-with-a-start-and-no-end-lasts-the-asked-minutes-else-one-hour).
An invalid duration cannot fill the form. The resulting operation holds
start and end as instants and has no duration field.
If the proposed clock contradicts the owner's wording, the model can try
the explicit local clock again without dispatching the contradicted draft.
A start or end already written with its offset is still that same instant,
normalized to UTC before the operation is checked. Availability windows and
direct calendar writes still use instants.

```quint
pure def newEventStated(phoneZoneKnown: bool, onPhoneZone: bool, startUncontradicted: bool, startAhead: bool, titleInOwnerWords: bool): bool =
  phoneZoneKnown and onPhoneZone and startUncontradicted and startAhead and titleInOwnerWords
pure def ownerWordsKept(stated: bool, proposed: str): str = if (stated) proposed else ""
pure def formStartAdmitted(ownerSaves: bool, daySaid: bool, startAhead: bool): bool = startAhead or (ownerSaves and daySaid)
pure def lawAPastStartOpensOnlyInAFormOnADayTheOwnerSaid(ownerSaves: bool, daySaid: bool): bool =
  formStartAdmitted(ownerSaves, daySaid, false) == (ownerSaves and daySaid)
pure def lawAStartAheadIsAlwaysAdmitted(ownerSaves: bool, daySaid: bool): bool = formStartAdmitted(ownerSaves, daySaid, true)
pure def lawAnotherZoneIsNeverAStart(phoneZoneKnown: bool, startUncontradicted: bool, startAhead: bool, titleInOwnerWords: bool): bool =
  not(newEventStated(phoneZoneKnown, false, startUncontradicted, startAhead, titleInOwnerWords))
pure def lawAContradictedClockIsNeverAStart(phoneZoneKnown: bool, onPhoneZone: bool, startAhead: bool, titleInOwnerWords: bool): bool =
  not(newEventStated(phoneZoneKnown, onPhoneZone, false, startAhead, titleInOwnerWords))
pure def lawAPastStartIsNeverProposed(phoneZoneKnown: bool, onPhoneZone: bool, startUncontradicted: bool, titleInOwnerWords: bool): bool =
  not(newEventStated(phoneZoneKnown, onPhoneZone, startUncontradicted, false, titleInOwnerWords))
pure def lawUnstatedWordsAreNeverKept(proposed: str): bool = ownerWordsKept(false, proposed) == ""
```

### The days the owner asked about are read from the phone's own calendar at once, and answered in the phone's words

"What's on my calendar today?", "what's on my calendar for December 15?"
and "do I have anything this week?" are a day read (`calendar_read_day`):
the model gives the first civil day on the phone's clock (today when the
owner named none) and how many days, at most 31. It is offered wherever the
phone negotiated `calendar.day-read.v1`, from any screen, grounded as
asked, so the phone reads its own calendar with no card and changes
nothing. Days asked about again are read again, never answered from an
earlier read or reply in the conversation. The phone answers with the titles and times of the events that
overlap those days in its own zone, whether it could read every calendar,
or that Calendar has no access to the phone's calendar yet. That answer
completes the owner's message in fixed words built from the result, with
every time in the phone's zone: the events in order, that nothing is on
those days when the read is complete, or how to give Calendar access.
When the owner gives a start and end time for a single day, the answer
names that interval and shows just the events that overlap it. An event
ending at the start or beginning at the end falls outside. An instant at
the start counts. The phone's time zone determines both boundaries. If
either time is ambiguous, missing in a clock change or repeated, or if
the window spans days or uses another zone, ask for one clear interval
on the phone's clock before listing events. An empty answer about an
interval says nothing about the rest of the day.
When an incomplete read finds nothing, the answer says that the phone
found no events in the calendars it could read and that there may be
more. The model writes none of it and says nothing about the calendar
before the phone answers. "What's next on my calendar?" may instead be the
next event read (`calendar_read_next`), offered wherever the phone
negotiated `calendar.next-read.v1`: it is grounded as asked too, and runs
with no card, since it tells the agent only the title and times of one
event of the coming thirty days, which a day read of those days already
tells with every other.

```quint
type CalendarDayAnswer = CalendarDayPermissionRequired | CalendarDayCompleteEmpty | CalendarDayPartialEmpty | CalendarDayCompleteEvents | CalendarDayPartialEvents
pure def calendarDayAnswer(hasPermission: bool, complete: bool, hasEvents: bool): CalendarDayAnswer =
  if (not(hasPermission)) CalendarDayPermissionRequired
  else if (hasEvents and complete) CalendarDayCompleteEvents
  else if (hasEvents) CalendarDayPartialEvents
  else if (complete) CalendarDayCompleteEmpty
  else CalendarDayPartialEmpty
pure def lawOnlyACompleteAuthorizedDayReadCanSayThereAreNoEvents(hasPermission: bool, complete: bool, hasEvents: bool): bool =
  (calendarDayAnswer(hasPermission, complete, hasEvents) == CalendarDayCompleteEmpty) == (hasPermission and complete and not(hasEvents))
```

### An event the owner names by its title to see or hear about is found by a day read of the next thirty-one days, and answered alone

"Show me the details of test event" and "when is the dentist?" name an
event by its title and no day. Where the phone negotiated a day read and
no event is open on the owner's screen, the model reads the phone's days
from today for thirty-one days (`calendar_read_day`), never the agent's own
calendar action, whose search reads only a connected Google calendar and
never the phone's own. When the read answers and the owner's words hold
the title of events it lists, and they ask to delete none of them (next
rule), the answer gives those events alone, each with its day and time in
the phone's zone, saying when the phone could not read every calendar;
where the words hold no listed title, the day answer stands. Where the
phone also negotiated edit forms, a named read (`calendar_named`) with no
event open on the owner's screen is turned back to the model to read the
days instead, and nothing is proposed: with nothing selected the phone
shares nothing, and a change goes by the edit form (later rule).

```quint
type DayShown = EveryEventOfTheDays | OnlyTheNamedEvents
pure def dayShown(titlesListed: bool, deletionAsked: bool): DayShown =
  if (titlesListed and not(deletionAsked)) OnlyTheNamedEvents else EveryEventOfTheDays
pure def lawOnlyEventsTheOwnerNamedAreAnsweredAlone(titlesListed: bool, deletionAsked: bool): bool =
  (dayShown(titlesListed, deletionAsked) == OnlyTheNamedEvents) iff (titlesListed and not(deletionAsked))
pure def namedReadProposed(eventOpen: bool, daysAndForms: bool): bool = eventOpen or not(daysAndForms)
pure def lawANamedReadWithNothingOpenReadsTheDays(eventOpen: bool): bool = namedReadProposed(eventOpen, true) iff eventOpen
```

### A deletion of an event the owner pointed at by its time follows the read of its day, as a review of that one event

"Cancel my 6pm event" points at a phone event by its time alone, so the
agent knows no title to name it by. Where the phone negotiated a day read
and named deletes, deleting or cancelling an event the owner points at by
its time or day, with or without its title, is first a day read of that
day, never the agent's own calendar action, so the event of that day is
the one offered; one the owner names by its title alone is a named delete
at once (previous rules). When the day read answers, and the owner's words
give a clock time or the title of an event it lists, the model reads from
the owner's original request which one listed event, if any, they asked to
delete; code matches no delete words. The phone's day answer is then
followed by a named delete of that event (`calendar_named`) carrying its
day and, unless it is all day, its start on the phone's clock, so the
phone deletes the event of that day and no earlier one of the same title;
the read's own follow-up, which the owner reviews on the phone like every
phone delete, is offered only when its title is not empty, its start is a clock time the
owner's words give or its title is among their words, and no other event
of the read starts then or has that title. Its answer adds which event the
review deletes, by its title, day and time, and that nothing has been
deleted yet. Where several events
fit, the answer asks which one, by its title, and offers nothing; anything
else leaves the day answer alone.

```quint
type DayDeletion = DeletionNotAsked | DeletionOffered | DeletionUnpointed | DeletionAmbiguous
pure def dayDeletion(asked: bool, pointedByOwner: bool, titled: bool, onlyOne: bool): DayDeletion =
  if (not(asked)) DeletionNotAsked
  else if (not(pointedByOwner) or not(titled)) DeletionUnpointed
  else if (not(onlyOne)) DeletionAmbiguous
  else DeletionOffered
pure def lawADeletionFollowsOnlyTheOneTitledEventTheOwnerPointedAt(asked: bool, pointedByOwner: bool, titled: bool, onlyOne: bool): bool =
  (dayDeletion(asked, pointedByOwner, titled, onlyOne) == DeletionOffered) iff (asked and pointedByOwner and titled and onlyOne)
```

### A change to an event the owner pointed at opens that event's edit form, filled with only the change the owner asked for

"Change the 5pm event today to 6pm" and "change the test event to 7pm"
are an edit form (`calendar_edit_local`), offered wherever the phone
negotiated `calendar.edit-draft.v1`, from any screen and with nothing
selected. The model says how the owner pointed at the event (its title,
its day, its current start on the phone's clock, at least one) and only
what should change (a new start, day, length, title, place or notes, at
least one), as wall-clock times and civil days on the phone's clock, never
instants. A title not among the owner's words, read from the screen
instead, is dropped where the owner pointed by day or time, so the phone
finds the event by those alone. Likewise a current start the owner's words
contradict is dropped where the owner named the event by its title and the
only clock time in their words is the new start, so "move “QA sync” to
4pm" finds the event by its title and day alone. It is proposed only when the title left
is among the owner's words, each clock time is one the owner's words do not contradict, and a new title
is among the owner's words; the start the event is pointed at by may
also come from earlier in the conversation, when the only clock the
words give is the new one ("move it to 8pm" after "cancel my 6pm
event"); a new place or notes not among them is left
out. Grounded as asked, it runs with no card: the phone finds the event on
its own calendar (on the day given, else on the first day from today that
has a match), and
when exactly one matches and Calendar may change it, opens its edit form
filled with the change, keeping its day and length unless changed. The
owner checks and saves it there. The phone answers that the form opened,
with the event as found and as the form holds it, that no event matched,
that several did, that the event cannot be changed here, that another
unsaved event is open, or that Calendar has no access; that answer
completes the owner's message in fixed words. The agent never says an
event was changed.

```quint
type EditAsked = EditAsAsked | EventUnpointed | EventUnnamed | ChangeUnstated | TitleUnsaid | ClockContradicted
pure def editAsked(pointed: bool, titleInOwnerWords: bool, changes: bool, newTitleInOwnerWords: bool, clocksUncontradicted: bool): EditAsked =
  if (not(pointed)) EventUnpointed
  else if (not(titleInOwnerWords)) EventUnnamed
  else if (not(changes)) ChangeUnstated
  else if (not(newTitleInOwnerWords)) TitleUnsaid
  else if (not(clocksUncontradicted)) ClockContradicted
  else EditAsAsked
pure def lawOnlyAPointedStatedEditIsAsked(pointed: bool, titleInOwnerWords: bool, changes: bool, newTitleInOwnerWords: bool, clocksUncontradicted: bool): bool =
  (editAsked(pointed, titleInOwnerWords, changes, newTitleInOwnerWords, clocksUncontradicted) == EditAsAsked)
    iff (pointed and titleInOwnerWords and changes and newTitleInOwnerWords and clocksUncontradicted)
```

### A change after a shared read is the edit the model read from the owner's request, keeping every other field

A change to an event is proposed in two steps: a read of the selected or
named event, which the owner shares, and then the edit. After the share
the model reads the edit from the shared record and the owner's original
request, in any language, and returns it as JSON: the new title, place,
notes, start, end and zone the request asks for, that it asks for no
change, or a question when the change is not fully said. Code reads no
change from the words; it checks what the model returned instead. A new
title, place or notes is kept only when its words are among the owner's;
a start or end is a canonical UTC instant and a zone a known IANA zone;
every part the model did not return is kept. Anything else the model
returned, or no answer at all, is no edit.

A read of a named event is proposed only when a change can follow it: the
phone reported its zone for the turn and can finish a read for this turn.
Otherwise it is refused with words telling the owner why. A read for
which the model returns no change, or no edit it can hold, is answered as
a read: the model answers the owner's request from the record they
shared, in its own words, and nothing is proposed, so a question about
the event is always answered. A question the model returned is asked in
its own words. An edit that the shared record still cannot hold offers
nothing and answers the owner in fixed words instead of the model's: a
named read that matched no event, an end not after its start, or an edit
that changes nothing. A prepared edit answers that it is ready for its
review and that nothing has changed yet. A selected read on a phone that
reported no zone is answered as a read and proposes no change.

```quint
type EditRead = EditReturned | NoChangeReturned | QuestionReturned | EditUnreadable
type EditPrepared = EditReady | NoEventMatched | EndNotAfterStart | NothingToChange | AnswersTheRead | AsksTheOwner
pure def changeReadAdmitted(phoneZoneKnown: bool, readsComplete: bool): bool = phoneZoneKnown and readsComplete
pure def preparedEdit(eventMatched: bool, read: EditRead, endAfterStart: bool, changesSomething: bool): EditPrepared =
  if (not(eventMatched)) NoEventMatched
  else if (read == NoChangeReturned or read == EditUnreadable) AnswersTheRead
  else if (read == QuestionReturned) AsksTheOwner
  else if (not(endAfterStart)) EndNotAfterStart
  else if (not(changesSomething)) NothingToChange
  else EditReady
pure def lawAChangeReadNeedsThePhoneZoneAndACompletedRead(phoneZoneKnown: bool, readsComplete: bool): bool =
  changeReadAdmitted(phoneZoneKnown, readsComplete) iff (phoneZoneKnown and readsComplete)
pure def lawOnlyAHoldableEditIsReady(eventMatched: bool, read: EditRead, endAfterStart: bool, changesSomething: bool): bool =
  (preparedEdit(eventMatched, read, endAfterStart, changesSomething) == EditReady) iff (eventMatched and read == EditReturned and endAfterStart and changesSomething)
pure def lawAnUnreadableEditAnswersTheRead(endAfterStart: bool, changesSomething: bool): bool =
  preparedEdit(true, EditUnreadable, endAfterStart, changesSomething) == AnswersTheRead
pure def lawAReadAskingNoChangeIsAnswered(endAfterStart: bool, changesSomething: bool): bool =
  preparedEdit(true, NoChangeReturned, endAfterStart, changesSomething) == AnswersTheRead
```

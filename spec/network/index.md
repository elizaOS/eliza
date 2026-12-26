# Network

The Network plugin handles member availability, updates and relays in conversations whose member, application and route have already been verified by the host. The Network service owns introductions, moderation and delivery. The operations follow `plugins/plugin-network/src/actions/`, `routing/authz.ts` and `backend/contract.ts` on `develop` at `51aad7ee8a82e1b8e6fa1908ed76d0c344c75d55`.

## Story: Set my availability using the dates in my own message

> As a Network member, I want the Network to apply the state and dates I asked for.

### Availability uses the member's own evidence and calendar window

The route parser supplies sanitized member words, the exact evidence span, any recognized availability cue, date-only epoch days in the member's time zone, and a stable message ID. Dates extracted from the member's words override the proposed dates. An open state clears the date window. A paused or busy proposal with a busy cue and no explicit pause becomes busy. An end day cannot precede today or equal or precede a future start day.

```quint
type Availability = OpenAvailability | BusyAvailability | TravelingAvailability | PausedAvailability
type AvailabilityCue = OpenCue | BusyCue | TravelCue | PauseCue | NoCue
type AvailabilityWindow = { begins: int, ends: int }
type NetworkQuoteScan = { offset: int, equal: bool }
type NetworkWords = { bodyUnits: List[int], quoteUnits: List[int], quoteOffset: int, cue: AvailabilityCue, statedWindow: AvailabilityWindow }
type AvailabilityRequest = { requested: Availability, suggested: AvailabilityWindow, words: NetworkWords, today: int }
pure val absentDay = -1
pure def exactNetworkQuote(words: NetworkWords): bool = words.quoteUnits.length() > 0 and words.quoteOffset >= 0 and words.quoteOffset + words.quoteUnits.length() <= words.bodyUnits.length() and words.quoteUnits.foldl({ offset: words.quoteOffset, equal: true }, (found, unit) => { offset: found.offset + 1, equal: found.equal and words.bodyUnits.nthOr(found.offset, -1) == unit }).equal
pure def networkCueSupports(wanted: Availability, cue: AvailabilityCue): bool = match wanted {
  | OpenAvailability => cue == OpenCue
  | BusyAvailability => cue == BusyCue or cue == PauseCue
  | TravelingAvailability => cue == TravelCue
  | PausedAvailability => cue == BusyCue or cue == PauseCue
}
pure def effectiveNetworkAvailability(request: AvailabilityRequest): Availability = if (request.requested == PausedAvailability and request.words.cue == BusyCue) BusyAvailability else request.requested
pure def networkDateFromWords(stated: int, suggested: int): int = if (stated == absentDay) suggested else stated
pure def networkWindow(request: AvailabilityRequest): AvailabilityWindow = {
  val begins = networkDateFromWords(request.words.statedWindow.begins, request.suggested.begins)
  val ends = networkDateFromWords(request.words.statedWindow.ends, request.suggested.ends)
  if (request.requested == OpenAvailability) { begins: absentDay, ends: absentDay }
  else { begins: if (begins == request.today) absentDay else begins, ends: ends }
}
pure def validNetworkAvailability(request: AvailabilityRequest): bool = {
  val begins = networkDateFromWords(request.words.statedWindow.begins, request.suggested.begins)
  val ends = networkDateFromWords(request.words.statedWindow.ends, request.suggested.ends)
  request.today >= 0 and exactNetworkQuote(request.words) and networkCueSupports(request.requested, request.words.cue) and (begins == absentDay or begins >= request.today) and (ends == absentDay or ends >= request.today) and (begins <= request.today or ends == absentDay or begins < ends)
}
pure val requestValues = Set({ requested: OpenAvailability, suggested: { begins: 5, ends: 8 }, words: { bodyUnits: List(1), quoteUnits: List(1), quoteOffset: 0, cue: OpenCue, statedWindow: { begins: -1, ends: -1 } }, today: 1 }, { requested: BusyAvailability, suggested: { begins: -1, ends: 5 }, words: { bodyUnits: List(1), quoteUnits: List(2), quoteOffset: 0, cue: BusyCue, statedWindow: { begins: -1, ends: -1 } }, today: 1 })
pure def lawOpenNetworkHasNoDates(request: AvailabilityRequest): bool = request.requested == OpenAvailability implies networkWindow(request) == { begins: absentDay, ends: absentDay }
```

### A stated weekday or day of the month is read on the member's own calendar

The route parser reads a date directly after "from", "until" or "through"
in the member's words, letter case aside and with a typographic apostrophe
read as a typed one: an ISO date `YYYY-MM-DD`, a weekday, or a day of the
month written "the 14th", "the 14" or "14th". A bare weekday names its next
occurrence after today, at most a week ahead. A weekday the member places
in next week names that weekday of the next calendar week, which starts on
Monday: "next Friday", "Friday next week", "Friday of next week", "Friday
Next Week", "next week Friday", "next week's Friday", "next week on Friday"
and "next week, on Friday" all do. A day of the month names its next
occurrence counting today, so "until the 14th" said on the 14th ends today
and "from the 14th until the 20th" said on the 14th starts today; a day the
month lacks moves to the next month that has it. A day of the month followed
by a month, as in "the 20th of November", "the 20th November" or "the 14th
of next month", or a month followed by a day of the month, as in
"November 20", "Nov. 20th" or "next month 14", names that day in that month: a named month its next
occurrence counting today, and "next month" the calendar month after
today's; a day that month lacks states no date. In a range, a starting
weekday is in next week when the message says "next week" anywhere, and an
end weekday or day of the month that does not come after the start is read
again from the start, so "from next week Tuesday until Friday" ends on the
Friday after that Tuesday. Every other wording states no date, and the
proposed date applies.

```quint
pure def networkWeekday(epochDay: int): int = (epochDay + 4) % 7
pure def daysToNextMonday(today: int): int = if ((8 - networkWeekday(today)) % 7 == 0) 7 else (8 - networkWeekday(today)) % 7
pure def statedNetworkWeekday(today: int, weekday: int, nextWeek: bool): int =
  if (nextWeek) today + daysToNextMonday(today) + (weekday + 6) % 7
  else if ((weekday - networkWeekday(today) + 7) % 7 == 0) today + 7
  else today + (weekday - networkWeekday(today) + 7) % 7
pure val todayValues = Set(20737, 20738, 20739, 20740, 20741, 20742, 20743)
pure val weekdayValues = Set(0, 1, 2, 3, 4, 5, 6)
pure def lawABareWeekdayComesWithinAWeek(today: int, weekday: int): bool =
  (today >= 0 and weekday >= 0 and weekday <= 6) implies
    (statedNetworkWeekday(today, weekday, false) > today and statedNetworkWeekday(today, weekday, false) <= today + 7
      and networkWeekday(statedNetworkWeekday(today, weekday, false)) == weekday)
pure def lawANextWeekWeekdayIsInTheNextCalendarWeek(today: int, weekday: int): bool =
  (today >= 0 and weekday >= 0 and weekday <= 6) implies
    (statedNetworkWeekday(today, weekday, true) >= today + daysToNextMonday(today) and statedNetworkWeekday(today, weekday, true) < today + daysToNextMonday(today) + 7
      and networkWeekday(today + daysToNextMonday(today)) == 1 and networkWeekday(statedNetworkWeekday(today, weekday, true)) == weekday)
type NetworkCivilDay = { year: int, month: int, day: int }
type NetworkDayMonth = AnyMonth | InMonth({ month: int }) | InNextMonth
pure val noNetworkCivilDay: NetworkCivilDay = { year: 0, month: 0, day: 0 }
pure def networkLeapYear(year: int): bool = (year % 4 == 0 and year % 100 != 0) or year % 400 == 0
pure def networkLeapYearFrom(year: int): int = {
  val fourth = year + (4 - year % 4) % 4
  if (networkLeapYear(fourth)) fourth else fourth + 4
}
pure def networkLongestMonth(month: int): int = if (month == 2) 29 else if (month == 4 or month == 6 or month == 9 or month == 11) 30 else 31
pure def networkDaysInMonth(year: int, month: int): int = if (month == 2 and not(networkLeapYear(year))) 28 else networkLongestMonth(month)
pure def networkCivilDate(civil: NetworkCivilDay): bool = civil.month >= 1 and civil.month <= 12 and civil.day >= 1 and civil.day <= networkDaysInMonth(civil.year, civil.month)
pure def networkCivilBefore(earlier: NetworkCivilDay, later: NetworkCivilDay): bool =
  earlier.year < later.year or (earlier.year == later.year and (earlier.month < later.month or (earlier.month == later.month and earlier.day < later.day)))
pure def networkMonthAfter(civil: NetworkCivilDay, dayOfMonth: int): NetworkCivilDay =
  if (civil.month == 12) { year: civil.year + 1, month: 1, day: dayOfMonth } else { year: civil.year, month: civil.month + 1, day: dayOfMonth }
pure def nextNetworkDayOfAnyMonth(now: NetworkCivilDay, dayOfMonth: int): NetworkCivilDay = {
  val thisMonth = { ...now, day: dayOfMonth }
  val monthAfter = networkMonthAfter(now, dayOfMonth)
  if (dayOfMonth < 1 or dayOfMonth > 31) noNetworkCivilDay
  else if (dayOfMonth >= now.day and networkCivilDate(thisMonth)) thisMonth
  else if (networkCivilDate(monthAfter)) monthAfter
  else networkMonthAfter(monthAfter, dayOfMonth)
}
pure def nextNetworkDayOfNamedMonth(now: NetworkCivilDay, dayOfMonth: int, namedMonth: int): NetworkCivilDay = {
  val year = if (namedMonth > now.month or (namedMonth == now.month and dayOfMonth >= now.day)) now.year else now.year + 1
  if (namedMonth < 1 or namedMonth > 12 or dayOfMonth < 1 or dayOfMonth > networkLongestMonth(namedMonth)) noNetworkCivilDay
  else { year: if (namedMonth == 2 and dayOfMonth == 29) networkLeapYearFrom(year) else year, month: namedMonth, day: dayOfMonth }
}
pure def nextNetworkDayOfMonth(now: NetworkCivilDay, dayOfMonth: int, month: NetworkDayMonth): NetworkCivilDay = match month {
  | AnyMonth => nextNetworkDayOfAnyMonth(now, dayOfMonth)
  | InMonth(named) => nextNetworkDayOfNamedMonth(now, dayOfMonth, named.month)
  | InNextMonth => if (networkCivilDate(networkMonthAfter(now, dayOfMonth))) networkMonthAfter(now, dayOfMonth) else noNetworkCivilDay
}
pure def civilOfNetworkDay(epochDay: int): NetworkCivilDay = {
  val shifted = epochDay + 719468
  val era = shifted / 146097
  val dayOfEra = shifted - era * 146097
  val yearOfEra = (dayOfEra - dayOfEra / 1460 + dayOfEra / 36524 - dayOfEra / 146096) / 365
  val dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100)
  val monthFromMarch = (5 * dayOfYear + 2) / 153
  val month = if (monthFromMarch < 10) monthFromMarch + 3 else monthFromMarch - 9
  { year: yearOfEra + era * 400 + (if (month <= 2) 1 else 0), month: month, day: dayOfYear - (153 * monthFromMarch + 2) / 5 + 1 }
}
pure def networkDayOfCivil(civil: NetworkCivilDay): int = {
  val marchYear = if (civil.month <= 2) civil.year - 1 else civil.year
  val era = marchYear / 400
  val yearOfEra = marchYear - era * 400
  val monthFromMarch = if (civil.month > 2) civil.month - 3 else civil.month + 9
  era * 146097 + yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + (153 * monthFromMarch + 2) / 5 + civil.day - 1 - 719468
}
pure def statedNetworkDayOfMonth(today: int, dayOfMonth: int, month: NetworkDayMonth): int = {
  val stated = nextNetworkDayOfMonth(civilOfNetworkDay(today), dayOfMonth, month)
  if (today < 0 or not(networkCivilDate(stated))) absentDay else networkDayOfCivil(stated)
}
pure val nowValues = Set({ year: 2026, month: 10, day: 14 }, { year: 2026, month: 10, day: 31 }, { year: 2026, month: 12, day: 31 }, { year: 2027, month: 1, day: 31 }, { year: 2028, month: 2, day: 29 }, { year: 2097, month: 3, day: 1 }, { year: 2100, month: 2, day: 28 })
pure val dayOfMonthValues = Set(0, 1, 13, 14, 28, 29, 30, 31, 32)
pure val namedMonthValues = Set(0, 1, 2, 3, 4, 10, 11, 12, 13)
pure def lawADayOfMonthIsItsNextOccurrenceCountingToday(now: NetworkCivilDay, dayOfMonth: int): bool = {
  val stated = nextNetworkDayOfMonth(now, dayOfMonth, AnyMonth)
  val monthAfter = networkMonthAfter(now, dayOfMonth)
  (networkCivilDate(now) and dayOfMonth >= 1 and dayOfMonth <= 31) implies
    (networkCivilDate(stated) and stated.day == dayOfMonth and not(networkCivilBefore(stated, now))
      and (stated == { ...now, day: dayOfMonth }
        or ((dayOfMonth < now.day or not(networkCivilDate({ ...now, day: dayOfMonth })))
          and (stated == monthAfter or (not(networkCivilDate(monthAfter)) and stated == networkMonthAfter(monthAfter, dayOfMonth))))))
}
pure def lawANamedMonthDayIsItsNextOccurrence(now: NetworkCivilDay, dayOfMonth: int, namedMonth: int): bool = {
  val stated = nextNetworkDayOfMonth(now, dayOfMonth, InMonth({ month: namedMonth }))
  (networkCivilDate(now) and now.year >= 0 and namedMonth >= 1 and namedMonth <= 12) implies
    ((stated == noNetworkCivilDay iff (dayOfMonth < 1 or dayOfMonth > networkLongestMonth(namedMonth)))
      and (stated == noNetworkCivilDay
        or (networkCivilDate(stated) and stated.month == namedMonth and stated.day == dayOfMonth and not(networkCivilBefore(stated, now)) and stated.year <= now.year + 8
          and List(1, 2, 3, 4, 5, 6, 7, 8).every(sooner => stated.year - sooner < now.year
            or not(networkCivilDate({ year: stated.year - sooner, month: namedMonth, day: dayOfMonth }))
            or networkCivilBefore({ year: stated.year - sooner, month: namedMonth, day: dayOfMonth }, now)))))
}
pure def lawANextMonthDayIsInTheMonthAfterTodays(now: NetworkCivilDay, dayOfMonth: int): bool = {
  val stated = nextNetworkDayOfMonth(now, dayOfMonth, InNextMonth)
  networkCivilDate(now) implies
    (if (networkCivilDate(networkMonthAfter(now, dayOfMonth))) stated == networkMonthAfter(now, dayOfMonth) and networkCivilBefore(now, stated)
     else stated == noNetworkCivilDay)
}
```

### Only the authenticated turn may request a state write or relay

The member ID, app, route generation and message ID come from host turn authority. A state write sends the effective state and window. A relay forwards the member's original nonempty text of up to 2,000 code units and the exact active item selected in the turn, or delegates target selection to the service. Repeated operations have the same stable keys and cannot change their request after dispatch.

```quint
type NetworkApp = NtwrkApp | SlopApp | PeonApp | FriendsApp
type NetworkCaller = NetworkHost | NetworkService | NetworkExternal
type MemberTurn = { memberId: str, app: NetworkApp, routeGeneration: int, messageId: str, activeItemIds: List[str], messageUnits: List[int] }
type NetworkAction = SetAvailability({ availability: Availability, window: AvailabilityWindow }) | RelayToActiveItem({ itemId: str, messageUnits: List[int] })
type NetworkPhase = NetworkCold | NetworkReady | NetworkAwaitingReceipt | NetworkComplete
type NetworkOperation = { turn: MemberTurn, operation: NetworkAction, phase: NetworkPhase, result: NetworkOutcome }
type NetworkOutcome = NetworkPending | AvailabilityCommitted({ eventId: str }) | AvailabilityUnchanged | RelayDelivered({ deliveryRequestId: str }) | RelayHeld | RelayBlocked | RelayNotRequested | RelayUnconfirmed
type NetworkEffect = SendNetworkRequest({ turn: MemberTurn, operation: NetworkAction })
type NetworkStep = { state: NetworkOperation, out: List[NetworkEffect] }
pure val sampleTurn: MemberTurn = { memberId: "m1", app: NtwrkApp, routeGeneration: 1, messageId: "msg-1", activeItemIds: List("match"), messageUnits: List(98, 117, 115, 121) }
pure val noAction = RelayToActiveItem({ itemId: "", messageUnits: List() })
pure val initial: NetworkOperation = { turn: { ...sampleTurn, memberId: "", routeGeneration: 0, messageId: "" }, operation: noAction, phase: NetworkCold, result: NetworkPending }
pure val turnValues = Set(sampleTurn, { ...sampleTurn, memberId: "other" }, { ...sampleTurn, routeGeneration: 2 }, { ...sampleTurn, messageId: "" })
pure val availabilityRequestValues = Set({ requested: PausedAvailability, suggested: { begins: -1, ends: 13 }, words: { bodyUnits: sampleTurn.messageUnits, quoteUnits: List(98, 117, 115, 121), quoteOffset: 0, cue: BusyCue, statedWindow: { begins: -1, ends: 12 } }, today: 10 })
pure val itemIdValues = Set("", "match", "missing")
pure def canBindNetworkTurn(s: NetworkOperation, by: NetworkCaller, turn: MemberTurn): bool = by == NetworkHost and s.phase == NetworkCold and turn.memberId != "" and turn.messageId != "" and turn.routeGeneration > 0
pure def bindNetworkTurn(s: NetworkOperation, by: NetworkCaller, turn: MemberTurn): NetworkOperation = { ...s, turn: turn, phase: NetworkReady }
pure def networkRequest(operation: NetworkAction, s: NetworkOperation): NetworkStep = { state: { ...s, operation: operation, phase: NetworkAwaitingReceipt }, out: List(SendNetworkRequest({ turn: s.turn, operation: operation })) }
pure def canSetNetworkAvailability(s: NetworkOperation, by: NetworkCaller, availabilityRequest: AvailabilityRequest): bool = by == NetworkHost and s.phase == NetworkReady and availabilityRequest.words.bodyUnits == s.turn.messageUnits and validNetworkAvailability(availabilityRequest)
pure def setNetworkAvailability(s: NetworkOperation, by: NetworkCaller, availabilityRequest: AvailabilityRequest): NetworkStep = networkRequest(SetAvailability({ availability: effectiveNetworkAvailability(availabilityRequest), window: networkWindow(availabilityRequest) }), s)
pure def canRelayNetwork(s: NetworkOperation, by: NetworkCaller, itemId: str): bool = by == NetworkHost and s.phase == NetworkReady and s.turn.messageUnits.length() > 0 and s.turn.messageUnits.length() <= 2000 and (itemId == "" or s.turn.activeItemIds.includes(itemId))
pure def relayNetwork(s: NetworkOperation, by: NetworkCaller, itemId: str): NetworkStep = networkRequest(RelayToActiveItem({ itemId: itemId, messageUnits: s.turn.messageUnits }), s)
pure def stepNetworkEffectsKeepTurn(before: NetworkOperation, after: NetworkOperation, out: List[NetworkEffect]): bool = out.length() > 0 implies (before.phase == NetworkReady and after.phase == NetworkAwaitingReceipt and after.turn == before.turn and out == List(SendNetworkRequest({ turn: before.turn, operation: after.operation })))
```

### A successful Network action requires its own matching receipt

The adapter accepts a receipt only while its exact turn and action are pending. A changed availability needs its committed event identifier unless the service reports it was unchanged. A moderation hold, rejection, lack of relay intent, or unconfirmed delivery cannot be published as a successful send. A confirmed relay receipt identifies the original request. The same provider message can be observed again without a second request from this operation.

```quint
pure val operationValues = Set(noAction, RelayToActiveItem({ itemId: "match", messageUnits: sampleTurn.messageUnits }), SetAvailability({ availability: BusyAvailability, window: { begins: -1, ends: 12 } }))
pure val resultValues = Set(AvailabilityCommitted({ eventId: "event-1" }), AvailabilityUnchanged, RelayDelivered({ deliveryRequestId: "delivery-1" }), RelayHeld, RelayBlocked, RelayNotRequested, RelayUnconfirmed)
pure def validNetworkReceipt(operation: NetworkAction, result: NetworkOutcome): bool = match operation {
  | SetAvailability(_) => match result { | AvailabilityCommitted(r) => r.eventId != "" | AvailabilityUnchanged => true | _ => false }
  | RelayToActiveItem(_) => match result { | RelayDelivered(r) => r.deliveryRequestId != "" | RelayHeld => true | RelayBlocked => true | RelayNotRequested => true | RelayUnconfirmed => true | _ => false }
}
pure def canObserveNetworkAction(s: NetworkOperation, by: NetworkCaller, turn: MemberTurn, operation: NetworkAction, result: NetworkOutcome): bool = by == NetworkService and s.phase == NetworkAwaitingReceipt and s.turn == turn and s.operation == operation and validNetworkReceipt(operation, result)
pure def observeNetworkAction(s: NetworkOperation, by: NetworkCaller, turn: MemberTurn, operation: NetworkAction, result: NetworkOutcome): NetworkOperation = { ...s, phase: NetworkComplete, result: result }
pure def alwaysNetworkCompleteHasMatchingReceipt(s: NetworkOperation): bool = s.phase == NetworkComplete implies validNetworkReceipt(s.operation, s.result)
pure def sometimesNetworkRelayHeld(s: NetworkOperation): bool = s.phase == NetworkComplete and s.result == RelayHeld
pure val eval_witness_sometimesNetworkRelayHeld = (("bindNetworkTurn", NetworkHost, sampleTurn), ("relayNetwork", NetworkHost, "match"), ("observeNetworkAction", NetworkService, sampleTurn, RelayToActiveItem({ itemId: "match", messageUnits: sampleTurn.messageUnits }), RelayHeld))
```

## Story: See my new Network updates

> As a Network member, I want the service to return newly available updates and acknowledge the same items as seen.

### Only unseen updates for the bound member appear in the read acknowledgement

The storage shell supplies one member-scoped read and acknowledges the selected identifiers in the same operation. Records with another member ID, no update ID or an existing seen flag do not appear in the receipt.

```quint
type NetworkUpdate = { updateId: str, forMember: str, summary: str, seen: bool }
pure def networkUpdatesFor(memberId: str, updates: List[NetworkUpdate]): List[NetworkUpdate] = updates.select(update => update.forMember == memberId and memberId != "" and update.updateId != "" and not(update.seen))
pure val updatesValues = Set(List(), List({ updateId: "new", forMember: "m1", summary: "Update", seen: false }, { updateId: "seen", forMember: "m1", summary: "Read", seen: true }))
pure def lawNetworkUpdatesStayWithMember(memberId: str, updates: List[NetworkUpdate]): bool = networkUpdatesFor(memberId, updates).every(update => update.forMember == memberId and not(update.seen))
```

## Story: Ask the Network from my own message

> As a Network member, I want the agent to act on the Network only for the
> message I just sent, so that nothing else can change my availability, relay
> a message or read my updates.

### SET_STATE, RELAY and GET_UPDATES act for the member's current turn alone

The three actions are offered in the plugin's own `network` context to every
caller, and each serves only the member's current message. Whoever sends that
message acts as the host's authenticated turn. `SET_STATE` checks the state,
the date window and a quote against the member's message before requesting
the availability write. It can attach a note of up to 280 characters. `RELAY`
takes an active item where the member named one and requests the relay. It
files a receipt when the service confirms delivery. `GET_UPDATES` takes
nothing. The service returns the member's unseen updates and marks them seen
in the same read, which this spec does not model as a step.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type StatedAvailability = Open | Busy | Traveling | Paused
type NetworkSetStateInput = SetState({ state: StatedAvailability, evidence: O::MaybeText, starts: O::MaybeText, until: O::MaybeText, note: O::MaybeText })
type NetworkRelayInput = RelayItem({ itemId: O::MaybeText })
type NetworkUpdatesInput = | ShowUpdates
pure val networkSetState: Action = { name: "SET_STATE", contexts: Set(), ownContexts: Set("network"), role: Z::Guest,
  via: Z::gateRoles.mapBy(r => senderName(NetworkHost)), machine: reflected, effects: [
    { name: "network.state", on: "SetState", resource: "network.availability", binding: Step("setNetworkAvailability"), commit: Durable } ] }
pure val networkRelay: Action = { name: "RELAY", contexts: Set(), ownContexts: Set("network"), role: Z::Guest,
  via: Z::gateRoles.mapBy(r => senderName(NetworkHost)), machine: reflected, effects: [
    { name: "network.relay", on: "RelayItem", resource: "network.relay", binding: Step("relayNetwork"), commit: ProviderAccepted } ] }
pure val networkUpdates: Action = { name: "GET_UPDATES", contexts: Set(), ownContexts: Set("network"), role: Z::Guest,
  via: Z::gateRoles.mapBy(r => senderName(NetworkHost)), machine: reflected, effects: [
    { name: "network.updates", on: "ShowUpdates", resource: "network.updates", binding: Unmodeled("the service marks the updates it returns as seen in the same read"), commit: Durable } ] }
```

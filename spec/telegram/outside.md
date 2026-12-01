# Outside

What the Telegram account machines share about the world outside them: Telegram itself, reached by the agent, and the agent, reached by the device. An answer can arrive late or not at all; a change sent out can be lost on the way; and the owner confirms only what was shown.

## Story: Read from outside

> As the owner, I want what I see to be the answer to the last thing asked, never an older answer that arrived late.

### A read is idle, loading, loaded or failed, under the ticket of its last asking

```quint
type Status = Idle | Loading | Loaded | Failed
type Read = { status: Status, ticket: int }

pure val unread: Read = { status: Idle, ticket: 0 }
```

### Asking again takes the next ticket, whatever came before

```quint
pure def ask(r: Read): Read = { status: Loading, ticket: r.ticket + 1 }
```

### Only the newest ticket's answer is taken, once

```quint
pure def canAnswer(r: Read, ticket: int): bool = r.status == Loading and ticket == r.ticket

pure def answer(r: Read, ok: bool): Read = { ...r, status: if (ok) Loaded else Failed }
```

### An answer to an older asking is refused, and an answer is not taken twice

```quint
pure def lawAnOlderAnswerIsRefused(ticket: int, earlier: int): bool =
  earlier <= ticket implies not(canAnswer(ask({ status: Loading, ticket: ticket }), earlier))

pure def lawAnAnswerIsTakenOnce(ticket: int, ok: bool): bool =
  not(canAnswer(answer({ status: Loading, ticket: ticket }, ok), ticket))
```

### A read left behind returns to idle under its ticket and refuses later answers

```quint
pure def drop(r: Read): Read = { ...r, status: Idle }

pure def lawADroppedReadRefusesAnswers(status: Status, ticket: int, offered: int): bool =
  val d = drop({ status: status, ticket: ticket })
  not(canAnswer(d, offered)) and d.ticket == ticket
```

## Story: Do something outside, once

> As the owner, I want a change I approved to happen at most once, and to be told when nobody can tell whether it happened.

### An attempt is planned, sent, and then confirmed, refused or unknown

```quint
type Outcome = Planned | Sent | Confirmed | Refused | Unknown
type Attempt = { id: int, outcome: Outcome }

pure def plan(id: int): Attempt = { id: id, outcome: Planned }

pure def dispatch(a: Attempt): Attempt = { ...a, outcome: Sent }
```

### A sent attempt ends as its own answer says, or as unknown when no answer can be trusted

```quint
pure def canConclude(a: Attempt, id: int): bool = a.outcome == Sent and id == a.id

pure def conclude(a: Attempt, confirmed: bool, known: bool): Attempt =
  { ...a, outcome: if (not(known)) Unknown else if (confirmed) Confirmed else Refused }
```

### An attempt whose outcome is unknown or confirmed is never concluded again, and one cut off in flight ends unknown

```quint
pure def cutOff(a: Attempt): Attempt = if (a.outcome == Sent) { ...a, outcome: Unknown } else a

pure def lawAnEndedAttemptIsNotConcludedAgain(id: int, confirmed: bool, known: bool): bool =
  not(canConclude(conclude({ id: id, outcome: Sent }, confirmed, known), id))

pure def lawACutOffAttemptEndsUnknown(id: int): bool =
  cutOff({ id: id, outcome: Sent }).outcome == Unknown and cutOff(plan(id)) == plan(id)
```

## Story: Confirm what was shown

> As the owner, I want my confirmation to apply only to what I was shown, and only once.

### A review remembers which revision of the thing it showed, and the thing can change at any time

```quint
type Review = { showing: bool, revision: int, shown: int }

pure val unreviewed: Review = { showing: false, revision: 0, shown: 0 }

pure def revise(r: Review): Review = { ...r, revision: r.revision + 1 }
```

### Showing the review shows the thing as it is now

```quint
pure def present(r: Review): Review = { ...r, showing: true, shown: r.revision }

pure def dismiss(r: Review): Review = { ...r, showing: false }
```

### Only an open review of the thing as it is now can be confirmed, and confirming closes it

```quint
pure def canConfirm(r: Review): bool = r.showing and r.shown == r.revision

pure def confirm(r: Review): Review = { ...r, showing: false }

pure def lawAChangeVoidsTheReview(revision: int): bool =
  not(canConfirm(revise(present({ showing: false, revision: revision, shown: 0 }))))

pure def lawAConfirmationIsSpent(revision: int): bool =
  not(canConfirm(confirm(present({ showing: false, revision: revision, shown: 0 }))))
```

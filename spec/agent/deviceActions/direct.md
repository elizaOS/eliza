# Direct runs

How much one message of the owner may run on the device without a review,
and that the device carries out one operation at a time. Whether an
operation may skip its review at all is the [operations' rule](./operations.md),
and whether the owner allows it is [execution](./execution.md)'s; this
machine adds what a whole message may do. It runs on the device beside the
executor, in `DeviceExecution` from the `@elizaos/agent` root, which numbers
each message in the order its first direct request reaches the device and
each operation it carries out.

## Story: Let the agent show me things without asking each time

> As the owner, I want the agent to open what I asked for straight away, and
> to stop and ask me as soon as one message would do more than a few such
> things, open more than one web page, or after one of them went wrong.

### The device knows the newest message it ran something for directly, how many it ran, whether one opened a web page, whether one failed, and what it is carrying out

```quint
type Desk = { message: int, started: int, paged: bool, ended: bool, running: int }

pure val initial: Desk = { message: 0, started: 0, paged: false, ended: false, running: 0 }
pure val maxDirect = 4
```

### A message runs at most four operations directly, at most one of them opening a web page, never after a newer message did, and none once one of its direct runs failed

A request that the message cannot run directly is reviewed on the device
like any other.

```quint
pure def canAdmit(d: Desk, message: int, page: bool): bool =
  message > d.message or (message > 0 and message == d.message and not(d.ended) and d.started < maxDirect and not(page and d.paged))

pure def admit(d: Desk, message: int, page: bool): Desk =
  if (message > d.message) { ...d, message: message, started: 1, paged: page, ended: false }
  else { ...d, started: d.started + 1, paged: d.paged or page }
```

### A direct run that does not apply ends its message's direct runs: the rest of the message waits for review

A run that was refused, never claimed, never called or whose result is
unknown did not apply.

```quint
pure def canStop(d: Desk, message: int): bool = message > 0 and message == d.message and not(d.ended)

pure def stop(d: Desk, message: int): Desk = { ...d, ended: true }
```

### A message never runs more than four operations directly, and a web page it opened was one of them

```quint
pure def alwaysAtMostFourDirectRunsAMessage(d: Desk): bool =
  d.message >= 0 and 0 <= d.started and d.started <= maxDirect and (d.paged implies d.started > 0)
    and ((d.started > 0 or d.ended) implies d.message > 0)
```

### The count of direct runs starts again only with a newer message

```quint
pure def stepTheCountRestartsOnlyWithANewerMessage(before: Desk, via: str, after: Desk): bool =
  (after.started < before.started implies after.message > before.message)
    and (after.started > before.started implies via == "admit")
    and after.message >= before.message
```

### A message whose direct run failed runs nothing more directly

```quint
pure def stepAnEndedMessageStaysEnded(before: Desk, via: str, after: Desk): bool =
  (before.ended and not(after.ended)) implies after.message > before.message

pure def lawAFailedMessageRunsNothingMoreDirectly(d: Desk, message: int, page: bool): bool =
  canStop(d, message) implies not(canAdmit(stop(d, message), message, page))
```

### A second web page in one message needs review

```quint
pure def lawASecondWebPageNeedsReview(d: Desk): bool =
  d.paged implies not(canAdmit(d, d.message, true))
```

### An older message never runs anything directly once a newer one has

```quint
pure def lawAnOlderMessageNeedsReview(d: Desk, message: int, page: bool): bool =
  message < d.message implies not(canAdmit(d, message, page))
```

### A message can use all four direct runs, open a web page, and end early

```quint
pure def sometimesFourRan(d: Desk): bool = d.started == maxDirect and not(d.ended)

pure def sometimesAPageOpened(d: Desk): bool = d.paged and not(d.ended)

pure def sometimesEndedByAFailure(d: Desk): bool = d.ended and d.started > 0
```

## Story: One operation at a time

> As the owner, I want the device to carry out one thing the agent asked
> for at a time, whether I approved it or it ran directly, so that no two
> operations race each other.

### The device calls an executor only while no other operation is being carried out, and the one carried out frees the device when it settles

```quint
pure def canPerform(d: Desk, operation: int): bool = operation > 0 and d.running == 0

pure def perform(d: Desk, operation: int): Desk = { ...d, running: operation }

pure def canPerformed(d: Desk, operation: int): bool = operation > 0 and d.running == operation

pure def performed(d: Desk, operation: int): Desk = { ...d, running: 0 }
```

### An operation starts only while none is being carried out, and the one carried out stops only when it settles

```quint
pure def stepOneOperationAtATime(before: Desk, via: str, after: Desk): bool =
  ((after.running != 0 and after.running != before.running) implies (before.running == 0 and via == "perform"))
    and ((before.running != 0 and after.running != before.running) implies via == "performed")

pure def alwaysTheRunningOperationIsNumbered(d: Desk): bool = d.running >= 0
```

### An operation can wait while another is carried out

```quint
pure def sometimesOneIsCarriedOut(d: Desk): bool = d.running > 0 and d.started > 0
```

### What the simulator tries

```quint
pure val messageValues = Set(1, 2, 3)
pure val operationValues = Set(1, 2)
```

# Notifications

The inbox serializes every mutation, persists it with acknowledged or
ambiguous writes, reconciles ambiguity, fences reads on durable state and
restarts from disk. Its children own the rest of the service:

- [Startup](./startup.md): snapshot validation, hydration and migration.
- [Pagination](./cursor.md): a client's scan fence over the inbox.
- [Payload ownership](./payload.md): copies held apart from producers and observers.
- [Recovery](./recovery.md) and [recovery ownership](./recoveryOwners.md):
  retrying a failed service without concurrent loaders.

## Story: Read durable notifications across retries and restart

> As a user, I want an inbox whose read cursor is tied to its durable epoch
> and sequence, so a failed or ambiguous write, a fan-out failure or a
> restart never corrupts what I page through.

A failed or ambiguous write must be reconciled before another mutation.
Observational fan-out failure leaves durable data intact. Closing waits for
in-flight work and rejects new admission.

### Inbox mutations retain stable IDs and increasing sequence coordinates

Admission snapshots a mutation and appends it to the serialized tail. Accepted operations survive a subsequent close request. The head evaluates against the then-current inbox; removing a missing row and marking a missing or already-read row complete without persistence. Notification IDs are fresh values from the host UUID boundary. `issuedIds` is ghost history for that boundary, including deleted rows and failed writes; it is not a new runtime registry. At execution, add prunes expired rows, removes all matching group rows and derives count from the first surviving prior group only when coalescing is requested. The replacement receives a fresh sequence and unread state. The source numeric sequence ceiling is JavaScript's maximum safe integer; exhaustion rejects an accepted add before mutation.

```quint
import numbers as Num from "../numbers"
type ExpiryMode = Unspecified | Permanent | Deadline
type Expiry = { mode: ExpiryMode, at: int }
type GroupCount = { explicit: bool, value: int }
type Notice = { id: str, sequence: int, read: bool, groupKey: str, count: GroupCount, expiry: Expiry }
type NoticeInput = { id: str, groupKey: str, hasCount: bool, count: int, expiry: Expiry, silent: bool, coalesce: bool }
pure val emptyInput: NoticeInput = { id: "", groupKey: "", hasCount: false, count: 0, expiry: { mode: Unspecified, at: 0 }, silent: false, coalesce: true }
pure val inputValues = Set({ ...emptyInput, id: "notice1", groupKey: "group1" }, { ...emptyInput, id: "notice2", groupKey: "group1", silent: true }, { ...emptyInput, id: "notice3", groupKey: "group1", hasCount: true, count: 7, coalesce: false })
type InboxPhase = Ready | Writing | Uncertain | Closed
type WriteOutcome = Acknowledged | RejectedBefore | LostAcknowledgement
type MutationKind = AddNotice | RemoveNotice | MarkNotice | MarkGroup | MarkAll | ClearNotices
type ProjectionDecision = ProjectionMatches | ProjectionDiffers | ProjectionThrows
type NoticeMutation = { kind: MutationKind, id: str, input: NoticeInput, checkProjection: bool }
pure val emptyMutation: NoticeMutation = { kind: ClearNotices, id: "", input: emptyInput, checkProjection: false }
pure val emptyNotice: Notice = { id: "", sequence: 0, read: false, groupKey: "", count: { explicit: false, value: 0 }, expiry: { mode: Unspecified, at: 0 } }
type Inbox = { issuedIds: Set[str], affected: int, reusedProjection: str, now: int, phase: InboxPhase, memory: List[Notice], disk: List[Notice], sequence: int, diskSequence: int, epoch: int, readValid: bool, readRows: List[Notice], readSequence: int, readEpoch: int, failed: bool, published: bool, acknowledged: bool, closing: bool, pending: List[NoticeMutation], executing: bool, admitted: int, completed: int }
pure val initial: Inbox = { issuedIds: Set(), affected: 0, reusedProjection: "", now: 0, phase: Ready, memory: List(), disk: List(), sequence: 0, diskSequence: 0, epoch: 0, readValid: false, readRows: List(), readSequence: 0, readEpoch: 0, failed: false, published: false, acknowledged: false, closing: false, pending: List(), executing: false, admitted: 0, completed: 0 }
pure def canEnqueueNotice(s: Inbox, id: str): bool = not(s.closing) and s.phase != Closed and id != "" and not(s.issuedIds.contains(id))
pure def enqueueNotice(s: Inbox, id: str): Inbox = { ...s, issuedIds: s.issuedIds.union(Set(id)), pending: s.pending.append({ kind: AddNotice, id: id, input: { ...emptyInput, id: id }, checkProjection: false }), admitted: s.admitted + 1, readValid: false }
pure val idValues = Set("notice1", "notice2", "notice3")
pure def canRemove(s: Inbox, id: str): bool = not(s.closing) and s.phase != Closed
pure def remove(s: Inbox, id: str): Inbox = { ...s, pending: s.pending.append({ kind: RemoveNotice, id: id, input: emptyInput, checkProjection: false }), admitted: s.admitted + 1, readValid: false }
pure def canMarkRead(s: Inbox, id: str): bool = not(s.closing) and s.phase != Closed
pure def markRead(s: Inbox, id: str): Inbox = { ...s, pending: s.pending.append({ kind: MarkNotice, id: id, input: emptyInput, checkProjection: false }), admitted: s.admitted + 1, readValid: false }
pure def canMarkGroupRead(s: Inbox, groupKey: str): bool = not(s.closing) and s.phase != Closed
pure def markGroupRead(s: Inbox, groupKey: str): Inbox = { ...s, pending: s.pending.append({ kind: MarkGroup, id: groupKey, input: emptyInput, checkProjection: false }), admitted: s.admitted + 1, readValid: false }
pure def canMarkAllRead(s: Inbox): bool = not(s.closing) and s.phase != Closed
pure def markAllRead(s: Inbox): Inbox = { ...s, pending: s.pending.append({ kind: MarkAll, id: "", input: emptyInput, checkProjection: false }), admitted: s.admitted + 1, readValid: false }
pure def matchesRead(mutation: NoticeMutation, row: Notice): bool = mutation.kind == MarkAll or (mutation.kind == MarkNotice and row.id == mutation.id) or (mutation.kind == MarkGroup and mutation.id != "" and row.groupKey == mutation.id)
pure val groupKeyValues = Set("", "group1", "missing")
pure def canClear(s: Inbox): bool = not(s.closing) and s.phase != Closed
pure def clear(s: Inbox): Inbox = { ...s, pending: s.pending.append({ kind: ClearNotices, id: "", input: emptyInput, checkProjection: false }), admitted: s.admitted + 1, readValid: false }
pure def canEnqueueGrouped(s: Inbox, input: NoticeInput): bool = canEnqueueNotice(s, input.id)
pure def enqueueGrouped(s: Inbox, input: NoticeInput): Inbox = { ...s, issuedIds: s.issuedIds.union(Set(input.id)), pending: s.pending.append({ kind: AddNotice, id: input.id, input: input, checkProjection: false }), admitted: s.admitted + 1, readValid: false }
pure def canSetClock(s: Inbox, now: int): bool = now >= 0
pure def setClock(s: Inbox, now: int): Inbox = { ...s, now: now }
pure val nowValues = Set(0, 1, 1000, 86400001)
pure def pendingProjection(s: Inbox): List[Notice] = {
  val queuedMutation = s.pending.nthOr(0, emptyMutation)
  if (queuedMutation.checkProjection and queuedMutation.kind == AddNotice) s.memory.select(row => row.groupKey == queuedMutation.input.groupKey) else List()
}
pure def tailReady(s: Inbox): bool = s.phase == Ready and not(s.executing) and s.pending.length() > 0
pure def canStartNext(s: Inbox): bool = tailReady(s) and pendingProjection(s).length() != 1
pure def retainedBeforeAdd(rows: List[Notice], groupKey: str, now: int): List[Notice] =
  rows.select(row => notificationVisible(row.expiry, now) and (groupKey == "" or row.groupKey != groupKey))
pure def addedNotification(s: Inbox, mutation: NoticeMutation): Notice = {
  val group = s.memory.select(row => notificationVisible(row.expiry, s.now) and mutation.input.groupKey != "" and row.groupKey == mutation.input.groupKey)
  val prior = group.nthOr(0, emptyNotice)
  {
    id: mutation.id,
    sequence: s.sequence + 1,
    read: false,
    groupKey: mutation.input.groupKey,
    count: groupCount(mutation.input.hasCount, mutation.input.count, mutation.input.coalesce and group.length() > 0, prior.count.explicit, prior.count.value),
    expiry: groupExpiry(mutation.input.expiry, mutation.input.silent, s.now, 86400000)
  }
}
pure def markedNotifications(rows: List[Notice], mutation: NoticeMutation): List[Notice] =
  rows.listMap(row => if (matchesRead(mutation, row)) { ...row, read: true } else row)
pure def removesNotification(rows: List[Notice], id: str): List[Notice] =
  rows.select(row => row.id != id)
pure def readMark(mutation: NoticeMutation): bool =
  mutation.kind == MarkNotice or mutation.kind == MarkGroup or mutation.kind == MarkAll
pure def startNext(s: Inbox): Inbox = {
  val mutation = s.pending.nthOr(0, emptyMutation)
  val exhausted = mutation.kind == AddNotice and s.sequence >= Num::maxSafeInteger
  val readChanges = s.memory.select(row => matchesRead(mutation, row) and not(row.read))
  val affected = if (mutation.kind == AddNotice) 1 else if (mutation.kind == RemoveNotice) s.memory.select(row => row.id == mutation.id).length() else if (mutation.kind == ClearNotices) s.memory.length() else readChanges.length()
  val changed = not(exhausted) and (mutation.kind == AddNotice or mutation.kind == ClearNotices or (mutation.kind == RemoveNotice and s.memory.some(row => row.id == mutation.id)) or readChanges.length() > 0)
  val rows = if (not(changed)) s.memory
    else if (mutation.kind == AddNotice) retainedBeforeAdd(s.memory, mutation.input.groupKey, s.now).append(addedNotification(s, mutation))
    else if (mutation.kind == RemoveNotice) removesNotification(s.memory, mutation.id)
    else if (readMark(mutation)) markedNotifications(s.memory, mutation)
    else List()
  {
    ...s,
    affected: if (exhausted) 0 else affected,
    reusedProjection: "",
    pending: s.pending.removeAt(0),
    memory: rows,
    sequence: if (changed and mutation.kind == AddNotice) s.sequence + 1 else s.sequence,
    phase: if (changed) Writing else Ready,
    executing: changed,
    completed: if (changed) s.completed else s.completed + 1,
    readValid: false,
    failed: exhausted,
    acknowledged: false,
    published: false
  }
}
pure def alwaysNoticeIdsAreUnique(s: Inbox): bool = s.memory.every(row => s.memory.select(other => other.id == row.id).length() == 1) and s.disk.every(row => s.disk.select(other => other.id == row.id).length() == 1)
pure def stepAddPrunesExpiredPriorRows(before: Inbox, via: str, after: Inbox): bool =
  via != "startNext" or after.phase != Writing or before.pending.nthOr(0, emptyMutation).kind != AddNotice or before.memory.every(row => notificationVisible(row.expiry, before.now) or not(after.memory.some(remaining => remaining.id == row.id)))
pure def stepGroupedAddReplacesEveryPriorGroupRow(before: Inbox, via: str, after: Inbox): bool = {
  val mutation = before.pending.nthOr(0, emptyMutation)
  via != "startNext" or after.phase != Writing or mutation.kind != AddNotice or mutation.input.groupKey == "" or (after.memory.select(row => row.groupKey == mutation.input.groupKey).length() == 1 and after.memory.some(row => row.id == mutation.id and not(row.read)))
}
pure def sometimesGroupedCountIncreases(s: Inbox): bool = s.memory.some(row => row.groupKey != "" and row.count.explicit and row.count.value > 1)
pure def alwaysQueueAccountsForEveryAdmission(s: Inbox): bool = s.admitted >= 0 and s.completed >= 0 and s.admitted == s.completed + s.pending.length() + (if (s.executing) 1 else 0)
pure def alwaysActiveWriteOwnsTail(s: Inbox): bool = (s.phase == Writing implies s.executing) and (s.executing implies (s.phase == Writing or s.phase == Uncertain or (s.phase == Ready and s.acknowledged and not(s.published))))
pure def alwaysCoordinatesRemainValid(s: Inbox): bool = s.now >= 0 and s.sequence >= 0 and s.diskSequence >= 0 and s.memory.every(row => row.sequence > 0 and row.sequence <= s.sequence) and s.disk.every(row => row.sequence > 0 and row.sequence <= s.diskSequence)
```

### Acknowledgement publishes success while ambiguity requires reconciliation

Both failure-before-commit and lost-acknowledgement paths report failure. A lost acknowledgement may nevertheless have changed disk. Reconciliation re-reads the durable state instead of guessing the outcome. Fan-out is permitted only after an acknowledged write.

```quint
pure def canPersist(s: Inbox, writeOutcome: WriteOutcome): bool = s.phase == Writing
pure def persist(s: Inbox, writeOutcome: WriteOutcome): Inbox = {
  ...s,
  disk: if (writeOutcome == RejectedBefore) s.disk else s.memory,
  diskSequence: if (writeOutcome == RejectedBefore) s.diskSequence else s.sequence,
  phase: if (writeOutcome == Acknowledged) Ready else Uncertain,
  failed: writeOutcome != Acknowledged,
  acknowledged: writeOutcome == Acknowledged,
  published: false,
  executing: true,
  completed: s.completed
}
pure def canReconcile(s: Inbox, readable: bool): bool = s.phase == Uncertain
pure def reconcile(s: Inbox, readable: bool): Inbox =
  if (readable) { ...s, memory: s.disk, sequence: s.diskSequence, phase: Ready, executing: false, completed: if (s.executing) s.completed + 1 else s.completed } else { ...s, executing: false, completed: if (s.executing) s.completed + 1 else s.completed }
pure def canBroadcast(s: Inbox): bool = s.phase == Ready and s.executing and s.acknowledged and not(s.failed) and not(s.published)
pure def broadcast(s: Inbox): Inbox = { ...s, published: true, executing: false, completed: s.completed + 1 }
pure def alwaysReadyMatchesDisk(s: Inbox): bool = s.phase != Ready or (s.memory == s.disk and s.sequence == s.diskSequence)
pure def alwaysPublishedWasAcknowledged(s: Inbox): bool = s.published implies (s.phase == Ready and s.acknowledged and not(s.failed))
pure def sometimesAmbiguousWrite(s: Inbox): bool = s.phase == Uncertain and s.failed and s.diskSequence > 0
```

### Read fences use quiescent durable state and restart reloads that state

A close request immediately rejects new admission and reads. Already admitted operations continue, including their acknowledged fan-out. A queued operation whose uncertainty reconciliation fails returns failure and releases its tail position. Close resolves only after every admitted position settles. Restart creates a new service over durable rows and cannot rebroadcast a prior write. Fairness assumes accepted persistence calls and fan-out return. Unreadable storage may reject each queued operation and release its position. An admitted prefix settles even while the inbox remains open and later operations are admitted. Queue counters measure that prefix because every mutation executes, completes or fails in admission order.

```quint
pure def canRead(s: Inbox): bool = s.phase == Ready and not(s.closing) and not(s.executing) and s.pending.length() == 0
pure def read(s: Inbox): Inbox = { ...s, readValid: true, readRows: s.disk, readSequence: s.diskSequence, readEpoch: s.epoch }
pure def canRequestClose(s: Inbox): bool = s.phase != Closed and not(s.closing)
pure def requestClose(s: Inbox): Inbox = { ...s, closing: true, readValid: false }
pure def canRejectQueuedUnreadable(s: Inbox): bool = s.phase == Uncertain and not(s.executing) and s.pending.length() > 0
pure def rejectQueuedUnreadable(s: Inbox): Inbox = { ...s, pending: s.pending.removeAt(0), completed: s.completed + 1, failed: true }
pure def canClose(s: Inbox): bool = s.closing and s.phase != Closed and not(s.executing) and s.pending.length() == 0
pure def close(s: Inbox): Inbox = { ...s, phase: Closed, memory: List(), readValid: false, acknowledged: false, published: false }
pure def alwaysClosedTailIsDrained(s: Inbox): bool = s.phase == Closed implies (s.closing and not(s.executing) and s.pending.length() == 0 and s.admitted == s.completed)
pure def lawClosingRejectsAdmission(s: Inbox, id: str): bool = s.closing implies (not(canEnqueueNotice(s, id)) and not(canEnsureGroupedProjection(s, { ...emptyInput, id: id })) and not(canRemove(s, id)) and not(canMarkRead(s, id)) and not(canClear(s)) and not(canMarkGroupRead(s, id)) and not(canMarkAllRead(s)))
pure def canRestart(s: Inbox): bool = s.phase == Closed
pure def restart(s: Inbox): Inbox = { ...s, phase: Ready, memory: s.disk, sequence: s.diskSequence, readValid: false, closing: false, failed: false, acknowledged: false, published: false }
pure def canReplaceInbox(s: Inbox): bool = s.phase == Closed
pure def replaceInbox(s: Inbox): Inbox = { ...s, memory: List(), disk: List(), sequence: 0, diskSequence: 0, epoch: s.epoch + 1, readValid: false }
pure def alwaysReadFenceMatchesDurableState(s: Inbox): bool = s.readValid implies (s.phase == Ready and not(s.closing) and not(s.executing) and s.pending.length() == 0 and s.readRows == s.disk and s.readSequence == s.diskSequence and s.readEpoch == s.epoch)
pure def sometimesReadDurableNotifications(s: Inbox): bool = s.readValid and s.readRows.length() > 0
pure def sometimesClosedInbox(s: Inbox): bool = s.phase == Closed
pure def sometimesClosingDrainsAcceptedWrite(s: Inbox): bool = s.closing and s.executing
pure def sometimesQueuedWriteSurvivesClosing(s: Inbox): bool = s.closing and s.pending.length() > 0
pure val fair_startNext = "weak"
pure val fair_checkGroupedProjection = "weak"
pure val fair_persist = "weak"
pure val fair_reconcile = "weak"
pure val fair_broadcast = "weak"
pure val fair_rejectQueuedUnreadable = "weak"
pure val fair_close = "weak"
pure def leadsToAdmittedTailDrains(s: Inbox, later: Inbox): bool = s.closing implies later.phase == Closed
pure def leadsToAdmittedOperationsSettle(s: Inbox, later: Inbox): bool =
  s.admitted > s.completed implies later.completed >= s.admitted
```

### Pending fresh IDs remain separate from existing inbox rows

Unique live rows alone do not constrain a fabricated
pending add to carry a distinct ID after an ambiguous write reconciles. The
UUID boundary supplies fresh IDs across admissions. Ghost history records
that assumption, and pending additions retain distinct IDs and their original
input identity while serialized mutations and reconciliation run. A published
result is in the ready phase; an uncertain write cannot publish before its
acknowledgement.

```quint
pure def freshPendingAgainstRows(s: Inbox, mutation: NoticeMutation): bool =
  mutation.kind == AddNotice implies mutation.id != "" and mutation.id == mutation.input.id and
    s.issuedIds.contains(mutation.id) and
    not(s.memory.some(row => row.id == mutation.id)) and not(s.disk.some(row => row.id == mutation.id))
pure def alwaysFreshNotificationIdentity(s: Inbox): bool =
  s.memory.every(row => s.issuedIds.contains(row.id)) and s.disk.every(row => s.issuedIds.contains(row.id)) and
  s.pending.every(mutation => freshPendingAgainstRows(s, mutation) and
    (mutation.kind == AddNotice implies s.pending.select(other => other.kind == AddNotice and other.id == mutation.id).length() == 1))
pure def alwaysAffectedRowsNonnegative(s: Inbox): bool = s.affected >= 0
pure def stepReadMarksPreserveCoordinates(before: Inbox, via: str, after: Inbox): bool = {
  val mutation = before.pending.nthOr(0, emptyMutation)
  val isReadMark = mutation.kind == MarkNotice or mutation.kind == MarkGroup or mutation.kind == MarkAll
  via != "startNext" or not(isReadMark) or (after.memory.length() == before.memory.length() and after.sequence == before.sequence and before.memory.every(row => after.memory.some(updated => updated.id == row.id and updated.sequence == row.sequence)))
}
```

## Story: Preserve notification group and expiry policy

> As a user, I want grouped notifications to carry an accurate count,
> unread state and expiry.

Group reads and mark-all reads update every matching unread row without changing its ID, coordinate, or list position; their result is the number changed. An empty group key and already-read rows are no-ops. Explicit producer counts and expiry values win. Implicit counts increase only from an active prior group. Silent notifications receive the existing default expiry, while explicit permanent expiry survives. Expiry affects visibility immediately. The next notification prunes expired rows before group resolution and persists the resulting inbox; it does not retain those expired rows indefinitely.

### Exact grouped projections reuse the durable row

A durable producer can ensure a grouped projection while an earlier write
is still in the inbox tail. Admission snapshots the input. At the head, the
host's exactness callback receives a copy when exactly one stored row has
the requested group key. A match returns that row with its durable
coordinates. A callback throw fails this operation. A mismatch, zero
matches or multiple matches replaces the group with coalescing disabled.
The callback sees stored rows past their expiry. Replacement still prunes
expired rows before creating a row.

```quint
pure def canEnsureGroupedProjection(s: Inbox, input: NoticeInput): bool = canEnqueueNotice(s, input.id)
pure def ensureGroupedProjection(s: Inbox, input: NoticeInput): Inbox = {
  ...s,
  issuedIds: s.issuedIds.union(Set(input.id)),
  pending: s.pending.append({ kind: AddNotice, id: input.id, input: { ...input, coalesce: false }, checkProjection: true }),
  admitted: s.admitted + 1,
  readValid: false
}
pure def canCheckGroupedProjection(s: Inbox, decision: ProjectionDecision): bool = tailReady(s) and pendingProjection(s).length() == 1
pure def checkGroupedProjection(s: Inbox, decision: ProjectionDecision): Inbox = {
  val queuedMutation = s.pending.nthOr(0, emptyMutation)
  val candidate = pendingProjection(s).nthOr(0, emptyNotice)
  if (decision == ProjectionDiffers) {
    ...s,
    pending: s.pending.listMap(mutation => if (mutation.kind == AddNotice and mutation.id == queuedMutation.id) { ...mutation, checkProjection: false } else mutation)
  } else {
    ...s,
    pending: s.pending.removeAt(0),
    completed: s.completed + 1,
    failed: decision == ProjectionThrows,
    acknowledged: false,
    published: false,
    affected: 0,
    reusedProjection: if (decision == ProjectionMatches) candidate.id else ""
  }
}
pure def stepProjectionEvaluationKeepsRows(before: Inbox, via: str, after: Inbox): bool = via != "checkGroupedProjection" or (after.memory == before.memory and after.disk == before.disk and after.sequence == before.sequence and after.diskSequence == before.diskSequence)
pure def sometimesExactProjectionReused(s: Inbox): bool = s.reusedProjection != ""
```

### Group count and expiry use the current row and commit time

```quint
pure val expiryValues = Set({ mode: Unspecified, at: 0 }, { mode: Permanent, at: 0 }, { mode: Deadline, at: 1000 })
pure def groupCount(producerHasCount: bool, producerCount: int, priorActive: bool, priorHasCount: bool, priorCount: int): GroupCount =
  if (producerHasCount) { explicit: true, value: producerCount } else if (not(priorActive)) { explicit: false, value: 0 } else if (priorHasCount) { explicit: true, value: priorCount + 1 } else { explicit: true, value: 2 }
pure def groupExpiry(expiry: Expiry, silent: bool, committedAt: int, defaultLifetime: int): Expiry =
  if (silent and expiry.mode == Unspecified) { mode: Deadline, at: committedAt + defaultLifetime } else expiry
pure def notificationVisible(expiry: Expiry, now: int): bool = expiry.mode != Deadline or now < expiry.at
pure def notificationBadge(expiry: Expiry, now: int, readByUser: bool, silent: bool): bool = notificationVisible(expiry, now) and not(readByUser) and not(silent)
pure def lawProducerCountWins(producerCount: int, priorActive: bool, priorHasCount: bool, priorCount: int): bool = groupCount(true, producerCount, priorActive, priorHasCount, priorCount) == { explicit: true, value: producerCount }
pure def lawPermanentExpiryWins(silent: bool, committedAt: int, defaultLifetime: int): bool = groupExpiry({ mode: Permanent, at: 0 }, silent, committedAt, defaultLifetime).mode == Permanent
pure def lawReadNotificationsHaveNoBadge(expiry: Expiry, now: int, silent: bool): bool = not(notificationBadge(expiry, now, true, silent))
```

### An explicit priority wins, otherwise the category sets it

A notification's priority is the producer's explicit priority when it gives one. Otherwise category "approval" is high, "system" is low and every other category is normal.

```quint
pure val categoryValues = Set("approval", "system", "message")
pure val explicitPriorityValues = Set("", "high", "low", "normal")
pure def notificationPriority(category: str, explicitPriority: str): str =
  if (explicitPriority != "") explicitPriority else if (category == "approval") "high" else if (category == "system") "low" else "normal"
pure def lawExplicitPriorityWins(category: str, explicitPriority: str): bool =
  explicitPriority == "" or notificationPriority(category, explicitPriority) == explicitPriority
pure def lawCategorySetsDefaultPriority(category: str): bool =
  notificationPriority("approval", "") == "high" and notificationPriority("system", "") == "low" and ((category != "approval" and category != "system") implies notificationPriority(category, "") == "normal")
```

## Story: Hand my device only the notice data it can act on

> As the owner, I want my device's copy of a notice to carry only what it
> needs to present and route it, so that unrelated producer fields never reach
> the device and a workflow notice still names the exact run it was posted for.

### A native record carries only closed presentation data, and a workflow notice its exact run route

The native record, paged and broadcast to the device, carries a closed
`data`. A row of category `workflow` whose producer gave a complete run
route carries exactly that route: the kind, `result` or `approval`, the
workflow, run and version, and for an approval its proposal. A route ID is
a non-empty string of at most 128 characters, a proposal of at most 256,
neither with a control character. A workflow row with any route field
missing or malformed, or with another kind, carries no route, and no other
row carries one. An approval's expiry is the record's own `expiresAt`. Any
other row carries only a reminder's owner type and a conversation and
message UUID; no other producer data crosses.

```quint
type RouteText = RouteId({ value: str }) | NotRouteId
type RouteKindText = KindResult | KindApproval | KindOther
type ProducedRoute = { category: str, kind: RouteKindText, workflowId: RouteText, runId: RouteText, versionId: RouteText, proposalId: RouteText }
type NativeRoute = NoRoute | ResultRoute({ workflowId: str, runId: str, versionId: str }) | ApprovalRoute({ workflowId: str, runId: str, versionId: str, proposalId: str })
pure def routeIdGiven(text: RouteText): bool = match text { | RouteId(given) => true | NotRouteId => false }
pure def routeIdOf(text: RouteText): str = match text { | RouteId(given) => given.value | NotRouteId => "" }
pure def nativeRoute(produced: ProducedRoute): NativeRoute =
  if (produced.category != "workflow" or not(routeIdGiven(produced.workflowId) and routeIdGiven(produced.runId) and routeIdGiven(produced.versionId))) NoRoute
  else if (produced.kind == KindResult) ResultRoute({ workflowId: routeIdOf(produced.workflowId), runId: routeIdOf(produced.runId), versionId: routeIdOf(produced.versionId) })
  else if (produced.kind == KindApproval and routeIdGiven(produced.proposalId)) ApprovalRoute({ workflowId: routeIdOf(produced.workflowId), runId: routeIdOf(produced.runId), versionId: routeIdOf(produced.versionId), proposalId: routeIdOf(produced.proposalId) })
  else NoRoute
pure val completeResult: ProducedRoute = { category: "workflow", kind: KindResult, workflowId: RouteId({ value: "w1" }), runId: RouteId({ value: "r1" }), versionId: RouteId({ value: "v1" }), proposalId: NotRouteId }
pure val producedValues = Set(
  completeResult, { ...completeResult, category: "reminder" }, { ...completeResult, runId: NotRouteId }, { ...completeResult, kind: KindOther },
  { ...completeResult, kind: KindApproval }, { ...completeResult, kind: KindApproval, proposalId: RouteId({ value: "step:0" }) })
pure def lawOnlyAWorkflowRowCarriesARoute(produced: ProducedRoute): bool =
  produced.category != "workflow" implies nativeRoute(produced) == NoRoute
pure def lawACarriedRouteIsTheProducersOwn(produced: ProducedRoute): bool =
  val carried = nativeRoute(produced)
  match carried {
    | NoRoute => true
    | ResultRoute(route) => produced.kind == KindResult and route.workflowId == routeIdOf(produced.workflowId) and route.runId == routeIdOf(produced.runId) and route.versionId == routeIdOf(produced.versionId)
    | ApprovalRoute(route) => produced.kind == KindApproval and route.workflowId == routeIdOf(produced.workflowId) and route.runId == routeIdOf(produced.runId) and route.versionId == routeIdOf(produced.versionId) and route.proposalId == routeIdOf(produced.proposalId)
  }
pure def lawAnIncompleteRouteIsNotCarried(produced: ProducedRoute): bool =
  not(routeIdGiven(produced.runId)) implies nativeRoute(produced) == NoRoute
```

### A native record keeps a deep link only when the device can open it

The record keeps the producer's deep link only when it is one of the
device's views: a fixed one (`/chat`, `/automations`, `/clock`, `/notes`,
`/calendar`, `/reminders`, `/tasks`, `/apps/tasks`), or a link to one
conversation or one waiting send of the owner's own messaging accounts:
`/slack/conversations/<team>/<conversation>`, with `/<thread ts>` for a
thread, `/slack/drafts/<draft>`, `/telegram/chats/<peer>`,
`/telegram/proposals/<proposal>`, `/signal/chats/<chat>` and
`/signal/proposals/<proposal>`. Slack supplies a team, conversation and
message time as Slack writes them, or a draft as `slack-draft-<uuid>`.
Telegram supplies a peer as `user:`, `chat:` or `channel:` followed by a
positive number, or a positive proposal number.

Only a message from Signal with the matching group can carry a Signal
link. A Signal chat is `aci:` or `group:` followed by 1 to 64 ASCII letters,
digits, underscores or hyphens, `note:self`, or `+` followed by 7 to 15
digits with a nonzero first digit. The group is `signal:<chat>` with the
raw chat key. The link carries that key as one path component, encoding
only the colon as `%3A` or the plus as `%2B`. A Signal proposal uses
`signal:proposal` and a decimal ID from 1 through 9007199254740991 with
no leading zeros. A tap can open a conversation or a review, never send
or decide. This does not change [which chats notify](../../signal/notices.md).

An unknown or malformed link, including extra path components, a query
or a fragment, is dropped. So is a Signal source or group paired with
another destination. In each case the notice still crosses without a link.

```quint
type LinkText = FixedViewLink | SlackConversationLink | SlackThreadLink | SlackDraftLink | TelegramChatLink | TelegramProposalLink | SignalChatLink | SignalProposalLink | MalformedLink | ForeignLink
type LinkOrigin = OtherProducer | SignalChatGroup | SignalProposalGroup | InconsistentSignal
pure def deviceOpens(link: LinkText): bool = link != MalformedLink and link != ForeignLink
pure def keptLink(given: bool, link: LinkText, origin: LinkOrigin): bool =
  given and deviceOpens(link) and
    (if (link == SignalChatLink) origin == SignalChatGroup
     else if (link == SignalProposalLink) origin == SignalProposalGroup
     else origin == OtherProducer)
pure val linkValues = Set(FixedViewLink, SlackConversationLink, SlackThreadLink, SlackDraftLink, TelegramChatLink, TelegramProposalLink, SignalChatLink, SignalProposalLink, MalformedLink, ForeignLink)
pure def lawAMalformedOrForeignLinkIsDropped(given: bool, link: LinkText, origin: LinkOrigin): bool =
  (link == MalformedLink or link == ForeignLink) implies not(keptLink(given, link, origin))
pure def lawNoLinkIsMadeUp(link: LinkText, origin: LinkOrigin): bool = not(keptLink(false, link, origin))
pure def lawSignalOpensOnlyItsOwnDestination(link: LinkText, origin: LinkOrigin): bool =
  keptLink(true, link, origin) implies
    (origin != InconsistentSignal and (origin == SignalChatGroup) == (link == SignalChatLink) and
      (origin == SignalProposalGroup) == (link == SignalProposalLink))
pure def lawMatchingSignalLinksAreKept(link: LinkText): bool =
  (link == SignalChatLink implies keptLink(true, link, SignalChatGroup)) and
  (link == SignalProposalLink implies keptLink(true, link, SignalProposalGroup))
```

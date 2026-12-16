# Signal conversation

One Signal conversation open on the device (1:1 direct chat, Group V2, or Note to Self), read and written through the agent's signed-in account: newest messages and older pages behind single-use cursors, read receipts emitted only while the owner is viewing an accepted chat, safety number change blocking sends until the owner verifies, message request gating, replies/quotes, reactions, bounded edits (< 10), delete-for-me and owner-reviewed delete-for-everyone, disappearing message timers, and Group V2 admin-gated mutations.

## Story: Read and write a Signal conversation safely

> As the owner, I want to read a Signal thread, see and verify changed safety numbers before sending, keep pending requests from leaking read receipts or sends, edit my own messages within Signal's bounds, confirm delete-for-everyone before sending it, set valid disappearing timers, and manage Group V2 membership under admin rules.

### A conversation holds its kind, membership, request and safety states, read state, disappearing timer, reply target, delete review and change attempt

```quint
import outside as O from "./outside"

type Actor = Owner | Agent | Service | Outsider
type ChatKind = DirectChat | GroupV2 | NoteToSelf
type RequestState = Accepted | PendingRequest | Blocked
type SafetyState = Unverified | Verified | Changed
type GroupAction = RenameGroup | AddMember | RemoveMember | SetAdmin | DemoteAdmin | SetAdminOnly | LeaveGroup
type Change =
  | NoChange
  | SendMsg
  | ReplyMsg
  | ReactMsg
  | EditMsg
  | DeleteForMe
  | DeleteForEveryone
  | SetTimer
  | GroupMutation
  | VerifySafety

type Conversation = {
  signedIn: bool, chat: str, kind: ChatKind,
  isMember: bool, isAdmin: bool, adminOnly: bool,
  requestState: RequestState, safetyState: SafetyState,
  disappearingSeconds: int,
  front: bool, newestLoaded: bool, unread: int,
  read: O::Read, further: bool, pages: int, cursor: str, spent: Set[str],
  replyTo: int, pendingDelete: int, deleteReview: O::Review,
  op: O::Attempt, opKind: Change, pendingTimer: int, pendingLeave: bool,
}

type Effect =
  | ReadMessages({ ticket: int, chat: str, cursor: str })
  | MarkRead({ chat: str, upTo: int })
  | SendMessage({ id: int, chat: str, text: str, replyTo: int, attachmentIds: List[str] })
  | ReactMessage({ id: int, chat: str, msg: int, emoji: str })
  | EditMessage({ id: int, chat: str, msg: int, text: str })
  | DeleteLocal({ id: int, chat: str, msg: int })
  | DeleteEveryone({ id: int, chat: str, msg: int })
  | SetDisappearingTimer({ id: int, chat: str, seconds: int })
  | MutateGroupV2({ id: int, chat: str, op: GroupAction, target: str })
  | VerifySafetyNumber({ id: int, chat: str })

type Moved = { state: Conversation, out: List[Effect] }
type ChatOpening = {
  chat: str, kind: ChatKind, isMember: bool, isAdmin: bool, adminOnly: bool,
  requestState: RequestState, safetyState: SafetyState, seconds: int, front: bool,
}

pure val maxEdits = 10

pure val initial: Conversation = {
  signedIn: false, chat: "", kind: DirectChat,
  isMember: true, isAdmin: false, adminOnly: false,
  requestState: Accepted, safetyState: Unverified,
  disappearingSeconds: 0,
  front: false, newestLoaded: false, unread: 0,
  read: O::unread, further: false, pages: 0, cursor: "", spent: Set(),
  replyTo: 0, pendingDelete: 0, deleteReview: O::unreviewed,
  op: O::plan(0), opKind: NoChange, pendingTimer: 0, pendingLeave: false,
}

pure val openingValues = Set(
  { chat: "aci:alice", kind: DirectChat, isMember: true, isAdmin: false, adminOnly: false, requestState: Accepted, safetyState: Unverified, seconds: 0, front: true },
  { chat: "aci:alice", kind: DirectChat, isMember: true, isAdmin: false, adminOnly: false, requestState: Accepted, safetyState: Changed, seconds: 30, front: true },
  { chat: "aci:bob", kind: DirectChat, isMember: true, isAdmin: false, adminOnly: false, requestState: PendingRequest, safetyState: Unverified, seconds: 0, front: true },
  { chat: "group:team", kind: GroupV2, isMember: true, isAdmin: true, adminOnly: true, requestState: Accepted, safetyState: Verified, seconds: 86400, front: false },
  { chat: "group:team", kind: GroupV2, isMember: true, isAdmin: false, adminOnly: true, requestState: Accepted, safetyState: Unverified, seconds: 0, front: true },
  { chat: "group:left", kind: GroupV2, isMember: false, isAdmin: false, adminOnly: false, requestState: Accepted, safetyState: Unverified, seconds: 0, front: true },
  { chat: "note:self", kind: NoteToSelf, isMember: true, isAdmin: false, adminOnly: false, requestState: Accepted, safetyState: Verified, seconds: 0, front: true },
  { chat: "aci:bad", kind: DirectChat, isMember: true, isAdmin: false, adminOnly: false, requestState: Accepted, safetyState: Unverified, seconds: 99, front: true },
)
pure val chatValues = Set("aci:alice", "group:team", "note:self")
pure val targetValues = Set("", "aci:bob", "Design Team")
pure val ticketValues = 1.to(20)
pure val idValues = 1.to(12)
pure val msgValues = Set(1, 2)
pure val editCountValues = Set(0, 5, 10)
pure val secondsValues = Set(0, 30, 86400, 99)
pure val upToValues = Set(0, 2)
pure val unreadValues = Set(0, 2)
pure val followingValues = Set("", "p1", "p2")
pure val textValues = Set("", "hello")
pure val attachmentIdsValues = Set(List(), List("att-1"))
pure val emojiValues = Set("", "👍")
pure val weight_pageRead = 5
pure val weight_changeAnswered = 5

pure def validTimerSeconds(secs: int): bool =
  secs == 0 or secs == 30 or secs == 300 or secs == 3600 or secs == 86400 or secs == 604800 or secs == 2419200
```

### A conversation accepts outbound sends only when accepted, safety number is not changed, and the owner is a member

```quint
pure def composable(c: Conversation): bool =
  c.signedIn and c.chat != "" and c.requestState == Accepted
    and c.safetyState != Changed and (c.kind != GroupV2 or c.isMember)

pure def lawSafetyChangedBlocksSends(chat: str): bool =
  chat != "" implies not(composable({ ...initial, signedIn: true, chat: chat, safetyState: Changed }))

pure def lawPendingRequestBlocksSends(chat: str): bool =
  chat != "" implies not(composable({ ...initial, signedIn: true, chat: chat, requestState: PendingRequest }))
```

### Opening a chat reads its newest page; closing or signing out clears state and refuses late answers

```quint
pure def asking(cursor: str, c: Conversation): Moved =
  val read = O::ask(c.read)
  { state: { ...c, read: read, further: cursor != "" }, out: List(ReadMessages({ ticket: read.ticket, chat: c.chat, cursor: cursor })) }

pure def canSessionChanged(c: Conversation, signedIn: bool, by: Actor): bool = by == Service and signedIn != c.signedIn

pure def sessionChanged(c: Conversation, signedIn: bool, by: Actor): Conversation =
  if (signedIn) { ...c, signedIn: true }
  else { ...initial, read: O::drop(c.read), op: O::cutOff(c.op), opKind: c.opKind }

pure def canOpenChat(c: Conversation, opening: ChatOpening, by: Actor): bool =
  (by == Owner or by == Agent) and c.signedIn and opening.chat != "" and opening.chat != c.chat and c.op.outcome != O::Sent and validTimerSeconds(opening.seconds)

pure def openChat(c: Conversation, opening: ChatOpening, by: Actor): Moved =
  asking("", {
    ...c,
    chat: opening.chat, kind: opening.kind,
    isMember: if (opening.kind == GroupV2) opening.isMember else true,
    isAdmin: if (opening.kind == GroupV2) opening.isAdmin else false,
    adminOnly: if (opening.kind == GroupV2) opening.adminOnly else false,
    requestState: if (opening.kind == NoteToSelf) Accepted else opening.requestState,
    safetyState: if (opening.kind == NoteToSelf) Verified else opening.safetyState,
    disappearingSeconds: opening.seconds,
    front: opening.front, newestLoaded: false, unread: 0, further: false, pages: 0, cursor: "", spent: Set(),
    replyTo: 0, pendingDelete: 0, deleteReview: O::dismiss(c.deleteReview),
    pendingTimer: 0, pendingLeave: false,
  })

pure def canCloseChat(c: Conversation, by: Actor): bool = (by == Owner or by == Agent) and c.chat != "" and c.op.outcome != O::Sent

pure def closeChat(c: Conversation, by: Actor): Conversation = {
  ...c,
  chat: "", front: false, newestLoaded: false, unread: 0, read: O::drop(c.read), further: false,
  pages: 0, cursor: "", spent: Set(), replyTo: 0, pendingDelete: 0, deleteReview: O::dismiss(c.deleteReview),
  pendingTimer: 0, pendingLeave: false,
}
```

### Read receipts emit only for accepted chats whose newest page is visible in front

```quint
pure def canPageRead(c: Conversation, ticket: int, unread: int, upTo: int, by: Actor): bool =
  by == Service and c.signedIn and c.chat != "" and O::canAnswer(c.read, ticket) and unread >= 0 and upTo >= 0

pure def pageRead(c: Conversation, ticket: int, ok: bool, following: str, unread: int, upTo: int, by: Actor): Moved =
  val read = O::answer(c.read, ok)
  val fresh = following != "" and not(c.spent.contains(following))
  val markNow = ok and not(c.further) and c.front and c.requestState == Accepted and unread > 0 and upTo > 0
  if (not(ok)) { state: { ...c, read: read, further: false }, out: List() }
  else if (not(c.further))
    {
      state: { ...c, read: read, pages: 1, cursor: if (fresh) following else "", spent: Set(), newestLoaded: true, unread: if (markNow) 0 else unread },
      out: if (markNow) List(MarkRead({ chat: c.chat, upTo: upTo })) else List(),
    }
  else { state: { ...c, read: read, further: false, pages: c.pages + 1, cursor: if (fresh) following else "" }, out: List() }

pure def canVisibilityChanged(c: Conversation, front: bool, upTo: int, by: Actor): bool =
  by == Owner and c.chat != "" and front != c.front and upTo >= 0

pure def visibilityChanged(c: Conversation, front: bool, upTo: int, by: Actor): Moved =
  val markNow = front and c.newestLoaded and c.requestState == Accepted and c.unread > 0 and upTo > 0
  { state: { ...c, front: front, unread: if (markNow) 0 else c.unread }, out: if (markNow) List(MarkRead({ chat: c.chat, upTo: upTo })) else List() }

pure def canLoadOlder(c: Conversation, by: Actor): bool =
  (by == Owner or by == Agent) and c.signedIn and c.chat != "" and c.read.status != O::Loading and c.cursor != ""

pure def loadOlder(c: Conversation, by: Actor): Moved =
  asking(c.cursor, { ...c, cursor: "", spent: c.spent.union(Set(c.cursor)) })

pure def alwaysCursorUsedOnce(c: Conversation): bool =
  c.cursor != "" implies (not(c.spent.contains(c.cursor)) and c.pages > 0)
```

### Safety number changes block sends until the Owner's verification is confirmed; replies, sends (including captionless attachments), reactions, bounded edits, timers, deletes and Group V2 mutations run one attempt at a time and commit state changes only on confirmed answers

```quint
pure def free(c: Conversation): bool = c.signedIn and c.chat != "" and c.op.outcome != O::Sent

pure def changing(kind: Change, c: Conversation): Conversation =
  { ...c, op: O::dispatch(O::plan(c.op.id + 1)), opKind: kind }

pure def canSafetyNumberChanged(c: Conversation, by: Actor): bool =
  by == Service and c.signedIn and c.chat != "" and c.kind != NoteToSelf and c.safetyState != Changed

pure def safetyNumberChanged(c: Conversation, by: Actor): Conversation =
  { ...c, safetyState: Changed, replyTo: 0 }

pure def canVerifySafetyNumber(c: Conversation, by: Actor): bool =
  by == Owner and free(c) and c.kind != NoteToSelf and c.safetyState != Verified

pure def verifySafetyNumber(c: Conversation, by: Actor): Moved =
  val changed = changing(VerifySafety, c)
  { state: changed, out: List(VerifySafetyNumber({ id: changed.op.id, chat: c.chat })) }

pure def canSetReply(c: Conversation, msg: int, by: Actor): bool =
  (by == Owner or by == Agent) and composable(c) and msg > 0 and msg != c.replyTo

pure def setReply(c: Conversation, msg: int, by: Actor): Conversation =
  { ...c, replyTo: msg }

pure def canClearReply(c: Conversation, by: Actor): bool = (by == Owner or by == Agent) and c.replyTo > 0

pure def clearReply(c: Conversation, by: Actor): Conversation = { ...c, replyTo: 0 }

pure def canSend(c: Conversation, text: str, attachmentIds: List[str], by: Actor): bool =
  (by == Owner or by == Agent) and composable(c) and free(c) and (text != "" or attachmentIds.length() > 0)

pure def send(c: Conversation, text: str, attachmentIds: List[str], by: Actor): Moved =
  val kind = if (c.replyTo > 0) ReplyMsg else SendMsg
  val changed = changing(kind, c)
  { state: { ...changed, replyTo: 0 }, out: List(SendMessage({ id: changed.op.id, chat: c.chat, text: text, replyTo: c.replyTo, attachmentIds: attachmentIds })) }

pure def canReact(c: Conversation, msg: int, emoji: str, by: Actor): bool =
  (by == Owner or by == Agent) and composable(c) and free(c) and msg > 0

pure def react(c: Conversation, msg: int, emoji: str, by: Actor): Moved =
  val changed = changing(ReactMsg, c)
  { state: changed, out: List(ReactMessage({ id: changed.op.id, chat: c.chat, msg: msg, emoji: emoji })) }

pure def canEdit(c: Conversation, msg: int, text: str, editCount: int, by: Actor): bool =
  (by == Owner or by == Agent) and composable(c) and free(c) and msg > 0 and text != "" and editCount >= 0 and editCount < maxEdits

pure def edit(c: Conversation, msg: int, text: str, editCount: int, by: Actor): Moved =
  val changed = changing(EditMsg, c)
  { state: changed, out: List(EditMessage({ id: changed.op.id, chat: c.chat, msg: msg, text: text })) }

pure def canDeleteForMe(c: Conversation, msg: int, by: Actor): bool =
  by == Owner and free(c) and msg > 0

pure def deleteForMe(c: Conversation, msg: int, by: Actor): Moved =
  val changed = changing(DeleteForMe, c)
  { state: changed, out: List(DeleteLocal({ id: changed.op.id, chat: c.chat, msg: msg })) }

pure def canAskDeleteForEveryone(c: Conversation, msg: int, by: Actor): bool =
  by == Owner and composable(c) and free(c) and msg > 0 and not(c.deleteReview.showing)

pure def askDeleteForEveryone(c: Conversation, msg: int, by: Actor): Conversation =
  { ...c, pendingDelete: msg, deleteReview: O::present(O::revise(c.deleteReview)) }

pure def canConfirmDeleteForEveryone(c: Conversation, by: Actor): bool =
  by == Owner and composable(c) and free(c) and c.pendingDelete > 0 and O::canConfirm(c.deleteReview)

pure def confirmDeleteForEveryone(c: Conversation, by: Actor): Moved =
  val changed = changing(DeleteForEveryone, c)
  {
    state: { ...changed, pendingDelete: 0, deleteReview: O::confirm(c.deleteReview) },
    out: List(DeleteEveryone({ id: changed.op.id, chat: c.chat, msg: c.pendingDelete })),
  }

pure def canDismissDeleteForEveryone(c: Conversation, by: Actor): bool =
  by == Owner and c.deleteReview.showing

pure def dismissDeleteForEveryone(c: Conversation, by: Actor): Conversation =
  { ...c, pendingDelete: 0, deleteReview: O::dismiss(c.deleteReview) }

pure def canSetTimer(c: Conversation, seconds: int, by: Actor): bool =
  (by == Owner or by == Agent) and composable(c) and free(c) and validTimerSeconds(seconds) and seconds != c.disappearingSeconds

pure def setTimer(c: Conversation, seconds: int, by: Actor): Moved =
  val changed = changing(SetTimer, c)
  { state: { ...changed, pendingTimer: seconds }, out: List(SetDisappearingTimer({ id: changed.op.id, chat: c.chat, seconds: seconds })) }

pure def canMutateGroup(c: Conversation, op: GroupAction, target: str, by: Actor): bool =
  composable(c) and free(c) and c.kind == GroupV2
    and (if (op == LeaveGroup) by == Owner else ((by == Owner or by == Agent) and (not(c.adminOnly) or c.isAdmin) and target != ""))

pure def mutateGroup(c: Conversation, op: GroupAction, target: str, by: Actor): Moved =
  val changed = changing(GroupMutation, c)
  {
    state: { ...changed, pendingLeave: op == LeaveGroup },
    out: List(MutateGroupV2({ id: changed.op.id, chat: c.chat, op: op, target: target })),
  }

pure def canChangeAnswered(c: Conversation, id: int, by: Actor): bool = by == Service and O::canConclude(c.op, id)

pure def changeAnswered(c: Conversation, id: int, ok: bool, known: bool, by: Actor): Conversation =
  val applied = ok and known
  val nextSafety = if (applied and c.opKind == VerifySafety) Verified else c.safetyState
  val nextTimer = if (applied and c.opKind == SetTimer) c.pendingTimer else c.disappearingSeconds
  val left = applied and c.opKind == GroupMutation and c.pendingLeave
  {
    ...c,
    op: O::conclude(c.op, ok, known),
    safetyState: nextSafety,
    disappearingSeconds: nextTimer,
    isMember: if (left) false else c.isMember,
    replyTo: if (left) 0 else c.replyTo,
    pendingTimer: 0,
    pendingLeave: false,
  }
```

### Conversation invariants enforce safety number blocking, request gating, edit bounds, owner-reviewed delete-for-everyone and valid timers

```quint
pure def alwaysConversationConsistent(c: Conversation): bool = and {
  c.pages >= 0 and c.unread >= 0 and c.replyTo >= 0 and c.pendingDelete >= 0,
  validTimerSeconds(c.disappearingSeconds),
  validTimerSeconds(c.pendingTimer),
  not(c.signedIn) implies (c.chat == "" and c.read.status != O::Loading and not(c.deleteReview.showing)),
  c.chat == "" implies (not(c.front) and not(c.newestLoaded) and c.pages == 0 and c.replyTo == 0 and not(c.deleteReview.showing)),
  c.replyTo > 0 implies composable(c),
  c.deleteReview.showing implies c.pendingDelete > 0,
}

pure def stepFailedVerifyNeverUnlocksSends(before: Conversation, via: str, after: Conversation): bool =
  (via == "changeAnswered" and before.opKind == VerifySafety and before.safetyState == Changed and after.op.outcome != O::Confirmed)
    implies after.safetyState == Changed

pure def stepMarkedReadOnlyWhenAcceptedAndShown(before: Conversation, via: str, after: Conversation, out: List[Effect]): bool =
  out.every(e => match e {
    | MarkRead(m) =>
      (via == "pageRead" or via == "visibilityChanged") and after.signedIn and after.front
        and after.newestLoaded and after.requestState == Accepted and m.chat == after.chat and m.upTo > 0
    | _ => true
  })

pure def stepOutboundGuardedBySafetyAndReview(before: Conversation, via: str, after: Conversation, out: List[Effect]): bool =
  out.every(e => match e {
    | SendMessage(m) => composable(before) and before.safetyState != Changed and m.chat == before.chat and (m.text != "" or m.attachmentIds.length() > 0)
    | ReactMessage(r) => composable(before) and before.safetyState != Changed and r.chat == before.chat
    | EditMessage(m) => composable(before) and before.safetyState != Changed and m.chat == before.chat and m.text != ""
    | DeleteEveryone(d) => via == "confirmDeleteForEveryone" and composable(before) and O::canConfirm(before.deleteReview) and d.msg == before.pendingDelete and not(after.deleteReview.showing)
    | SetDisappearingTimer(t) => composable(before) and validTimerSeconds(t.seconds)
    | MutateGroupV2(g) => composable(before) and before.kind == GroupV2 and (g.op == LeaveGroup or not(before.adminOnly) or before.isAdmin)
    | _ => true
  })

pure def leadsToReadEnds(c: Conversation, after: Conversation): bool =
  c.read.status == O::Loading implies not(after.read.status == O::Loading and after.read.ticket == c.read.ticket)

pure def leadsToChangeEnds(c: Conversation, after: Conversation): bool =
  c.op.outcome == O::Sent implies after.op.outcome != O::Sent

pure val fair_pageRead = "weak"
pure val fair_changeAnswered = "weak"

pure def sometimesVerifiedAfterSafetyChange(c: Conversation): bool = c.safetyState == Verified and c.opKind == VerifySafety and c.op.outcome == O::Confirmed
pure val eval_witness_sometimesVerifiedAfterSafetyChange = (
  ("sessionChanged", true, Service),
  ("openChat", { chat: "aci:alice", kind: DirectChat, isMember: true, isAdmin: false, adminOnly: false, requestState: Accepted, safetyState: Unverified, seconds: 0, front: true }, Owner),
  ("safetyNumberChanged", Service), ("verifySafetyNumber", Owner), ("changeAnswered", 1, true, true, Service)
)

pure def sometimesDeleteForEveryoneConfirmed(c: Conversation): bool = c.opKind == DeleteForEveryone and c.op.outcome == O::Confirmed
pure val eval_witness_sometimesDeleteForEveryoneConfirmed = (
  ("sessionChanged", true, Service),
  ("openChat", { chat: "aci:alice", kind: DirectChat, isMember: true, isAdmin: false, adminOnly: false, requestState: Accepted, safetyState: Unverified, seconds: 0, front: true }, Owner),
  ("askDeleteForEveryone", 1, Owner), ("confirmDeleteForEveryone", Owner), ("changeAnswered", 1, true, true, Service)
)

pure def sometimesDisappearingTimerSet(c: Conversation): bool = c.disappearingSeconds == 86400 and c.opKind == SetTimer
pure val eval_witness_sometimesDisappearingTimerSet = (
  ("sessionChanged", true, Service),
  ("openChat", { chat: "group:team", kind: GroupV2, isMember: true, isAdmin: true, adminOnly: true, requestState: Accepted, safetyState: Verified, seconds: 0, front: true }, Owner),
  ("setTimer", 86400, Owner), ("changeAnswered", 1, true, true, Service)
)
```

# Telegram conversation

One Telegram chat open on the device, read and written through the agent's signed-in account: its newest messages and older pages behind single-use cursors, marking it read only while the owner is looking at its newest page, a reply target, sending, editing, a reviewed delete and reactions, each change one attempt at a time with an honest outcome, and the read-only guard of a broadcast channel the owner cannot post in.

## Story: Read and write a Telegram conversation

> As the owner, I want to read a Telegram chat, load older messages without repeating a page, have it marked read only while I am looking at its newest messages, and reply, send, edit, delete or react with honest outcomes, never posting where I cannot.

### A conversation holds the chat, its kind and posting right, the ticketed read, the cursor, visibility, the reply target, the delete review and the change attempt

A chat is named by its peer key and a cursor is the opaque text the agent returned; the empty text is none. Message 0 is none.

```quint
import outside as O from "./outside"

type ChatKind = DirectMessage | GroupChat | Supergroup | BroadcastChannel
type Change = NoChange | SendMsg | EditMsg | DeleteMsg | ReactMsg
type Conversation = {
  signedIn: bool, chat: str, kind: ChatKind, canPost: bool,
  front: bool, newestLoaded: bool, unread: int,
  read: O::Read, further: bool, pages: int, cursor: str, spent: Set[str],
  replyTo: int, pendingDelete: int, deleteReview: O::Review,
  op: O::Attempt, opKind: Change,
}

type Effect =
  | ReadMessages({ ticket: int, chat: str, cursor: str })
  | MarkRead({ chat: str, upTo: int })
  | SendMessage({ id: int, chat: str, text: str, replyTo: int })
  | EditMessage({ id: int, chat: str, msg: int, text: str })
  | DeleteMessage({ id: int, chat: str, msg: int })
  | ReactMessage({ id: int, chat: str, msg: int, emoji: str })
type Moved = { state: Conversation, out: List[Effect] }

pure val initial: Conversation = {
  signedIn: false, chat: "", kind: DirectMessage, canPost: true,
  front: false, newestLoaded: false, unread: 0,
  read: O::unread, further: false, pages: 0, cursor: "", spent: Set(),
  replyTo: 0, pendingDelete: 0, deleteReview: O::unreviewed,
  op: O::plan(0), opKind: NoChange,
}

pure val chatValues = Set("user:1", "channel:2")
pure val ticketValues = 1.to(20)
pure val idValues = 1.to(10)
pure val msgValues = Set(1, 2)
pure val upToValues = Set(0, 2)
pure val unreadValues = Set(0, 2)
pure val followingValues = Set("", "p1", "p2")
pure val textValues = Set("", "hello")
pure val emojiValues = Set("", "👍")
pure val weight_pageRead = 6
pure val weight_changeAnswered = 5
```

### A broadcast channel the owner cannot post in takes no message and no reply target

```quint
pure def composable(c: Conversation): bool = c.signedIn and c.chat != "" and (c.kind != BroadcastChannel or c.canPost)

pure def lawReadOnlyChannelTakesNoMessage(chat: str): bool =
  chat != "" implies not(composable({ ...initial, signedIn: true, chat: chat, kind: BroadcastChannel, canPost: false }))
```

### Opening a chat reads its newest page under a new ticket; closing it or signing out clears the conversation and refuses late answers

```quint
pure def asking(cursor: str, c: Conversation): Moved =
  val read = O::ask(c.read)
  { state: { ...c, read: read, further: cursor != "" }, out: List(ReadMessages({ ticket: read.ticket, chat: c.chat, cursor: cursor })) }

pure def canSessionChanged(c: Conversation, signedIn: bool): bool = signedIn != c.signedIn

pure def sessionChanged(c: Conversation, signedIn: bool): Conversation =
  if (signedIn) { ...c, signedIn: true }
  else { ...initial, read: O::drop(c.read), op: O::cutOff(c.op), opKind: c.opKind }

pure def canOpenChat(c: Conversation, chat: str, kind: ChatKind, canPost: bool, front: bool): bool =
  c.signedIn and chat != "" and chat != c.chat and c.op.outcome != O::Sent

pure def openChat(c: Conversation, chat: str, kind: ChatKind, canPost: bool, front: bool): Moved =
  asking("", {
    ...c, chat: chat, kind: kind, canPost: kind != BroadcastChannel or canPost, front: front,
    newestLoaded: false, unread: 0, further: false, pages: 0, cursor: "", spent: Set(),
    replyTo: 0, pendingDelete: 0, deleteReview: O::dismiss(c.deleteReview),
  })

pure def canCloseChat(c: Conversation): bool = c.chat != "" and c.op.outcome != O::Sent

pure def closeChat(c: Conversation): Conversation = {
  ...c, chat: "", front: false, newestLoaded: false, unread: 0, read: O::drop(c.read), further: false,
  pages: 0, cursor: "", spent: Set(), replyTo: 0, pendingDelete: 0, deleteReview: O::dismiss(c.deleteReview),
}
```

### Only the newest read's answer is taken, and the chat is marked read only when its newest page is shown in front

```quint
pure def canPageRead(c: Conversation, ticket: int, unread: int, upTo: int): bool =
  c.signedIn and c.chat != "" and O::canAnswer(c.read, ticket) and unread >= 0 and upTo >= 0

pure def pageRead(c: Conversation, ticket: int, ok: bool, following: str, unread: int, upTo: int): Moved =
  val read = O::answer(c.read, ok)
  val fresh = following != "" and not(c.spent.contains(following))
  val markNow = ok and not(c.further) and c.front and unread > 0 and upTo > 0
  if (not(ok)) { state: { ...c, read: read, further: false }, out: List() }
  else if (not(c.further))
    { state: { ...c, read: read, pages: 1, cursor: if (fresh) following else "", spent: Set(), newestLoaded: true, unread: if (markNow) 0 else unread },
      out: if (markNow) List(MarkRead({ chat: c.chat, upTo: upTo })) else List() }
  else { state: { ...c, read: read, further: false, pages: c.pages + 1, cursor: if (fresh) following else "" }, out: List() }

pure def canVisibilityChanged(c: Conversation, front: bool, upTo: int): bool = c.chat != "" and front != c.front and upTo >= 0

pure def visibilityChanged(c: Conversation, front: bool, upTo: int): Moved =
  val markNow = front and c.newestLoaded and c.unread > 0 and upTo > 0
  { state: { ...c, front: front, unread: if (markNow) 0 else c.unread }, out: if (markNow) List(MarkRead({ chat: c.chat, upTo: upTo })) else List() }

pure def stepMarkedReadOnlyWhenShown(before: Conversation, via: str, after: Conversation, out: List[Effect]): bool =
  out.every(e => match e {
    | MarkRead(m) => (via == "pageRead" or via == "visibilityChanged") and after.signedIn and after.front and after.newestLoaded and m.chat == after.chat and m.chat != "" and m.upTo > 0
    | _ => true
  })
```

### Older messages load behind single-use cursors

```quint
pure def canLoadOlder(c: Conversation): bool = c.signedIn and c.chat != "" and c.read.status != O::Loading and c.cursor != ""

pure def loadOlder(c: Conversation): Moved = asking(c.cursor, { ...c, cursor: "", spent: c.spent.union(Set(c.cursor)) })

pure def alwaysCursorUsedOnce(c: Conversation): bool = c.cursor != "" implies (not(c.spent.contains(c.cursor)) and c.pages > 0)
```

### A reply targets a message only where the owner can post

```quint
pure def canSetReply(c: Conversation, msg: int): bool = composable(c) and msg > 0 and msg != c.replyTo

pure def setReply(c: Conversation, msg: int): Conversation = { ...c, replyTo: msg }

pure def canClearReply(c: Conversation): bool = c.replyTo > 0

pure def clearReply(c: Conversation): Conversation = { ...c, replyTo: 0 }
```

### A send, an edit, a reviewed delete or a reaction is one attempt at a time, under its own number, with an honest outcome

The attempt's number is the send's idempotency key, so a send the agent repeats after a lost answer is the same message to Telegram.

```quint
pure def free(c: Conversation): bool = c.signedIn and c.chat != "" and c.op.outcome != O::Sent

pure def changing(kind: Change, c: Conversation): Conversation = { ...c, op: O::dispatch(O::plan(c.op.id + 1)), opKind: kind }

pure def canSend(c: Conversation, text: str): bool = composable(c) and free(c) and text != ""

pure def send(c: Conversation, text: str): Moved =
  val changed = changing(SendMsg, c)
  { state: { ...changed, replyTo: 0 }, out: List(SendMessage({ id: changed.op.id, chat: c.chat, text: text, replyTo: c.replyTo })) }

pure def canEdit(c: Conversation, msg: int, text: str): bool = composable(c) and free(c) and msg > 0 and text != ""

pure def edit(c: Conversation, msg: int, text: str): Moved =
  val changed = changing(EditMsg, c)
  { state: changed, out: List(EditMessage({ id: changed.op.id, chat: c.chat, msg: msg, text: text })) }

pure def canAskDelete(c: Conversation, msg: int): bool = free(c) and msg > 0 and not(c.deleteReview.showing)

pure def askDelete(c: Conversation, msg: int): Conversation = { ...c, pendingDelete: msg, deleteReview: O::present(O::revise(c.deleteReview)) }

pure def canConfirmDelete(c: Conversation): bool = free(c) and c.pendingDelete > 0 and O::canConfirm(c.deleteReview)

pure def confirmDelete(c: Conversation): Moved =
  val changed = changing(DeleteMsg, c)
  { state: { ...changed, pendingDelete: 0, deleteReview: O::confirm(c.deleteReview) }, out: List(DeleteMessage({ id: changed.op.id, chat: c.chat, msg: c.pendingDelete })) }

pure def canDismissDelete(c: Conversation): bool = c.deleteReview.showing

pure def dismissDelete(c: Conversation): Conversation = { ...c, pendingDelete: 0, deleteReview: O::dismiss(c.deleteReview) }

pure def canReact(c: Conversation, msg: int, emoji: str): bool = free(c) and msg > 0

pure def react(c: Conversation, msg: int, emoji: str): Moved =
  val changed = changing(ReactMsg, c)
  { state: changed, out: List(ReactMessage({ id: changed.op.id, chat: c.chat, msg: msg, emoji: emoji })) }

pure def canChangeAnswered(c: Conversation, id: int): bool = O::canConclude(c.op, id)

pure def changeAnswered(c: Conversation, id: int, ok: bool, known: bool): Conversation = { ...c, op: O::conclude(c.op, ok, known) }
```

### A delete needs a confirmed review, a read-only channel never holds a reply target, and every read or change ends

```quint
pure def alwaysConversationConsistent(c: Conversation): bool =
  c.pages >= 0 and c.unread >= 0 and c.replyTo >= 0 and c.pendingDelete >= 0
    and (not(c.signedIn) implies (c.chat == "" and c.read.status != O::Loading and not(c.deleteReview.showing)))
    and (c.chat == "" implies (not(c.front) and not(c.newestLoaded) and c.pages == 0 and c.replyTo == 0 and not(c.deleteReview.showing)))
    and (c.replyTo > 0 implies composable(c))
    and (c.deleteReview.showing implies c.pendingDelete > 0)

pure def stepDeleteNeedsConfirmedReview(before: Conversation, via: str, after: Conversation, out: List[Effect]): bool =
  out.every(e => match e {
    | DeleteMessage(d) => via == "confirmDelete" and O::canConfirm(before.deleteReview) and d.msg == before.pendingDelete and not(after.deleteReview.showing)
    | _ => true
  })

pure def stepSendsOnlyWhereTheOwnerCanPost(before: Conversation, via: str, after: Conversation, out: List[Effect]): bool =
  out.every(e => match e {
    | SendMessage(m) => composable(before) and m.chat == before.chat and m.text != ""
    | EditMessage(m) => composable(before) and m.chat == before.chat
    | _ => true
  })

pure def leadsToReadEnds(c: Conversation, after: Conversation): bool =
  c.read.status == O::Loading implies not(after.read.status == O::Loading and after.read.ticket == c.read.ticket)

pure def leadsToChangeEnds(c: Conversation, after: Conversation): bool = c.op.outcome == O::Sent implies after.op.outcome != O::Sent

pure val fair_pageRead = "weak"
pure val fair_changeAnswered = "weak"

pure def sometimesMarkedReadVisibly(c: Conversation): bool = c.front and c.newestLoaded and c.unread == 0 and c.pages >= 1
pure val eval_witness_sometimesMarkedReadVisibly = (("sessionChanged", true), ("openChat", "user:1", DirectMessage, true, true), ("pageRead", 1, true, "", 2, 2))
pure def sometimesOlderPageLoaded(c: Conversation): bool = c.pages >= 2
pure val eval_witness_sometimesOlderPageLoaded = (("sessionChanged", true), ("openChat", "user:1", DirectMessage, true, true), ("pageRead", 1, true, "p1", 0, 2), "loadOlder", ("pageRead", 2, true, "", 0, 2))
pure def sometimesSent(c: Conversation): bool = c.opKind == SendMsg and c.op.outcome == O::Confirmed
pure val eval_witness_sometimesSent = (("sessionChanged", true), ("openChat", "user:1", DirectMessage, true, true), ("send", "hello"), ("changeAnswered", 1, true, true))
pure def sometimesDeleteConfirmed(c: Conversation): bool = c.opKind == DeleteMsg and c.op.outcome == O::Confirmed
pure val eval_witness_sometimesDeleteConfirmed = (("sessionChanged", true), ("openChat", "user:1", DirectMessage, true, true), ("askDelete", 1), "confirmDelete", ("changeAnswered", 1, true, true))
pure def sometimesReadOnlyChannel(c: Conversation): bool = c.chat != "" and c.kind == BroadcastChannel and not(c.canPost)
pure val eval_witness_sometimesReadOnlyChannel = (("sessionChanged", true), ("openChat", "channel:2", BroadcastChannel, false, true))
```

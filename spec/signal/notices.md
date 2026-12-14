# Signal notices

While the owner's Signal account is signed in, the agent runs the Signal update loop: it catches up on queued envelopes to set a baseline, then announces each new decrypted incoming message through the agent's notification service unless it is the owner's own message, Note to Self, a muted, archived or blocked chat, a pending message request, or the chat currently open in front on the device. Opening or reading a chat withdraws its notice, and signing out or losing notification permission withdraws them all.

## Story: Hear about new Signal messages without noise

> As the owner, I want a notice for each new decrypted Signal message while signed in, never for my own messages, Note to Self, muted, archived, blocked or pending-request chats, or the chat I am currently viewing, and I want reading a chat or signing out to withdraw notices cleanly.

### Watching holds sync status, notification permission, baseline, front chat hold, suppressed sets, active notices and posted count

```quint
type ChatKind = DirectChat | GroupV2 | NoteToSelf
type Incoming = { chat: str, message: int, kind: ChatKind, isOwn: bool, isPendingRequest: bool }

type Notices = {
  syncing: bool, notifyAllowed: bool, since: int, frontChat: str, frontUntil: int,
  muted: Set[str], archived: Set[str], blocked: Set[str], upChats: Set[str], posts: int,
}

type Effect = PostNotice({ chat: str, message: int }) | WithdrawChat({ chat: str }) | WithdrawAll
type Noticed = { state: Notices, out: List[Effect] }

pure val initial: Notices = {
  syncing: false, notifyAllowed: false, since: 0, frontChat: "", frontUntil: 0,
  muted: Set(), archived: Set(), blocked: Set(), upChats: Set(), posts: 0,
}

pure val frontHold = 300000

pure val pointValues = Set(1, 2, 3)
pure val nowValues = Set(1, 400000)
pure val chatValues = Set("", "aci:alice", "group:team", "note:self")
pure val incomingValues = Set(
  { chat: "aci:alice", message: 1, kind: DirectChat, isOwn: false, isPendingRequest: false },
  { chat: "aci:alice", message: 2, kind: DirectChat, isOwn: true, isPendingRequest: false },
  { chat: "aci:alice", message: 3, kind: DirectChat, isOwn: false, isPendingRequest: true },
  { chat: "group:team", message: 4, kind: GroupV2, isOwn: false, isPendingRequest: false },
  { chat: "note:self", message: 5, kind: NoteToSelf, isOwn: false, isPendingRequest: false },
  { chat: "", message: 0, kind: DirectChat, isOwn: false, isPendingRequest: false },
)
pure val weight_arrived = 3
```

### Own, Note to Self, muted, archived, blocked, pending-request and front-chat messages never notify

```quint
pure def shouldNotify(
  isOwn: bool, isPendingRequest: bool, muted: bool, archived: bool, blocked: bool,
  frontChat: str, chat: str, kind: ChatKind
): bool =
  chat != "" and not(isOwn) and not(isPendingRequest) and not(muted) and not(archived) and not(blocked)
    and frontChat != chat and kind != NoteToSelf

pure def lawSuppressedMessagesNeverNotify(chat: str, kind: ChatKind): bool =
  not(shouldNotify(true, false, false, false, false, "", chat, kind))
    and not(shouldNotify(false, true, false, false, false, "", chat, kind))
    and not(shouldNotify(false, false, true, false, false, "", chat, kind))
    and not(shouldNotify(false, false, false, true, false, "", chat, kind))
    and not(shouldNotify(false, false, false, false, true, "", chat, kind))
    and not(shouldNotify(false, false, false, false, false, chat, chat, kind))
    and not(shouldNotify(false, false, false, false, false, "", chat, NoteToSelf))
```

### Signing in starts the loop; losing permission or signing out withdraws all notices

```quint
pure def watching(s: Notices): bool = s.syncing and s.notifyAllowed

pure def openChat(s: Notices, now: int): str = if (now < s.frontUntil) s.frontChat else ""

pure def mayNotify(s: Notices, incoming: Incoming, now: int): bool =
  watching(s) and incoming.message > 0
    and shouldNotify(incoming.isOwn, incoming.isPendingRequest, false, false, false, openChat(s, now), incoming.chat, incoming.kind)

pure def canSyncChanged(s: Notices, syncing: bool, notifyAllowed: bool): bool =
  syncing != s.syncing or notifyAllowed != s.notifyAllowed

pure def syncChanged(s: Notices, syncing: bool, notifyAllowed: bool): Noticed =
  if (not(syncing)) { state: { ...initial, posts: s.posts }, out: if (s.syncing) List(WithdrawAll) else List() }
  else {
    state: { ...s, syncing: true, notifyAllowed: notifyAllowed, upChats: if (notifyAllowed) s.upChats else Set() },
    out: if (s.syncing and not(notifyAllowed)) List(WithdrawAll) else List(),
  }

pure def canChatSettingsChanged(s: Notices, chat: str, isMuted: bool, isArchived: bool, isBlocked: bool): bool =
  s.syncing and chat != ""

pure def chatSettingsChanged(s: Notices, chat: str, isMuted: bool, isArchived: bool, isBlocked: bool): Notices = {
  ...s,
  muted: if (isMuted) s.muted.union(Set(chat)) else s.muted.exclude(Set(chat)),
  archived: if (isArchived) s.archived.union(Set(chat)) else s.archived.exclude(Set(chat)),
  blocked: if (isBlocked) s.blocked.union(Set(chat)) else s.blocked.exclude(Set(chat)),
}
```

### The first catch-up sets the baseline quietly, and later arrivals post only eligible messages

```quint
pure def canCaughtUp(s: Notices, point: int): bool = s.syncing and s.since == 0 and point >= 1

pure def caughtUp(s: Notices, point: int): Notices = { ...s, since: point }

pure def canArrived(s: Notices, point: int, incoming: Incoming, now: int): bool =
  s.syncing and s.since != 0 and point >= s.since and incoming.message >= 0 and now >= 0

pure def arrived(s: Notices, point: int, incoming: Incoming, now: int): Noticed =
  val front = openChat(s, now)
  val eligible = mayNotify(s, incoming, now)
    and not(s.muted.contains(incoming.chat))
    and not(s.archived.contains(incoming.chat))
    and not(s.blocked.contains(incoming.chat))
  val advanced = { ...s, since: point, frontChat: front, frontUntil: if (front == "") 0 else s.frontUntil }
  if (eligible)
    { state: { ...advanced, upChats: s.upChats.union(Set(incoming.chat)), posts: s.posts + 1 }, out: List(PostNotice({ chat: incoming.chat, message: incoming.message })) }
  else { state: advanced, out: List() }
```

### Opening or reading a chat withdraws its notice, and front-chat holds expire after five minutes

```quint
pure def canFrontChatChanged(s: Notices, chat: str, now: int): bool = s.syncing and now >= 0

pure def frontChatChanged(s: Notices, chat: str, now: int): Noticed =
  {
    state: { ...s, frontChat: chat, frontUntil: if (chat != "") now + frontHold else 0, upChats: s.upChats.exclude(Set(chat)) },
    out: if (chat != "") List(WithdrawChat({ chat: chat })) else List(),
  }

pure def canChatRead(s: Notices, chat: str): bool = s.syncing and chat != ""

pure def chatRead(s: Notices, chat: str): Noticed =
  { state: { ...s, upChats: s.upChats.exclude(Set(chat)) }, out: List(WithdrawChat({ chat: chat })) }
```

### No notice posts before baseline or for a suppressed message; reading withdraws and sign-out withdraws all

```quint
pure def alwaysNoticesConsistent(s: Notices): bool =
  s.since >= 0 and s.posts >= 0
    and (not(watching(s)) implies s.upChats.size() == 0)
    and (s.frontChat != "" implies not(s.upChats.contains(s.frontChat)))
    and (s.frontChat == "" implies s.frontUntil == 0)
    and (not(s.syncing) implies (s.since == 0 and s.frontChat == "" and s.muted.size() == 0 and s.archived.size() == 0 and s.blocked.size() == 0))

pure def stepNoNoticeBeforeBaselineOrSuppressed(before: Notices, via: str, after: Notices, out: List[Effect]): bool =
  out.every(e => match e {
    | PostNotice(p) =>
      via == "arrived" and before.since != 0 and watching(before)
        and p.chat != "" and p.message > 0 and p.chat != after.frontChat and after.upChats.contains(p.chat)
        and (after.frontChat == "" or after.frontChat == before.frontChat)
        and not(before.muted.contains(p.chat)) and not(before.archived.contains(p.chat)) and not(before.blocked.contains(p.chat))
    | _ => true
  })

pure def stepReadingWithdrawsNotices(before: Notices, via: str, after: Notices, out: List[Effect]): bool =
  ((via == "frontChatChanged" and after.frontChat != "") or via == "chatRead") implies
    out.some(e => match e { | WithdrawChat(w) => not(after.upChats.contains(w.chat)) | _ => false })

pure def stepSignOutWithdrawsAll(before: Notices, via: str, after: Notices, out: List[Effect]): bool =
  (via == "syncChanged" and before.syncing and not(after.syncing)) implies (after.upChats.size() == 0 and after.since == 0 and out.includes(WithdrawAll))

pure def sometimesBaselineSetQuietly(s: Notices): bool = s.since > 0 and s.posts == 0
pure val eval_witness_sometimesBaselineSetQuietly = (("syncChanged", true, true), ("caughtUp", 1))
pure def sometimesNoticePosted(s: Notices): bool = s.upChats.size() >= 1 and s.posts >= 1
pure val eval_witness_sometimesNoticePosted = (("syncChanged", true, true), ("caughtUp", 1), ("arrived", 2, { chat: "aci:alice", message: 1, kind: DirectChat, isOwn: false, isPendingRequest: false }, 1))
pure def sometimesNoticeWithdrawnOnRead(s: Notices): bool = s.frontChat != "" and s.posts >= 1 and s.upChats.size() == 0
pure val eval_witness_sometimesNoticeWithdrawnOnRead = (("syncChanged", true, true), ("caughtUp", 1), ("arrived", 2, { chat: "aci:alice", message: 1, kind: DirectChat, isOwn: false, isPendingRequest: false }, 1), ("frontChatChanged", "aci:alice", 1))
```

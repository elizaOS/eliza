# Telegram notices

While the owner's account is signed in, the agent keeps Telegram's update loop: it catches up on what it missed, then follows each update as it arrives. A new incoming message becomes a notice through the agent's notifications, unless it is the owner's own, its chat is muted, archived or a read-only broadcast, or it is in the chat the owner has open on the device. The first catch-up after a sign-in only sets the baseline, so nothing older than the account's first loop is announced; after a restart the agent keeps Telegram's update state and announces what arrived while it was down. The device reports the chat it has open, and repeats the report while the chat stays open; a report not repeated for five minutes lapses, so a device that closed without saying so never silences a chat for long. Opening or reading a chat withdraws its notice, and signing out or losing permission to post withdraws them all.

## Story: Hear about new Telegram messages without noise

> As the owner, I want a notice for each new Telegram message that arrives while my account is signed in to the agent, never for my own messages, muted or archived chats, read-only channels or the chat I am already looking at, and I want reading a chat or signing out to clear its notices.

### Watching holds whether the loop runs and notices may post, the baseline, the chat open on the device and until when its report holds, the muted and archived chats, the chats with a notice up, and the count of notices posted

A chat is named by its peer key, such as `user:42` or `channel:7`; the empty key is no chat. Times are the agent's clock in milliseconds.

```quint
type ChatKind = DirectMessage | GroupChat | Supergroup | BroadcastChannel
type Incoming = { chat: str, message: int, kind: ChatKind, isOwn: bool, mentioned: bool }
type Notices = {
  syncing: bool, notifyAllowed: bool, since: int, frontChat: str, frontUntil: int,
  muted: Set[str], archived: Set[str], upChats: Set[str], posts: int,
}

type Effect = PostNotice({ chat: str, message: int }) | WithdrawChat({ chat: str }) | WithdrawAll
type Noticed = { state: Notices, out: List[Effect] }

pure val initial: Notices = {
  syncing: false, notifyAllowed: false, since: 0, frontChat: "", frontUntil: 0,
  muted: Set(), archived: Set(), upChats: Set(), posts: 0,
}

pure val frontHold = 300000

pure val pointValues = Set(1, 2, 3)
pure val nowValues = Set(1, 400000)
pure val chatValues = Set("", "user:1", "chat:2")
pure val incomingValues = Set(
  { chat: "user:1", message: 1, kind: DirectMessage, isOwn: false, mentioned: false },
  { chat: "user:1", message: 2, kind: DirectMessage, isOwn: true, mentioned: false },
  { chat: "chat:2", message: 1, kind: Supergroup, isOwn: false, mentioned: true },
  { chat: "chat:2", message: 3, kind: GroupChat, isOwn: false, mentioned: false },
  { chat: "chat:2", message: 4, kind: BroadcastChannel, isOwn: false, mentioned: false },
  { chat: "", message: 0, kind: DirectMessage, isOwn: false, mentioned: false },
)
pure val weight_arrived = 3
```

### Own, muted, archived, read-only broadcast and open-chat messages never notify, and a busy group notifies only when it mentions the owner

```quint
pure def shouldNotify(isOwn: bool, muted: bool, archived: bool, frontChat: str, chat: str, kind: ChatKind, mentioned: bool): bool =
  chat != "" and not(isOwn) and not(muted) and not(archived) and frontChat != chat
    and (kind == DirectMessage or kind == GroupChat or (kind == Supergroup and mentioned))

pure def lawSuppressedMessagesNeverNotify(chat: str, kind: ChatKind, mentioned: bool): bool =
  not(shouldNotify(true, false, false, "", chat, kind, mentioned))
    and not(shouldNotify(false, true, false, "", chat, kind, mentioned))
    and not(shouldNotify(false, false, true, "", chat, kind, mentioned))
    and not(shouldNotify(false, false, false, chat, chat, kind, mentioned))
    and not(shouldNotify(false, false, false, "", chat, BroadcastChannel, mentioned))
```

### Signing in starts the loop; notices post only while the agent may post them, and signing out or losing that permission withdraws them all

```quint
pure def watching(s: Notices): bool = s.syncing and s.notifyAllowed

pure def openChat(s: Notices, now: int): str = if (now < s.frontUntil) s.frontChat else ""

pure def mayNotify(s: Notices, incoming: Incoming, now: int): bool =
  watching(s) and incoming.message > 0
    and shouldNotify(incoming.isOwn, false, false, openChat(s, now), incoming.chat, incoming.kind, incoming.mentioned)

pure def canSyncChanged(s: Notices, syncing: bool, notifyAllowed: bool): bool =
  syncing != s.syncing or notifyAllowed != s.notifyAllowed

pure def syncChanged(s: Notices, syncing: bool, notifyAllowed: bool): Noticed =
  if (not(syncing)) { state: { ...initial, posts: s.posts }, out: if (s.syncing) List(WithdrawAll) else List() }
  else {
    state: { ...s, syncing: true, notifyAllowed: notifyAllowed, upChats: if (notifyAllowed) s.upChats else Set() },
    out: if (s.syncing and not(notifyAllowed)) List(WithdrawAll) else List(),
  }

pure def canChatSettingsChanged(s: Notices, chat: str, isMuted: bool, isArchived: bool): bool = s.syncing and chat != ""

pure def chatSettingsChanged(s: Notices, chat: str, isMuted: bool, isArchived: bool): Notices = {
  ...s,
  muted: if (isMuted) s.muted.union(Set(chat)) else s.muted.exclude(Set(chat)),
  archived: if (isArchived) s.archived.union(Set(chat)) else s.archived.exclude(Set(chat)),
}
```

### The first catch-up sets the baseline quietly, and each later update moves it forward and posts only an eligible message

The agent asks for a chat's mute and archive settings only for a message that `mayNotify` says could post.

```quint
pure def canCaughtUp(s: Notices, point: int): bool = s.syncing and s.since == 0 and point >= 1

pure def caughtUp(s: Notices, point: int): Notices = { ...s, since: point }

pure def canArrived(s: Notices, point: int, incoming: Incoming, now: int): bool =
  s.syncing and s.since != 0 and point >= s.since and incoming.message >= 0 and now >= 0

pure def arrived(s: Notices, point: int, incoming: Incoming, now: int): Noticed =
  val front = openChat(s, now)
  val eligible = mayNotify(s, incoming, now) and not(s.muted.contains(incoming.chat)) and not(s.archived.contains(incoming.chat))
  val advanced = { ...s, since: point, frontChat: front, frontUntil: if (front == "") 0 else s.frontUntil }
  if (eligible)
    { state: { ...advanced, upChats: s.upChats.union(Set(incoming.chat)), posts: s.posts + 1 }, out: List(PostNotice({ chat: incoming.chat, message: incoming.message })) }
  else { state: advanced, out: List() }
```

### The chat the owner opens on the device, or reads, has its notice withdrawn, and a report of the open chat holds for five minutes

Reporting the same chat again renews its hold.

```quint
pure def canFrontChatChanged(s: Notices, chat: str, now: int): bool = s.syncing and now >= 0

pure def frontChatChanged(s: Notices, chat: str, now: int): Noticed =
  { state: { ...s, frontChat: chat, frontUntil: if (chat != "") now + frontHold else 0, upChats: s.upChats.exclude(Set(chat)) }, out: if (chat != "") List(WithdrawChat({ chat: chat })) else List() }

pure def canChatRead(s: Notices, chat: str): bool = s.syncing and chat != ""

pure def chatRead(s: Notices, chat: str): Noticed =
  { state: { ...s, upChats: s.upChats.exclude(Set(chat)) }, out: List(WithdrawChat({ chat: chat })) }
```

### No notice posts before the baseline or for a suppressed message; reading withdraws that chat's notice and signing out withdraws all

```quint
pure def alwaysNoticesConsistent(s: Notices): bool =
  s.since >= 0 and s.posts >= 0
    and (not(watching(s)) implies s.upChats.size() == 0)
    and (s.frontChat != "" implies not(s.upChats.contains(s.frontChat)))
    and (s.frontChat == "" implies s.frontUntil == 0)
    and (not(s.syncing) implies (s.since == 0 and s.frontChat == "" and s.muted.size() == 0 and s.archived.size() == 0))

pure def stepNoNoticeBeforeBaselineOrSuppressed(before: Notices, via: str, after: Notices, out: List[Effect]): bool =
  out.every(e => match e {
    | PostNotice(p) =>
      via == "arrived" and before.since != 0 and watching(before)
        and p.chat != "" and p.message > 0 and p.chat != after.frontChat and after.upChats.contains(p.chat)
        and (after.frontChat == "" or after.frontChat == before.frontChat)
        and not(before.muted.contains(p.chat)) and not(before.archived.contains(p.chat))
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
pure val eval_witness_sometimesNoticePosted = (("syncChanged", true, true), ("caughtUp", 1), ("arrived", 2, { chat: "user:1", message: 1, kind: DirectMessage, isOwn: false, mentioned: false }, 1))
pure def sometimesNoticeWithdrawnOnRead(s: Notices): bool = s.frontChat != "" and s.posts >= 1 and s.upChats.size() == 0
pure val eval_witness_sometimesNoticeWithdrawnOnRead = (("syncChanged", true, true), ("caughtUp", 1), ("arrived", 2, { chat: "user:1", message: 1, kind: DirectMessage, isOwn: false, mentioned: false }, 1), ("frontChatChanged", "user:1", 1))
```

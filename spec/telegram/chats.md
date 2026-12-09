# Telegram chats

The owner's chat list as the device shows it, read from the agent's signed-in account: a filter (all, unread, personal, groups, channels, archived) or one of the owner's folders, a search across chats, pages of older chats behind single-use cursors, a mute switch that changes Telegram's own notification setting, and the unread and mention counts Home shows.

## Story: Browse and search my Telegram chats

> As the owner, I want to filter my Telegram chats by kind, folder or unread status, search across them, page back without repeating a page, mute noisy chats, and see real unread and mention counts, and I want everything cleared the moment my account signs out.

### The chat list holds the signed-in credential, the selection, the ticketed read, the cursor, the spent cursors, the mute attempt, the muted chats and the counts

A chat is named by its peer key and a cursor is the opaque text the agent returned; the empty text is none.

```quint
import outside as O from "./outside"

type Filter = AllChats | UnreadChats | PersonalChats | GroupChats | ChannelChats | ArchivedChats | FolderChats
type Failure = Fine | Offline | Revoked | Unreachable
type ListAnswer =
  | ListOk({ found: int, following: str, unread: int, mentions: int, now: int, seen: Set[str], muted: Set[str] })
  | ListErr({ failure: Failure })
type Selection = { tab: Filter, folderId: int, query: str }
type Count = { credentialRev: int, unread: int, mentions: int, at: int, fresh: bool }
type ChatList = {
  credentialRev: int, selected: Selection, list: O::Read, further: bool, failure: Failure,
  pages: int, total: int, cursor: str, spent: Set[str],
  muteOp: O::Attempt, mutedChats: Set[str], count: Count,
}

type Effect =
  | ReadChats({ ticket: int, tab: Filter, folderId: int, query: str, cursor: str })
  | SetMute({ id: int, chat: str, muted: bool })
type Moved = { state: ChatList, out: List[Effect] }

pure val defaultSelection: Selection = { tab: AllChats, folderId: 0, query: "" }
pure val noCount: Count = { credentialRev: 0, unread: 0, mentions: 0, at: 0, fresh: false }

pure val initial: ChatList = {
  credentialRev: 0, selected: defaultSelection, list: O::unread, further: false, failure: Fine,
  pages: 0, total: 0, cursor: "", spent: Set(), muteOp: O::plan(0), mutedChats: Set(), count: noCount,
}

pure val credentialRevValues = Set(1, 2)
pure val folderIdValues = Set(0, 1)
pure val queryValues = Set("", "alex")
pure val ticketValues = 1.to(20)
pure val idValues = 1.to(8)
pure val chatValues = Set("user:1", "channel:2")
pure val answerValues = Set(
  ListOk({ found: 0, following: "", unread: 0, mentions: 0, now: 1, seen: Set(), muted: Set() }),
  ListOk({ found: 2, following: "p1", unread: 2, mentions: 1, now: 5, seen: Set("user:1", "channel:2"), muted: Set("user:1") }),
  ListOk({ found: 2, following: "p2", unread: 2, mentions: 0, now: 5, seen: Set("user:1", "channel:2"), muted: Set() }),
  ListOk({ found: 1, following: "", unread: 1, mentions: 3, now: 5, seen: Set("channel:2"), muted: Set() }),
  ListErr({ failure: Offline }),
  ListErr({ failure: Revoked }),
)
pure val weight_listed = 3
pure val weight_muteAnswered = 2
```

### A chat list is readable only while signed in and not revoked, and each read asks under a new ticket

```quint
pure def readable(s: ChatList): bool = s.credentialRev > 0 and s.failure != Revoked

pure def asking(cursor: str, s: ChatList): Moved =
  val list = O::ask(s.list)
  {
    state: { ...s, list: list, further: cursor != "" },
    out: List(ReadChats({ ticket: list.ticket, tab: s.selected.tab, folderId: s.selected.folderId, query: s.selected.query, cursor: cursor })),
  }

pure def turned(chosen: Selection, s: ChatList): ChatList = { ...s, selected: chosen, further: false, pages: 0, total: 0, cursor: "", spent: Set() }
```

### Signing in opens the list under its credential revision, and signing out or a revocation wipes the list, the counts and any read in flight

```quint
pure def canSessionChanged(s: ChatList, credentialRev: int, signedIn: bool): bool =
  if (signedIn) credentialRev > 0 and credentialRev > s.credentialRev else s.credentialRev > 0

pure def sessionChanged(s: ChatList, credentialRev: int, signedIn: bool): Moved =
  val base = { ...initial, list: O::drop(s.list), muteOp: O::plan(s.muteOp.id) }
  if (signedIn) asking("", { ...base, credentialRev: credentialRev })
  else { state: base, out: List() }

pure def stepSignOutWipesEverything(before: ChatList, via: str, after: ChatList): bool =
  (via == "sessionChanged" and after.credentialRev == 0) implies
    (after.pages == 0 and after.cursor == "" and after.list.status != O::Loading and after.mutedChats.size() == 0 and after.count == noCount)
```

### Choosing a filter, a folder, a search or a refresh reads the first page again

```quint
pure def validSelection(tab: Filter, folderId: int): bool = (tab == FolderChats and folderId > 0) or (tab != FolderChats and folderId == 0)

pure def canChooseFilter(s: ChatList, tab: Filter, folderId: int): bool =
  readable(s) and validSelection(tab, folderId) and (tab != s.selected.tab or folderId != s.selected.folderId or s.selected.query != "")

pure def chooseFilter(s: ChatList, tab: Filter, folderId: int): Moved = asking("", turned({ tab: tab, folderId: folderId, query: "" }, s))

pure def canSearch(s: ChatList, query: str): bool = readable(s) and query != s.selected.query

pure def search(s: ChatList, query: str): Moved = asking("", turned({ ...s.selected, query: query }, s))

pure def canRefresh(s: ChatList): bool = readable(s) and s.list.status != O::Loading

pure def refresh(s: ChatList): Moved = asking("", { ...s, cursor: "", spent: Set() })
```

### Only the newest read's answer is taken; a revocation wipes the list, and an offline answer keeps what was shown as stale

```quint
pure def canListed(s: ChatList, ticket: int): bool = O::canAnswer(s.list, ticket) and readable(s)

pure def nonNegative(x: int): int = if (x >= 0) x else 0

pure def pageListed(following: str, s: ChatList, found: int, unread: int, mentions: int, now: int, pageChats: Set[str], pageMuted: Set[str]): ChatList =
  val counts = s.selected.tab == AllChats and s.selected.query == "" and not(s.further)
  val seen = nonNegative(unread)
  val fresh = following != "" and not(s.spent.contains(following))
  {
    ...s, list: O::answer(s.list, true), failure: Fine, further: false,
    pages: if (s.further) s.pages + 1 else 1,
    total: (if (s.further) s.total else 0) + nonNegative(found),
    cursor: if (fresh) following else "",
    count: if (counts) { credentialRev: s.credentialRev, unread: seen, mentions: if (mentions > seen) seen else nonNegative(mentions), at: now, fresh: true } else s.count,
    mutedChats: s.mutedChats.exclude(pageChats).union(pageMuted),
  }

pure def listed(s: ChatList, ticket: int, answer: ListAnswer): ChatList =
  match answer {
    | ListErr(err) =>
      if (err.failure == Revoked) { ...initial, credentialRev: s.credentialRev, list: O::answer(s.list, false), failure: Revoked, muteOp: O::plan(s.muteOp.id) }
      else { ...s, list: O::answer(s.list, false), further: false, failure: if (err.failure == Fine) Unreachable else err.failure, count: { ...s.count, fresh: false } }
    | ListOk(page) => pageListed(page.following, s, page.found, page.unread, page.mentions, page.now, page.seen, page.muted)
  }
```

### Each cursor is spent by the page it loads and never asked again

```quint
pure def canLoadMore(s: ChatList): bool = readable(s) and s.list.status != O::Loading and s.cursor != ""

pure def loadMore(s: ChatList): Moved = asking(s.cursor, { ...s, cursor: "", spent: s.spent.union(Set(s.cursor)) })

pure def alwaysCursorUsedOnce(s: ChatList): bool = s.cursor != "" implies (not(s.spent.contains(s.cursor)) and s.pages > 0)
```

### Muting or unmuting a chat is one attempt at a time, and the switch follows only Telegram's confirmed answer

A read answers with the chats it saw and which of them Telegram has muted; taking the answer settles those chats' switches to Telegram's state, so a chat muted elsewhere shows muted here and can be unmuted here.

```quint
pure def canToggleMute(s: ChatList, chat: str, muted: bool): bool =
  readable(s) and chat != "" and s.muteOp.outcome != O::Sent and muted != s.mutedChats.contains(chat)

pure def toggleMute(s: ChatList, chat: str, muted: bool): Moved =
  val op = O::dispatch(O::plan(s.muteOp.id + 1))
  { state: { ...s, muteOp: op }, out: List(SetMute({ id: op.id, chat: chat, muted: muted })) }

pure def canMuteAnswered(s: ChatList, id: int, chat: str): bool = s.credentialRev > 0 and O::canConclude(s.muteOp, id) and chat != ""

pure def muteAnswered(s: ChatList, id: int, chat: str, muted: bool, ok: bool, known: bool): ChatList =
  val mutedChats = if (not(ok) or not(known)) s.mutedChats else if (muted) s.mutedChats.union(Set(chat)) else s.mutedChats.exclude(Set(chat))
  { ...s, muteOp: O::conclude(s.muteOp, ok, known), mutedChats: mutedChats }
```

### Home shows unread and mention counts only for the signed-in account, and never as fresh when the last read failed

```quint
type Standing = SignedOut | Checking | Ready | Stale | Unavailable
type Attention = { standing: Standing, unread: int, mentions: int, at: int }

pure def attention(s: ChatList): Attention =
  val counted = s.credentialRev > 0 and s.count.credentialRev == s.credentialRev
  val standing =
    if (s.credentialRev == 0) SignedOut
    else if (counted and s.count.fresh) Ready
    else if (counted) Stale
    else if (s.failure != Fine) Unavailable
    else Checking
  { standing: standing, unread: if (counted) s.count.unread else 0, mentions: if (counted) s.count.mentions else 0, at: if (counted) s.count.at else 0 }

pure def alwaysAFreshCountWasRead(s: ChatList): bool =
  (s.count.credentialRev > 0 implies s.count.credentialRev == s.credentialRev)
    and (s.count.fresh implies (s.failure == Fine and s.count.credentialRev == s.credentialRev))
    and s.count.unread >= 0 and s.count.mentions >= 0 and s.count.mentions <= s.count.unread
    and (s.credentialRev == 0 implies (s.pages == 0 and s.list.status != O::Loading and s.count == noCount and s.mutedChats.size() == 0))
    and s.pages >= 0 and s.total >= 0

pure def leadsToReadEnds(s: ChatList, after: ChatList): bool =
  s.list.status == O::Loading implies not(after.list.status == O::Loading and after.list.ticket == s.list.ticket)

pure val fair_listed = "weak"

pure def sometimesSearchShown(s: ChatList): bool = s.selected.query != "" and s.list.status == O::Loaded and s.total > 0
pure val eval_witness_sometimesSearchShown = (("sessionChanged", 1, true), ("search", "alex"), ("listed", 2, ListOk({ found: 1, following: "", unread: 1, mentions: 0, now: 5, seen: Set("user:1"), muted: Set() })))
pure def sometimesSecondPageLoaded(s: ChatList): bool = s.pages >= 2
pure val eval_witness_sometimesSecondPageLoaded = (("sessionChanged", 1, true), ("listed", 1, ListOk({ found: 2, following: "p1", unread: 2, mentions: 1, now: 5, seen: Set("user:1"), muted: Set() })), "loadMore", ("listed", 2, ListOk({ found: 1, following: "", unread: 1, mentions: 0, now: 5, seen: Set("channel:2"), muted: Set() })))
pure def sometimesHomeAttentionReady(s: ChatList): bool = attention(s).standing == Ready and attention(s).unread > 0
pure val eval_witness_sometimesHomeAttentionReady = (("sessionChanged", 1, true), ("listed", 1, ListOk({ found: 2, following: "", unread: 2, mentions: 1, now: 5, seen: Set("user:1"), muted: Set() })))
pure def sometimesMutedChat(s: ChatList): bool = s.mutedChats.size() > 0
pure val eval_witness_sometimesMutedChat = (("sessionChanged", 1, true), ("toggleMute", "user:1", true), ("muteAnswered", 1, "user:1", true, true, true))
```

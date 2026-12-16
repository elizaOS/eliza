# Signal chats

The owner's Signal chat list as the device shows it, read from the agent's signed-in account: filters (all, unread, direct, groups, message requests, archived, note to self), search across chats, pages behind single-use cursors, list mutations (pin, mute, archive, mark read, accept/delete message requests, block sender), and unread and pending-request counts for Home.

## Story: Browse, filter, search and manage my Signal chats and message requests

> As the owner, I want to filter my Signal chats and message requests, search across them, page without repeating a cursor, pin/mute/archive chats or accept/delete/block requests safely, and have everything cleared on sign-out or revocation.

### The chat list holds the credential revision, selection, ticketed read, pagination cursors, mutation attempt, chat sets and counts

```quint
import outside as O from "./outside"

type Actor = Owner | Agent | Service | Outsider
type Filter = AllChats | UnreadChats | DirectChats | GroupChats | RequestsChats | ArchivedChats | NoteToSelf
type Failure = Fine | Offline | Revoked | Unreachable
type ListMutation = PinChat | MuteChat | ArchiveChat | MarkChatRead | AcceptRequest | DeleteRequest | BlockSender

type ListAnswer =
  | ListOk({ found: int, following: str, unread: int, requests: int, now: int, seen: Set[str], pinned: Set[str], muted: Set[str], archived: Set[str], blocked: Set[str] })
  | ListErr({ failure: Failure })

type Selection = { tab: Filter, query: str }
type Count = { credentialRev: int, unread: int, requests: int, at: int, fresh: bool }

type ChatList = {
  credentialRev: int, selected: Selection, list: O::Read, further: bool, failure: Failure,
  pages: int, total: int, cursor: str, spent: Set[str],
  mutationOp: O::Attempt, mutationKind: ListMutation,
  pinnedChats: Set[str], mutedChats: Set[str], archivedChats: Set[str], blockedChats: Set[str],
  count: Count,
}

type Effect =
  | ReadChats({ ticket: int, tab: Filter, query: str, cursor: str })
  | MutateChat({ id: int, kind: ListMutation, chat: str, flag: bool })

type Moved = { state: ChatList, out: List[Effect] }

pure val defaultSelection: Selection = { tab: AllChats, query: "" }
pure val noCount: Count = { credentialRev: 0, unread: 0, requests: 0, at: 0, fresh: false }

pure val initial: ChatList = {
  credentialRev: 0, selected: defaultSelection, list: O::unread, further: false, failure: Fine,
  pages: 0, total: 0, cursor: "", spent: Set(),
  mutationOp: O::plan(0), mutationKind: MuteChat,
  pinnedChats: Set(), mutedChats: Set(), archivedChats: Set(), blockedChats: Set(),
  count: noCount,
}

pure val credentialRevValues = Set(1, 2)
pure val queryValues = Set("", "alice")
pure val ticketValues = 1.to(20)
pure val idValues = 1.to(10)
pure val chatValues = Set("aci:alice", "group:team")
pure val answerValues = Set(
  ListOk({ found: 0, following: "", unread: 0, requests: 0, now: 1, seen: Set(), pinned: Set(), muted: Set(), archived: Set(), blocked: Set() }),
  ListOk({ found: 2, following: "p1", unread: 3, requests: 1, now: 5, seen: Set("aci:alice", "group:team"), pinned: Set("aci:alice"), muted: Set("group:team"), archived: Set(), blocked: Set() }),
  ListOk({ found: 1, following: "", unread: 1, requests: 0, now: 5, seen: Set("group:team"), pinned: Set(), muted: Set(), archived: Set(), blocked: Set() }),
  ListErr({ failure: Offline }),
  ListErr({ failure: Revoked }),
)
pure val weight_listed = 3
pure val weight_mutationAnswered = 3
```

### A chat list is readable only while signed in and not revoked, and signing out wipes everything

```quint
pure def readable(s: ChatList): bool = s.credentialRev > 0 and s.failure != Revoked

pure def asking(cursor: str, s: ChatList): Moved =
  val list = O::ask(s.list)
  {
    state: { ...s, list: list, further: cursor != "" },
    out: List(ReadChats({ ticket: list.ticket, tab: s.selected.tab, query: s.selected.query, cursor: cursor })),
  }

pure def turned(chosen: Selection, s: ChatList): ChatList =
  { ...s, selected: chosen, further: false, pages: 0, total: 0, cursor: "", spent: Set() }

pure def canSessionChanged(s: ChatList, credentialRev: int, signedIn: bool, by: Actor): bool =
  by == Service and (if (signedIn) credentialRev > 0 and credentialRev > s.credentialRev else s.credentialRev > 0)

pure def sessionChanged(s: ChatList, credentialRev: int, signedIn: bool, by: Actor): Moved =
  val base = { ...initial, list: O::drop(s.list), mutationOp: O::plan(s.mutationOp.id) }
  if (signedIn) asking("", { ...base, credentialRev: credentialRev })
  else { state: base, out: List() }

pure def stepSignOutWipesEverything(before: ChatList, via: str, after: ChatList): bool =
  (via == "sessionChanged" and after.credentialRev == 0) implies
    (after.pages == 0 and after.cursor == "" and after.list.status != O::Loading
      and after.pinnedChats.size() == 0 and after.mutedChats.size() == 0
      and after.archivedChats.size() == 0 and after.blockedChats.size() == 0
      and after.count == noCount)
```

### Choosing a filter, searching, refreshing or paging loads pages under ticketed reads and single-use cursors

```quint
pure def canChooseFilter(s: ChatList, tab: Filter, by: Actor): bool =
  (by == Owner or by == Agent) and readable(s) and (tab != s.selected.tab or s.selected.query != "")

pure def chooseFilter(s: ChatList, tab: Filter, by: Actor): Moved =
  asking("", turned({ tab: tab, query: "" }, s))

pure def canSearch(s: ChatList, query: str, by: Actor): bool =
  (by == Owner or by == Agent) and readable(s) and query != s.selected.query

pure def search(s: ChatList, query: str, by: Actor): Moved =
  asking("", turned({ ...s.selected, query: query }, s))

pure def canRefresh(s: ChatList, by: Actor): bool =
  (by == Owner or by == Agent) and readable(s) and s.list.status != O::Loading

pure def refresh(s: ChatList, by: Actor): Moved =
  asking("", { ...s, cursor: "", spent: Set() })

pure def canListed(s: ChatList, ticket: int, by: Actor): bool =
  by == Service and O::canAnswer(s.list, ticket) and readable(s)

pure def nonNegative(x: int): int = if (x >= 0) x else 0

pure def pageListed(
  following: str, s: ChatList, found: int, unread: int, requests: int, now: int,
  pageChats: Set[str], pagePinned: Set[str], pageMuted: Set[str], pageArchived: Set[str], pageBlocked: Set[str]
): ChatList =
  val counts = s.selected.tab == AllChats and s.selected.query == "" and not(s.further)
  val fresh = following != "" and not(s.spent.contains(following))
  {
    ...s,
    list: O::answer(s.list, true),
    failure: Fine,
    further: false,
    pages: if (s.further) s.pages + 1 else 1,
    total: (if (s.further) s.total else 0) + nonNegative(found),
    cursor: if (fresh) following else "",
    count: if (counts) { credentialRev: s.credentialRev, unread: nonNegative(unread), requests: nonNegative(requests), at: now, fresh: true } else s.count,
    pinnedChats: s.pinnedChats.exclude(pageChats).union(pagePinned),
    mutedChats: s.mutedChats.exclude(pageChats).union(pageMuted),
    archivedChats: s.archivedChats.exclude(pageChats).union(pageArchived),
    blockedChats: s.blockedChats.exclude(pageChats).union(pageBlocked),
  }

pure def listed(s: ChatList, ticket: int, answer: ListAnswer, by: Actor): ChatList =
  match answer {
    | ListErr(err) =>
      if (err.failure == Revoked)
        { ...initial, credentialRev: s.credentialRev, list: O::answer(s.list, false), failure: Revoked, mutationOp: O::plan(s.mutationOp.id) }
      else
        { ...s, list: O::answer(s.list, false), further: false, failure: if (err.failure == Fine) Unreachable else err.failure, count: { ...s.count, fresh: false } }
    | ListOk(page) => pageListed(page.following, s, page.found, page.unread, page.requests, page.now, page.seen, page.pinned, page.muted, page.archived, page.blocked)
  }

pure def canLoadMore(s: ChatList, by: Actor): bool =
  (by == Owner or by == Agent) and readable(s) and s.list.status != O::Loading and s.cursor != ""

pure def loadMore(s: ChatList, by: Actor): Moved =
  asking(s.cursor, { ...s, cursor: "", spent: s.spent.union(Set(s.cursor)) })

pure def alwaysCursorUsedOnce(s: ChatList): bool =
  s.cursor != "" implies (not(s.spent.contains(s.cursor)) and s.pages > 0)
```

### Chat list mutations run one at a time, and deleting a request or blocking a sender requires the Owner

```quint
pure def ownerOnlyMutation(kind: ListMutation): bool =
  kind == DeleteRequest or kind == BlockSender

pure def canMutateChat(s: ChatList, kind: ListMutation, chat: str, flag: bool, by: Actor): bool =
  readable(s) and chat != "" and s.mutationOp.outcome != O::Sent
    and (if (ownerOnlyMutation(kind)) by == Owner else (by == Owner or by == Agent))

pure def mutateChat(s: ChatList, kind: ListMutation, chat: str, flag: bool, by: Actor): Moved =
  val op = O::dispatch(O::plan(s.mutationOp.id + 1))
  { state: { ...s, mutationOp: op, mutationKind: kind }, out: List(MutateChat({ id: op.id, kind: kind, chat: chat, flag: flag })) }

pure def canMutationAnswered(s: ChatList, id: int, chat: str, by: Actor): bool =
  by == Service and s.credentialRev > 0 and O::canConclude(s.mutationOp, id) and chat != ""

pure def mutationAnswered(s: ChatList, id: int, chat: str, flag: bool, ok: bool, known: bool, by: Actor): ChatList =
  val applied = ok and known
  {
    ...s,
    mutationOp: O::conclude(s.mutationOp, ok, known),
    pinnedChats: if (applied and s.mutationKind == PinChat) (if (flag) s.pinnedChats.union(Set(chat)) else s.pinnedChats.exclude(Set(chat))) else s.pinnedChats,
    mutedChats: if (applied and s.mutationKind == MuteChat) (if (flag) s.mutedChats.union(Set(chat)) else s.mutedChats.exclude(Set(chat))) else s.mutedChats,
    archivedChats: if (applied and s.mutationKind == ArchiveChat) (if (flag) s.archivedChats.union(Set(chat)) else s.archivedChats.exclude(Set(chat))) else s.archivedChats,
    blockedChats: if (applied and s.mutationKind == BlockSender) (if (flag) s.blockedChats.union(Set(chat)) else s.blockedChats.exclude(Set(chat))) else s.blockedChats,
  }

pure def lawBlockAndDeleteRequestRequireOwner(s: ChatList, chat: str, flag: bool): bool =
  not(canMutateChat(s, BlockSender, chat, flag, Agent))
    and not(canMutateChat(s, DeleteRequest, chat, flag, Agent))
    and not(canMutateChat(s, BlockSender, chat, flag, Outsider))
```

### Home attention reflects unread and pending request counts only for the signed-in account

```quint
type Standing = SignedOut | Checking | Ready | Stale | Unavailable
type Attention = { standing: Standing, unread: int, requests: int, at: int }

pure def attention(s: ChatList): Attention =
  val counted = s.credentialRev > 0 and s.count.credentialRev == s.credentialRev
  val standing =
    if (s.credentialRev == 0) SignedOut
    else if (counted and s.count.fresh) Ready
    else if (counted) Stale
    else if (s.failure != Fine) Unavailable
    else Checking
  { standing: standing, unread: if (counted) s.count.unread else 0, requests: if (counted) s.count.requests else 0, at: if (counted) s.count.at else 0 }

pure def alwaysChatListConsistent(s: ChatList): bool = and {
  s.count.credentialRev > 0 implies s.count.credentialRev == s.credentialRev,
  s.count.fresh implies (s.failure == Fine and s.count.credentialRev == s.credentialRev),
  s.count.unread >= 0 and s.count.requests >= 0,
  s.credentialRev == 0 implies (
    s.pages == 0 and s.list.status != O::Loading and s.count == noCount
      and s.pinnedChats.size() == 0 and s.mutedChats.size() == 0
      and s.archivedChats.size() == 0 and s.blockedChats.size() == 0
  ),
  s.pages >= 0 and s.total >= 0,
}

pure def leadsToReadEnds(s: ChatList, after: ChatList): bool =
  s.list.status == O::Loading implies not(after.list.status == O::Loading and after.list.ticket == s.list.ticket)

pure val fair_listed = "weak"

pure def sometimesSearchShown(s: ChatList): bool = s.selected.query != "" and s.list.status == O::Loaded and s.total > 0
pure val eval_witness_sometimesSearchShown = (("sessionChanged", 1, true, Service), ("search", "alice", Owner), ("listed", 2, ListOk({ found: 1, following: "", unread: 1, requests: 0, now: 5, seen: Set("aci:alice"), pinned: Set(), muted: Set(), archived: Set(), blocked: Set() }), Service))
pure def sometimesSecondPageLoaded(s: ChatList): bool = s.pages >= 2
pure val eval_witness_sometimesSecondPageLoaded = (("sessionChanged", 1, true, Service), ("listed", 1, ListOk({ found: 2, following: "p1", unread: 3, requests: 1, now: 5, seen: Set("aci:alice"), pinned: Set(), muted: Set(), archived: Set(), blocked: Set() }), Service), ("loadMore", Owner), ("listed", 2, ListOk({ found: 1, following: "", unread: 1, requests: 0, now: 5, seen: Set("group:team"), pinned: Set(), muted: Set(), archived: Set(), blocked: Set() }), Service))
pure def sometimesBlockedByOwner(s: ChatList): bool = s.blockedChats.size() > 0
pure val eval_witness_sometimesBlockedByOwner = (("sessionChanged", 1, true, Service), ("mutateChat", BlockSender, "aci:alice", true, Owner), ("mutationAnswered", 1, "aci:alice", true, true, true, Service))
```

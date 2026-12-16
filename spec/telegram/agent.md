# Telegram agent

What the agent may do with the owner's Telegram account. Its Telegram actions are offered only while the account is signed in: listing chats, reading a chat and searching are bounded reads for the owner; sending is a proposal the owner reviews on the device, showing the destination and the exact text, and the agent sends only on the owner's approval of that very revision. A send ends sent, not sent, or unknown. After a lost answer the agent checks for the exact send's receipt once and never sends again. A read-only channel is never proposed as a destination.

## Story: Let the agent read and send my Telegram messages only as I allow

> As the owner, I want the agent to read and search my Telegram chats when I ask, while my account is signed in, and to send a message only after I approve exactly what it will send and where, with an honest answer about whether it was sent.

### The agent holds whether the account is signed in, the review of its proposed send, the proposal pending and the one being sent, the send attempt, its read-back and what the owner was told

A chat is named by its peer key, such as `user:42`; the empty key is no chat. Proposal 0 is none. Anyone but the owner, the agent and Telegram is an outsider, whom no step admits.

```quint
import outside as O from "./outside"

type Actor = Owner | Agent | Network | Outsider
type ReadTool = ListChats | ReadMessages | SearchMessages
type Told = Untold | Delivered | NotDelivered | Unsure | Stale
type Proposal = { id: int, chat: str, text: str, revision: int }
type AgentTelegram = {
  signedIn: bool, review: O::Review, pending: Proposal, carrying: Proposal,
  attempt: O::Attempt, readback: O::Read, readbacks: int, told: Told,
}

type Effect =
  | RunRead({ tool: ReadTool, chat: str, limit: int, query: str })
  | ShowProposal({ proposal: Proposal })
  | SendText({ id: int, chat: str, text: str })
  | ReadBack({ ticket: int, id: int, chat: str })
  | Report({ id: int, told: Told })
type Acted = { state: AgentTelegram, out: List[Effect] }

pure val maxReadLimit = 50
pure val noProposal: Proposal = { id: 0, chat: "", text: "", revision: 0 }

pure val initial: AgentTelegram = {
  signedIn: false, review: O::unreviewed, pending: noProposal, carrying: noProposal,
  attempt: O::plan(0), readback: O::unread, readbacks: 0, told: Untold,
}

pure val chatValues = Set("", "user:1", "channel:2")
pure val textValues = Set("", "on my way")
pure val idValues = Set(1, 2, 3, 4, 5, 6)
pure val ticketValues = Set(1, 2, 3, 4, 5, 6)
pure val limitValues = Set(0, 1, 50, 51)
pure val queryValues = Set("", "lunch")
pure val revisionValues = Set(1, 2, 3)
pure val weight_answered = 4
pure val weight_readBackAnswered = 3
pure val weight_approve = 3

pure def busy(s: AgentTelegram): bool = s.attempt.outcome == O::Sent or s.readback.status == O::Loading
```

### Telegram requests explain a missing sign-in, and signing out drops a pending proposal and leaves a send in flight unknown

The owner can ask for Telegram even while signed out. The actions then read and propose nothing. One
asked for then tells the owner that Telegram is not signed in on the
phone, or that Telegram is not set up on it, so the owner hears why and
what to do instead of only that it could not be done. While signed out,
every turn that offers the list of chats also tells the agent so, in the
same words, so that a Telegram request it might otherwise question, or a
question of why Telegram is not working, is answered with that reason and
never a guessed one; once signed in, the turn says nothing of it.

```quint
pure def accountAvailable(s: AgentTelegram): bool = s.signedIn

pure def canSessionChanged(s: AgentTelegram, signedIn: bool, by: Actor): bool = by == Agent and signedIn != s.signedIn

pure def sessionChanged(s: AgentTelegram, signedIn: bool, by: Actor): AgentTelegram =
  if (signedIn) { ...s, signedIn: true }
  else { ...s, signedIn: false, review: O::dismiss(s.review), pending: noProposal, attempt: O::cutOff(s.attempt), readback: O::drop(s.readback) }
```

### A read runs only while signed in, for 1 to 50 items, names a chat when it reads one, and changes nothing

The list of chats names, for each chat, its unread and mention counts and
when and by whom its newest message was sent; it carries no message text,
which only a read or a search of a chat does. Who wrote today is the day
read's, below, since a chat's newest message may be the owner's own reply.
A chat is named by its title, its `@username`, a phone number or its peer
key; a bare word is matched against the titles and usernames of the owner's
own chats, regular and archived, and never looked up as a username; the
agent passes a name as the owner said it, adding no `@`, so a stranger's
public username never stands in for a chat the owner named, and
when it matches none the owner is told to say a username with `@`.

```quint
pure def canRunRead(s: AgentTelegram, tool: ReadTool, chat: str, limit: int, query: str, by: Actor): bool =
  by == Agent and accountAvailable(s) and 1 <= limit and limit <= maxReadLimit
    and (tool == ReadMessages implies chat != "") and (tool == SearchMessages implies query != "")

pure def runRead(s: AgentTelegram, tool: ReadTool, chat: str, limit: int, query: str, by: Actor): Acted =
  { state: s, out: List(RunRead({ tool: tool, chat: chat, limit: limit, query: query })) }

pure def stepReadsChangeNothing(before: AgentTelegram, via: str, after: AgentTelegram, out: List[Effect]): bool =
  via == "runRead" implies (after == before and not(out.some(e => match e { | SendText(x) => true | _ => false })))
```

### A day recap reads bounded Telegram history both ways for the same signed-in owner and reports partial coverage

In a conversation only the owner can read, a recap can read the owner's
regular and archived Telegram chats for a half-open time range no longer
than 26 hours. Asked for no range, it reads today so far: from the start of
the day on the phone's clock (the zone the turn names, else the agent's
launch zone, else the host's) until now, which answers who wrote today,
read or not. This includes messages both received and sent in that range.
It shows up to 50 text excerpts of up to 640 characters each, never Telegram
service codes, and changes nothing in Telegram. It sets aside up to 3,000
characters of serialized message records so the agent sees the result without
the conversation truncating it. It says when a read fails, reaches its time,
page or output limit, shortens a message body, or otherwise leaves some
history unread. If the sign-in changes while reading it gives no messages
from that read.

```quint
pure val dayReadSpanMs = 93600000
pure val dayReadBudgetMs = 12000
pure val dayReadDialogPages = 4
pure val dayReadHistoryPages = 32
pure val dayReadTextLimit = 640
pure val dayReadOutputLimit = 3000

pure def dayReadAdmitted(s: AgentTelegram, first: int, until: int, now: int, by: Actor): bool =
  by == Agent and accountAvailable(s) and 0 <= first and first < until and until <= now and until - first <= dayReadSpanMs

pure def inDayRead(at: int, first: int, until: int): bool = first <= at and at < until

pure def dayReadComplete(queriesCovered: bool, messagesFound: int): bool =
  queriesCovered and messagesFound <= maxReadLimit

pure def lawDayReadOmitsTheEnd(first: int, until: int): bool = not(inDayRead(until, first, until))
```

### A send is proposed only while signed in, to a chat the owner can post in, with text; a new proposal replaces one still under review

```quint
pure def canPropose(s: AgentTelegram, id: int, chat: str, text: str, postable: bool, by: Actor): bool =
  by == Agent and accountAvailable(s) and not(busy(s)) and id > 0 and id > s.pending.id and id > s.carrying.id
    and chat != "" and text != "" and postable

pure def propose(s: AgentTelegram, id: int, chat: str, text: str, postable: bool, by: Actor): Acted =
  val shown = O::present(O::revise(s.review))
  val p = { id: id, chat: chat, text: text, revision: shown.revision }
  { state: { ...s, review: shown, pending: p, told: Untold }, out: List(ShowProposal({ proposal: p })) }

pure def lawAReadOnlyChannelIsNeverProposed(id: int, chat: str, text: str): bool =
  not(canPropose({ ...initial, signedIn: true }, id, chat, text, false, Agent))
```

### A proposal waiting for the owner's review has one notice that opens it, withdrawn once it is decided, replaced or dropped

The notice names the proposal it opens and shows the first 200 characters
of its text; a new proposal's notice replaces it. Approving or declining
the proposal, or signing out, withdraws it. Proposals do not outlive the
agent, so the agent withdraws the notice when it starts, and it numbers
proposals from the time it started, so a notice an earlier run left never
opens a later run's proposal.

```quint
pure def noticedProposal(s: AgentTelegram): int = if (s.review.showing) s.pending.id else 0
pure def lawDecidingAProposalWithdrawsItsNotice(s: AgentTelegram, id: int, revision: int): bool =
  noticedProposal(approve(s, id, revision, Owner).state) == 0 and noticedProposal(decline(s, id, Owner).state) == 0
pure def lawSigningOutWithdrawsTheProposalNotice(s: AgentTelegram): bool = noticedProposal(sessionChanged(s, false, Agent)) == 0
pure def lawANewProposalIsNoticed(s: AgentTelegram, id: int, chat: str, text: str): bool =
  noticedProposal(propose(s, id, chat, text, true, Agent).state) == id
```

### Only the owner's approval of the revision shown sends, and it sends exactly the proposed text to the proposed chat; an approval of anything else sends nothing

An approval must come from the owner for the visible proposal while the
account is available and no send is busy. An approval that fails this gate
leaves the proposal in place. An admitted approval with a different
revision or a stale review drops the proposal and tells the owner it was
stale. The owner may instead decline the proposal under review, which drops
it and tells the owner it was not sent.

```quint
pure def canApprove(s: AgentTelegram, id: int, revision: int, by: Actor): bool =
  by == Owner and accountAvailable(s) and not(busy(s)) and s.review.showing and id == s.pending.id and id > 0

pure def approve(s: AgentTelegram, id: int, revision: int, by: Actor): Acted =
  val p = s.pending
  if (O::canConfirm(s.review) and revision == s.review.revision)
    {
      state: { ...s, review: O::confirm(s.review), pending: noProposal, carrying: p, attempt: O::dispatch(O::plan(id)), readbacks: 0, told: Untold },
      out: List(SendText({ id: id, chat: p.chat, text: p.text })),
    }
  else { state: { ...s, review: O::dismiss(s.review), pending: noProposal, told: Stale }, out: List(Report({ id: id, told: Stale })) }

pure def canDecline(s: AgentTelegram, id: int, by: Actor): bool = by == Owner and s.review.showing and id == s.pending.id

pure def decline(s: AgentTelegram, id: int, by: Actor): Acted =
  { state: { ...s, review: O::dismiss(s.review), pending: noProposal, told: NotDelivered }, out: List(Report({ id: id, told: NotDelivered })) }
```

### A send ends as Telegram answers it, and an unknown send is read back at most once and never sent again

After a lost reply the agent reports that the message was sent only when
Telegram assigned a positive message ID to this exact attempt's random ID
on the same signed-in client. Without that receipt the result stays
unknown. A definite refusal still reports that the message was not sent.

```quint
type ReadBackEvidence = ExactSendReceipt({ message: int }) | NoExactSendReceipt
pure val evidenceValues = Set(ExactSendReceipt({ message: 1 }), ExactSendReceipt({ message: 0 }), NoExactSendReceipt)

pure def canAnswered(s: AgentTelegram, id: int, by: Actor): bool = by == Network and O::canConclude(s.attempt, id)

pure def answered(s: AgentTelegram, id: int, ok: bool, known: bool, by: Actor): Acted =
  val ended = O::conclude(s.attempt, ok, known)
  val told = if (ended.outcome == O::Confirmed) Delivered else if (ended.outcome == O::Refused) NotDelivered else Unsure
  { state: { ...s, attempt: ended, told: told }, out: List(Report({ id: id, told: told })) }

pure def canReadBackSend(s: AgentTelegram, by: Actor): bool =
  by == Agent and accountAvailable(s) and s.attempt.outcome == O::Unknown and s.carrying.id > 0 and s.readbacks == 0 and s.readback.status != O::Loading

pure def readBackSend(s: AgentTelegram, by: Actor): Acted =
  val rb = O::ask(s.readback)
  { state: { ...s, readback: rb, readbacks: 1 }, out: List(ReadBack({ ticket: rb.ticket, id: s.carrying.id, chat: s.carrying.chat })) }

pure def canReadBackAnswered(s: AgentTelegram, ticket: int, by: Actor): bool = by == Network and O::canAnswer(s.readback, ticket)

pure def readBackAnswered(s: AgentTelegram, ticket: int, evidence: ReadBackEvidence, by: Actor): Acted =
  val delivered = match evidence {
    | ExactSendReceipt(receipt) => receipt.message > 0
    | NoExactSendReceipt => false
  }
  val told = if (delivered) Delivered else Unsure
  { state: { ...s, readback: O::answer(s.readback, delivered), told: told }, out: List(Report({ id: s.carrying.id, told: told })) }

pure def lawReadbackWithoutAReceiptLeavesTheSendUnknown(s: AgentTelegram, ticket: int): bool =
  readBackAnswered(s, ticket, NoExactSendReceipt, Network).state.told == Unsure
```

### Every send is the approved proposal, sent once

```quint
pure def alwaysReviewMatchesProposal(s: AgentTelegram): bool =
  (s.review.showing implies (s.signedIn and s.pending.id > 0 and s.pending.revision == s.review.shown))
    and (s.pending.id > 0 implies s.review.showing)
    and s.attempt.id == s.carrying.id
    and (s.attempt.outcome != O::Planned implies s.carrying.id > 0)
    and 0 <= s.readbacks and s.readbacks <= 1
    and (s.readbacks == 1 implies s.attempt.outcome == O::Unknown)
    and (s.readback.status == O::Loading implies s.readbacks == 1)

pure def stepSendsOnlyTheApprovedProposal(before: AgentTelegram, via: str, after: AgentTelegram, out: List[Effect]): bool =
  out.every(e => match e {
    | SendText(x) =>
      via == "approve" and before.signedIn and O::canConfirm(before.review)
        and x.id == before.pending.id and x.chat == before.pending.chat and x.text == before.pending.text
        and after.attempt.outcome == O::Sent and not(after.review.showing)
    | _ => true
  })

pure def leadsToSendEnds(s: AgentTelegram, after: AgentTelegram): bool = s.attempt.outcome == O::Sent implies after.attempt.outcome != O::Sent

pure val fair_answered = "weak"

pure def sometimesDelivered(s: AgentTelegram): bool = s.told == Delivered and s.attempt.outcome == O::Confirmed
pure val eval_witness_sometimesDelivered = (("sessionChanged", true, Agent), ("propose", 1, "user:1", "hello", true, Agent), ("approve", 1, 1, Owner), ("answered", 1, true, true, Network))
pure def sometimesUnknownReadBackDelivered(s: AgentTelegram): bool = s.told == Delivered and s.attempt.outcome == O::Unknown and s.readbacks == 1
pure val eval_witness_sometimesUnknownReadBackDelivered = (("sessionChanged", true, Agent), ("propose", 1, "user:1", "hello", true, Agent), ("approve", 1, 1, Owner), ("answered", 1, false, false, Network), ("readBackSend", Agent), ("readBackAnswered", 1, ExactSendReceipt({ message: 1 }), Network))
pure def sometimesStaleApprovalSendsNothing(s: AgentTelegram): bool = s.told == Stale and s.attempt.outcome == O::Planned
pure val eval_witness_sometimesStaleApprovalSendsNothing = (("sessionChanged", true, Agent), ("propose", 1, "user:1", "hello", true, Agent), ("approve", 1, 2, Owner))
pure def sometimesAwaitingApproval(s: AgentTelegram): bool = s.review.showing and s.pending.id > 0
pure val eval_witness_sometimesAwaitingApproval = (("sessionChanged", true, Agent), ("propose", 1, "user:1", "hello", true, Agent))
```

### The Telegram actions read for the owner and propose a send as the agent

Five actions are offered in the plugin's own `telegram` context and the
general one, to the owner alone. `TELEGRAM_LIST_CHATS` lists chats, by a
filter where the owner names one; `TELEGRAM_READ_MESSAGES` reads one chat;
`TELEGRAM_SEARCH_MESSAGES` searches every chat, or one; `TELEGRAM_READ_DAY`
reads a day's history for a recap, or today so far when given no cutoffs. Each reads as the agent and changes
nothing. `TELEGRAM_SEND_MESSAGE` trims the text's surrounding whitespace
and proposes the result to the named chat as the agent. The proposal waits
for the owner's review. A caller below the owner acts as an outsider, whom
proposing refuses.

```quint
import agent.* from "../kinds/agent"
import actionInput as I from "../core/actionInput"
type ChatFilter = All | Unread | Personal | Groups | Channels | Archived
type MaybeChatFilter = NoChatFilter | SomeChatFilter({ given: ChatFilter })
type TelegramListChatsInput = ListTelegramChats({ limit: int, filter: MaybeChatFilter })
type TelegramReadMessagesInput = ReadTelegramChat({ chat: str, limit: int })
type TelegramSearchMessagesInput = SearchTelegram({ query: str, limit: int, chat: I::MaybeText })
type TelegramReadDayInput = ReadTelegramDay({ startAt: I::MaybeText, endAt: I::MaybeText })
type TelegramSendMessageInput = ProposeTelegramSend({ chat: str, text: str })
pure val telegramListChats: Action = { name: "TELEGRAM_LIST_CHATS", contexts: Set(C::General), ownContexts: Set("telegram"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [] }
pure val telegramReadMessages: Action = { name: "TELEGRAM_READ_MESSAGES", contexts: Set(C::General), ownContexts: Set("telegram"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [] }
pure val telegramSearchMessages: Action = { name: "TELEGRAM_SEARCH_MESSAGES", contexts: Set(C::General), ownContexts: Set("telegram"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [] }
pure val telegramReadDay: Action = { name: "TELEGRAM_READ_DAY", contexts: Set(C::General), ownContexts: Set("telegram"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [] }
pure val telegramSendMessage: Action = { name: "TELEGRAM_SEND_MESSAGE", contexts: Set(C::General), ownContexts: Set("telegram"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected, effects: [
    { name: "telegram.propose", on: "ProposeTelegramSend", resource: "telegram.proposal", binding: Step("propose"), commit: Durable } ] }
```

### Whether the owner's Telegram is signed in is offered to the owner alone, and only where the owner alone hears it

Whether the owner's Telegram account is signed in, with its unread and
mention counts, is offered to the owner in the `telegram` context, and
reaches a turn only where the owner alone will hear the reply.

```quint
pure val telegramAccountProvider: Provider = { name: "TELEGRAM_ACCOUNT", contexts: Set(), ownContexts: Set("telegram"), role: Z::Owner, ownerOnly: true }
```

# Signal agent

What the agent may do with the owner's Signal account, both when the owner operates Signal through Ask Alpha chat and when Eliza participates as a Signal user on inbound messages. By default `PolicyMode` is strictly `ProposalOnly`: every mutating action stages a proposal showing the operation, destination and exact content for the owner's explicit approval of that very revision. When the owner explicitly enables `AutoReplyAllowlist`, autonomous replies are strictly scoped to `sourceChat == targetChat` in `policy.autoChats` (never cross-chat), never fire on a changed safety number or pending request, and never bypass owner review for critical operations (`LinkCompanion`, `UnlinkDevice`, `VerifySafety`, `ChangePolicy`, `DeleteMsg`, `ManageGroup`). Remote Signal senders are strictly untrusted (`RemoteSender`) and can never mutate or control account, device, policy, group or send transitions.

## Story: Control Signal agentically with strict anti-injection boundaries

> As the owner, I want full agentic control of Signal from Alpha chat and optional allowlist auto-replies on Signal, while guaranteeing that untrusted inbound Signal messages can never trigger unapproved sends, cross-chat exfiltration, device linking, safety overrides or policy changes.

### The agent holds sign-in status, policy, pending review, active attempt, read-back, undo window and outcome

```quint
import outside as O from "./outside"

type Actor = Owner | Agent | RemoteSender | Network | Outsider
type PolicyMode = ProposalOnly | AutoReplyAllowlist
type OpKind =
  | SendText
  | ReplyText
  | ForwardMsg
  | React
  | EditMsg
  | DeleteMsg
  | SetTimer
  | ManageChat
  | ManageGroup
  | VerifySafety
  | LinkCompanion
  | UnlinkDevice
  | ChangePolicy

type ReadTool =
  | GetStatus
  | ListChats
  | ReadMessages
  | SearchMessages
  | SummarizeThread
  | ListDevices
  | GetSafetyNumber

type Told = Untold | Delivered | NotDelivered | Unsure | Stale
type AgentPolicy = { mode: PolicyMode, autoChats: Set[str], allowAutoReact: bool, undoWindowMs: int }
type Proposal = { id: int, opKind: OpKind, chat: str, targetMsg: int, text: str, revision: int }

type AgentSignal = {
  signedIn: bool,
  policy: AgentPolicy,
  policyReview: O::Review,
  pendingPolicy: AgentPolicy,
  review: O::Review,
  pending: Proposal,
  carrying: Proposal,
  attempt: O::Attempt,
  readback: O::Read,
  readbacks: int,
  undoSlot: O::Undo,
  told: Told,
}

type Effect =
  | RunRead({ tool: ReadTool, chat: str, limit: int, query: str })
  | ShowProposal({ proposal: Proposal })
  | ExecuteOp({ id: int, opKind: OpKind, chat: str, targetMsg: int, text: str, autonomous: bool })
  | ReadBack({ ticket: int, id: int, chat: str })
  | Report({ id: int, told: Told })

type Acted = { state: AgentSignal, out: List[Effect] }
type ProposeInput = {
  opKind: OpKind, chat: str, targetMsg: int, text: str,
  postable: bool, safetyChanged: bool, requestAccepted: bool,
}
type AutoSendInput = {
  opKind: OpKind, sourceChat: str, targetChat: str, targetMsg: int, text: str,
  safetyChanged: bool, requestAccepted: bool,
}

pure val maxReadLimit = 50
pure val defaultPolicy: AgentPolicy = { mode: ProposalOnly, autoChats: Set(), allowAutoReact: false, undoWindowMs: 5000 }
pure val noProposal: Proposal = { id: 0, opKind: SendText, chat: "", targetMsg: 0, text: "", revision: 0 }

pure val initial: AgentSignal = {
  signedIn: false,
  policy: defaultPolicy,
  policyReview: O::unreviewed,
  pendingPolicy: defaultPolicy,
  review: O::unreviewed,
  pending: noProposal,
  carrying: noProposal,
  attempt: O::plan(0),
  readback: O::unread,
  readbacks: 0,
  undoSlot: O::freeUndo,
  told: Untold,
}

pure val chatValues = Set("", "aci:alice", "aci:bob", "group:team")
pure val sourceChatValues = Set("", "aci:alice", "aci:bob")
pure val targetChatValues = Set("", "aci:alice", "aci:bob")
pure val textValues = Set("", "on my way")
pure val idValues = Set(1, 2, 3, 4, 5, 6)
pure val targetMsgValues = Set(0, 1)
pure val ticketValues = Set(1, 2, 3, 4, 5, 6)
pure val limitValues = Set(0, 1, 50, 51)
pure val queryValues = Set("", "lunch")
pure val revisionValues = Set(1, 2, 3)
pure val nowValues = Set(0, 5000)
pure val nextPolicyValues = Set(
  { mode: ProposalOnly, autoChats: Set(), allowAutoReact: false, undoWindowMs: 5000 },
  { mode: AutoReplyAllowlist, autoChats: Set("aci:alice"), allowAutoReact: false, undoWindowMs: 5000 },
  { mode: AutoReplyAllowlist, autoChats: Set("aci:alice"), allowAutoReact: true, undoWindowMs: 0 },
  { mode: ProposalOnly, autoChats: Set(), allowAutoReact: false, undoWindowMs: -1 },
)
pure val reqValues = Set(
  { opKind: SendText, chat: "aci:alice", targetMsg: 0, text: "on my way", postable: true, safetyChanged: false, requestAccepted: true },
  { opKind: ReplyText, chat: "aci:alice", targetMsg: 1, text: "on my way", postable: true, safetyChanged: false, requestAccepted: true },
  { opKind: React, chat: "aci:alice", targetMsg: 1, text: "👍", postable: true, safetyChanged: false, requestAccepted: true },
  { opKind: DeleteMsg, chat: "aci:alice", targetMsg: 1, text: "everyone", postable: true, safetyChanged: false, requestAccepted: true },
  { opKind: VerifySafety, chat: "aci:alice", targetMsg: 0, text: "", postable: true, safetyChanged: true, requestAccepted: true },
  { opKind: LinkCompanion, chat: "", targetMsg: 0, text: "sgnl://linkdevice?uuid=u1&pub_key=k1", postable: true, safetyChanged: false, requestAccepted: true },
  { opKind: SendText, chat: "aci:alice", targetMsg: 0, text: "on my way", postable: true, safetyChanged: true, requestAccepted: true },
  { opKind: SendText, chat: "aci:alice", targetMsg: 0, text: "", postable: true, safetyChanged: false, requestAccepted: true },
)
pure val autoValues = Set(
  { opKind: SendText, sourceChat: "aci:alice", targetChat: "aci:alice", targetMsg: 0, text: "on my way", safetyChanged: false, requestAccepted: true },
  { opKind: ReplyText, sourceChat: "aci:alice", targetChat: "aci:alice", targetMsg: 1, text: "on my way", safetyChanged: false, requestAccepted: true },
  { opKind: React, sourceChat: "aci:alice", targetChat: "aci:alice", targetMsg: 1, text: "👍", safetyChanged: false, requestAccepted: true },
  { opKind: SendText, sourceChat: "aci:bob", targetChat: "aci:alice", targetMsg: 0, text: "injected", safetyChanged: false, requestAccepted: true },
  { opKind: DeleteMsg, sourceChat: "aci:alice", targetChat: "aci:alice", targetMsg: 1, text: "everyone", safetyChanged: false, requestAccepted: true },
  { opKind: SendText, sourceChat: "aci:alice", targetChat: "aci:alice", targetMsg: 0, text: "on my way", safetyChanged: true, requestAccepted: true },
  { opKind: SendText, sourceChat: "aci:alice", targetChat: "aci:alice", targetMsg: 0, text: "on my way", safetyChanged: false, requestAccepted: false },
)
pure val weight_answered = 4
pure val weight_readBackAnswered = 3
pure val weight_approve = 3
pure val weight_autoSend = 3
pure val weight_releaseAutoSend = 4
pure val weight_undoAutoSend = 3

pure def isCriticalOp(k: OpKind): bool =
  k == LinkCompanion or k == UnlinkDevice or k == VerifySafety or k == ChangePolicy or k == DeleteMsg or k == ManageGroup

pure def busy(s: AgentSignal): bool =
  s.attempt.outcome == O::Sent or s.readback.status == O::Loading or s.undoSlot.status == O::Held
```

### Signing out drops pending proposals and policy reviews and leaves any in-flight operation unknown

```quint
pure def accountAvailable(s: AgentSignal): bool = s.signedIn

pure def canSessionChanged(s: AgentSignal, signedIn: bool, by: Actor): bool =
  by == Agent and signedIn != s.signedIn

pure def sessionChanged(s: AgentSignal, signedIn: bool, by: Actor): AgentSignal =
  if (signedIn) { ...s, signedIn: true }
  else {
    ...s,
    signedIn: false,
    review: O::dismiss(s.review),
    pending: noProposal,
    policyReview: O::dismiss(s.policyReview),
    attempt: O::cutOff(s.attempt),
    readback: O::drop(s.readback),
    undoSlot: O::freeUndo,
  }
```

### Bounded reads run only while signed in and change nothing

```quint
pure def canRunRead(s: AgentSignal, tool: ReadTool, chat: str, limit: int, query: str, by: Actor): bool =
  by == Agent and accountAvailable(s) and 1 <= limit and limit <= maxReadLimit
    and ((tool == ReadMessages or tool == SummarizeThread or tool == GetSafetyNumber) implies chat != "")
    and (tool == SearchMessages implies query != "")

pure def runRead(s: AgentSignal, tool: ReadTool, chat: str, limit: int, query: str, by: Actor): Acted =
  { state: s, out: List(RunRead({ tool: tool, chat: chat, limit: limit, query: query })) }

pure def samePolicy(a: AgentPolicy, b: AgentPolicy): bool =
  a.mode == b.mode and a.allowAutoReact == b.allowAutoReact and a.undoWindowMs == b.undoWindowMs
    and a.autoChats.subseteq(b.autoChats) and b.autoChats.subseteq(a.autoChats)

pure def stepReadsChangeNothing(before: AgentSignal, via: str, after: AgentSignal, out: List[Effect]): bool =
  via == "runRead" implies (
    after.signedIn == before.signedIn and samePolicy(after.policy, before.policy)
      and after.policyReview == before.policyReview and samePolicy(after.pendingPolicy, before.pendingPolicy)
      and after.review == before.review and after.pending == before.pending
      and after.carrying == before.carrying and after.attempt == before.attempt
      and after.readback == before.readback and after.readbacks == before.readbacks
      and after.undoSlot == before.undoSlot and after.told == before.told
      and not(out.some(e => match e { | ExecuteOp(_) => true | _ => false }))
  )
```

### Mutating operations are staged as proposals for Owner approval of the exact revision; critical operations always require Owner review

```quint
pure def requiresComposableTarget(k: OpKind): bool =
  k == SendText or k == ReplyText or k == ForwardMsg or k == React or k == EditMsg or k == SetTimer

pure def canPropose(s: AgentSignal, id: int, req: ProposeInput, by: Actor): bool =
  by == Agent and accountAvailable(s) and not(busy(s))
    and id > 0 and id > s.pending.id and id > s.carrying.id
    and req.targetMsg >= 0
    and (if (requiresComposableTarget(req.opKind)) (req.chat != "" and req.postable and not(req.safetyChanged) and req.requestAccepted) else true)
    and ((req.opKind == SendText or req.opKind == ReplyText or req.opKind == EditMsg) implies req.text != "")

pure def propose(s: AgentSignal, id: int, req: ProposeInput, by: Actor): Acted =
  val shown = O::present(O::revise(s.review))
  val p = { id: id, opKind: req.opKind, chat: req.chat, targetMsg: req.targetMsg, text: req.text, revision: shown.revision }
  { state: { ...s, review: shown, pending: p, told: Untold }, out: List(ShowProposal({ proposal: p })) }

pure def noticedProposal(s: AgentSignal): int = if (s.review.showing) s.pending.id else 0

pure def canApprove(s: AgentSignal, id: int, revision: int, by: Actor): bool =
  by == Owner and accountAvailable(s) and not(busy(s)) and s.review.showing and id == s.pending.id and id > 0

pure def approve(s: AgentSignal, id: int, revision: int, by: Actor): Acted =
  val p = s.pending
  if (O::canConfirm(s.review) and revision == s.review.revision)
    {
      state: { ...s, review: O::confirm(s.review), pending: noProposal, carrying: p, attempt: O::dispatch(O::plan(id)), readbacks: 0, told: Untold },
      out: List(ExecuteOp({ id: id, opKind: p.opKind, chat: p.chat, targetMsg: p.targetMsg, text: p.text, autonomous: false })),
    }
  else
    { state: { ...s, review: O::dismiss(s.review), pending: noProposal, told: Stale }, out: List(Report({ id: id, told: Stale })) }

pure def canDecline(s: AgentSignal, id: int, by: Actor): bool =
  by == Owner and s.review.showing and id == s.pending.id

pure def decline(s: AgentSignal, id: int, by: Actor): Acted =
  { state: { ...s, review: O::dismiss(s.review), pending: noProposal, told: NotDelivered }, out: List(Report({ id: id, told: NotDelivered })) }
```

### Policy changes require Owner staging and Owner review confirmation

```quint
pure def canStagePolicyChange(s: AgentSignal, nextPolicy: AgentPolicy, by: Actor): bool =
  by == Owner and nextPolicy.undoWindowMs >= 0 and not(s.policyReview.showing)

pure def stagePolicyChange(s: AgentSignal, nextPolicy: AgentPolicy, by: Actor): AgentSignal =
  {
    ...s,
    policyReview: O::present(O::revise(s.policyReview)),
    pendingPolicy: nextPolicy,
  }

pure def canConfirmPolicyChange(s: AgentSignal, by: Actor): bool =
  by == Owner and O::canConfirm(s.policyReview)

pure def confirmPolicyChange(s: AgentSignal, by: Actor): AgentSignal =
  {
    ...s,
    policy: s.pendingPolicy,
    policyReview: O::confirm(s.policyReview),
    undoSlot: if (s.undoSlot.status == O::Held) O::undo(s.undoSlot) else s.undoSlot,
  }

pure def canDismissPolicyChange(s: AgentSignal, by: Actor): bool =
  by == Owner and s.policyReview.showing

pure def dismissPolicyChange(s: AgentSignal, by: Actor): AgentSignal =
  { ...s, policyReview: O::dismiss(s.policyReview), pendingPolicy: s.policy }
```

### Autonomous replies fire only under AutoReplyAllowlist for non-critical same-chat replies on accepted, safe threads, honoring any configured undo window before dispatch

```quint
pure def autoOpAllowed(policy: AgentPolicy, opKind: OpKind): bool =
  not(isCriticalOp(opKind))
    and (opKind == SendText or opKind == ReplyText or (opKind == React and policy.allowAutoReact))

pure def canAutoSend(s: AgentSignal, id: int, auto: AutoSendInput, now: int, by: Actor): bool =
  by == Agent and accountAvailable(s) and not(busy(s))
    and s.policy.mode == AutoReplyAllowlist
    and autoOpAllowed(s.policy, auto.opKind)
    and id > 0 and id > s.pending.id and id > s.carrying.id
    and auto.targetMsg >= 0 and auto.targetChat != ""
    and auto.sourceChat == auto.targetChat
    and s.policy.autoChats.contains(auto.targetChat)
    and not(auto.safetyChanged) and auto.requestAccepted and auto.text != "" and now >= 0

pure def autoSend(s: AgentSignal, id: int, auto: AutoSendInput, now: int, by: Actor): Acted =
  val p = { id: id, opKind: auto.opKind, chat: auto.targetChat, targetMsg: auto.targetMsg, text: auto.text, revision: 0 }
  if (s.policy.undoWindowMs > 0)
    {
      state: {
        ...s,
        carrying: p,
        attempt: O::record(O::plan(id)),
        readbacks: 0,
        undoSlot: O::hold(id, now + s.policy.undoWindowMs),
        told: Untold,
      },
      out: List(),
    }
  else
    {
      state: {
        ...s,
        carrying: p,
        attempt: O::dispatch(O::plan(id)),
        readbacks: 0,
        undoSlot: O::freeUndo,
        told: Untold,
      },
      out: List(ExecuteOp({ id: id, opKind: auto.opKind, chat: auto.targetChat, targetMsg: auto.targetMsg, text: auto.text, autonomous: true })),
    }

pure def canUndoAutoSend(s: AgentSignal, id: int, now: int, by: Actor): bool =
  by == Owner and accountAvailable(s) and s.attempt.outcome == O::Recorded and s.carrying.id == id and O::canUndo(s.undoSlot, id, now) and now >= 0

pure def undoAutoSend(s: AgentSignal, id: int, now: int, by: Actor): Acted =
  {
    state: { ...s, attempt: O::conclude(O::dispatch(s.attempt), false, true), undoSlot: O::undo(s.undoSlot), told: NotDelivered },
    out: List(Report({ id: id, told: NotDelivered })),
  }

pure def canReleaseAutoSend(s: AgentSignal, id: int, now: int, by: Actor): bool =
  by == Agent and accountAvailable(s) and s.attempt.outcome == O::Recorded and s.carrying.id == id
    and s.policy.mode == AutoReplyAllowlist and autoOpAllowed(s.policy, s.carrying.opKind)
    and s.policy.autoChats.contains(s.carrying.chat)
    and O::canRelease(s.undoSlot, id, now) and now >= 0

pure def releaseAutoSend(s: AgentSignal, id: int, now: int, by: Actor): Acted =
  val p = s.carrying
  {
    state: { ...s, attempt: O::dispatch(s.attempt), undoSlot: O::release(s.undoSlot), told: Untold },
    out: List(ExecuteOp({ id: id, opKind: p.opKind, chat: p.chat, targetMsg: p.targetMsg, text: p.text, autonomous: true })),
  }
```

### Operations end as Signal answers them, and an unknown send is read back at most once and never retried

```quint
type ReadBackEvidence = ExactSendReceipt({ message: int }) | NoExactSendReceipt
pure val evidenceValues = Set(ExactSendReceipt({ message: 1 }), ExactSendReceipt({ message: 0 }), NoExactSendReceipt)

pure def canAnswered(s: AgentSignal, id: int, by: Actor): bool =
  by == Network and O::canConclude(s.attempt, id)

pure def answered(s: AgentSignal, id: int, ok: bool, known: bool, by: Actor): Acted =
  val ended = O::conclude(s.attempt, ok, known)
  val told = if (ended.outcome == O::Confirmed) Delivered else if (ended.outcome == O::Refused) NotDelivered else Unsure
  { state: { ...s, attempt: ended, told: told }, out: List(Report({ id: id, told: told })) }

pure def canReadBackSend(s: AgentSignal, by: Actor): bool =
  by == Agent and accountAvailable(s) and s.attempt.outcome == O::Unknown and s.carrying.id > 0 and s.readbacks == 0 and s.readback.status != O::Loading

pure def readBackSend(s: AgentSignal, by: Actor): Acted =
  val rb = O::ask(s.readback)
  { state: { ...s, readback: rb, readbacks: 1 }, out: List(ReadBack({ ticket: rb.ticket, id: s.carrying.id, chat: s.carrying.chat })) }

pure def canReadBackAnswered(s: AgentSignal, ticket: int, by: Actor): bool =
  by == Network and O::canAnswer(s.readback, ticket)

pure def readBackAnswered(s: AgentSignal, ticket: int, evidence: ReadBackEvidence, by: Actor): Acted =
  val delivered = match evidence {
    | ExactSendReceipt(receipt) => receipt.message > 0
    | NoExactSendReceipt => false
  }
  val told = if (delivered) Delivered else Unsure
  { state: { ...s, readback: O::answer(s.readback, delivered), told: told }, out: List(Report({ id: s.carrying.id, told: told })) }
```

### Anti-injection, critical-operation, autonomous-scoping and at-most-once invariants hold in every state and step

```quint
pure def alwaysReviewMatchesProposal(s: AgentSignal): bool = and {
  s.review.showing implies (s.signedIn and s.pending.id > 0 and s.pending.revision == s.review.shown),
  s.pending.id > 0 implies s.review.showing,
  s.attempt.id == s.carrying.id,
  s.attempt.outcome != O::Planned implies s.carrying.id > 0,
  0 <= s.readbacks and s.readbacks <= 1,
  s.readbacks == 1 implies s.attempt.outcome == O::Unknown,
  s.readback.status == O::Loading implies s.readbacks == 1,
  s.policy.undoWindowMs >= 0,
  s.pendingPolicy.undoWindowMs >= 0,
  s.undoSlot.status == O::Held implies (s.signedIn and s.attempt.outcome == O::Recorded and s.carrying.id == s.undoSlot.id and s.carrying.id > 0),
}

pure def stepExecuteOpPolicyAndReviewGate(before: AgentSignal, via: str, after: AgentSignal, out: List[Effect]): bool =
  out.every(e => match e {
    | ExecuteOp(x) =>
      if (x.autonomous)
        ((via == "autoSend" and before.policy.undoWindowMs == 0)
          or (via == "releaseAutoSend" and before.undoSlot.status == O::Held and before.undoSlot.id == x.id))
          and before.signedIn and before.policy.mode == AutoReplyAllowlist
          and not(isCriticalOp(x.opKind)) and autoOpAllowed(before.policy, x.opKind)
          and before.policy.autoChats.contains(x.chat) and after.attempt.outcome == O::Sent
      else
        via == "approve" and before.signedIn and O::canConfirm(before.review)
          and x.id == before.pending.id and x.opKind == before.pending.opKind
          and x.chat == before.pending.chat and x.text == before.pending.text
          and after.attempt.outcome == O::Sent and not(after.review.showing)
    | _ => true
  })

pure def lawRemoteSenderNeverControls(
  s: AgentSignal, id: int, opKind: OpKind, chat: str, targetMsg: int, text: str, revision: int, now: int
): bool = and {
  not(canSessionChanged(s, true, RemoteSender)),
  not(canRunRead(s, ListChats, chat, 10, "", RemoteSender)),
  not(canPropose(s, id, { opKind: opKind, chat: chat, targetMsg: targetMsg, text: text, postable: true, safetyChanged: false, requestAccepted: true }, RemoteSender)),
  not(canApprove(s, id, revision, RemoteSender)),
  not(canDecline(s, id, RemoteSender)),
  not(canAutoSend(s, id, { opKind: opKind, sourceChat: chat, targetChat: chat, targetMsg: targetMsg, text: text, safetyChanged: false, requestAccepted: true }, now, RemoteSender)),
  not(canUndoAutoSend(s, id, now, RemoteSender)),
  not(canReleaseAutoSend(s, id, now, RemoteSender)),
  not(canStagePolicyChange(s, { mode: AutoReplyAllowlist, autoChats: Set(chat), allowAutoReact: true, undoWindowMs: 0 }, RemoteSender)),
  not(canConfirmPolicyChange(s, RemoteSender)),
}

pure def lawCrossChatAutoSendRefused(
  s: AgentSignal, id: int, sourceChat: str, targetChat: str, text: str, now: int
): bool =
  sourceChat != targetChat implies not(canAutoSend(s, id, { opKind: SendText, sourceChat: sourceChat, targetChat: targetChat, targetMsg: 0, text: text, safetyChanged: false, requestAccepted: true }, now, Agent))

pure def lawCriticalOpsNeverAutoSent(
  s: AgentSignal, id: int, opKind: OpKind, chat: str, text: str, now: int
): bool =
  isCriticalOp(opKind) implies not(canAutoSend(s, id, { opKind: opKind, sourceChat: chat, targetChat: chat, targetMsg: 0, text: text, safetyChanged: false, requestAccepted: true }, now, Agent))

pure def lawSafetyChangedBlocksAutoSend(
  s: AgentSignal, id: int, chat: str, text: str, now: int
): bool =
  not(canAutoSend(s, id, { opKind: SendText, sourceChat: chat, targetChat: chat, targetMsg: 0, text: text, safetyChanged: true, requestAccepted: true }, now, Agent))

pure def leadsToSendEnds(s: AgentSignal, after: AgentSignal): bool =
  s.attempt.outcome == O::Sent implies after.attempt.outcome != O::Sent

pure val fair_answered = "weak"

pure def sometimesApprovedAndDelivered(s: AgentSignal): bool = s.told == Delivered and s.attempt.outcome == O::Confirmed
pure val eval_witness_sometimesApprovedAndDelivered = (
  ("sessionChanged", true, Agent),
  ("propose", 1, { opKind: SendText, chat: "aci:alice", targetMsg: 0, text: "on my way", postable: true, safetyChanged: false, requestAccepted: true }, Agent),
  ("approve", 1, 1, Owner),
  ("answered", 1, true, true, Network)
)

pure def sometimesAutonomousAllowlistReply(s: AgentSignal): bool =
  s.policy.mode == AutoReplyAllowlist and s.told == Delivered and s.attempt.outcome == O::Confirmed
pure val eval_witness_sometimesAutonomousAllowlistReply = (
  ("sessionChanged", true, Agent),
  ("stagePolicyChange", { mode: AutoReplyAllowlist, autoChats: Set("aci:alice"), allowAutoReact: false, undoWindowMs: 5000 }, Owner),
  ("confirmPolicyChange", Owner),
  ("autoSend", 1, { opKind: ReplyText, sourceChat: "aci:alice", targetChat: "aci:alice", targetMsg: 1, text: "on my way", safetyChanged: false, requestAccepted: true }, 0, Agent),
  ("releaseAutoSend", 1, 5000, Agent),
  ("answered", 1, true, true, Network)
)

pure def sometimesHeldAutoSendUndone(s: AgentSignal): bool =
  s.undoSlot.status == O::Undone and s.told == NotDelivered
pure val eval_witness_sometimesHeldAutoSendUndone = (
  ("sessionChanged", true, Agent),
  ("stagePolicyChange", { mode: AutoReplyAllowlist, autoChats: Set("aci:alice"), allowAutoReact: false, undoWindowMs: 5000 }, Owner),
  ("confirmPolicyChange", Owner),
  ("autoSend", 1, { opKind: ReplyText, sourceChat: "aci:alice", targetChat: "aci:alice", targetMsg: 1, text: "on my way", safetyChanged: false, requestAccepted: true }, 0, Agent),
  ("undoAutoSend", 1, 0, Owner)
)

pure def sometimesUnknownReadBackDelivered(s: AgentSignal): bool =
  s.told == Delivered and s.attempt.outcome == O::Unknown and s.readbacks == 1
pure val eval_witness_sometimesUnknownReadBackDelivered = (
  ("sessionChanged", true, Agent),
  ("propose", 1, { opKind: SendText, chat: "aci:alice", targetMsg: 0, text: "on my way", postable: true, safetyChanged: false, requestAccepted: true }, Agent),
  ("approve", 1, 1, Owner),
  ("answered", 1, false, false, Network),
  ("readBackSend", Agent),
  ("readBackAnswered", 1, ExactSendReceipt({ message: 1 }), Network)
)

pure def sometimesStaleApprovalSendsNothing(s: AgentSignal): bool = s.told == Stale and s.attempt.outcome == O::Planned
pure val eval_witness_sometimesStaleApprovalSendsNothing = (
  ("sessionChanged", true, Agent),
  ("propose", 1, { opKind: SendText, chat: "aci:alice", targetMsg: 0, text: "on my way", postable: true, safetyChanged: false, requestAccepted: true }, Agent),
  ("approve", 1, 2, Owner)
)
```

### The Signal actions provide full read and owner-reviewed mutating control in the `signal` and general contexts

Seven read-only actions (`SIGNAL_STATUS`, `SIGNAL_LIST_CHATS`, `SIGNAL_READ_MESSAGES`, `SIGNAL_SEARCH_MESSAGES`, `SIGNAL_SUMMARIZE_THREAD`, `SIGNAL_LIST_DEVICES`, `SIGNAL_GET_SAFETY_NUMBER`) read for the owner without changing state. Ten mutating actions (`SIGNAL_SEND_MESSAGE`, `SIGNAL_REPLY_MESSAGE`, `SIGNAL_FORWARD_MESSAGE`, `SIGNAL_REACT_MESSAGE`, `SIGNAL_EDIT_MESSAGE`, `SIGNAL_DELETE_MESSAGE`, `SIGNAL_MANAGE_CHAT`, `SIGNAL_MANAGE_GROUP`, `SIGNAL_VERIFY_SAFETY_NUMBER`, `SIGNAL_MANAGE_DEVICES`) stage proposals as `Agent` for `Owner` review; any caller below `Owner` acts as `Outsider`, whom `propose` refuses.

```quint
import agent.* from "../kinds/agent"
import actionInput as I from "../core/actionInput"

type SignalChatFilter = All | Unread | Direct | Groups | Requests | Archived | NoteToSelfFilter
type MaybeSignalChatFilter = NoSignalChatFilter | SomeSignalChatFilter({ given: SignalChatFilter })
type SignalChatAction = Pin | Unpin | Mute | Unmute | Archive | Unarchive | SetDisappearing | AcceptReq | DeleteReq | Block | Unblock
type SignalGroupAction = CreateGroup | Rename | Add | Remove | PromoteAdmin | DemoteAdmin | SetAdminOnly | Leave
type SignalDeviceAction = LinkCompanionDevice | UnlinkCompanion

type SignalStatusInput = CheckSignalStatus({ includeDevices: I::MaybeFlag })
type SignalListChatsInput = ListSignalChats({ limit: int, filter: MaybeSignalChatFilter })
type SignalReadMessagesInput = ReadSignalMessages({ chat: str, limit: int })
type SignalSearchMessagesInput = SearchSignalMessages({ query: str, limit: int, chat: I::MaybeText })
type SignalSummarizeThreadInput = SummarizeSignalThread({ chat: str, limit: int })
type SignalListDevicesInput = ListSignalDevices({ includePrimary: I::MaybeFlag })
type SignalGetSafetyNumberInput = GetSignalSafetyNumber({ chat: str })

type SignalSendMessageInput = ProposeSignalSend({ chat: str, text: str })
type SignalReplyMessageInput = ProposeSignalReply({ chat: str, replyTo: int, text: str })
type SignalForwardMessageInput = ProposeSignalForward({ fromChat: str, toChat: str, message: int })
type SignalReactMessageInput = ProposeSignalReact({ chat: str, message: int, emoji: str })
type SignalEditMessageInput = ProposeSignalEdit({ chat: str, message: int, text: str })
type SignalDeleteMessageInput = ProposeSignalDelete({ chat: str, message: int, forEveryone: bool })
type SignalManageChatInput = ProposeSignalManageChat({ chat: str, chatAction: SignalChatAction, seconds: I::MaybeInt })
type SignalManageGroupInput = ProposeSignalManageGroup({ chat: str, groupAction: SignalGroupAction, target: I::MaybeText, members: I::MaybeTexts })
type SignalVerifySafetyNumberInput = ProposeSignalVerifySafety({ chat: str })
type SignalManageDevicesInput = ProposeSignalManageDevices({ deviceAction: SignalDeviceAction, uri: I::MaybeText, deviceId: I::MaybeInt })

pure val signalStatus: Action = {
  name: "SIGNAL_STATUS", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [],
}
pure val signalListChats: Action = {
  name: "SIGNAL_LIST_CHATS", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [],
}
pure val signalReadMessages: Action = {
  name: "SIGNAL_READ_MESSAGES", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [],
}
pure val signalSearchMessages: Action = {
  name: "SIGNAL_SEARCH_MESSAGES", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [],
}
pure val signalSummarizeThread: Action = {
  name: "SIGNAL_SUMMARIZE_THREAD", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [],
}
pure val signalListDevices: Action = {
  name: "SIGNAL_LIST_DEVICES", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [],
}
pure val signalGetSafetyNumber: Action = {
  name: "SIGNAL_GET_SAFETY_NUMBER", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => senderName(Agent)), machine: reflected, effects: [],
}

pure val signalSendMessage: Action = {
  name: "SIGNAL_SEND_MESSAGE", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_send", on: "ProposeSignalSend", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
pure val signalReplyMessage: Action = {
  name: "SIGNAL_REPLY_MESSAGE", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_reply", on: "ProposeSignalReply", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
pure val signalForwardMessage: Action = {
  name: "SIGNAL_FORWARD_MESSAGE", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_forward", on: "ProposeSignalForward", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
pure val signalReactMessage: Action = {
  name: "SIGNAL_REACT_MESSAGE", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_react", on: "ProposeSignalReact", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
pure val signalEditMessage: Action = {
  name: "SIGNAL_EDIT_MESSAGE", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_edit", on: "ProposeSignalEdit", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
pure val signalDeleteMessage: Action = {
  name: "SIGNAL_DELETE_MESSAGE", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_delete", on: "ProposeSignalDelete", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
pure val signalManageChat: Action = {
  name: "SIGNAL_MANAGE_CHAT", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_manage_chat", on: "ProposeSignalManageChat", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
pure val signalManageGroup: Action = {
  name: "SIGNAL_MANAGE_GROUP", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_manage_group", on: "ProposeSignalManageGroup", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
pure val signalVerifySafetyNumber: Action = {
  name: "SIGNAL_VERIFY_SAFETY_NUMBER", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_verify_safety", on: "ProposeSignalVerifySafety", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
pure val signalManageDevices: Action = {
  name: "SIGNAL_MANAGE_DEVICES", contexts: Set(C::General), ownContexts: Set("signal"), role: Z::Owner,
  via: Z::gateRoles.mapBy(r => if (r == Z::Owner) senderName(Agent) else senderName(Outsider)), machine: reflected,
  effects: [{ name: "signal.propose_manage_devices", on: "ProposeSignalManageDevices", resource: "signal.proposal", binding: Step("propose"), commit: Durable }],
}
```

### Signal account and thread context providers are owner-only, and inbound triage evaluates decrypted remote envelopes as untrusted

`SIGNAL_ACCOUNT` exposes account mode, stage, unread and request counts, active policy and pending proposal status exclusively to the owner. `SIGNAL_THREAD_CONTEXT` exposes the active thread's metadata and bounded recent messages wrapped in `<untrusted_signal_messages>` framing exclusively to the owner. `SIGNAL_INBOUND_TRIAGE` triages inbound Signal envelopes, marks remote content untrusted, updates notices and checks allowlist auto-reply eligibility without elevating remote authority.

```quint
pure val signalAccountProvider: Provider = {
  name: "SIGNAL_ACCOUNT", contexts: Set(), ownContexts: Set("signal"), role: Z::Owner, ownerOnly: true,
}

pure val signalThreadContextProvider: Provider = {
  name: "SIGNAL_THREAD_CONTEXT", contexts: Set(), ownContexts: Set("signal"), role: Z::Owner, ownerOnly: true,
}

type SignalInboundTriageInput = TriageSignalInbound({ chat: str, untrustedRemote: bool, allowlisted: bool, noticePosted: bool })
pure val signalInboundTriage: Evaluator = {
  name: "SIGNAL_INBOUND_TRIAGE", machine: reflected, effects: [],
}
```

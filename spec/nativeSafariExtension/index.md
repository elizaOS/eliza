# Native Safari extension

The native boundary bridges the iOS and macOS Safari Web Extension with the on-device Memory Graph and owner-approved browser actions.

## Story: Capture allowed Safari pages while never reading blocked domains

> As the owner, I want passive capture to index only allowed sites and never read or capture any domain on my privacy blocklist.

### Blocked domains are never permitted or captured

Domain normalization and exact or proper-subdomain matching run at the boundary. Any domain on the privacy blocklist is refused even if it also appears on the allowlist, whether capture is passive or explicit.

```quint
pure def domainPermitted(blocked: bool, allowedMatch: bool): bool =
  not(blocked) and allowedMatch
pure def mayCaptureSafariPage(blocked: bool, allowedMatch: bool, passive: bool, passiveEnabled: bool): bool =
  not(blocked) and (not(passive) or (passiveEnabled and allowedMatch))
pure def lawBlockedDomainNeverAllowed(allowedMatch: bool): bool =
  not(domainPermitted(true, allowedMatch))
pure def lawBlockedDomainNeverCaptured(allowedMatch: bool, passive: bool, passiveEnabled: bool): bool =
  not(mayCaptureSafariPage(true, allowedMatch, passive, passiveEnabled))
```

## Story: Propose Safari actions that execute only after owner approval

> As the owner, I want agent-proposed Safari actions to stay queued for my explicit review on allowed domains and never execute without my prior approval.

### A Safari action starts pending on an allowed domain and executes only after owner approval

Each proposed action targets a non-empty, permitted, non-blocked domain and enters the pending phase unapproved. Only an explicit owner approval moves it to the approved phase, and only an approved action on a permitted domain may execute.

```quint
type SafariActionKind = SafariNavigate | SafariClick | SafariType | SafariSubmit | SafariScroll | SafariExtract
type SafariActionPhase = ActionEmpty | ActionPending | ActionApproved | ActionCompleted | ActionDismissed
type SafariActionState = {
  phase: SafariActionPhase,
  actionId: str,
  targetDomain: str,
  domainBlocked: bool,
  domainAllowed: bool,
  kind: SafariActionKind,
  approvedByOwner: bool,
  executedCount: int
}
pure val initial: SafariActionState = {
  phase: ActionEmpty,
  actionId: "",
  targetDomain: "",
  domainBlocked: false,
  domainAllowed: false,
  kind: SafariExtract,
  approvedByOwner: false,
  executedCount: 0
}
pure def mayExecuteSafariAction(approvedByOwner: bool, blocked: bool, allowedMatch: bool): bool =
  approvedByOwner and domainPermitted(blocked, allowedMatch)
pure def canProposeAction(s: SafariActionState, actionId: str, targetDomain: str, domainBlocked: bool, domainAllowed: bool, kind: SafariActionKind): bool =
  s.phase == ActionEmpty and actionId != "" and targetDomain != "" and domainPermitted(domainBlocked, domainAllowed)
pure def proposeAction(s: SafariActionState, actionId: str, targetDomain: str, domainBlocked: bool, domainAllowed: bool, kind: SafariActionKind): SafariActionState = {
  phase: ActionPending,
  actionId: actionId,
  targetDomain: targetDomain,
  domainBlocked: false,
  domainAllowed: true,
  kind: kind,
  approvedByOwner: false,
  executedCount: s.executedCount
}
pure def canApproveAction(s: SafariActionState, actionId: str): bool =
  s.phase == ActionPending and s.actionId == actionId and domainPermitted(s.domainBlocked, s.domainAllowed)
pure def approveAction(s: SafariActionState, actionId: str): SafariActionState = {
  ...s,
  phase: ActionApproved,
  approvedByOwner: true
}
pure def canExecuteAction(s: SafariActionState, actionId: str): bool =
  s.phase == ActionApproved and s.actionId == actionId and mayExecuteSafariAction(s.approvedByOwner, s.domainBlocked, s.domainAllowed)
pure def executeAction(s: SafariActionState, actionId: str): SafariActionState = {
  ...s,
  phase: ActionCompleted,
  executedCount: s.executedCount + 1
}
pure def canDismissAction(s: SafariActionState, actionId: str): bool =
  (s.phase == ActionPending or s.phase == ActionApproved) and s.actionId == actionId
pure def dismissAction(s: SafariActionState, actionId: str): SafariActionState = {
  ...s,
  phase: ActionDismissed,
  approvedByOwner: false
}
pure def canResetSlot(s: SafariActionState): bool =
  s.phase == ActionCompleted or s.phase == ActionDismissed
pure def resetSlot(s: SafariActionState): SafariActionState = {
  phase: ActionEmpty,
  actionId: "",
  targetDomain: "",
  domainBlocked: false,
  domainAllowed: false,
  kind: SafariExtract,
  approvedByOwner: false,
  executedCount: s.executedCount
}
pure def alwaysActionNeverOnBlockedDomain(s: SafariActionState): bool =
  (s.phase != ActionEmpty) implies (not(s.domainBlocked) and s.domainAllowed and s.actionId != "" and s.targetDomain != "")
pure def alwaysApprovalMatchesPhase(s: SafariActionState): bool =
  ((s.phase == ActionApproved or s.phase == ActionCompleted) implies s.approvedByOwner) and
  ((s.phase == ActionEmpty or s.phase == ActionPending or s.phase == ActionDismissed) implies not(s.approvedByOwner))
pure def alwaysExecutedCountNonNegative(s: SafariActionState): bool =
  s.executedCount >= 0
pure def stepExecutionRequiresPriorOwnerApproval(before: SafariActionState, after: SafariActionState): bool =
  (after.executedCount > before.executedCount) implies
    (before.phase == ActionApproved and before.approvedByOwner and not(before.domainBlocked) and before.domainAllowed and after.phase == ActionCompleted and after.executedCount == before.executedCount + 1)
pure def lawUnapprovedActionNeverExecutes(blocked: bool, allowedMatch: bool): bool =
  not(mayExecuteSafariAction(false, blocked, allowedMatch))
pure def lawBlockedActionNeverExecutes(approvedByOwner: bool, allowedMatch: bool): bool =
  not(mayExecuteSafariAction(approvedByOwner, true, allowedMatch))
pure def sometimesSafariActionExecutes(s: SafariActionState): bool =
  s.phase == ActionCompleted and s.executedCount > 0
pure def sometimesSafariActionDismissed(s: SafariActionState): bool =
  s.phase == ActionDismissed
pure val actionIdValues = Set("", "act-1")
pure val targetDomainValues = Set("", "amazon.com", "chase.com")
```

### The Safari actions search, analyze and propose for the owner

`SAFARI_MEMORY_SEARCH` searches the captured pages, and may be told how many
to return. `SAFARI_ANALYZE_ACTIVE_TAB` answers a question about the active
tab, or checks it for hidden fees when no question is asked.
`SAFARI_PROPOSE_ACTION` queues one browser action of a kind on a target domain
with a reason for the owner's review, and may name a selector, a value and an
address. Each is offered to the owner alone, the search in the browser,
general and memory contexts and the others in the browser and general ones,
and none of them files a receipt.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type ProposedKind = Navigate | Click | Type | Submit | Scroll | Extract
type SafariMemorySearchInput = SearchMemory({ query: str, limit: O::MaybeInt })
type SafariAnalyzeTabInput = AnalyzeTab({ question: O::MaybeText })
type SafariProposeInput = Propose({ kind: ProposedKind, targetDomain: str, reason: str, selector: O::MaybeText, value: O::MaybeText, url: O::MaybeText })
pure val safariMemorySearch: Action = { name: "SAFARI_MEMORY_SEARCH", contexts: Set(C::Browser, C::General, C::Memory), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val safariAnalyzeTab: Action = { name: "SAFARI_ANALYZE_ACTIVE_TAB", contexts: Set(C::Browser, C::General), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val safariPropose: Action = { name: "SAFARI_PROPOSE_ACTION", contexts: Set(C::Browser, C::General), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
```

### The active tab and recent Safari memories are offered to the owner alone, and only where the owner alone hears them

The active Safari tab and the most recent captured pages are offered in the
browser, general and memory contexts, to the owner, and reach a turn only
where the owner alone will hear the reply.

```quint
pure val safariMemoryProvider: Provider = { name: "SAFARI_MEMORY_CONTEXT", contexts: Set(C::Browser, C::General, C::Memory), ownContexts: Set(), role: Z::Owner, ownerOnly: true }
```

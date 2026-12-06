# Inbox triage queue and classification

The inbox package triages inbound messages across connected channels,
keeps one entry per source message, claims a reply send at most once so
retries never double-send, and reports degraded platforms honestly.
[Managed inbox read](./managedRead.md) owns single-account Gmail reads;
this model owns the cross-channel triage queue, its idempotent send
claim, and strict parsing of classifier output.

## Story: Triage cross-channel messages once and never double-send a reply

> As the owner, I want each inbound message triaged once across channels,
> snoozed or archived cleanly, and any confirmed reply sent at most once
> even if a retry or double-tap arrives.

### Each source message has at most one triage entry and a reply send claims once

Every triaged source message key maps to exactly one lifecycle state:
absent, open, snoozed, claimed for sending, or resolved. Adding an empty
or already-known source message key is refused so re-running triage
never duplicates rows. A draft reply can be recorded on an open or
snoozed entry. Claiming a reply send moves an open or snoozed entry into
claimed, records its draft, and increments the send attempt counter; a
second claim while claimed or after resolution is refused so retries
cannot double-send. If connector delivery fails, releasing the claim
returns the entry to open so the owner may retry. Confirming delivery or
archiving moves the entry into resolved permanently, blocking further
claims, snoozes, or drafts. Snoozing applies only to an open or snoozed
entry.

```quint
type EntryStatus = AbsentEntry | OpenEntry | SnoozedEntry | ClaimedEntry | ResolvedEntry
type TriageQueue = { entries: str -> EntryStatus, drafted: str -> bool, openCount: int, snoozedCount: int, claimedCount: int, resolvedCount: int, sends: int }
pure val initial: TriageQueue = { entries: Map(), drafted: Map(), openCount: 0, snoozedCount: 0, claimedCount: 0, resolvedCount: 0, sends: 0 }
pure val keyValues = Set("", "gmail:m1", "discord:m2", "slack:m3")
pure def statusOf(s: TriageQueue, key: str): EntryStatus =
  s.entries.getOr(key, AbsentEntry)
pure def statusAllowsAction(status: EntryStatus): bool =
  status == OpenEntry or status == SnoozedEntry
pure def canAddEntry(s: TriageQueue, key: str): bool =
  key != "" and statusOf(s, key) == AbsentEntry
pure def addEntry(s: TriageQueue, key: str): TriageQueue =
  { ...s, entries: s.entries.put(key, OpenEntry), openCount: s.openCount + 1 }
pure def canSaveDraft(s: TriageQueue, key: str): bool =
  statusAllowsAction(statusOf(s, key))
pure def saveDraft(s: TriageQueue, key: str): TriageQueue =
  { ...s, drafted: s.drafted.put(key, true) }
pure def canClaimReply(s: TriageQueue, key: str): bool =
  statusAllowsAction(statusOf(s, key))
pure def claimReply(s: TriageQueue, key: str): TriageQueue =
  val wasOpen = statusOf(s, key) == OpenEntry
  {
    ...s,
    entries: s.entries.put(key, ClaimedEntry),
    drafted: s.drafted.put(key, true),
    openCount: if (wasOpen) s.openCount - 1 else s.openCount,
    snoozedCount: if (wasOpen) s.snoozedCount else s.snoozedCount - 1,
    claimedCount: s.claimedCount + 1,
    sends: s.sends + 1,
  }
pure def canReleaseReply(s: TriageQueue, key: str): bool =
  statusOf(s, key) == ClaimedEntry
pure def releaseReply(s: TriageQueue, key: str): TriageQueue =
  {
    ...s,
    entries: s.entries.put(key, OpenEntry),
    claimedCount: s.claimedCount - 1,
    openCount: s.openCount + 1,
  }
pure def canConfirmReply(s: TriageQueue, key: str): bool =
  statusOf(s, key) == ClaimedEntry
pure def confirmReply(s: TriageQueue, key: str): TriageQueue =
  {
    ...s,
    entries: s.entries.put(key, ResolvedEntry),
    claimedCount: s.claimedCount - 1,
    resolvedCount: s.resolvedCount + 1,
  }
pure def canSnoozeEntry(s: TriageQueue, key: str): bool =
  statusAllowsAction(statusOf(s, key))
pure def snoozeEntry(s: TriageQueue, key: str): TriageQueue =
  val wasOpen = statusOf(s, key) == OpenEntry
  {
    ...s,
    entries: s.entries.put(key, SnoozedEntry),
    openCount: if (wasOpen) s.openCount - 1 else s.openCount,
    snoozedCount: if (wasOpen) s.snoozedCount + 1 else s.snoozedCount,
  }
pure def canArchiveEntry(s: TriageQueue, key: str): bool =
  statusAllowsAction(statusOf(s, key))
pure def archiveEntry(s: TriageQueue, key: str): TriageQueue =
  val wasOpen = statusOf(s, key) == OpenEntry
  {
    ...s,
    entries: s.entries.put(key, ResolvedEntry),
    openCount: if (wasOpen) s.openCount - 1 else s.openCount,
    snoozedCount: if (wasOpen) s.snoozedCount else s.snoozedCount - 1,
    resolvedCount: s.resolvedCount + 1,
  }
pure def alwaysEmptyKeyAbsent(s: TriageQueue): bool =
  not(s.entries.keys().contains(""))
pure def alwaysSendsNonNegative(s: TriageQueue): bool =
  s.sends >= 0 and s.resolvedCount >= 0
pure def stepOnlyClaimIncrementsSends(before: TriageQueue, via: str, after: TriageQueue): bool =
  (via == "claimReply" implies after.sends == before.sends + 1) and
  (via != "claimReply" implies after.sends == before.sends)
pure def stepResolvedNeverDecreases(before: TriageQueue, after: TriageQueue): bool =
  after.resolvedCount >= before.resolvedCount
pure def lawClaimedCannotBeActionedAgain(status: EntryStatus): bool =
  status == ClaimedEntry implies not(statusAllowsAction(status))
pure def lawResolvedCannotBeActionedAgain(status: EntryStatus): bool =
  status == ResolvedEntry implies not(statusAllowsAction(status))
pure def sometimesTriaged(s: TriageQueue): bool = s.openCount > 0
pure def sometimesReplySent(s: TriageQueue): bool = s.resolvedCount > 0 and s.sends > 0
pure def sometimesSnoozed(s: TriageQueue): bool = s.snoozedCount > 0
pure def sometimesArchived(s: TriageQueue): bool = s.resolvedCount > 0 and s.sends == 0
pure def sometimesClaimReleased(s: TriageQueue): bool = s.openCount > 0 and s.sends > 0 and s.claimedCount == 0
pure val weight_addEntry = 6
pure val weight_claimReply = 5
pure val weight_confirmReply = 5
pure val weight_releaseReply = 4
pure val weight_snoozeEntry = 4
pure val weight_archiveEntry = 4
```

### Classifier output is accepted only with closed reasoning and structured JSON, and degraded platforms never claim a clean empty inbox

A classifier response is readable only when any leading reasoning block
is properly closed and the payload is bare JSON or a whole code fence
rather than arbitrary prose; an unreadable or truncated response fails
without fabricating default labels. An inbox fan-out with zero messages
may claim a clean empty inbox only when zero requested platforms
degraded.

```quint
type TriageWrapper = BareJson | WholeCodeFence | ArbitraryProse
type ClassifierAnswer = { hasReasoningTag: bool, reasoningClosed: bool, wrapper: TriageWrapper, itemCount: int, expectedCount: int }
pure val okAnswer: ClassifierAnswer = { hasReasoningTag: true, reasoningClosed: true, wrapper: WholeCodeFence, itemCount: 2, expectedCount: 2 }
pure val answerValues = Set(
  okAnswer,
  { ...okAnswer, hasReasoningTag: false, wrapper: BareJson },
  { ...okAnswer, reasoningClosed: false },
  { ...okAnswer, wrapper: ArbitraryProse },
  { ...okAnswer, itemCount: 1 }
)
pure def readableTriageAnswer(answer: ClassifierAnswer): bool =
  (not(answer.hasReasoningTag) or answer.reasoningClosed) and
  answer.wrapper != ArbitraryProse and
  answer.expectedCount >= 0 and
  answer.itemCount >= answer.expectedCount
pure def cleanEmptyClaimAllowed(messageCount: int, degradedCount: int): bool =
  messageCount == 0 and degradedCount == 0
pure val messageCountValues = Set(0, 1, 5)
pure val degradedCountValues = Set(0, 1, 2)
pure def lawUnclosedReasoningRefused(answer: ClassifierAnswer): bool =
  answer.hasReasoningTag and not(answer.reasoningClosed) implies not(readableTriageAnswer(answer))
pure def lawProseWrapperRefused(answer: ClassifierAnswer): bool =
  answer.wrapper == ArbitraryProse implies not(readableTriageAnswer(answer))
pure def lawShortAnswerRefused(answer: ClassifierAnswer): bool =
  answer.itemCount < answer.expectedCount implies not(readableTriageAnswer(answer))
pure def lawDegradedPlatformNeverClaimsCleanEmpty(messageCount: int, degradedCount: int): bool =
  degradedCount > 0 implies not(cleanEmptyClaimAllowed(messageCount, degradedCount))
```

### INBOX and the triage providers serve only the owner in inbox, email, messaging and task contexts

`INBOX` is offered to the owner alone in the email, messaging, inbox and
cross-channel contexts across its eight queue and fan-out operations
(`approve`, `archive`, `list`, `reply`, `search`, `snooze`, `summarize`,
`triage`). `INBOX_POLICY`, `inboxTriage` and `inboxCrossChannelContext`
are offered to the owner alone and only where the owner alone hears the
reply.

```quint
import agent.* from "../kinds/agent"
import actionInput as AI from "../core/actionInput"
type InboxQueueActionInput =
  | Approve({ entryId: AI::MaybeText, body: AI::MaybeText })
  | Archive({ entryId: AI::MaybeText })
  | ListMessages({ platforms: AI::MaybeTexts, since: AI::MaybeText, limit: AI::MaybeInt })
  | Reply({ entryId: AI::MaybeText, body: AI::MaybeText })
  | Search({ query: AI::MaybeText, platforms: AI::MaybeTexts, since: AI::MaybeText, limit: AI::MaybeInt })
  | Snooze({ entryId: AI::MaybeText, until: AI::MaybeText })
  | Summarize({ platforms: AI::MaybeTexts, since: AI::MaybeText, limit: AI::MaybeInt })
  | Triage({ classification: AI::MaybeText, includeSnoozed: AI::MaybeFlag, limit: AI::MaybeInt, platforms: AI::MaybeTexts, since: AI::MaybeText })
pure val inboxQueueAction: Action = {
  name: "INBOX",
  contexts: Set(C::Email, C::Messaging),
  ownContexts: Set("inbox", "cross-channel"),
  role: Z::Owner,
  via: Map(),
  machine: reflected,
  effects: [],
}
pure val inboxPolicyProviderSpec: Provider = {
  name: "INBOX_POLICY",
  contexts: Set(C::Email, C::Messaging),
  ownContexts: Set("inbox", "cross-channel"),
  role: Z::Owner,
  ownerOnly: true,
}
pure val inboxTriageProviderSpec: Provider = {
  name: "inboxTriage",
  contexts: Set(C::Email, C::Messaging, C::Tasks),
  ownContexts: Set("inbox"),
  role: Z::Owner,
  ownerOnly: true,
}
pure val inboxCrossChannelProviderSpec: Provider = {
  name: "inboxCrossChannelContext",
  contexts: Set(C::Messaging, C::Email),
  ownContexts: Set("inbox"),
  role: Z::Owner,
  ownerOnly: true,
}
```

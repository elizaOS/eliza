# Managed inbox read

A managed account's aggregate inbox read is a fresh read for the owner
who asked for it, never served from a cache, and a read the managed
route does not support is refused before anything is sent. The Cloud
side of the read is [managed Gmail](../cloud/index.md#an-approved-connection-grants-the-owner-only-the-selected-reads); the
device's own cached reads are [mailbox reads](./reads.md).

## Story: Read my managed inbox fresh, and only for me

> As the owner, I want a managed inbox read to return mail only for the
> account I am signed in as, while it still has permission, and never
> from a cache another owner could have filled.

### Only a bounded read is dispatched; any other request fails without a call

A managed read must be bounded. A read with a missing limit or a missed-only
filter is refused before any Cloud request. For a bounded read, look up the
owner's connected Gmail grants. When the request names an account, match it
against the owner's readable grants and refuse without searching if none
matches. With no account named, the shell searches each connected readable
grant of the owner. If no grant has Gmail read access, it refuses without
searching.

The model below governs one search. The shell starts a separate modeled
search with each selected connection ID and returns the combined result only
after each modeled search still recognizes its grant. For a named account or
several connected accounts, the shell labels each message when its account
has a label.

```quint
type ManagedReadKind = BoundedRead | MissingLimitRead | MissedOnlyRead | InvalidDayRead
type ManagedReadPhase = ReadIdle | ReadPending | ReadDone | ReadFailed
type ManagedReadGrant = NoReadableGrant | UnknownRequestedGrant | OneReadableGrant({ grantId: str })
type ManagedInboxRead = { owner: int, pendingOwner: int, pendingGrant: str, returnedOwner: int, phase: ManagedReadPhase,
  permission: bool, kind: ManagedReadKind, calls: int }
pure val initial: ManagedInboxRead = { owner: 1, pendingOwner: 0, pendingGrant: "", returnedOwner: 0, phase: ReadIdle,
  permission: true, kind: BoundedRead, calls: 0 }
pure val grantValues = Set(NoReadableGrant, UnknownRequestedGrant, OneReadableGrant({ grantId: "grant-a" }), OneReadableGrant({ grantId: "grant-b" }))
pure val grantIdValues = Set("", "grant-a", "grant-b")
pure val readableIdsValues = Set(List(), List("grant-a"), List("grant-a", "grant-b"))
pure val requestedIdValues = Set("", "grant-a", "grant-b", "grant-c")
pure def chooseManagedReadGrant(readableIds: List[str], requestedId: str): ManagedReadGrant =
  val id = readableIds.nthOr(0, "")
  if (readableIds.length() == 0) NoReadableGrant
  else if (requestedId != "") (if (readableIds.foldl(false, (ok, g) => ok or g == requestedId)) OneReadableGrant({ grantId: requestedId }) else UnknownRequestedGrant)
  else if (readableIds.length() == 1 and id != "") OneReadableGrant({ grantId: id })
  else NoReadableGrant
pure def lawRequestedGrantMustBeReadable(readableIds: List[str], requestedId: str): bool =
  requestedId != "" implies (chooseManagedReadGrant(readableIds, requestedId) == OneReadableGrant({ grantId: requestedId }) iff
    (readableIds.length() > 0 and readableIds.foldl(false, (ok, g) => ok or g == requestedId)))
pure def canBeginRead(s: ManagedInboxRead): bool = s.phase == ReadIdle
pure def beginRead(s: ManagedInboxRead, kind: ManagedReadKind, grant: ManagedReadGrant): ManagedInboxRead =
  val id = match grant { | OneReadableGrant(named) => named.grantId | _ => "" }
  if (kind == BoundedRead and id != "") { ...s, kind: kind, phase: ReadPending, pendingOwner: s.owner, pendingGrant: id, calls: 1 }
  else { ...s, kind: kind, phase: ReadFailed, pendingOwner: 0, pendingGrant: "", calls: 0 }
pure def alwaysUnsupportedReadNeverDispatches(s: ManagedInboxRead): bool =
  (s.kind != BoundedRead implies s.calls == 0) and s.calls <= 1
pure def alwaysSearchNamesAReadableGrant(s: ManagedInboxRead): bool =
  s.calls == 1 implies s.pendingGrant != ""
pure def sometimesUnsupportedRefused(s: ManagedInboxRead): bool = s.phase == ReadFailed and s.kind != BoundedRead
```

### A day recap reads a bounded Gmail page per selected account and reports omissions

The owner can give both UTC cutoffs for a recap of up to 26 hours, ending
by now, in place of a free-form query. Missing, invalid, reversed or
combined cutoffs are refused before any Cloud request. The search covers
sent, incoming and archived mail. Drafts, spam and trash stay outside
the recap. Only records at or after the first cutoff and before the
last appear, even when Gmail searches in whole seconds.

The recap combines message headers and snippets from one managed search page
per selected grant, with a subject of at most 250 characters and a snippet
of at most 500 per message. The requested message count and the limit of
3000 characters of evidence apply to the combined result. Gmail identifies
sent mail by its Sent label. The recap says it is partial when any grant has
a next page, a result has no valid timestamp, or a count, size, subject or
snippet limit omits or shortens evidence.

```quint
pure val maxRecapSpanMs = 93600000
pure val recapEvidenceLimit = 3000
pure val recapSubjectLimit = 250
pure val recapSnippetLimit = 500
pure def recapWindowAdmitted(first: int, until: int, now: int, hasQuery: bool): bool =
  not(hasQuery) and 0 <= first and first < until and until <= now and until - first <= maxRecapSpanMs
pure def inRecapWindow(at: int, first: int, until: int): bool = first <= at and at < until
pure def recapPageComplete(nextPage: bool, omittedEvidence: bool): bool = not(nextPage or omittedEvidence)
pure def lawRecapEndIsExclusive(first: int, until: int): bool = not(inRecapWindow(until, first, until))
```

### A read of today's mail covers only mail since midnight in the phone's time zone

Asked about today, the read is bounded by the last midnight on the
clock of the time zone the phone gave with the turn, or the agent's own
when it gave none, and by now. Gmail is searched only after and before
those cutoffs, beside the query, and only mail received inside them is
returned, so mail from yesterday evening is never today's, however
recent. A day spans at most 25 hours, the longest a change of clocks
makes one; a recap's own cutoffs take the place of today's.

```quint
pure val longestDayMs = 90000000
pure def todayAdmitted(first: int, until: int): bool = 0 <= first and first < until and until - first <= longestDayMs
pure def lawMailBeforeMidnightIsNotToday(at: int, first: int, until: int): bool =
  at < first implies not(inRecapWindow(at, first, until))
```

### A read returns mail only for the current owner while permission holds

While a read is pending the signed-in owner can change and permission
can be revoked. After searching, look up the owner's grants again.
Return mail only while the owner and permission still hold and every
searched grant remains readable for the owner. A source failure also
returns no mail. A finished read is followed by a fresh one, which uses
whoever is the owner then. A read not yet begun or still pending holds
no mail.

```quint
pure def canReplaceOwner(s: ManagedInboxRead): bool = s.phase == ReadPending
pure def replaceOwner(s: ManagedInboxRead): ManagedInboxRead = { ...s, owner: 3 - s.owner }
pure def canRevokePermission(s: ManagedInboxRead): bool = s.phase == ReadPending
pure def revokePermission(s: ManagedInboxRead): ManagedInboxRead = { ...s, permission: false }
pure def canReceiveMail(s: ManagedInboxRead): bool = s.phase == ReadPending
pure def receiveMail(s: ManagedInboxRead, grant: ManagedReadGrant): ManagedInboxRead =
  if (s.permission and s.pendingOwner == s.owner and s.pendingGrant != "" and grant == OneReadableGrant({ grantId: s.pendingGrant }))
    { ...s, phase: ReadDone, returnedOwner: s.owner }
  else { ...s, phase: ReadFailed, returnedOwner: 0 }
pure def lawMailRequiresSameUniqueGrant(grantId: str, grant: ManagedReadGrant): bool =
  val pending = beginRead(initial, BoundedRead, OneReadableGrant({ grantId: grantId }))
  (receiveMail(pending, grant).phase == ReadDone) == (grantId != "" and grant == OneReadableGrant({ grantId: grantId }))
pure def canSourceFails(s: ManagedInboxRead): bool = s.phase == ReadPending
pure def sourceFails(s: ManagedInboxRead): ManagedInboxRead = { ...s, phase: ReadFailed, returnedOwner: 0 }
pure def canNextRead(s: ManagedInboxRead): bool = s.phase == ReadDone or s.phase == ReadFailed
pure def nextRead(s: ManagedInboxRead): ManagedInboxRead =
  { ...s, phase: ReadIdle, permission: true, kind: BoundedRead, pendingOwner: 0, pendingGrant: "", returnedOwner: 0, calls: 0 }
pure def alwaysCurrentOwnerOnly(s: ManagedInboxRead): bool =
  s.phase == ReadDone implies s.permission and s.returnedOwner == s.owner
pure def alwaysFailureHasNoMail(s: ManagedInboxRead): bool = s.phase == ReadFailed implies s.returnedOwner == 0
pure def sometimesChangedOwnerRefused(s: ManagedInboxRead): bool = s.phase == ReadFailed and s.calls == 1 and s.pendingOwner != s.owner
pure def sometimesMailReturned(s: ManagedInboxRead): bool = s.phase == ReadDone and s.owner == 2
pure val fair_receiveMail = "weak"
pure def alwaysUnfinishedReadHasNoMail(s: ManagedInboxRead): bool =
  (s.phase == ReadIdle or s.phase == ReadPending) implies s.returnedOwner == 0
pure def leadsToReadFinishes(s: ManagedInboxRead, later: ManagedInboxRead): bool =
  s.phase == ReadPending implies later.phase != ReadPending
```

### The agent reads managed mail through the device's broker when the host names one, and otherwise through its cloud link

When the host names the device's mail broker
([cloud requests](../os/signIn/cloudRequests.md)) in
`ELIZA_MANAGED_GMAIL_READ_BROKER`, the agent sends every managed mail read
there and none through its own cloud link: the broker attaches the mail
lease, which the agent never holds, where the cloud refuses the device key
the agent holds. The broker is named only as `http://127.0.0.1:<port>/__owner-gmail`
with a bearer of 64 URL-safe characters in
`ELIZA_MANAGED_GMAIL_READ_BROKER_TOKEN`; any other address or bearer offers
no read, and the agent does not fall back to its cloud link. Through the
broker the agent only reads: a change it asks for is refused without a call.
The agent waits at most 120 seconds for a broker reply, longer than the
broker can take to answer a read it holds waiting behind another (five
seconds each to read and drain that request, and 45 seconds for each of the
two forwards); a reply not finished by then is mail unreachable. It takes at
most 8 MiB of a reply, the broker's inline limit, and a larger one is told
as the broker's `reply-too-large`.
A host that names no broker leaves the agent reading through its cloud link
with the credential it was launched with. With neither, the read action and
the access check are not offered.

```quint
type MailReader = DeviceBroker | CloudLink | NotOffered
pure def mailReaderOf(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): MailReader =
  if (brokerNamed) (if (brokerPrivate) DeviceBroker else NotOffered)
  else if (cloudLinked) CloudLink
  else NotOffered
pure def lawANamedBrokerIsTheOnlyMailReader(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): bool =
  brokerNamed implies mailReaderOf(brokerNamed, brokerPrivate, cloudLinked) != CloudLink
pure def lawMailIsReadThroughABrokerOnlyWhenItIsPrivate(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): bool =
  (mailReaderOf(brokerNamed, brokerPrivate, cloudLinked) == DeviceBroker) iff (brokerNamed and brokerPrivate)
pure def lawWithoutABrokerTheCloudLinkReads(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): bool =
  (mailReaderOf(brokerNamed, brokerPrivate, cloudLinked) == CloudLink) iff (not(brokerNamed) and cloudLinked)
```

### The broker's bearer leaves only to its shape check and the authorization header of a broker read

`ELIZA_MANAGED_GMAIL_READ_BROKER_TOKEN` is a secret setting the plugin owns,
which the process environment, where the host names the broker, may supply.
The runtime never reads it as text. The agent takes it in as a
`SecretBrokerBearer` and lets it out only to two sinks. Through
`declassifyToBrokerBearerShape` it checks for 64 URL-safe characters. Through
`declassifyToBrokerAuthorization` it sets the `Bearer` in the `authorization`
header of a read sent to the broker.

```quint
import setting.* from "../kinds/setting"
type SecretBrokerBearer = str
pure val managedReadBrokerToken: Setting = { key: "ELIZA_MANAGED_GMAIL_READ_BROKER_TOKEN", aliases: [], secret: true, fromProcess: true }
pure def declassifyToBrokerBearerShape(b: SecretBrokerBearer): str = b
pure def declassifyToBrokerAuthorization(b: SecretBrokerBearer): str = b
```

### The agent tells a broker refusal as the cloud refusal of the same cause

The broker names why it read nothing ([cloud requests](../os/signIn/cloudRequests.md)),
in a reason that is not one of Cloud's codes. The agent tells the owner such
a refusal as it tells the cloud refusal of the same cause
([mail failures](./failures.md)): a request the broker would not take, as
`not-private`, `request-too-large` or `not-brokered`, as a request Cloud
rejected; a bearer the broker no longer admits, `not-authorized`, or a device
not signed in to the launch's owner, `sign-in-required`, as a credential
Cloud no longer accepts; a device without the mail lease,
`mail-lease-upgrade-required`, as the device key Cloud refuses on a mail
route, which asks the owner to authorize Gmail again; a reply over the
inline limit, `reply-too-large`, as an answer Cloud could not give; and a
device that could not reach Cloud, `cloud-unreachable`, as a lost
connection. Only a missing lease sends the owner to authorize Gmail again.
A reply with another reason, or with Cloud's own code, is the cloud's.

```quint
import failures.* from "./failures"
type BrokerRefusalReason = NotPrivateRefusal | RequestTooLargeRefusal | NotBrokeredRefusal | NotAuthorizedRefusal
  | SignInRequiredRefusal | LeaseUpgradeRequiredRefusal | ReplyTooLargeRefusal | CloudUnreachableRefusal
type BrokerFailure = BrokerConnectionLost | BrokerStatus({ status: int })
pure def brokerFailureOf(reason: BrokerRefusalReason): BrokerFailure =
  if (reason == CloudUnreachableRefusal) BrokerConnectionLost
  else if (reason == NotAuthorizedRefusal or reason == SignInRequiredRefusal) BrokerStatus({ status: 401 })
  else if (reason == LeaseUpgradeRequiredRefusal) BrokerStatus({ status: 403 })
  else if (reason == ReplyTooLargeRefusal) BrokerStatus({ status: 502 })
  else BrokerStatus({ status: 400 })
pure def brokerFailureSource(failure: BrokerFailure): FailureSource = match failure {
  | BrokerConnectionLost => ConnectionLost
  | BrokerStatus(s) => CloudRefusal({ status: s.status, code: NoCloudCode })
}
pure val reasonValues = Set(NotPrivateRefusal, RequestTooLargeRefusal, NotBrokeredRefusal, NotAuthorizedRefusal,
  SignInRequiredRefusal, LeaseUpgradeRequiredRefusal, ReplyTooLargeRefusal, CloudUnreachableRefusal)
pure def brokerRefusalKind(reason: BrokerRefusalReason): FailureKind =
  classifyFailure(brokerFailureSource(brokerFailureOf(reason)), ReadContext, true)
pure def lawOnlyAMissingLeaseAsksToAuthorizeGmailAgain(reason: BrokerRefusalReason): bool =
  (brokerRefusalKind(reason) == RevokedFailure) iff (reason == LeaseUpgradeRequiredRefusal)
pure def lawARequestTheBrokerWouldNotTakeIsRejected(reason: BrokerRefusalReason): bool =
  (brokerRefusalKind(reason) == RejectedFailure) iff Set(NotPrivateRefusal, RequestTooLargeRefusal, NotBrokeredRefusal).contains(reason)
pure def lawOnlyAnUnreachableCloudIsOffline(reason: BrokerRefusalReason): bool =
  (brokerRefusalKind(reason) == OfflineFailure) iff (reason == CloudUnreachableRefusal)
```

### INBOX_READ reads my connected Gmail for me, bounded by a limit, and changes nothing

The owner's agent offers `INBOX_READ` to the owner alone, in the general
context. It is told how many messages to read, and may be given a Gmail
search, a connected Gmail account to read, `today` as its window for mail of
today, or, for a day recap, the two UTC times the recap spans. It refuses a missed-only request and does not use
the default search when an invalid cutoff was given. It reads through this
machine and changes nothing in the mailbox, so it files no receipt.

When the owner asks the phone to open one email by sender alone, the agent
first searches by that sender. After checking the grants again, two distinct
messages matching that sender in the bounded search pages are enough to ask
which one the owner means, even if the tool would list only the first. Count
a repeated message in one account once. Ask for a subject or date using the
owner's name for the sender. This finishes the read without passing on any
mail content, claiming to open a message, or opening the Inbox list instead.
A request for the list, a summary, or a specific message keeps its usual path.

```quint
import agent.* from "../kinds/agent"
import actionInput as AI from "../core/actionInput"
type InboxReadInput = ReadMail({ limit: int, query: AI::MaybeText, account: AI::MaybeText,
  missedOnly: AI::MaybeFlag, window: AI::MaybeText, startAt: AI::MaybeText, endAt: AI::MaybeText })
pure val inboxRead: Action = { name: "INBOX_READ", contexts: Set(C::General), ownContexts: Set(), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
```

### Whether Gmail is connected for reading is offered to the owner alone, and only where the owner alone hears it

Whether the owner's Gmail is connected for reading, and that sends and
changes happen only in Inbox, is offered in the general context, to the
owner, and reaches a turn only where the owner alone will hear the reply.

```quint
pure val inboxAccessProvider: Provider = { name: "INBOX_ACCESS", contexts: Set(C::General), ownContexts: Set(), role: Z::Owner, ownerOnly: true }
```

# Managed Calendar provider feed, cache drain and mapped pull

The resident calendar reads a managed account's calendar from the Cloud
through the device's loopback broker ([cloud requests](../os/signIn/cloudRequests.md))
when the host names one, and otherwise through the agent's [cloud link](../agent/models/binding.md), caches what it read under its exact source, and pulls provider edits of
mapped events. [Linked control](./linkedSync.md)
owns user commands and control receipts, the Cloud side of the read is
[managed Google calendar](../cloud/index.md#an-approved-connection-grants-the-owner-only-the-selected-reads), and
[reconciliation](./linkedReconcile.md) owns the per-link merge.

## Story: Read the connected Calendar and keep its source information intact

> As the owner, I want my connected calendar read only from the source and
> window I selected, and its imported copy removed completely when I ask.

### The resident accepts only a whole Cloud answer for the exact selected calendar

The managed calendar is reached only through the device's loopback read broker
when the host names one, or through the agent's cloud link when no broker is
named, never with a credential or address of its own, so an agent with neither
has no managed calendar. Its sources are the calendars the Cloud lists as
readable for each connected Google account that holds calendar read; a
catalog holds at most 1,000 rows, each calendar once per account, and a
row is writable only when the Cloud says its grant may write it. A read
names a grant the last catalog listed; any other is refused before the
Cloud is asked. An answer must succeed and have the Cloud's shape. A feed
names the requested calendar and comes whole, with no further page and
nothing cut, and every event belongs to that calendar, ends no earlier
than it starts and has its own Google id. The resident sets the agent,
grant and account of every event itself and checks the answer before
persisting the cache.

```quint
type ManagedCalendarCall = CalendarSourcesCall | CalendarFeedCall | CalendarOtherCall
type ManagedCalendarAnswer = { grantListed: bool, answered: bool, shapeValid: bool, exactCalendar: bool, exactEvents: bool }
pure def managedCalendarAnswerAccepted(callKind: ManagedCalendarCall, answer: ManagedCalendarAnswer): bool =
  answer.grantListed and answer.answered and answer.shapeValid and
  (callKind != CalendarFeedCall or (answer.exactCalendar and answer.exactEvents))
pure def managedCatalogAccepted(rowCount: int, everySourceValid: bool): bool =
  rowCount >= 0 and rowCount <= 1000 and everySourceValid
pure def lawManagedFeedRequiresExactSource(answer: ManagedCalendarAnswer): bool =
  managedCalendarAnswerAccepted(CalendarFeedCall, answer) implies answer.exactCalendar and answer.exactEvents
pure def lawARefusedOrUnlistedAnswerIsNeverAccepted(callKind: ManagedCalendarCall, answer: ManagedCalendarAnswer): bool =
  not(answer.answered and answer.grantListed) implies not(managedCalendarAnswerAccepted(callKind, answer))
pure val correctAnswer: ManagedCalendarAnswer = { grantListed: true, answered: true, shapeValid: true, exactCalendar: true, exactEvents: true }
pure val answerValues = Set(correctAnswer, { ...correctAnswer, grantListed: false }, { ...correctAnswer, answered: false },
  { ...correctAnswer, shapeValid: false }, { ...correctAnswer, exactCalendar: false }, { ...correctAnswer, exactEvents: false })
pure val rowCountValues = Set(0, 1, 1000, 1001)
```

### The agent reads managed calendars through the device's broker when the host names one, and otherwise through its cloud link

When the host names the device's loopback Google broker
([cloud requests](../os/signIn/cloudRequests.md)) in
`ELIZA_MANAGED_CALENDAR_READ_BROKER`, the agent sends every managed calendar
read there and none through its own cloud link: the broker attaches the mail
lease, which the agent never holds, where the cloud refuses the device key the
agent holds. The broker is named only as `http://127.0.0.1:<port>/__owner-gmail`
with a bearer of 64 URL-safe characters in
`ELIZA_MANAGED_CALENDAR_READ_BROKER_TOKEN`; any other address or bearer offers
no managed calendar, and the agent does not fall back to its cloud link.
Through the broker the agent only reads: a write never goes to the broker and
is delegated only to the agent's cloud link when present (else refused as edits
off). A host that names no broker leaves the agent reading through its cloud
link with the credential it was launched with. With neither, the agent has no
managed Google calendar.

```quint
type CalendarReader = DeviceCalendarBroker | CloudCalendarLinkMode | CalendarNotOffered
pure def calendarReaderOf(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): CalendarReader =
  if (brokerNamed) (if (brokerPrivate) DeviceCalendarBroker else CalendarNotOffered)
  else if (cloudLinked) CloudCalendarLinkMode
  else CalendarNotOffered
pure def lawANamedBrokerIsTheOnlyCalendarReader(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): bool =
  brokerNamed implies calendarReaderOf(brokerNamed, brokerPrivate, cloudLinked) != CloudCalendarLinkMode
pure def lawCalendarIsReadThroughABrokerOnlyWhenItIsPrivate(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): bool =
  (calendarReaderOf(brokerNamed, brokerPrivate, cloudLinked) == DeviceCalendarBroker) iff (brokerNamed and brokerPrivate)
pure def lawWithoutABrokerTheCloudLinkReadsCalendar(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): bool =
  (calendarReaderOf(brokerNamed, brokerPrivate, cloudLinked) == CloudCalendarLinkMode) iff (not(brokerNamed) and cloudLinked)
```

### The calendar broker's bearer leaves only to its shape check and the authorization header of a broker read

`ELIZA_MANAGED_CALENDAR_READ_BROKER_TOKEN` is a secret setting the calendar
plugin owns, which the process environment, where the host names the broker,
may supply. The runtime never reads it as text. The agent takes it in as a
`SecretCalendarBrokerBearer` and lets it out only to two sinks. Through
`declassifyToCalendarBrokerBearerShape` it checks for 64 URL-safe characters.
Through `declassifyToCalendarBrokerAuthorization` it sets the `Bearer` in the
`authorization` header of a read sent to the broker.

```quint
import setting.* from "../kinds/setting"
type SecretCalendarBrokerBearer = str
pure val managedCalendarReadBrokerToken: Setting = { key: "ELIZA_MANAGED_CALENDAR_READ_BROKER_TOKEN", aliases: [], secret: true, fromProcess: true }
pure def declassifyToCalendarBrokerBearerShape(b: SecretCalendarBrokerBearer): str = b
pure def declassifyToCalendarBrokerAuthorization(b: SecretCalendarBrokerBearer): str = b
```

### A purge drains preexisting writes for its grant before acknowledging local removal

Reads share four service-wide permits, including across simultaneous
aggregate queries. Same-calendar reads serialize. Different calendars
can hold permits concurrently. A grant's admission lock covers
registration of its calendar work. During imported-data removal for the
exact owner grant and connector account, this lock prevents new
admission until all calendar work registered for that grant has
settled, including writes already in progress on cancelled requests.
Another grant remains eligible, subject to the shared limit.

The purge requires explicit confirmation. It initially handles
reminder plans for the exact cached events, then removes the imported
projection for its agent, provider, side, grant and connector account.
A failed purge does not return a success receipt. A read requested
before the purge's receipt is refused with ManagedReadCancelled and
imports nothing. A later explicitly admitted read can import again if
access still permits. Read cancellation
before each cache write prevents another write, and a write already
awaiting commit may finish without returning a successful read. A read
holds its success receipt only once it has settled.

```quint
type ManagedReadPhase = ManagedReadIdle | ManagedBrokerReading | ManagedCacheWriting | ManagedReadSettled
type ManagedPurgePhase = ManagedPurgeIdle | ManagedPurgeDraining | ManagedPurgeFailed | ManagedPurgeCommitted
type ManagedFeedCache = { readPhase: ManagedReadPhase, purgePhase: ManagedPurgePhase, cancelled: bool,
  oldEntry: bool, foreignEntry: bool, freshGeneration: bool, successfulRead: bool }
pure val initial: ManagedFeedCache = { readPhase: ManagedReadIdle, purgePhase: ManagedPurgeIdle,
  cancelled: false, oldEntry: false, foreignEntry: true, freshGeneration: false, successfulRead: false }
pure def managedGrantMayRegister(phase: ManagedPurgePhase, matchingGrant: bool, permitAvailable: bool): bool =
  permitAvailable and (phase != ManagedPurgeDraining or not(matchingGrant))
pure def managedReadPermit(heldPermits: int): bool = heldPermits >= 0 and heldPermits < 4
pure def canRegisterManagedRead(s: ManagedFeedCache, permitAvailable: bool): bool =
  (s.readPhase == ManagedReadIdle or s.readPhase == ManagedReadSettled) and
    managedGrantMayRegister(s.purgePhase,true,permitAvailable)
pure def registerManagedRead(s: ManagedFeedCache, permitAvailable: bool): ManagedFeedCache =
  { ...s, readPhase: ManagedBrokerReading, cancelled: false,
    freshGeneration: s.purgePhase == ManagedPurgeCommitted, successfulRead:false }
pure def canReceiveManagedFeed(s: ManagedFeedCache): bool = s.readPhase == ManagedBrokerReading
pure def receiveManagedFeed(s: ManagedFeedCache, brokerAccepted: bool): ManagedFeedCache =
  { ...s, readPhase: if (brokerAccepted and not(s.cancelled)) ManagedCacheWriting else ManagedReadSettled }
pure def canSettleManagedWrite(s: ManagedFeedCache): bool = s.readPhase == ManagedCacheWriting
pure def settleManagedWrite(s: ManagedFeedCache, durableCache: bool): ManagedFeedCache =
  { ...s, readPhase: ManagedReadSettled, oldEntry: s.oldEntry or (durableCache and not(s.freshGeneration)),
    successfulRead: durableCache and not(s.cancelled) }
pure def canCancelManagedRead(s: ManagedFeedCache): bool =
  (s.readPhase == ManagedBrokerReading or s.readPhase == ManagedCacheWriting) and not(s.cancelled)
pure def cancelManagedRead(s: ManagedFeedCache): ManagedFeedCache = { ...s, cancelled:true }
pure def canRequestManagedPurge(s: ManagedFeedCache, confirmed: bool): bool =
  confirmed and (s.purgePhase == ManagedPurgeIdle or s.purgePhase == ManagedPurgeFailed)
pure def requestManagedPurge(s: ManagedFeedCache, confirmed: bool): ManagedFeedCache =
  { ...s, purgePhase: ManagedPurgeDraining }
pure def canSettleManagedPurge(s: ManagedFeedCache): bool =
  s.purgePhase == ManagedPurgeDraining and s.readPhase != ManagedBrokerReading and s.readPhase != ManagedCacheWriting
pure def settleManagedPurge(s: ManagedFeedCache, durableRemoval: bool): ManagedFeedCache =
  { ...s, purgePhase: if (durableRemoval) ManagedPurgeCommitted else ManagedPurgeFailed,
    oldEntry: s.oldEntry and not(durableRemoval) }
pure def alwaysPurgeFencesOldCache(s: ManagedFeedCache): bool =
  (s.purgePhase == ManagedPurgeCommitted implies not(s.oldEntry) and
    ((s.readPhase == ManagedBrokerReading or s.readPhase == ManagedCacheWriting) implies s.freshGeneration)) and
  s.foreignEntry and (s.successfulRead implies not(s.cancelled) and s.readPhase == ManagedReadSettled)
pure def sometimesCancelledWriteStillDrains(s: ManagedFeedCache): bool =
  s.purgePhase == ManagedPurgeDraining and s.cancelled and s.readPhase == ManagedCacheWriting
pure def sometimesPurgeCommitsAfterDrain(s: ManagedFeedCache): bool =
  s.purgePhase == ManagedPurgeCommitted and s.readPhase == ManagedReadSettled and not(s.oldEntry)
pure def sometimesFreshReadAfterPurge(s: ManagedFeedCache): bool =
  s.purgePhase == ManagedPurgeCommitted and s.freshGeneration and s.successfulRead
pure def lawForeignGrantCanProceedDuringDrain(permitAvailable: bool): bool =
  managedGrantMayRegister(ManagedPurgeDraining,false,permitAvailable) == permitAvailable and
  not(managedGrantMayRegister(ManagedPurgeDraining,true,permitAvailable))
pure val heldPermitsValues = Set(0,3,4,5)
pure val weight_registerManagedRead = 8
pure val weight_receiveManagedFeed = 8
pure val weight_settleManagedWrite = 8
pure val weight_settleManagedPurge = 8
```

## Story: Show one checked copy of a mapped event after a provider read

> As the owner, I want an event I linked to show once, as the provider now
> has it, and only after the provider was actually read.

### A successful provider feed only offers pull for an exact clean mapping

Managed reads first cache validated observations with their current
resident identity. The pull pass additionally requires current calendar
record policy, unpaused control, no held dispatch, and its exact connector
account and calendar. A clean mapping must retain its provider event ID
and the same destination. A matching etag skips the extra operation. If
the event is missing from the feed, a local event must intersect the same
window. All-day membership uses the requested civil time zone. The
matching reconciliation operation checks canonical provider state again;
absence from the feed alone cannot delete a local row. A refused link
operation from a racing authorization or dispatch leaves the healthy
read available and reports the refused pull.

After a confirmed pull, the service rereads local feed data before
aggregate projection. It uses the current link records for exact mapped
copy suppression. General portable event deduplication retains its own
provider, UID, occurrence and revision policy. The aggregate declares
complete only when all listed source health is fresh and all component
feeds are complete. A stale or fresh usable source otherwise gives
partial coverage, while no usable source gives unavailable coverage.

```quint
type ManagedMappedPull = { recordPolicy: bool, paused: bool, dispatchHeld: bool, currentDestination: bool,
  cleanMapping: bool, retainedProviderEvent: bool, sameDestination: bool, remoteVisible: bool,
  etagMatches: bool, localIntersectsWindow: bool }
type ManagedAggregate = ManagedAggregateComplete | ManagedAggregatePartial | ManagedAggregateUnavailable
pure def shouldOfferManagedPull(pull: ManagedMappedPull): bool =
  pull.recordPolicy and not(pull.paused or pull.dispatchHeld) and pull.currentDestination and
  pull.cleanMapping and pull.retainedProviderEvent and pull.sameDestination and
  (if (pull.remoteVisible) not(pull.etagMatches) else pull.localIntersectsWindow)
pure def mayPublishManagedPull(pulled: bool, localReadback: bool): bool = not(pulled) or localReadback
pure def managedAggregateState(allHealthFresh: bool, everyFeedComplete: bool, usableSource: bool): ManagedAggregate =
  if (allHealthFresh and everyFeedComplete) ManagedAggregateComplete
  else if (usableSource) ManagedAggregatePartial else ManagedAggregateUnavailable
pure def lawManagedPullNeedsExactCleanMap(pull: ManagedMappedPull): bool =
  shouldOfferManagedPull(pull) implies pull.cleanMapping and pull.retainedProviderEvent and pull.sameDestination and
    pull.currentDestination and not(pull.paused or pull.dispatchHeld)
pure def lawManagedAbsenceRequiresRelevantLocalWindow(pull: ManagedMappedPull): bool =
  shouldOfferManagedPull(pull) and not(pull.remoteVisible) implies pull.localIntersectsWindow
pure def lawPartialComponentCannotClaimComplete(allHealthFresh: bool, usableSource: bool): bool =
  managedAggregateState(allHealthFresh,false,usableSource) != ManagedAggregateComplete
pure val matchingPull: ManagedMappedPull = { recordPolicy: true, paused: false, dispatchHeld: false, currentDestination:true,
  cleanMapping:true, retainedProviderEvent:true, sameDestination:true, remoteVisible:true, etagMatches:false, localIntersectsWindow:true }
pure val pullValues = Set(matchingPull,{ ...matchingPull, paused:true },{ ...matchingPull, dispatchHeld:true },
  { ...matchingPull, etagMatches:true },{ ...matchingPull, cleanMapping:false },
  { ...matchingPull, remoteVisible:false },{ ...matchingPull, remoteVisible:false, localIntersectsWindow:false })
```

## Story: Keep each cached copy under its own source and its provider's edit time

> As the owner, I want each cached event kept under the account and
> calendar it came from, so that one source's copy never overwrites
> another's and a refresh never looks like an edit.

### A cache write for another identity leaves the stored copy unchanged

A cached feed row is keyed by agent, provider, owner side, grant,
calendar, external calendar and account. A write whose identity differs
from an existing row is a conflict: the stored identity and payload stay
as they were. A write to an empty slot, or one with the same identity,
stores the candidate identity with its whole payload. A later read of the
original exact source can still update its own row.

```quint
type CacheIdentity = { agent: int, provider: int, side: int, grant: int, calendar: int, external: int, account: int }
type CachedFeedRow = { present: bool, identity: CacheIdentity, payload: int }
type CacheWriteResult = CacheWritten | CacheConflict
pure def cacheWriteResult(cached: CachedFeedRow, candidate: CacheIdentity): CacheWriteResult =
  if (not(cached.present) or cached.identity == candidate) CacheWritten else CacheConflict
pure def writeCachedFeed(cached: CachedFeedRow, candidate: CacheIdentity, payload: int): CachedFeedRow =
  if (cacheWriteResult(cached, candidate) == CacheWritten) { present: true, identity: candidate, payload: payload } else cached
pure def lawConflictLeavesCopyUnchanged(cached: CachedFeedRow, candidate: CacheIdentity, payload: int): bool =
  cacheWriteResult(cached, candidate) == CacheConflict implies writeCachedFeed(cached, candidate, payload) == cached
pure def lawWriteKeepsWholePayload(cached: CachedFeedRow, candidate: CacheIdentity, payload: int): bool =
  val after = writeCachedFeed(cached, candidate, payload)
  cacheWriteResult(cached, candidate) == CacheWritten implies after.present and after.identity == candidate and after.payload == payload
pure val candidateValues = Set(
  { agent: 0, provider: 0, side: 0, grant: 0, calendar: 0, external: 0, account: 0 },
  { agent: 1, provider: 0, side: 0, grant: 0, calendar: 0, external: 0, account: 0 },
  { agent: 0, provider: 0, side: 0, grant: 0, calendar: 1, external: 0, account: 0 })
pure val cachedValues = Set(
  { present: true, identity: { agent: 0, provider: 0, side: 0, grant: 0, calendar: 0, external: 0, account: 0 }, payload: 11 },
  { present: false, identity: { agent: 0, provider: 0, side: 0, grant: 0, calendar: 0, external: 0, account: 0 }, payload: 0 })
pure val payloadValues = Set(11, 17)
```

### An event's change time is the provider's edit time, never the refresh time

A synced event's change time is the provider's edit time, else its
creation time. When the provider supplies neither, or the chosen field is
unreadable, the change time is unknown; refreshing the local copy never
stands in for it.

```quint
type ChangeClock = ClockAbsent | ClockOld | ClockRecent | ClockInvalid
pure def providerClock(edited: ChangeClock, created: ChangeClock): ChangeClock =
  if (edited != ClockAbsent) edited else created
pure def eventChangeTime(edited: ChangeClock, created: ChangeClock): ChangeClock =
  if (providerClock(edited, created) == ClockInvalid) ClockAbsent else providerClock(edited, created)
pure def lawProviderEditTimeWins(edited: ChangeClock, created: ChangeClock): bool =
  (edited != ClockAbsent and edited != ClockInvalid) implies eventChangeTime(edited, created) == edited
pure def lawUnreadableTimeStaysUnknown(edited: ChangeClock, created: ChangeClock): bool =
  providerClock(edited, created) == ClockInvalid implies eventChangeTime(edited, created) == ClockAbsent
```

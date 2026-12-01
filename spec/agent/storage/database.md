# Device database

The agent's one store on the device and the agent's own identity: open,
identity, lock, migrate, query, close and log retention. The store is PGlite,
in memory unless the launch sets `persistMemory`, then over a data directory
inside the `--state` directory. Every failure here fails boot as
`Storage` (exit 74, `host/launch.md`). SQL, file I/O and the adapter
methods stay in `storage/*.vibe`; this spec holds the decisions. Sources:
`plugins/plugin-sql/src/pglite/manager.ts` (lock, corruption, close),
`pglite/migrated-snapshot.ts` (snapshot), `packages/agent/src/runtime/logs-retention-service.ts`
and `memory-retention.ts` (retention). A store of an older Eliza is never
opened or migrated in place: the v4 store uses a new directory name, and an
older store is only read, once and only for its owner, into a new empty
store when the launch names it (below). There is no export.

## Story: Keep one agent identity for my data across restarts

> As the owner, I want my agent to keep one identity for its data across
> restarts, so that my conversations are never served under another
> identity or to another account.

### An existing identity is reused, and a missing one is created once by atomic publication

On every open, memory store included, the store reads the identity file of
the `--state` directory. A file with a UUID gives the `agentId` unchanged; a
missing file is created with a fresh UUID through core
[atomic publication](../../core/atomicPublication.md), and only a published
identity is used. The launch never carries an `agentId`. A crash during
publication ends the process; the next start reads what the rename left.

```quint
import atomicPublication as AT from "../../core/atomicPublication"
type StorePhase = Unopened | ReadingIdentity | PublishingIdentity | Locking | ReadingDirectory | Migrating | Open | Closing | Closed | Failed
type StoreFault = NoFault | IdentityUnusable | IdentityNotPublished | DirectoryInUse | OtherOwner | Corrupt | NewerSchema | DestructiveMigration | MigrationFailed
type MigrationKind = Additive | Destructive
type Bundle = { migrations: List[MigrationKind], snapshotVersion: int }
type StoreAccount = OwnerAccount({ userId: str, organizationId: str }) | NoAccount
type LogRetention = Prune({ ageMs: int, maxRowsPerRoom: int }) | KeepAll
type StoreLaunch = { persist: bool, account: StoreAccount, embeddingDimensions: int, retention: LogRetention }
type DataOwner = { agentId: str, account: StoreAccount, embeddingDimensions: int }
type IdentityEntry = EntryMissing | EntryUuid({ agentId: str }) | EntryUnusable
type LogRow = { id: int, room: str, at: int }
type Sweep = SweepIdle | SweepRunning({ targets: List[LogRow], now: int })
type Store = { phase: StorePhase, fault: StoreFault, launch: StoreLaunch, bundle: Bundle, agentId: str, candidate: str, publication: AT::Publication, locked: bool, recorded: DataOwner, version: int, seeded: bool, queries: Set[int], logs: List[LogRow], nextLogId: int, sweep: Sweep, swept: int }
pure val noOwner: DataOwner = { agentId: "", account: NoAccount, embeddingDimensions: 0 }
pure val initial: Store = { phase: Unopened, fault: NoFault, launch: { persist: false, account: NoAccount, embeddingDimensions: 0, retention: KeepAll }, bundle: { migrations: List(), snapshotVersion: 0 }, agentId: "", candidate: "", publication: AT::initial, locked: false, recorded: noOwner, version: 0, seeded: false, queries: Set(), logs: List(), nextLogId: 1, sweep: SweepIdle, swept: 0 }
pure val owner1: StoreAccount = OwnerAccount({ userId: "user1", organizationId: "org1" })
pure val prune: LogRetention = Prune({ ageMs: 86400, maxRowsPerRoom: 1 })
pure val launchValues = Set(
  { persist: false, account: NoAccount, embeddingDimensions: 0, retention: prune },
  { persist: false, account: NoAccount, embeddingDimensions: 0, retention: Prune({ ageMs: 86400, maxRowsPerRoom: 0 }) },
  { persist: true, account: owner1, embeddingDimensions: 384, retention: prune },
  { persist: true, account: owner1, embeddingDimensions: 384, retention: KeepAll })
pure val bundleValues = Set({ migrations: List(Additive, Additive), snapshotVersion: 2 }, { migrations: List(Additive, Additive), snapshotVersion: 1 }, { migrations: List(Additive, Destructive), snapshotVersion: 0 })
pure val entryValues = Set(EntryMissing, EntryUuid({ agentId: "agent1" }), EntryUnusable)
pure val freshIdValues = Set("agent1", "agent2")
pure def latest(b: Bundle): int = b.migrations.length()
pure def launchOwner(agentId: str, launch: StoreLaunch): DataOwner = { agentId: agentId, account: launch.account, embeddingDimensions: launch.embeddingDimensions }
pure def failed(fault: StoreFault, s: Store): Store = { ...s, phase: Failed, fault: fault, locked: false }
pure def seedable(b: Bundle): bool = b.snapshotVersion > 0 and b.snapshotVersion == latest(b)
pure def enterSchema(version: int, seeded: bool, owner: DataOwner, s: Store): Store = { ...s, phase: Migrating, version: version, seeded: seeded, recorded: owner }
pure def startEmpty(agentId: str, s: Store): Store = enterSchema(if (seedable(s.bundle)) latest(s.bundle) else 0, seedable(s.bundle), launchOwner(agentId, s.launch), s)
pure def identified(agentId: str, s: Store): Store = {
  val known = { ...s, agentId: agentId, candidate: "" }
  if (s.launch.persist) { ...known, phase: Locking } else startEmpty(agentId, known)
}
pure def validRetention(r: LogRetention): bool = match r { | Prune(x) => x.ageMs >= 0 and x.maxRowsPerRoom >= 0 and (x.ageMs > 0 or x.maxRowsPerRoom > 0) | KeepAll => true }
pure def canOpen(s: Store, launch: StoreLaunch, bundle: Bundle): bool = s.phase == Unopened and bundle.snapshotVersion >= 0 and validRetention(launch.retention)
pure def open(s: Store, launch: StoreLaunch, bundle: Bundle): Store = { ...s, phase: ReadingIdentity, launch: launch, bundle: bundle }
pure def canReadIdentity(s: Store, entry: IdentityEntry, freshId: str): bool = s.phase == ReadingIdentity and freshId != ""
pure def readIdentity(s: Store, entry: IdentityEntry, freshId: str): Store = match entry {
  | EntryUuid(e) => if (e.agentId == "") failed(IdentityUnusable, s) else identified(e.agentId, s)
  | EntryMissing => { ...s, phase: PublishingIdentity, candidate: freshId, publication: AT::initial }
  | EntryUnusable => failed(IdentityUnusable, s)
}
pure def canPublishCreate(s: Store): bool = s.phase == PublishingIdentity and AT::canCreate(s.publication)
pure def publishCreate(s: Store, ok: bool): Store = { ...s, publication: AT::create(s.publication, ok) }
pure def canPublishWrite(s: Store): bool = s.phase == PublishingIdentity and AT::canWrite(s.publication)
pure def publishWrite(s: Store, ok: bool): Store = { ...s, publication: AT::write(s.publication, ok) }
pure def canPublishRename(s: Store): bool = s.phase == PublishingIdentity and AT::canRename(s.publication)
pure def publishRename(s: Store, ok: bool): Store = { ...s, publication: AT::rename(s.publication, ok) }
pure def canPublishCleanup(s: Store): bool = s.phase == PublishingIdentity and AT::canCleanup(s.publication)
pure def publishCleanup(s: Store, removed: bool): Store = {
  val published = { ...s, publication: AT::cleanup(s.publication, removed) }
  if (published.publication.receipt == AT::SuccessReceipt) identified(s.candidate, published) else failed(IdentityNotPublished, published)
}
pure def alwaysDataPhasesHaveIdentity(s: Store): bool =
  s.phase != Failed implies ((s.phase == Unopened or s.phase == ReadingIdentity or s.phase == PublishingIdentity) iff s.agentId == "")
pure def alwaysCreatedIdentityWasPublished(s: Store): bool =
  (s.phase == PublishingIdentity implies s.candidate != "" and s.publication.receipt == AT::PendingReceipt)
    and ((s.agentId != "" and s.publication.receipt != AT::PendingReceipt) implies s.publication.receipt == AT::SuccessReceipt)
    and ((s.phase == Unopened or s.phase == ReadingIdentity) implies s.candidate == "" and s.publication.receipt == AT::PendingReceipt)
pure def stepIdentityNeverChanges(before: Store, after: Store): bool = before.agentId != "" implies after.agentId == before.agentId
pure def sometimesReusedIdentityServes(s: Store): bool = s.phase == Open and s.publication.receipt == AT::PendingReceipt
pure def sometimesCreatedIdentityServes(s: Store): bool = s.phase == Open and s.publication.receipt == AT::SuccessReceipt
pure def sometimesUnpublishedIdentityFails(s: Store): bool = s.fault == IdentityNotPublished
```

### A damaged or linked identity file fails the open and is left in place

The shell reads the file only when it is a regular, owner-only file with one
hard link that is not a symbolic link and holds one UUID; anything else is
`EntryUnusable`. It is never replaced, so a later start sees the same file.

```quint
pure def alwaysUnusableIdentityKeepsNoId(s: Store): bool = s.fault == IdentityUnusable implies s.agentId == "" and s.candidate == ""
pure def sometimesUnusableIdentityFails(s: Store): bool = s.fault == IdentityUnusable
```

### A data directory serves only the agent, account and embedding size it was created for

A new directory records `{agentId, account, embeddingDimensions}` from this
start, and a memory store holds the same. An existing directory keeps its
record, and one that differs from this start in any field is refused, so a
store never serves another owner's conversations and never mixes vector
sizes. Which `--state` directory a launch uses is the host's choice.

```quint
type Directory = DirEmpty | DirCorrupt | DirStore({ owner: DataOwner, version: int })
pure val foundValues = Set(DirEmpty, DirCorrupt,
  DirStore({ owner: { agentId: "agent1", account: owner1, embeddingDimensions: 384 }, version: 1 }),
  DirStore({ owner: { agentId: "agent1", account: owner1, embeddingDimensions: 384 }, version: 3 }),
  DirStore({ owner: { agentId: "agent1", account: OwnerAccount({ userId: "user2", organizationId: "org1" }), embeddingDimensions: 384 }, version: 1 }))
pure def canReadDirectory(s: Store, found: Directory): bool = s.phase == ReadingDirectory
pure def readDirectory(s: Store, found: Directory): Store = match found {
  | DirEmpty => startEmpty(s.agentId, s)
  | DirCorrupt => failed(Corrupt, s)
  | DirStore(d) => if (d.owner != launchOwner(s.agentId, s.launch)) failed(OtherOwner, s) else if (d.version < 0 or d.version > latest(s.bundle)) failed(NewerSchema, s) else enterSchema(d.version, false, d.owner, s)
}
pure def alwaysStoreBelongsToItsLaunch(s: Store): bool =
  (s.phase == Migrating or s.phase == Open or s.phase == Closing or s.phase == Closed) implies s.recorded == launchOwner(s.agentId, s.launch)
pure def sometimesOtherOwnerRefused(s: Store): bool = s.fault == OtherOwner
```

## Story: Keep the agent's records in one store that never loses a committed write

> As the owner, I want my agent's records kept in one store that only this
> agent opens, so that no committed write is lost to a second writer, a bad
> upgrade or an automatic reset.

### Only one live process holds a data directory

The lock file in the data directory names its holder. A live holder refuses
the open; a lock whose holder is gone is reclaimed. A memory store takes no
lock. The lock is released when the store closes or fails, even when the
store engine's own close fails. The engine's lock file inside the data
directory belongs to whoever holds the directory, so one that a gone holder
left behind is removed, and the engine started once more, when it stops the
start; a second failed start is `DirCorrupt`.

```quint
type LockFile = LockFree | LockStale | LockLive
pure def canLock(s: Store, lockFile: LockFile): bool = s.phase == Locking
pure def lock(s: Store, lockFile: LockFile): Store = if (lockFile == LockLive) failed(DirectoryInUse, s) else { ...s, phase: ReadingDirectory, locked: true }
pure def alwaysLockedExactlyWhileTheDirectoryIsUsed(s: Store): bool =
  (s.phase == Locking implies s.launch.persist)
    and (s.locked iff (s.launch.persist and (s.phase == ReadingDirectory or s.phase == Migrating or s.phase == Open or s.phase == Closing)))
pure def sometimesDirectoryInUse(s: Store): bool = s.fault == DirectoryInUse
```

### A corrupt store fails the open and is never reset automatically

A directory PGlite cannot start is `DirCorrupt`; the owner decides what to
do with it. A failed open is final for this process.

```quint
pure def alwaysFaultExactlyWhenFailed(s: Store): bool = (s.phase == Failed) iff (s.fault != NoFault)
pure def stepFailureIsFinal(before: Store, after: Store): bool = before.phase == Failed implies after.phase == Failed and after.fault == before.fault and after.logs == before.logs
pure def sometimesCorruptRefused(s: Store): bool = s.fault == Corrupt
```

### Migrations run in number order, one transaction each, and a destructive or newer schema is refused

The bundle ships numbered SQL migrations; the store's version is the number
of the last one applied. Each runs in its own transaction, so a failed one
leaves the version unchanged and fails the open. A migration that would drop
data is refused before it runs, as is a store newer than the bundle.

```quint
pure def canMigrate(s: Store, ok: bool): bool = s.phase == Migrating and s.version < latest(s.bundle)
pure def migrate(s: Store, ok: bool): Store =
  if (s.bundle.migrations.nthOr(s.version, Additive) == Destructive) failed(DestructiveMigration, s) else if (ok) { ...s, version: s.version + 1 } else failed(MigrationFailed, s)
pure def canFinishOpen(s: Store): bool = s.phase == Migrating and s.version == latest(s.bundle)
pure def finishOpen(s: Store): Store = { ...s, phase: Open }
pure def beforeSchema(phase: StorePhase): bool = phase == Unopened or phase == ReadingIdentity or phase == PublishingIdentity or phase == Locking or phase == ReadingDirectory
pure def alwaysSchemaWithinTheBundle(s: Store): bool =
  (beforeSchema(s.phase) implies s.version == 0 and not(s.seeded)) and (s.version >= 0 and s.version <= latest(s.bundle)) and ((s.phase == Open or s.phase == Closing or s.phase == Closed) implies s.version == latest(s.bundle))
pure def stepSchemaMovesOneMigrationAtATime(before: Store, via: str, after: Store): bool =
  not(beforeSchema(before.phase)) implies (after.version == before.version or (via == "migrate" and after.version == before.version + 1))
pure def sometimesUpgradeInProgress(s: Store): bool = s.phase == Migrating and s.version > 0 and s.version < latest(s.bundle) and not(s.seeded)
pure def sometimesDestructiveRefused(s: Store): bool = s.fault == DestructiveMigration
pure def sometimesMigrationFailed(s: Store): bool = s.fault == MigrationFailed
pure def sometimesNewerSchemaRefused(s: Store): bool = s.fault == NewerSchema
```

### An empty store starts from the bundle's snapshot only at the bundle's schema version

The bundle may carry a pre-migrated empty snapshot. A memory store or an
empty data directory starts from it only when its version equals the
bundle's; otherwise it migrates from nothing. An existing directory is
never seeded. A seed is staged beside the directory and moved into place
whole; a stage that a gone holder left unfinished is removed before the
next seed.

```quint
pure def alwaysSeedMatchesTheBundle(s: Store): bool = s.seeded implies seedable(s.bundle)
pure def sometimesSeededDirectoryServes(s: Store): bool = s.phase == Open and s.seeded and s.launch.persist
pure def sometimesSeededMemoryServes(s: Store): bool = s.phase == Open and s.seeded and not(s.launch.persist)
```

### Queries run only while the store is open, and close waits for every one in flight

A bounded read of unfiltered messages in one room gets only its requested
page from the database. The page uses the same creation-time and record-key
order as an unbounded read. An unfiltered count of room messages reads no
message bodies. These queries leave all earlier originals in the store.

A query or write admitted before close runs to its end; no new one starts
once close begins, and the store closes only when none is left and no sweep
runs. A committed row is removed only by a retention sweep.

```quint
pure val queryIdValues = Set(1, 2)
pure val roomValues = Set("room1", "room2")
pure val atValues = Set(0, 100000)
pure def canBeginQuery(s: Store, queryId: int): bool = s.phase == Open and not(s.queries.contains(queryId))
pure def beginQuery(s: Store, queryId: int): Store = { ...s, queries: s.queries.union(Set(queryId)) }
pure def canEndQuery(s: Store, queryId: int): bool = s.queries.contains(queryId)
pure def endQuery(s: Store, queryId: int): Store = { ...s, queries: s.queries.exclude(Set(queryId)) }
pure def canWriteLog(s: Store, room: str, at: int): bool = s.phase == Open and at >= 0
pure def writeLog(s: Store, room: str, at: int): Store = { ...s, logs: s.logs.append({ id: s.nextLogId, room: room, at: at }), nextLogId: s.nextLogId + 1 }
pure def canBeginClose(s: Store): bool = s.phase == Open
pure def beginClose(s: Store): Store = { ...s, phase: Closing }
pure def canFinishClose(s: Store): bool = s.phase == Closing and s.queries.size() == 0 and s.sweep == SweepIdle
pure def finishClose(s: Store): Store = { ...s, phase: Closed, locked: false }
pure def alwaysWorkOnlyWhileOpenOrClosing(s: Store): bool = (s.queries.size() > 0 or s.sweep != SweepIdle) implies (s.phase == Open or s.phase == Closing)
pure def stepOnlyASweepRemovesARow(before: Store, via: str, after: Store): bool = {
  val sw = before.sweep
  val targets = match sw { | SweepRunning(r) => r.targets | SweepIdle => List() }
  before.logs.every(r => after.logs.includes(r) or (via == "finishSweep" and targets.includes(r)))
}
pure def sometimesCloseWaitsForAQuery(s: Store): bool = s.phase == Closing and s.queries.size() > 0
pure def sometimesClosedWithRecords(s: Store): bool = s.phase == Closed and s.logs.length() > 0
```

### A conditional cache write answers false only for a value it read, and a failed write is never retried

A cache entry is replaced only when it still holds the value the writer
expects, or created only when it is absent, in one statement. A write that
ran and found another value answers false. A write whose statement failed
may still have committed, so it fails with `CACHE_CAS_FAILED` instead of
answering false, and the store never runs it again; a write refused because
the store is closed never ran and fails as any closed-store query does.

```quint
type CacheWrite = CacheWritten | CacheMismatch | CacheUncertain
pure def conditionalCacheWrite(stored: str, expected: str, completed: bool): CacheWrite =
  if (not(completed)) CacheUncertain else if (stored == expected) CacheWritten else CacheMismatch
pure val storedValues = Set("absent", "a", "b")
pure val expectedValues = Set("absent", "a", "b")
pure val completedValues = Set(true, false)
pure def lawMismatchOnlyForAValueRead(stored: str, expected: str, completed: bool): bool =
  (conditionalCacheWrite(stored, expected, completed) == CacheMismatch) iff (completed and stored != expected)
pure def lawFailedWriteIsNeverAMismatch(stored: str, expected: str, completed: bool): bool =
  not(completed) implies conditionalCacheWrite(stored, expected, completed) == CacheUncertain
```

### A write whose statement failed fails as a storage fault naming its table, and text the store cannot keep is refused before anything runs

Every record write (create, put, update, a cache set) answers the keys it
wrote or fails; it never answers `false` for a failed statement. A failed
statement may still have committed, so it fails with `DB_UPSERT_FAILED`,
carrying the collection, the agent and the write mode but no record
content, and is never run again. A value whose JSON holds NUL or a lone
UTF-16 surrogate, which jsonb cannot keep, is refused before the statement
with `SQL_JSON_UNSUPPORTED_NUL` or `SQL_JSON_UNSUPPORTED_SURROGATE`, left
unwrapped because it is the caller's input and not a storage fault. A
write refused because the store is closed never ran and fails as any
closed-store query does.

```quint
type WriteText = KeepableText | HoldsNul | HoldsLoneSurrogate
type RecordWrite = RecordsWritten | TextRefused | WriteFault | WriteClosed
pure def recordWrite(open: bool, text: WriteText, completed: bool): RecordWrite =
  if (not(open)) WriteClosed else if (text != KeepableText) TextRefused else if (completed) RecordsWritten else WriteFault
pure val openValues = Set(true, false)
pure def lawUnkeepableTextNeverReachesTheStore(text: WriteText, completed: bool): bool =
  text != KeepableText implies recordWrite(true, text, completed) == TextRefused
pure def lawAFailedStatementIsAFault(completed: bool): bool =
  not(completed) implies recordWrite(true, KeepableText, completed) == WriteFault
pure def lawAClosedStoreRunsNoWrite(text: WriteText, completed: bool): bool = recordWrite(false, text, completed) == WriteClosed
```

## Story: Forget old logs on schedule

> As the owner, I want my agent to forget old log rows on a schedule, in
> memory and on disk alike, so that the store stays small without losing
> anything else.

### A sweep deletes only log rows past the age bound or beyond the newest rows of their room

With `retention` set, a sweep runs every `intervalMinutes` as a core
exclusive scheduled task, so two sweeps never overlap. It deletes every log
row older than `days` and, in each room, every row beyond the newest
`maxRowsPerRoom` (newer means a later time, then a higher id). A bound of 0
is off, and a `Prune` with both off is refused at open. It reads only ids,
rooms and times. Rows written while it runs stay unless already targeted.
The shell turns the launch's `retention` into `Prune` with
`ageMs = days × 86,400,000`; `KeepLogs` becomes `KeepAll`, which never sweeps.

```quint
pure val nowValues = Set(50000, 200000)
pure def ageLimitMs(r: LogRetention): int = match r { | Prune(x) => x.ageMs | KeepAll => 0 }
pure def roomLimit(r: LogRetention): int = match r { | Prune(x) => x.maxRowsPerRoom | KeepAll => 0 }
pure def newerInRoom(logs: List[LogRow], row: LogRow): int = logs.select(o => o.room == row.room and (o.at > row.at or (o.at == row.at and o.id > row.id))).length()
pure def expired(logs: List[LogRow], row: LogRow, r: LogRetention, now: int): bool =
  (ageLimitMs(r) > 0 and row.at < now - ageLimitMs(r)) or (roomLimit(r) > 0 and newerInRoom(logs, row) >= roomLimit(r))
pure def canBeginSweep(s: Store, now: int): bool = s.phase == Open and s.sweep == SweepIdle and s.launch.retention != KeepAll
pure def beginSweep(s: Store, now: int): Store = { ...s, sweep: SweepRunning({ targets: s.logs.select(r => expired(s.logs, r, s.launch.retention, now)), now: now }) }
pure def canFinishSweep(s: Store): bool = s.sweep != SweepIdle
pure def finishSweep(s: Store): Store = {
  val sw = s.sweep
  val targets = match sw { | SweepRunning(r) => r.targets | SweepIdle => List() }
  val kept = s.logs.select(r => not(targets.includes(r)))
  { ...s, logs: kept, swept: s.swept + s.logs.length() - kept.length(), sweep: SweepIdle }
}
pure def alwaysSweepTargetsStayExpired(s: Store): bool = {
  val sw = s.sweep
  match sw { | SweepRunning(r) => r.targets.every(row => expired(s.logs, row, s.launch.retention, r.now)) | SweepIdle => true }
}
pure def sometimesMemoryStoreSwept(s: Store): bool = s.swept > 0 and not(s.launch.persist)
pure def sometimesDirectorySwept(s: Store): bool = s.swept > 0 and s.launch.persist
pure def sometimesSweepTrimsAYoungRow(s: Store): bool = {
  val sw = s.sweep
  match sw { | SweepRunning(r) => r.targets.some(row => row.at >= r.now - ageLimitMs(s.launch.retention)) | SweepIdle => false }
}
```

## Story: Keep what an earlier agent on this device stored

> As the owner, I want my agent to start after an update with the
> conversations, memories and tasks an earlier agent on this device kept
> for me, brought in for my account only, and with the earlier store left
> exactly as it was.

An earlier Eliza on the device kept its PGlite store in
`.eliza/workspace/.elizadb`. A host that knows where it is, and which
account last used it, names both in the launch's `environment`:
`ELIZA_EARLIER_STORE_DIR` (the absolute path of that directory) and
`ELIZA_EARLIER_STORE_OWNER` (`{"userId", "organizationId"}` as JSON). The
`@elizaos/agent/earlier-store` module ([profile](../plugins/profile.md))
then brings it in when the agent starts and before it is ready, and the
agent never fails to start because of it. What it found is logged and
recorded in `earlier-import.json` in the state directory: brought in with
the counts, not the owner, no earlier store, the store in use, given up, or
failed with the kind of error only, never its text.

### An earlier store is brought in only for the account that owned it

The owner the launch names must have both a user and an organization, and
they must be the launch's signed-in account, compared without case; every
other account, and a launch with no account, starts without it. Only a
directory named `.elizadb` inside `workspace` inside `.eliza`, each a real
directory and not a link, is ever a source, so the earlier agent's vault
beside it is never read.

```quint
pure def isEarlierOwner(ownerUser: str, ownerOrganization: str, user: str, organization: str): bool =
  ownerUser != "" and ownerOrganization != "" and ownerUser == user and ownerOrganization == organization
pure val ownerUserValues = Set("", "u1", "u2")
pure val ownerOrganizationValues = Set("", "o1", "o2")
pure val userValues = Set("", "u1", "u2")
pure val organizationValues = Set("", "o1", "o2")
pure def lawAnotherAccountIsNeverTheOwner(ownerUser: str, ownerOrganization: str, user: str, organization: str): bool =
  (user != ownerUser or organization != ownerOrganization) implies not(isEarlierOwner(ownerUser, ownerOrganization, user, organization))
pure def lawAnUnknownOwnerOwnsNothing(user: str, organization: str): bool =
  not(isEarlierOwner("", "", user, organization)) and not(isEarlierOwner(user, "", user, organization))
```

### An earlier store is brought in once, into an empty store, in at most three launches

The agent's store holds a marker once the earlier store is in, written in
the same transaction as everything brought in, so it is never brought in
twice. It is brought in only while the agent's store holds no memory, no
room and no world but the conversation world the agent makes at every
start, so nothing written since is mixed with it. Each launch that reaches
the end of its tries counts an attempt; after three, it is not tried again.
A launch stopped part way is not an attempt: it is counted as stopped, and
after three stopped launches in a row the next waits a day after the last
before it is tried again, with the count of stopped launches started over,
so a store that keeps the agent from starting stops it at most three times
a day and is never given up for it. Once the record says brought in or
given up, no later launch writes over it.

```quint
type Bringing = BringIn | NotTheOwner | NoEarlierStore | AlreadyBroughtIn | StoreInUse | GaveUp
pure val maxImportAttempts: int = 3
pure def bringingOf(isOwner: bool, storeHeld: bool, marked: bool, populated: bool, attempts: int): Bringing =
  if (not(isOwner)) NotTheOwner
  else if (not(storeHeld)) NoEarlierStore
  else if (marked) AlreadyBroughtIn
  else if (populated) StoreInUse
  else if (attempts >= maxImportAttempts) GaveUp
  else BringIn
pure val isOwnerValues = Set(true, false)
pure val storeHeldValues = Set(true, false)
pure val markedValues = Set(true, false)
pure val populatedValues = Set(true, false)
pure val attemptsValues = Set(0, 2, 3, 4)
pure def lawOnlyTheOwnerIsBroughtIn(storeHeld: bool, marked: bool, populated: bool, attempts: int): bool =
  bringingOf(false, storeHeld, marked, populated, attempts) == NotTheOwner
pure def lawItIsBroughtInOnceIntoAnEmptyStore(isOwner: bool, storeHeld: bool, marked: bool, populated: bool, attempts: int): bool =
  bringingOf(isOwner, storeHeld, marked, populated, attempts) == BringIn implies (isOwner and storeHeld and not(marked) and not(populated))
pure def lawAttemptsAreBounded(isOwner: bool, storeHeld: bool, marked: bool, populated: bool, attempts: int): bool =
  attempts >= maxImportAttempts implies bringingOf(isOwner, storeHeld, marked, populated, attempts) != BringIn
type Start = TryNow | HeldForADay
pure val maxStoppedLaunches: int = 3
pure val stoppedHoldMs: int = 86400000
pure def startOf(stopped: int, sinceLastStopMs: int): Start =
  if (stopped >= maxStoppedLaunches and sinceLastStopMs < stoppedHoldMs) HeldForADay else TryNow
pure val stoppedValues = Set(0, 2, 3, 4)
pure val sinceLastStopMsValues = Set(0, 3600000, 86399999, 86400000)
pure def lawStoppedLaunchesNeverEndTheImport(stopped: int, sinceLastStopMs: int): bool =
  sinceLastStopMs >= stoppedHoldMs implies startOf(stopped, sinceLastStopMs) == TryNow
pure def lawThreeStoppedLaunchesWaitADay(stopped: int, sinceLastStopMs: int): bool =
  (stopped >= maxStoppedLaunches and sinceLastStopMs < stoppedHoldMs) implies startOf(stopped, sinceLastStopMs) == HeldForADay
```

### Within a launch, a failed bringing-in is tried three times, one and then four seconds apart

A store that is briefly busy, or a read that fails, is tried again in the
same launch, after one second and then after four; the third failure ends
the attempt, and the agent starts with its own store.

```quint
pure val triesPerLaunch: int = 3
pure def retryDelayMs(failures: int): int = if (failures <= 1) 1000 else 4000
pure val failuresValues = Set(0, 1, 2, 3)
pure def lawARetryWaitsAtMostFourSeconds(failures: int): bool =
  retryDelayMs(failures) >= 1000 and retryDelayMs(failures) <= 4000
```

### An earlier store is read into memory and never opened or written where it is

The earlier store's files are read, never opened or written, into an image
in memory, from which the earlier database is opened in memory, so a
stopped launch leaves nothing behind; the image is let go as soon as the
database is open. A store whose files add up to more than 192 MiB is not
read, and the attempt is recorded as failed: opening holds about three to
four times the store in memory. Copies of an earlier store that a host
left in the state directory as `.earlier-import-*` are removed at every
start, before the earlier store is looked for.

```quint
pure val maxEarlierStoreBytes: int = 201326592
```

### What is brought in never acts on its own: every task is paused, a task past its time is marked missed, and earlier grants are left out

The earlier agent's tasks carried its reminders, triggers and workflows,
with their times and repeats. Each is brought in paused, under a name and
tag no scheduler reads, with its earlier name, tags and time kept beside
it, so that nothing it did fires in a burst or under the new agent's
permissions; a task whose time had passed is marked missed, and none is
run. The roles and ownership the earlier worlds granted are left out. The
earlier agent's cache and logs are not brought in, and neither are its
embeddings, which another model may have made, so the memories brought in
are kept as history without embeddings. A conversation room of the earlier
device chat moves into the agent's conversation world, so it is listed with
the device's conversations. A store that holds the data of more than one
agent is not brought in.

```quint
type BroughtTask = Paused | Missed
pure def broughtTaskOf(timed: bool, dueAt: int, now: int): BroughtTask =
  if (timed and dueAt <= now) Missed else Paused
pure val dueAtValues = Set(0, 50000, 300000)
pure def lawATaskPastItsTimeIsMissed(dueAt: int, now: int): bool =
  dueAt <= now implies broughtTaskOf(true, dueAt, now) == Missed
pure def lawAnUntimedTaskIsPaused(dueAt: int, now: int): bool =
  broughtTaskOf(false, dueAt, now) == Paused
```

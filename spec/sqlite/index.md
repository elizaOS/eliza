# Per-agent SQLite persistence

## Story: Reopen my agent's SQLite database in the owning runtime

> As a host, I can reopen the same SQLite data file on Node and run its current migrations while protecting it against a competing writer.

### A file opens for its bound agent only under a current process lease

The shell validates the configured absolute path, obtains exclusive writer ownership and reads the durable agent marker. For a new file it binds ownership transactionally before repository operations begin.

```quint
type DatabaseOwner = UnboundSqlite | BoundSqlite({ agent: str })
type SqliteLease = { processKey: str, leaseGeneration: int }
type OpenRequest = { requestedAgent: str, requestingProcess: str, observedGeneration: int, absolutePath: bool }
pure def ownedBy(owner: DatabaseOwner, agentId: str): bool = match owner {
  | UnboundSqlite => true
  | BoundSqlite(actual) => actual.agent == agentId
}
pure def mayOpenSqlite(owner: DatabaseOwner, lease: SqliteLease, request: OpenRequest): bool =
  request.absolutePath and request.requestedAgent != "" and request.requestingProcess != "" and
  lease.processKey == request.requestingProcess and lease.leaseGeneration > 0 and lease.leaseGeneration == request.observedGeneration and
  ownedBy(owner, request.requestedAgent)
pure def lawOtherAgentCannotOpenSqlite(actual: str, lease: SqliteLease, request: OpenRequest): bool =
  actual != request.requestedAgent implies not(mayOpenSqlite(BoundSqlite({ agent: actual }), lease, request))
pure def lawStaleLeaseCannotOpenSqlite(owner: DatabaseOwner, lease: SqliteLease, request: OpenRequest): bool =
  lease.leaseGeneration != request.observedGeneration implies not(mayOpenSqlite(owner, lease, request))
```

### Only the next unapplied migration can change the SQLite schema version

```quint
pure def mayApplySqliteMigration(appliedVersion: int, desiredVersion: int, migrationVersion: int): bool =
  appliedVersion >= 0 and migrationVersion == appliedVersion + 1 and migrationVersion <= desiredVersion
pure def lawAppliedSqliteVersionNeverRunsAgain(appliedVersion: int, desiredVersion: int, migrationVersion: int): bool =
  migrationVersion <= appliedVersion implies not(mayApplySqliteMigration(appliedVersion, desiredVersion, migrationVersion))
pure val leaseValues = Set({ processKey: "host-1", leaseGeneration: 2 }, { processKey: "host-2", leaseGeneration: 3 })
pure val requestValues = Set(
  { requestedAgent: "agent", requestingProcess: "host-1", observedGeneration: 1, absolutePath: true },
  { requestedAgent: "agent", requestingProcess: "host-1", observedGeneration: 2, absolutePath: true },
  { requestedAgent: "agent", requestingProcess: "host-2", observedGeneration: 2, absolutePath: true },
  { requestedAgent: "agent", requestingProcess: "host-1", observedGeneration: 1, absolutePath: false },
  { requestedAgent: "other", requestingProcess: "host-1", observedGeneration: 1, absolutePath: true },
)
pure val ownerValues = Set(UnboundSqlite, BoundSqlite({ agent: "agent" }), BoundSqlite({ agent: "other" }))
```

### A SQLite session fences competing writers with monotonic leases and atomic transactions

Before opening, a runtime may advance the durable lease to a strictly higher generation so stale processes cannot reopen the file. Once open for its bound agent, schema migrations advance monotonically outside transactions, and transactions open, commit, or roll back only while the session is open.

```quint
type SqliteSession = { owner: DatabaseOwner, lease: SqliteLease, schemaVersion: int, open: bool, inTransaction: bool }
pure val initial: SqliteSession = { owner: UnboundSqlite, lease: { processKey: "", leaseGeneration: 0 }, schemaVersion: 0, open: false, inTransaction: false }
pure val processKeyValues = Set("", "host-1", "host-2")
pure val nextGenerationValues = Set(0, 1, 2, 3)
pure val desiredVersionValues = Set(0, 1, 2)
pure val migrationVersionValues = Set(0, 1, 2)
pure def canAcquireLease(s: SqliteSession, processKey: str, nextGeneration: int): bool =
  not(s.open) and processKey != "" and nextGeneration > s.lease.leaseGeneration
pure def acquireLease(s: SqliteSession, processKey: str, nextGeneration: int): SqliteSession =
  { ...s, lease: { processKey: processKey, leaseGeneration: nextGeneration } }
pure def canOpenSession(s: SqliteSession, request: OpenRequest): bool =
  not(s.open) and mayOpenSqlite(s.owner, s.lease, request)
pure def openSession(s: SqliteSession, request: OpenRequest): SqliteSession =
  { ...s, owner: BoundSqlite({ agent: request.requestedAgent }), open: true }
pure def canMigrateSession(s: SqliteSession, desiredVersion: int, migrationVersion: int): bool =
  s.open and not(s.inTransaction) and mayApplySqliteMigration(s.schemaVersion, desiredVersion, migrationVersion)
pure def migrateSession(s: SqliteSession, desiredVersion: int, migrationVersion: int): SqliteSession =
  { ...s, schemaVersion: migrationVersion }
pure def canBeginTransaction(s: SqliteSession): bool = s.open and not(s.inTransaction)
pure def beginTransaction(s: SqliteSession): SqliteSession = { ...s, inTransaction: true }
pure def canCommitTransaction(s: SqliteSession): bool = s.open and s.inTransaction
pure def commitTransaction(s: SqliteSession): SqliteSession = { ...s, inTransaction: false }
pure def canRollbackTransaction(s: SqliteSession): bool = s.open and s.inTransaction
pure def rollbackTransaction(s: SqliteSession): SqliteSession = { ...s, inTransaction: false }
pure def canCloseSession(s: SqliteSession): bool = s.open and not(s.inTransaction)
pure def closeSession(s: SqliteSession): SqliteSession = { ...s, open: false }
pure def alwaysClosedSessionHasNoTransaction(s: SqliteSession): bool = not(s.open) implies not(s.inTransaction)
pure def alwaysOpenSessionHasOwnerAndLease(s: SqliteSession): bool =
  s.open implies (s.owner != UnboundSqlite and s.lease.leaseGeneration > 0 and s.lease.processKey != "")
pure def alwaysSchemaVersionIsNonNegative(s: SqliteSession): bool = s.schemaVersion >= 0
pure def stepOwnerOnceBoundNeverChanges(before: SqliteSession, after: SqliteSession): bool =
  before.owner != UnboundSqlite implies after.owner == before.owner
pure def stepLeaseGenerationNeverDecreases(before: SqliteSession, after: SqliteSession): bool =
  after.lease.leaseGeneration >= before.lease.leaseGeneration
pure def stepSchemaVersionNeverDecreases(before: SqliteSession, after: SqliteSession): bool =
  after.schemaVersion >= before.schemaVersion
pure def sometimesInTransaction(s: SqliteSession): bool = s.inTransaction
pure val eval_witness_sometimesInTransaction = (
  ("acquireLease", "host-1", 1),
  ("openSession", { requestedAgent: "agent", requestingProcess: "host-1", observedGeneration: 1, absolutePath: true }),
  "beginTransaction",
)
pure def sometimesReopenedAfterLeaseFence(s: SqliteSession): bool =
  s.open and s.lease.leaseGeneration >= 2 and s.schemaVersion >= 1
pure val eval_witness_sometimesReopenedAfterLeaseFence = (
  ("acquireLease", "host-1", 1),
  ("openSession", { requestedAgent: "agent", requestingProcess: "host-1", observedGeneration: 1, absolutePath: true }),
  ("migrateSession", 1, 1),
  "closeSession",
  ("acquireLease", "host-2", 2),
  ("openSession", { requestedAgent: "agent", requestingProcess: "host-2", observedGeneration: 2, absolutePath: true }),
)
```

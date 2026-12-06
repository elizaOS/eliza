# PostgreSQL and PGlite persistence

## Story: Attach a SQL adapter only after its schema is ready

> As a host, I can attach PostgreSQL or embedded PGlite to my agent with the necessary extensions and verified migrations, and protect data scoped to that agent.

### Applied migrations are a prefix of the desired sequence and must match their recorded checksum

The shell takes the adapter's database migration lock, reads the ordered ledger, verifies every applied entry, and applies the missing suffix transactionally. The installation is ready only when the required schema and extensions are present.

```quint
type MigrationEntry = { revision: int, checksum: str }
type MigrationDecision = MigrationCurrent | MigrationPending | MigrationConflict
pure def matchMigration(desired: List[MigrationEntry], position: int, migration: MigrationEntry): int =
  if (position >= 0 and position < desired.length() and desired[position] == migration) position + 1 else -1
pure def migrationSequenceMatches(applied: List[MigrationEntry], desired: List[MigrationEntry]): bool =
  applied.length() <= desired.length() and
    applied.foldl(0, (position, migration) => matchMigration(desired, position, migration)) == applied.length()
pure def classifyMigration(applied: List[MigrationEntry], desired: List[MigrationEntry]): MigrationDecision =
  if (not(migrationSequenceMatches(applied, desired))) MigrationConflict
  else if (applied.length() == desired.length()) MigrationCurrent
  else MigrationPending
pure def lawIdenticalLedgerIsCurrent(entries: List[MigrationEntry]): bool = classifyMigration(entries, entries) == MigrationCurrent
pure def lawExtraAppliedMigrationsConflict(applied: List[MigrationEntry], desired: List[MigrationEntry]): bool =
  applied.length() > desired.length() implies classifyMigration(applied, desired) == MigrationConflict
```

### A scoped read or mutation must name the active tenant and agent

```quint
type SqlActor = { tenantId: str, agentId: str }
type SqlRecordScope = { rowTenant: str, rowAgent: str }
pure def sqlScopeAllows(actor: SqlActor, row: SqlRecordScope): bool =
  actor.tenantId != "" and actor.agentId != "" and actor.tenantId == row.rowTenant and actor.agentId == row.rowAgent
pure def sqlReady(applied: List[MigrationEntry], desired: List[MigrationEntry], vectorReady: bool, tenantPolicyReady: bool): bool =
  classifyMigration(applied, desired) == MigrationCurrent and vectorReady and tenantPolicyReady
pure def lawUnreadySchemaCannotStart(applied: List[MigrationEntry], desired: List[MigrationEntry], vectorReady: bool, tenantPolicyReady: bool): bool =
  (not(vectorReady) or not(tenantPolicyReady)) implies not(sqlReady(applied, desired, vectorReady, tenantPolicyReady))
pure def lawSqlTenantAndAgentMustMatch(actor: SqlActor, row: SqlRecordScope): bool =
  sqlScopeAllows(actor, row) implies actor.tenantId == row.rowTenant and actor.agentId == row.rowAgent
pure val entriesValues = Set(List(), List({ revision: 1, checksum: "sha256-1" }))
pure val appliedValues = Set(List(), List({ revision: 1, checksum: "sha256-1" }), List({ revision: 1, checksum: "changed" }))
pure val desiredValues = Set(List(), List({ revision: 1, checksum: "sha256-1" }, { revision: 2, checksum: "sha256-2" }))
pure val actorValues = Set({ tenantId: "tenant", agentId: "agent" }, { tenantId: "other", agentId: "agent" })
pure val rowValues = Set({ rowTenant: "tenant", rowAgent: "agent" }, { rowTenant: "tenant", rowAgent: "other" })
```

### An attached SQL adapter serves scoped reads and mutations only while ready and open

Once schema migrations, the vector extension, and tenant row-level security policies are verified, the adapter opens for one active tenant and agent actor. Every persisted row scope must match that active actor, transactions begin and settle only while open, and closing refuses while a transaction is active.

```quint
type SqlAdapterState = { ready: bool, open: bool, inTransaction: bool, activeActor: SqlActor, rowScopes: List[SqlRecordScope] }
pure val initial: SqlAdapterState = { ready: false, open: false, inTransaction: false, activeActor: { tenantId: "", agentId: "" }, rowScopes: List() }
pure def canAttachAdapter(s: SqlAdapterState, applied: List[MigrationEntry], desired: List[MigrationEntry], vectorReady: bool, tenantPolicyReady: bool, actor: SqlActor): bool =
  not(s.open) and sqlReady(applied, desired, vectorReady, tenantPolicyReady) and actor.tenantId != "" and actor.agentId != ""
pure def attachAdapter(s: SqlAdapterState, applied: List[MigrationEntry], desired: List[MigrationEntry], vectorReady: bool, tenantPolicyReady: bool, actor: SqlActor): SqlAdapterState =
  { ...s, ready: true, open: true, activeActor: actor }
pure def canWriteScopedRow(s: SqlAdapterState, row: SqlRecordScope): bool =
  s.open and s.ready and sqlScopeAllows(s.activeActor, row)
pure def writeScopedRow(s: SqlAdapterState, row: SqlRecordScope): SqlAdapterState =
  { ...s, rowScopes: s.rowScopes.append(row) }
pure def canBeginSqlTx(s: SqlAdapterState): bool = s.open and s.ready and not(s.inTransaction)
pure def beginSqlTx(s: SqlAdapterState): SqlAdapterState = { ...s, inTransaction: true }
pure def canCommitSqlTx(s: SqlAdapterState): bool = s.open and s.inTransaction
pure def commitSqlTx(s: SqlAdapterState): SqlAdapterState = { ...s, inTransaction: false }
pure def canRollbackSqlTx(s: SqlAdapterState): bool = s.open and s.inTransaction
pure def rollbackSqlTx(s: SqlAdapterState): SqlAdapterState = { ...s, inTransaction: false }
pure def canCloseAdapter(s: SqlAdapterState): bool = s.open and not(s.inTransaction)
pure def closeAdapter(s: SqlAdapterState): SqlAdapterState = { ...s, open: false }
pure def alwaysClosedAdapterHasNoTransaction(s: SqlAdapterState): bool = not(s.open) implies not(s.inTransaction)
pure def alwaysOpenAdapterIsReadyWithActor(s: SqlAdapterState): bool =
  s.open implies (s.ready and s.activeActor.tenantId != "" and s.activeActor.agentId != "")
pure def alwaysWrittenRowsHaveNonEmptyScope(s: SqlAdapterState): bool =
  s.rowScopes.every(r => r.rowTenant != "" and r.rowAgent != "")
pure def sometimesScopedRowWrittenInTransaction(s: SqlAdapterState): bool =
  s.open and s.inTransaction and s.rowScopes.length() >= 1
pure val eval_witness_sometimesScopedRowWrittenInTransaction = (
  ("attachAdapter", List({ revision: 1, checksum: "sha256-1" }), List({ revision: 1, checksum: "sha256-1" }), true, true, { tenantId: "tenant", agentId: "agent" }),
  "beginSqlTx",
  ("writeScopedRow", { rowTenant: "tenant", rowAgent: "agent" }),
)
pure def sometimesAdapterClosedAfterWrite(s: SqlAdapterState): bool =
  not(s.open) and s.rowScopes.length() >= 1
pure val eval_witness_sometimesAdapterClosedAfterWrite = (
  ("attachAdapter", List({ revision: 1, checksum: "sha256-1" }), List({ revision: 1, checksum: "sha256-1" }), true, true, { tenantId: "tenant", agentId: "agent" }),
  ("writeScopedRow", { rowTenant: "tenant", rowAgent: "agent" }),
  "closeAdapter",
)
```

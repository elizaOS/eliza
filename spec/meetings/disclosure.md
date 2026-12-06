# Per-viewer transcript disclosure

## Story: Enforce fail-closed transcript disclosure on session reads

> As the owner, my meeting transcripts stay private by default. When any viewer reads a meeting session, disclosure is computed from the stored transcript's scope, owner binding, and share grants, failing closed when the transcript row is missing or unreadable.

### Disclosure decision fails closed on missing rows, corrupt payloads, and ungranted private scopes

When no access context is present (single-owner local boundary), full disclosure applies. With an access context, a missing transcript row yields `NoDisclosure` so a dangling identifier never leaks as shareable. A corrupt stored JSON payload defaults its scope to `OwnerPrivate`. Only owners, scoped entities, or viewers with an explicit grant may read private transcripts; `RedactedDisclosure` preserves navigation with `transcriptRedacted: true`, whereas `NoDisclosure` withholds `transcriptId`.

```quint
type TranscriptScopeKind = OwnerPrivateScope | UserPrivateScope | AgentPrivateScope | GlobalScope
type ShareGrantKind = NoGrant | RedactedGrant | FullGrant
type DisclosureVerdict = FullDisclosure | RedactedDisclosure | NoDisclosure
type SessionDtoProjection = { includeTranscriptId: bool, transcriptRedacted: bool }

pure def effectiveScope(rowValid: bool, parsedScope: TranscriptScopeKind): TranscriptScopeKind =
  if (rowValid) parsedScope else OwnerPrivateScope

pure def resolveSessionDisclosure(
  hasAccessContext: bool,
  rowExists: bool,
  rowValid: bool,
  parsedScope: TranscriptScopeKind,
  isOwner: bool,
  isScopedEntity: bool,
  grant: ShareGrantKind
): DisclosureVerdict = {
  val scope = effectiveScope(rowValid, parsedScope)
  if (not(hasAccessContext)) FullDisclosure
  else if (not(rowExists)) NoDisclosure
  else if (isOwner) FullDisclosure
  else if (grant == FullGrant) FullDisclosure
  else if (grant == RedactedGrant) RedactedDisclosure
  else if (scope == GlobalScope) FullDisclosure
  else if (scope == UserPrivateScope and isScopedEntity) FullDisclosure
  else NoDisclosure
}

pure def projectSessionTranscript(hasTranscriptId: bool, verdict: DisclosureVerdict): SessionDtoProjection =
  if (not(hasTranscriptId)) { includeTranscriptId: false, transcriptRedacted: false }
  else match verdict {
    | FullDisclosure => { includeTranscriptId: true, transcriptRedacted: false }
    | RedactedDisclosure => { includeTranscriptId: true, transcriptRedacted: true }
    | NoDisclosure => { includeTranscriptId: false, transcriptRedacted: false }
  }

pure def lawMissingRowAlwaysWithholds(
  rowValid: bool,
  parsedScope: TranscriptScopeKind,
  isOwner: bool,
  isScopedEntity: bool,
  grant: ShareGrantKind
): bool =
  projectSessionTranscript(
    true,
    resolveSessionDisclosure(true, false, rowValid, parsedScope, isOwner, isScopedEntity, grant)
  ) == { includeTranscriptId: false, transcriptRedacted: false }

pure def lawCorruptRowNeverWidensNonOwner(isScopedEntity: bool): bool =
  resolveSessionDisclosure(true, true, false, GlobalScope, false, isScopedEntity, NoGrant) == NoDisclosure

pure def lawOwnerPrivateBlocksUngrantedNonOwner(isScopedEntity: bool): bool =
  resolveSessionDisclosure(true, true, true, OwnerPrivateScope, false, isScopedEntity, NoGrant) == NoDisclosure

pure def lawRedactedGrantSetsRedactedFlag(rowValid: bool, parsedScope: TranscriptScopeKind, isScopedEntity: bool): bool =
  projectSessionTranscript(
    true,
    resolveSessionDisclosure(true, true, rowValid, parsedScope, false, isScopedEntity, RedactedGrant)
  ) == { includeTranscriptId: true, transcriptRedacted: true }

pure def lawOwnerGetsFullOnExistingRow(rowValid: bool, parsedScope: TranscriptScopeKind, isScopedEntity: bool, grant: ShareGrantKind): bool =
  resolveSessionDisclosure(true, true, rowValid, parsedScope, true, isScopedEntity, grant) == FullDisclosure
```

### Disclosure audit records every projection decision monotonically while open

Every evaluated session read with a non-empty viewer session identifier increments the total read count and exactly one of full, redacted, or withheld counters while the audit log is open, keeping accounting balanced across all steps. Closing the audit seals it against further reads.

```quint
type DisclosureAudit = {
  auditOpen: bool,
  totalReads: int,
  fullCount: int,
  redactedCount: int,
  withheldCount: int
}

pure val initial: DisclosureAudit = {
  auditOpen: true,
  totalReads: 0,
  fullCount: 0,
  redactedCount: 0,
  withheldCount: 0
}

pure def canRecordRead(a: DisclosureAudit, viewerSessionId: str, verdict: DisclosureVerdict): bool =
  a.auditOpen and viewerSessionId != ""

pure def recordRead(a: DisclosureAudit, viewerSessionId: str, verdict: DisclosureVerdict): DisclosureAudit =
  match verdict {
    | FullDisclosure => { ...a, totalReads: a.totalReads + 1, fullCount: a.fullCount + 1 }
    | RedactedDisclosure => { ...a, totalReads: a.totalReads + 1, redactedCount: a.redactedCount + 1 }
    | NoDisclosure => { ...a, totalReads: a.totalReads + 1, withheldCount: a.withheldCount + 1 }
  }

pure def canCloseAudit(a: DisclosureAudit): bool =
  a.auditOpen

pure def closeAudit(a: DisclosureAudit): DisclosureAudit = {
  ...a,
  auditOpen: false
}

pure def alwaysAuditCountsBalanced(a: DisclosureAudit): bool =
  a.totalReads >= 0 and a.fullCount >= 0 and a.redactedCount >= 0 and a.withheldCount >= 0 and
  a.fullCount + a.redactedCount + a.withheldCount == a.totalReads

pure def stepAuditMonotonic(before: DisclosureAudit, after: DisclosureAudit): bool =
  after.totalReads >= before.totalReads and
  after.fullCount >= before.fullCount and
  after.redactedCount >= before.redactedCount and
  after.withheldCount >= before.withheldCount and
  (not(before.auditOpen) implies not(after.auditOpen))

pure def sometimesAllVerdictsObserved(a: DisclosureAudit): bool =
  not(a.auditOpen) and a.fullCount >= 1 and a.redactedCount >= 1 and a.withheldCount >= 1

pure val viewerSessionIdValues = Set("", "sess-1", "sess-2")
pure val eval_witness_sometimesAllVerdictsObserved = (("recordRead", "sess-1", FullDisclosure), ("recordRead", "sess-1", RedactedDisclosure), ("recordRead", "sess-2", NoDisclosure), "closeAudit")
```

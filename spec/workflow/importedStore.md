# Imported workflow store

A workflow store can import saved workflows, their captured revisions,
their runs and hosted digest sources from the database's `workflow`
schema into the `workflow_*` tables ([admission](./admission.md),
[lifecycle](./lifecycle.md), [hosted digests](./hostedDigest.md)). When
the service opens on a database that holds `workflow` schema tables, it
imports what it can run once, and reports what it did not carry.

## Story: Import saved workflows and run history once

> As the owner, I want saved workflows, schedules, digest loops, their
> sources and run history from the source workflow store to be imported
> once, never over anything I saved since, and to see which workflows
> could not be carried.

### The source workflow store is imported once, in one commit, and never again

When the service opens and holds no import receipt for its agent, it reads
the source store's rows of that agent; rows quarantined under no agent are
never read. No source store means nothing to import and no receipt. A
readable source store is imported in one commit that also keeps an import
receipt naming when it ran, how many workflows, runs and sources it
carried, and each workflow it did not carry, with why. Once that receipt
is kept the source store is never read again, and the import never changes
or removes it. A source store that cannot be read, or an import whose
commit fails, writes nothing and keeps no receipt, so the next start
imports again from the same store; the service still opens. Nothing
already in the workflow tables is changed by the import. The workflow
status the service answers carries the kept receipt.

```quint
type SourceStore = SourceAbsent | SourceReadable | SourceUnreadable
type ImportReceipt = NoImportReceipt | ImportReceiptKept
type StoreImport = NothingToImport | ImportSourceStore | KeepImported | ImportAtNextStart
pure def storeImport(receipt: ImportReceipt, source: SourceStore): StoreImport =
  if (receipt == ImportReceiptKept) KeepImported
  else if (source == SourceAbsent) NothingToImport
  else if (source == SourceReadable) ImportSourceStore
  else ImportAtNextStart
pure def importSettled(committed: bool): ImportReceipt = if (committed) ImportReceiptKept else NoImportReceipt
pure def lawAnImportedStoreIsNeverReadAgain(source: SourceStore): bool = storeImport(ImportReceiptKept, source) == KeepImported
pure def lawAnUnreadableStoreIsImportedLater(receipt: ImportReceipt): bool =
  receipt == NoImportReceipt implies storeImport(receipt, SourceUnreadable) == ImportAtNextStart
pure def lawAFailedCommitKeepsNoReceipt(source: SourceStore): bool =
  storeImport(importSettled(false), source) != KeepImported
```

### A saved workflow comes back with its reviewed steps or digest preset, and on only where allowed

A saved workflow with reviewed phone steps that validate comes back as a
typed workflow with the same ID, name, description, steps, trigger and
times, and with each distinct reviewed version as its revision history,
oldest first. A saved digest loop whose preset validates and whose source
was carried at the revision it reviewed comes back as a digest with the
same preset and source. Any other saved workflow is not carried and is
named in the import receipt: one written as raw workflow code, one whose
steps or preset do not validate, one whose source is missing or changed,
and one whose ID is already taken. A carried workflow is on only when it
was on before, was not removed, and is a digest whose preset is enabled
or a typed workflow with a time trigger; otherwise it comes back off, and
a digest that comes back off says so in its preset. A removed workflow
comes back removed, and the service clears its schedule before it can be
restored. Version numbers start from 1.

```quint
type SourceForm = SourceTyped | SourceDigest | SourceCode
type CarriedAs = CarriedTyped | CarriedDigest | NotCarried
pure def carriedAs(form: SourceForm, validates: bool, sourceFound: bool, idTaken: bool): CarriedAs =
  if (idTaken or not(validates)) NotCarried
  else match form {
    | SourceTyped => CarriedTyped
    | SourceDigest => if (sourceFound) CarriedDigest else NotCarried
    | SourceCode => NotCarried
  }
pure def carriedActive(carried: CarriedAs, active: bool, removed: bool, timed: bool, presetOn: bool): bool =
  active and not(removed) and match carried {
    | CarriedTyped => timed
    | CarriedDigest => presetOn
    | NotCarried => false
  }
pure def lawSourceCodeIsNeverCarried(validates: bool, sourceFound: bool, idTaken: bool): bool =
  carriedAs(SourceCode, validates, sourceFound, idTaken) == NotCarried
pure def lawATakenIdIsNeverWrittenOver(form: SourceForm, validates: bool, sourceFound: bool): bool =
  carriedAs(form, validates, sourceFound, true) == NotCarried
pure def lawAnImportNeverTurnsOnAWorkflowThatWasOff(carried: CarriedAs, removed: bool, timed: bool, presetOn: bool): bool =
  not(carriedActive(carried, false, removed, timed, presetOn))
pure def lawARemovedWorkflowComesBackOff(carried: CarriedAs, active: bool, timed: bool, presetOn: bool): bool =
  not(carriedActive(carried, active, true, timed, presetOn))
pure def lawAManualTypedWorkflowComesBackOff(active: bool, removed: bool, presetOn: bool): bool =
  not(carriedActive(CarriedTyped, active, removed, false, presetOn))
```

### Imported runs come back as finished history, and an unfinished run never continues

Each run of a carried workflow comes back with its ID, status, input,
output, error, events and times, and the version it ran when the source
store names one this import carried, else the carried workflow's current
version. A run that had not finished comes back cancelled, saying the
import stopped it before it finished and that it will not run later; it
is never resumed, retried or approved. Runs of a workflow that was not
carried are not imported, nor is a run whose ID is already taken.
Digest sources come back with their ID, revision, text, freshness window
and revocation, any revocation mark included; digest results already
delivered to a phone, and the phone's delivery cursors, are not carried.

```quint
type SourceRun = SourceRunFinished | SourceRunUnfinished
type ImportedRun = KeptFinished | StoppedOnImport | RunNotImported
pure def importedRun(sourceRun: SourceRun, workflowCarried: bool, idTaken: bool): ImportedRun =
  if (not(workflowCarried) or idTaken) RunNotImported
  else if (sourceRun == SourceRunFinished) KeptFinished
  else StoppedOnImport
pure def lawAnUnfinishedSourceRunNeverContinues(workflowCarried: bool, idTaken: bool): bool =
  importedRun(SourceRunUnfinished, workflowCarried, idTaken) != KeptFinished
pure def lawRunsFollowTheirWorkflow(sourceRun: SourceRun, idTaken: bool): bool = importedRun(sourceRun, false, idTaken) == RunNotImported
pure def lawATakenRunIdIsNeverWrittenOver(sourceRun: SourceRun, workflowCarried: bool): bool = importedRun(sourceRun, workflowCarried, true) == RunNotImported
```

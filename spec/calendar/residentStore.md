# Resident calendar store

The agent's own resident calendar keeps one document Calendar per
account: its series rows, overrides and exclusions
([event and series scope](./seriesScope.md)). A resident calendar can also
import a flat list of event records for an account into its series rows.

## Story: Import saved flat resident calendar events

> As the owner, I want flat resident calendar events saved for my account
> to be imported into series rows once, exactly, and never to overwrite
> what I saved since.

### Saved flat events are imported once, exactly, and never over the series rows

When the account's series rows have never been saved, the agent reads
the flat record of that account's resident events. A valid record
becomes the series rows with the same events, each a one-off row with
its title, notes, location, start, end, all-day flag and zone, and with
its provider version as its revision, so a change reviewed against the
source event still binds. Its replay keys come along, so a retried
change answers as before. The rows get a revision one past the flat
record's, and an import receipt naming the source format, its revision,
its SHA-256 and the number of events. No flat record means an empty
calendar. A flat record that cannot be read or validated, or that
holds an event the rows cannot keep exactly, makes the calendar
unavailable for review and never starts an empty one. The rows and the
receipt are one write: once they are saved, the flat record is never
read again, and it is never changed or removed. A crash before that
write leaves nothing saved, and the next read imports again from the same
record to the same rows.

```quint
type ResidentSource = SourceAbsent | SourceValid | SourceInvalid | SourceUnreadable
type ResidentHolds = NothingSaved | SavedRows
type ResidentImport = StartEmpty | ImportSource | KeepRows | ImportNeedsReview
pure def residentImport(holds: ResidentHolds, source: ResidentSource): ResidentImport =
  if (holds == SavedRows) KeepRows
  else if (source == SourceAbsent) StartEmpty
  else if (source == SourceValid) ImportSource
  else ImportNeedsReview
pure def residentImportedRevision(sourceRevision: int): int = sourceRevision + 1
pure def residentImportSettled(rowsSaved: bool, receiptReadBack: bool): bool = rowsSaved or receiptReadBack
pure val sourceRevisionValues = Set(0, 3)
pure def lawImportNeverOverwritesTheRows(source: ResidentSource): bool = residentImport(SavedRows, source) == KeepRows
pure def lawBrokenSourceNeverStartsEmpty(holds: ResidentHolds): bool =
  residentImport(holds, SourceInvalid) != StartEmpty and residentImport(holds, SourceUnreadable) != StartEmpty
pure def lawImportedRevisionAdvances(sourceRevision: int): bool = residentImportedRevision(sourceRevision) > sourceRevision
pure def lawUnsavedImportIsNotSettled(receiptReadBack: bool): bool = residentImportSettled(false, receiptReadBack) == receiptReadBack
```

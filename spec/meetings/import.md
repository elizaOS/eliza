# Bounded cloud import and transcript retrieval

## Story: Enforce byte limits, atomic validation before media persistence, and bounded transcript windows

> As the owner, importing a completed Zoom cloud meeting enforces strict per-file and total byte limits and validates the canonical artifact before writing any bytes to the media store; retrieving a transcript always returns a bounded segment/character window rather than dumping unbounded text into context.

### Transcript retrieval windows stay strictly bounded in segment count and character budget

Any retrieval request is normalized to a non-negative offset, a bounded segment limit (`1..maxAllowedLimit`), and a bounded character budget (`1..maxAllowedChars`). The returned count never exceeds either the requested limit or the remaining segments.

```quint
type TranscriptWindow = { offset: int, limit: int, maxChars: int, returnedSegments: int, hasMore: bool }

pure def clampInt(value: int, low: int, high: int): int =
  if (value < low) low else if (value > high) high else value

pure def computeTranscriptWindow(
  totalSegments: int,
  requestedOffset: int,
  requestedLimit: int,
  maxAllowedLimit: int,
  requestedMaxChars: int,
  maxAllowedChars: int
): TranscriptWindow = {
  val safeTotal = if (totalSegments < 0) 0 else totalSegments
  val safeMaxLimit = if (maxAllowedLimit < 1) 1 else maxAllowedLimit
  val safeMaxChars = if (maxAllowedChars < 1) 1 else maxAllowedChars
  val offset = clampInt(requestedOffset, 0, safeTotal)
  val limit = clampInt(requestedLimit, 1, safeMaxLimit)
  val maxChars = clampInt(requestedMaxChars, 1, safeMaxChars)
  val available = safeTotal - offset
  val returned = if (available < limit) available else limit
  {
    offset: offset,
    limit: limit,
    maxChars: maxChars,
    returnedSegments: returned,
    hasMore: offset + returned < safeTotal
  }
}

pure def lawWindowAlwaysBounded(
  totalSegments: int,
  requestedOffset: int,
  requestedLimit: int,
  maxAllowedLimit: int,
  requestedMaxChars: int,
  maxAllowedChars: int
): bool = {
  val w = computeTranscriptWindow(totalSegments, requestedOffset, requestedLimit, maxAllowedLimit, requestedMaxChars, maxAllowedChars)
  val safeTotal = if (totalSegments < 0) 0 else totalSegments
  val safeMaxLimit = if (maxAllowedLimit < 1) 1 else maxAllowedLimit
  val safeMaxChars = if (maxAllowedChars < 1) 1 else maxAllowedChars
  w.offset >= 0 and w.offset <= safeTotal and
  w.limit >= 1 and w.limit <= safeMaxLimit and
  w.maxChars >= 1 and w.maxChars <= safeMaxChars and
  w.returnedSegments >= 0 and w.returnedSegments <= w.limit and
  w.offset + w.returnedSegments <= safeTotal
}
```

### Cloud import stages remote downloads within byte budgets and persists media only after artifact validation succeeds

Downloads accumulate bytes strictly within both `maxFileBytes` and `maxTotalBytes`. No media file is persisted to disk until the assembled `MeetingArtifact` passes validation. Discovered by the proof: outside `ImportPersisted`, zero files are persisted so a failed validation can never leave previously persisted files behind. Once complete or failed, the import job is immutable.

```quint
type ImportPhase = ImportIdle | ImportDownloading | ImportValidated | ImportPersisted | ImportFailed

type CloudImportJob = {
  phase: ImportPhase,
  maxFileBytes: int,
  maxTotalBytes: int,
  downloadedBytes: int,
  stagedFiles: int,
  persistedFiles: int,
  artifactValid: bool
}

pure val initial: CloudImportJob = {
  phase: ImportIdle,
  maxFileBytes: 4,
  maxTotalBytes: 6,
  downloadedBytes: 0,
  stagedFiles: 0,
  persistedFiles: 0,
  artifactValid: false
}

pure def canBeginImport(j: CloudImportJob, maxFile: int, maxTotal: int): bool =
  j.phase == ImportIdle and maxFile > 0 and maxTotal > 0 and maxFile <= maxTotal

pure def beginImport(j: CloudImportJob, maxFile: int, maxTotal: int): CloudImportJob = {
  ...j,
  phase: ImportDownloading,
  maxFileBytes: maxFile,
  maxTotalBytes: maxTotal,
  downloadedBytes: 0,
  stagedFiles: 0,
  persistedFiles: 0,
  artifactValid: false
}

pure def canStageDownload(j: CloudImportJob, fileBytes: int): bool =
  j.phase == ImportDownloading and fileBytes >= 0 and
  fileBytes <= j.maxFileBytes and
  j.downloadedBytes + fileBytes <= j.maxTotalBytes

pure def stageDownload(j: CloudImportJob, fileBytes: int): CloudImportJob = {
  ...j,
  downloadedBytes: j.downloadedBytes + fileBytes,
  stagedFiles: j.stagedFiles + 1
}

pure def canValidateArtifact(j: CloudImportJob, valid: bool): bool =
  j.phase == ImportDownloading

pure def validateArtifact(j: CloudImportJob, valid: bool): CloudImportJob =
  if (valid) { ...j, phase: ImportValidated, artifactValid: true }
  else { ...j, phase: ImportFailed, artifactValid: false }

pure def canPersistStagedMedia(j: CloudImportJob): bool =
  j.phase == ImportValidated and j.artifactValid

pure def persistStagedMedia(j: CloudImportJob): CloudImportJob = {
  ...j,
  phase: ImportPersisted,
  persistedFiles: j.stagedFiles
}

pure def canFailImport(j: CloudImportJob): bool =
  j.phase == ImportDownloading

pure def failImport(j: CloudImportJob): CloudImportJob = {
  ...j,
  phase: ImportFailed
}

pure def alwaysBytesWithinBudget(j: CloudImportJob): bool =
  j.maxFileBytes > 0 and j.maxTotalBytes >= j.maxFileBytes and
  j.downloadedBytes >= 0 and j.downloadedBytes <= j.maxTotalBytes and
  j.stagedFiles >= 0 and j.persistedFiles >= 0 and j.persistedFiles <= j.stagedFiles

pure def alwaysNoPersistenceBeforeValidation(j: CloudImportJob): bool =
  (j.persistedFiles > 0 or j.phase == ImportPersisted) implies j.artifactValid

pure def alwaysPersistedOnlyAfterPersistPhase(j: CloudImportJob): bool =
  j.phase != ImportPersisted implies j.persistedFiles == 0

pure def stepTerminalImportImmutable(before: CloudImportJob, after: CloudImportJob): bool =
  (before.phase == ImportPersisted or before.phase == ImportFailed) implies before == after

pure def sometimesImportPersisted(j: CloudImportJob): bool =
  j.phase == ImportPersisted and j.persistedFiles >= 1

pure def sometimesInvalidArtifactPreventsPersistence(j: CloudImportJob): bool =
  j.phase == ImportFailed and j.stagedFiles >= 1 and j.persistedFiles == 0

pure val maxFileValues = Set(0, 3, 4)
pure val maxTotalValues = Set(0, 2, 6)
pure val fileBytesValues = Set(-1, 2, 3, 5)
pure val eval_witness_sometimesImportPersisted = (("beginImport", 4, 6), ("stageDownload", 3), ("validateArtifact", true), "persistStagedMedia")
pure val eval_witness_sometimesInvalidArtifactPreventsPersistence = (("beginImport", 4, 6), ("stageDownload", 3), ("validateArtifact", false))
```

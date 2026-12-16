# iMessage Delivery

Outbound message chunking, attachment staging, receipt accounting, and staging cleanup for native macOS Messages and hosted Blooio transports.

## Story: Stage outbound attachments before sending and preserve partial-delivery receipts

> As an iMessage sender, I want every attachment validated and bounded before the first chunk goes out, partial deliveries to retain their confirmed receipts, and staged temporary files always cleaned up.

### Outbound jobs start idle and accept only valid non-empty sends within transport rules

A delivery job starts idle and accepts a non-empty plan of text chunks and/or attachments with a positive byte cap up to 50 MiB. Blooio jobs reject outbound attachments because Blooio does not accept local attachment uploads here. Jobs with attachments enter staging first; text-only jobs move straight to sending.

```quint
type TransportKind = NativeTransport | BlooioTransport
type DeliveryPhase = IdlePhase | StagingPhase | SendingPhase | DeliveredPhase | PartialPhase | FailedPhase
type DeliveryJob = { phase: DeliveryPhase, transport: TransportKind, plannedChunks: int, sentChunks: int, plannedMedia: int, stagedMedia: int, sentMedia: int, stagedBytes: int, maxBytes: int, receipts: int, cleanupComplete: bool }
pure val MAX_ATTACHMENT_BYTES = 52428800
pure val initial: DeliveryJob = { phase: IdlePhase, transport: NativeTransport, plannedChunks: 0, sentChunks: 0, plannedMedia: 0, stagedMedia: 0, sentMedia: 0, stagedBytes: 0, maxBytes: MAX_ATTACHMENT_BYTES, receipts: 0, cleanupComplete: true }
pure val plannedChunksValues = Set(0, 1, 2)
pure val plannedMediaValues = Set(0, 1, 2)
pure val maxBytesValues = Set(0, 1024, 2048)
pure val byteSizeValues = Set(0, 512, 1024, 4096)
pure def canBeginDelivery(s: DeliveryJob, transport: TransportKind, plannedChunks: int, plannedMedia: int, maxBytes: int): bool = s.phase == IdlePhase and plannedChunks >= 0 and plannedMedia >= 0 and (plannedChunks > 0 or plannedMedia > 0) and (transport != BlooioTransport or plannedMedia == 0) and maxBytes > 0 and maxBytes <= MAX_ATTACHMENT_BYTES
pure def beginDelivery(s: DeliveryJob, transport: TransportKind, plannedChunks: int, plannedMedia: int, maxBytes: int): DeliveryJob = { phase: if (plannedMedia > 0) StagingPhase else SendingPhase, transport: transport, plannedChunks: plannedChunks, sentChunks: 0, plannedMedia: plannedMedia, stagedMedia: 0, sentMedia: 0, stagedBytes: 0, maxBytes: maxBytes, receipts: 0, cleanupComplete: plannedMedia == 0 }
pure val eval_refuse_canBeginDelivery = { transport: BlooioTransport, plannedChunks: 1, plannedMedia: 1, maxBytes: 1024 }
```

### Every attachment must be validated and bounded before the first chunk is sent

Each planned attachment must be non-empty and keep cumulative staged bytes within the job's byte cap. Once all planned attachments are staged, the job transitions to sending. A staging failure aborts the job before any external message or attachment is sent.

```quint
pure def canStageAttachment(s: DeliveryJob, byteSize: int): bool = s.phase == StagingPhase and s.stagedMedia < s.plannedMedia and byteSize > 0 and s.stagedBytes + byteSize <= s.maxBytes
pure def stageAttachment(s: DeliveryJob, byteSize: int): DeliveryJob = { ...s, phase: if (s.stagedMedia + 1 == s.plannedMedia) SendingPhase else StagingPhase, stagedMedia: s.stagedMedia + 1, stagedBytes: s.stagedBytes + byteSize, cleanupComplete: false }
pure def canFailStaging(s: DeliveryJob): bool = s.phase == StagingPhase
pure def failStaging(s: DeliveryJob): DeliveryJob = { ...s, phase: FailedPhase }
pure val eval_refuse_canStageAttachment = { byteSize: 0 }
```

### Chunks and staged attachments send sequentially and record confirmed receipts

Text chunks send first, followed by staged attachments, each incrementing the confirmed receipt count by one. Completing every planned chunk and attachment marks the job delivered. A send failure after at least one confirmed receipt marks the job partially delivered so callers do not blindly retry; a failure with zero receipts marks it failed.

```quint
pure def canSendNextChunk(s: DeliveryJob): bool = s.phase == SendingPhase and s.sentChunks < s.plannedChunks
pure def sendNextChunk(s: DeliveryJob): DeliveryJob = { ...s, phase: if (s.sentChunks + 1 == s.plannedChunks and s.sentMedia == s.plannedMedia) DeliveredPhase else SendingPhase, sentChunks: s.sentChunks + 1, receipts: s.receipts + 1 }
pure def canSendNextAttachment(s: DeliveryJob): bool = s.phase == SendingPhase and s.sentChunks == s.plannedChunks and s.sentMedia < s.plannedMedia
pure def sendNextAttachment(s: DeliveryJob): DeliveryJob = { ...s, phase: if (s.sentMedia + 1 == s.plannedMedia) DeliveredPhase else SendingPhase, sentMedia: s.sentMedia + 1, receipts: s.receipts + 1 }
pure def canRecordSendFailure(s: DeliveryJob): bool = s.phase == SendingPhase
pure def recordSendFailure(s: DeliveryJob): DeliveryJob = { ...s, phase: if (s.receipts > 0) PartialPhase else FailedPhase }
```

### Temporary staging directories are always cleaned up on completion or failure

Once a job with staged media reaches delivered, partially delivered, or failed status, cleanup removes all staged files and zeros staged bytes while preserving the delivery outcome and receipts.

```quint
pure def canCleanupStaging(s: DeliveryJob): bool = (s.phase == DeliveredPhase or s.phase == PartialPhase or s.phase == FailedPhase) and not(s.cleanupComplete)
pure def cleanupStaging(s: DeliveryJob): DeliveryJob = { ...s, stagedMedia: 0, stagedBytes: 0, cleanupComplete: true }
```

### Delivery invariants enforce staging order, Blooio media exclusion, and receipt integrity

No chunk or attachment is sent before staging completes, Blooio never stages or sends media, partial delivery always carries at least one confirmed receipt, failed delivery carries zero receipts, receipts never decrease, and cleanup clears all staged files.

```quint
pure def alwaysDeliveryCountsValid(s: DeliveryJob): bool = s.plannedChunks >= 0 and s.sentChunks >= 0 and s.sentChunks <= s.plannedChunks and s.plannedMedia >= 0 and s.stagedMedia >= 0 and s.stagedMedia <= s.plannedMedia and s.sentMedia >= 0 and s.sentMedia <= s.plannedMedia and s.stagedBytes >= 0 and s.maxBytes > 0 and s.maxBytes <= MAX_ATTACHMENT_BYTES and s.stagedBytes <= s.maxBytes and s.receipts == s.sentChunks + s.sentMedia
pure def alwaysNoDeliveryBeforeStaging(s: DeliveryJob): bool = (s.sentChunks > 0 or s.sentMedia > 0) implies (s.phase != IdlePhase and s.phase != StagingPhase)
pure def alwaysAllMediaStagedBeforeSending(s: DeliveryJob): bool = s.phase == SendingPhase implies s.stagedMedia == s.plannedMedia
pure def alwaysBlooioNeverSendsMedia(s: DeliveryJob): bool = s.transport == BlooioTransport implies (s.plannedMedia == 0 and s.stagedMedia == 0 and s.sentMedia == 0)
pure def alwaysPartialHasReceipts(s: DeliveryJob): bool = s.phase == PartialPhase implies s.receipts > 0
pure def alwaysFailedHasZeroReceipts(s: DeliveryJob): bool = s.phase == FailedPhase implies s.receipts == 0
pure def alwaysDeliveredSentEverything(s: DeliveryJob): bool = s.phase == DeliveredPhase implies (s.sentChunks == s.plannedChunks and s.sentMedia == s.plannedMedia and s.receipts > 0)
pure def alwaysIdleClean(s: DeliveryJob): bool = s.phase == IdlePhase implies (s.plannedChunks == 0 and s.plannedMedia == 0 and s.stagedMedia == 0 and s.stagedBytes == 0 and s.sentChunks == 0 and s.sentMedia == 0 and s.receipts == 0 and s.cleanupComplete)
pure def alwaysCleanupReleasesFiles(s: DeliveryJob): bool = s.cleanupComplete implies (s.stagedMedia == 0 and s.stagedBytes == 0)
pure def stepReceiptsNeverDecrease(before: DeliveryJob, after: DeliveryJob): bool = after.receipts >= before.receipts
pure def sometimesDeliveredWithMedia(s: DeliveryJob): bool = s.phase == DeliveredPhase and s.sentMedia > 0 and s.cleanupComplete
pure def sometimesPartialDelivery(s: DeliveryJob): bool = s.phase == PartialPhase and s.receipts > 0 and s.cleanupComplete
pure def sometimesFailedStagingCleaned(s: DeliveryJob): bool = s.phase == FailedPhase and s.receipts == 0 and s.cleanupComplete
pure def sometimesBlooioDelivered(s: DeliveryJob): bool = s.phase == DeliveredPhase and s.transport == BlooioTransport and s.receipts > 0
pure val eval_witness_sometimesDeliveredWithMedia = (("beginDelivery", NativeTransport, 1, 1, 1024), ("stageAttachment", 512), "sendNextChunk", "sendNextAttachment", "cleanupStaging")
pure val eval_witness_sometimesPartialDelivery = (("beginDelivery", NativeTransport, 2, 1, 1024), ("stageAttachment", 512), "sendNextChunk", "recordSendFailure", "cleanupStaging")
pure val eval_witness_sometimesFailedStagingCleaned = (("beginDelivery", NativeTransport, 1, 1, 1024), "failStaging", "cleanupStaging")
pure val eval_witness_sometimesBlooioDelivered = (("beginDelivery", BlooioTransport, 1, 0, 1024), "sendNextChunk")
```

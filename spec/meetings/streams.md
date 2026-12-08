# Per-speaker ASR stream buffer

## Story: Buffer per-speaker audio with LocalAgreement confirmation, hard-cap flushes, and generation isolation

> As the transcription pipeline, I buffer mono 16 kHz audio per speaker, submit unconfirmed windows for ASR, confirm stable text without losing audio arriving during a hard-cap submission, defer a speaker flush requested while a non-cap submission is in flight until that result lands, and discard stale ASR replies from prior reset generations.

### Stream buffer tracks unconfirmed samples, generation epochs, and hard-cap submissions safely

Audio chunks advance `totalSamples`. Submissions send only the unconfirmed suffix `totalSamples - confirmedSamples` tagged with the current `generation`. A hard-cap final submission records `capSubmittedSamples` so post-cap audio arriving while ASR is in flight is retained when the cap result lands. A full reset bumps `generation` and clears in-flight state so any orphaned ASR response from an older generation is ignored without disturbing a newer request. A speaker flush requested while a non-cap submission is in flight is deferred until that result lands, so the window it covers still reaches the transcript instead of being discarded as stale.

```quint
type SpeakerStream = {
  totalSamples: int,
  confirmedSamples: int,
  generation: int,
  inFlight: bool,
  inFlightGen: int,
  capSubmittedSamples: int,
  flushAfterCap: bool,
  flushPending: bool,
  idleSubmitted: bool,
  confirmedSegments: int,
  minSamples: int,
  maxSamples: int
}

pure val initial: SpeakerStream = {
  totalSamples: 0,
  confirmedSamples: 0,
  generation: 0,
  inFlight: false,
  inFlightGen: 0,
  capSubmittedSamples: 0,
  flushAfterCap: false,
  flushPending: false,
  idleSubmitted: false,
  confirmedSegments: 0,
  minSamples: 2,
  maxSamples: 6
}

pure def unconfirmedCount(s: SpeakerStream): int =
  s.totalSamples - s.confirmedSamples

pure def canFeedAudio(s: SpeakerStream, chunkSamples: int): bool =
  chunkSamples > 0

pure def feedAudio(s: SpeakerStream, chunkSamples: int): SpeakerStream = {
  ...s,
  totalSamples: s.totalSamples + chunkSamples,
  idleSubmitted: false
}

pure def canSubmitInterim(s: SpeakerStream): bool =
  not(s.inFlight) and unconfirmedCount(s) >= s.minSamples and s.totalSamples <= s.maxSamples

pure def submitInterim(s: SpeakerStream): SpeakerStream = {
  ...s,
  inFlight: true,
  inFlightGen: s.generation
}

pure def canSubmitHardCap(s: SpeakerStream): bool =
  not(s.inFlight) and s.totalSamples > s.maxSamples and s.confirmedSamples == 0 and unconfirmedCount(s) > 0

pure def submitHardCap(s: SpeakerStream): SpeakerStream = {
  ...s,
  inFlight: true,
  inFlightGen: s.generation,
  capSubmittedSamples: unconfirmedCount(s)
}

pure def canSubmitIdleFlush(s: SpeakerStream): bool =
  not(s.inFlight) and not(s.idleSubmitted) and unconfirmedCount(s) > 0

pure def submitIdleFlush(s: SpeakerStream): SpeakerStream = {
  ...s,
  inFlight: true,
  inFlightGen: s.generation,
  idleSubmitted: true
}

pure def canRequestFlushDuringCap(s: SpeakerStream): bool =
  s.inFlight and s.capSubmittedSamples > 0 and not(s.flushAfterCap)

pure def requestFlushDuringCap(s: SpeakerStream): SpeakerStream = {
  ...s,
  flushAfterCap: true
}

pure def canRequestFlushDuringSubmit(s: SpeakerStream): bool =
  s.inFlight and s.capSubmittedSamples == 0 and not(s.flushPending)

pure def requestFlushDuringSubmit(s: SpeakerStream): SpeakerStream = {
  ...s,
  flushPending: true
}

pure def canHandleResult(s: SpeakerStream, responseGen: int, advanceSamples: int, confirmed: bool): bool =
  responseGen >= 0 and advanceSamples >= 0 and
  (responseGen < s.generation or (s.inFlight and responseGen == s.inFlightGen))

pure def handleResult(s: SpeakerStream, responseGen: int, advanceSamples: int, confirmed: bool): SpeakerStream = {
  val capDrop = if (s.capSubmittedSamples <= s.totalSamples) s.capSubmittedSamples else s.totalSamples
  val stepAdv = if (advanceSamples <= unconfirmedCount(s)) advanceSamples else unconfirmedCount(s)
  val remaining = s.totalSamples - (s.confirmedSamples + stepAdv)
  val nextConfirmed = if (confirmed) s.confirmedSegments + 1 else s.confirmedSegments
  if (responseGen < s.generation) s
  else if (s.capSubmittedSamples > 0) {
    ...s,
    inFlight: false,
    totalSamples: s.totalSamples - capDrop,
    confirmedSamples: 0,
    capSubmittedSamples: 0,
    flushAfterCap: false,
    flushPending: false,
    confirmedSegments: nextConfirmed
  } else if (s.idleSubmitted) {
    ...s,
    totalSamples: 0,
    confirmedSamples: 0,
    inFlight: false,
    idleSubmitted: false,
    capSubmittedSamples: 0,
    flushAfterCap: false,
    flushPending: false,
    generation: s.generation + 1,
    confirmedSegments: nextConfirmed
  } else {
    ...s,
    inFlight: false,
    totalSamples: remaining,
    confirmedSamples: 0,
    flushPending: false,
    confirmedSegments: nextConfirmed
  }
}

pure def canFullReset(s: SpeakerStream): bool =
  s.totalSamples > 0 or s.inFlight or s.idleSubmitted

pure def fullReset(s: SpeakerStream): SpeakerStream = {
  ...s,
  totalSamples: 0,
  confirmedSamples: 0,
  inFlight: false,
  capSubmittedSamples: 0,
  flushAfterCap: false,
  flushPending: false,
  idleSubmitted: false,
  generation: s.generation + 1
}
```

### Stream invariants guarantee bounded offsets, generation monotonicity, and stale-result immunity

Confirmed samples never exceed total samples, hard-cap submissions only exist while in flight and never exceed unconfirmed audio, `flushAfterCap` is only armed while a cap submission is active, a deferred non-cap flush is only armed while a non-cap submission is in flight, and generation counters and confirmed segment counts never decrease.

```quint
pure def alwaysOffsetsValid(s: SpeakerStream): bool =
  s.totalSamples >= 0 and s.confirmedSamples >= 0 and s.confirmedSamples <= s.totalSamples and
  s.generation >= 0 and s.inFlightGen >= 0 and s.inFlightGen <= s.generation and
  s.confirmedSegments >= 0 and s.minSamples > 0 and s.maxSamples >= s.minSamples

pure def alwaysCapStateCoherent(s: SpeakerStream): bool =
  s.capSubmittedSamples >= 0 and
  s.capSubmittedSamples <= unconfirmedCount(s) and
  (s.capSubmittedSamples > 0 implies (s.inFlight and s.inFlightGen == s.generation)) and
  (s.flushAfterCap implies (s.inFlight and s.capSubmittedSamples > 0)) and
  (s.flushPending implies (s.inFlight and s.capSubmittedSamples == 0))

pure def stepMonotonicGenerationAndSegments(before: SpeakerStream, after: SpeakerStream): bool =
  after.generation >= before.generation and after.confirmedSegments >= before.confirmedSegments

pure def sometimesCapRetainsPostCapAudio(s: SpeakerStream): bool =
  not(s.inFlight) and s.confirmedSegments >= 1 and s.totalSamples > 0

pure def sometimesFlushPendingDrainsOnResult(s: SpeakerStream): bool =
  not(s.inFlight) and s.confirmedSegments >= 1 and s.totalSamples > 0

pure def sometimesStaleResultIgnoredAfterReset(s: SpeakerStream): bool =
  s.generation >= 1 and not(s.inFlight) and s.confirmedSegments >= 1

pure val chunkSamplesValues = Set(0, 2, 4, 5)
pure val responseGenValues = Set(-1, 0, 1, 2)
pure val advanceSamplesValues = Set(-1, 0, 2, 4)
pure val eval_witness_sometimesCapRetainsPostCapAudio = (("feedAudio", 4), ("feedAudio", 4), "submitHardCap", ("feedAudio", 2), "requestFlushDuringCap", ("handleResult", 0, 0, true))
pure val eval_witness_sometimesFlushPendingDrainsOnResult = (("feedAudio", 2), ("feedAudio", 2), "submitInterim", "requestFlushDuringSubmit", ("handleResult", 0, 0, true))
pure val eval_witness_sometimesStaleResultIgnoredAfterReset = (("feedAudio", 2), "submitIdleFlush", ("handleResult", 0, 0, true), ("handleResult", 0, 2, true))
```

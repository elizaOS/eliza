# Speech relay protocol

The wire protocol on the one socket of a minted speech session, and that
session's durable consent, windows and receipts. `relayStep`
answers one device frame or one provider or session edge; the shell sends
those frames before reading the next input. Each socket holds a `Relay`
value, while the generated `Session` machine owns the persisted lifecycle.
The device side is `spec/os/voice/cloudSpeech.md`. JSON, bytes, digests,
lengths, the id pattern and provider calls stay at the codec and shell
boundaries (`src/client/relay-frames.ts`, `packages/cloud-worker/src/services/speech-session.vibe`).
The speech profile's `realtimeUrl` is the provider's WebSocket base, such as
`wss://api.cartesia.ai`; the relay appends `/stt/turns/websocket` and
`/tts/websocket` to it.

## Story: Speak the relay protocol on one socket

> As a device connected to a minted speech session, I want one greeting that
> proves the session token, the audio format announced once, each utterance
> prepared once, its flushes and its end acknowledged in order, and every end
> of the socket named, so that I can tell an exhausted account from a bad
> token, an outage or my own mistake.

### The wire is version 1 with 16 kHz mono PCM16 and bounded frames

Control frames are JSON; device-to-relay control frames are at most 8192
UTF-8 bytes. The device sends
`{t: "hello", token, errorReasons?: true, extend?: true}` (token 1 to 6144
chars, no other key), `{t: "prepare" |
"finish" | "cancel", id}`, `{t: "tts", id, text, flush?}` (text 1 to 1024
chars, not blank), `{t: "stop"}`, and binary PCM16 LE chunks (even, 2 to 3200
bytes). The relay sends `{t: "ready", version: 1, sampleRate: 16000,
channels: 1, expiresAt}`, `{t: "stt", event: {type, transcript?}}`
(transcript at most 16384 chars), `{t: "tts_prepared" | "flush_complete" |
"complete", id}`, `{t: "extended", expiresAt}`, `{t: "error", code,
reason?}`, and binary `[1, idLength, id, PCM16]` with PCM even and at most
65536 bytes. An id matches `[A-Za-z0-9_-]{1,64}`. A device frame out of
these bounds, an uplink chunk that is not `validPcm` included, is a
`ClientViolation`.

```quint
import types.* from "../shared/types"
pure val relayVersion = 1
pure val relaySampleRate = 16000
pure val relayChannels = 1
pure val maxControlBytes = 8192
pure val maxHelloTokenChars: CharCount = 6144
pure val maxTtsTextChars: CharCount = 1024
pure val maxTranscriptChars: CharCount = 16384
pure val maxUplinkChunkBytes = 3200
pure val maxUtteranceIdChars = 64
pure val maxDownlinkPcmBytes = 65536
pure val helloDeadline: Millis = 5000
pure def validPcm(bytes: int, limit: int): bool = bytes > 0 and bytes % 2 == 0 and bytes <= limit
pure def validDownlinkAudio(idChars: int, pcmBytes: int): bool =
  idChars >= 1 and idChars <= maxUtteranceIdChars and validPcm(pcmBytes, maxDownlinkPcmBytes)
```

### A relay awaits a hello, opens, is live or has ended, and knows the stage of every utterance it has seen

While opening, the session admits the first window and opens the listening
link; its `stt` edges are held (at most 64, turn events only after
`connected`) and sent right after `ready`. Each utterance is open,
finishing, cancelled or done, and remembers whether audio was forwarded
since its last acknowledged flush. A live relay counts its windows, each
admitting 64 new utterance ids. The codec maps a checked device frame to its
input (the shell compares the token's digest) and each frame to its wire
form. Every step keeps a relay well formed.

```quint
type RelayPhase = RelayAwaitingHello | RelayOpening | RelayLive | RelayEnded
type UtteranceStage = UtteranceOpen | UtteranceFinishing | UtteranceCancelled | UtteranceDone
type Utterance = { id: str, stage: UtteranceStage, heard: bool }
type SttEventKind = SttConnected | StartOfTurn | TurnResumed | EndOfTurn | TranscriptUpdate | EagerEndOfTurn
type Shortfall = CreditsShort | AllowanceShort
type ProviderLink = ListeningLink | SpeakingLink
type RelayErrorCode = RelayUnauthorized | RelayProtocol | RelayUnavailable | RelayClosed
type RelayReason = NoRelayReason | FundingReason({ funding: Shortfall })
type ServerFrame =
  ReadyFrame | ExtendedFrame | SttFrame({ kind: SttEventKind })
  | PreparedFrame({ id: str }) | AudioFrame({ id: str }) | FlushedFrame({ id: str }) | CompleteFrame({ id: str })
  | ErrorFrame({ code: RelayErrorCode, reason: RelayReason }) | CloseFrame({ closeCode: int })
type Relay = { phase: RelayPhase, errorReasons: bool, extend: bool, sttConnected: bool, windows: int, pending: List[ServerFrame], utterances: List[Utterance] }
type RelayInput =
  ClientHello({ tokenMatches: bool, errorReasons: bool, extend: bool })
  | ClientPrepare({ id: str }) | ClientSpeak({ id: str, flush: bool }) | ClientFinish({ id: str }) | ClientCancel({ id: str })
  | ClientStop | ClientAudio | ClientViolation
  | HelloTimedOut | Admitted | WindowRenewed | ProviderStt({ kind: SttEventKind, transcriptChars: CharCount })
  | ProviderAudio({ id: str }) | ProviderFlushed({ id: str }) | ProviderCompleted({ id: str })
  | ProviderFailed | ProviderClosed({ link: ProviderLink }) | FundingRefused({ funding: Shortfall }) | CredentialRefused | SessionOver
type RelayAnswer = { relay: Relay, frames: List[ServerFrame] }
pure val maxPendingFrames = 64
pure val maxUtterancesPerWindow = 64
pure val relayAtUpgrade: Relay = { phase: RelayAwaitingHello, errorReasons: false, extend: false, sttConnected: false, windows: 0, pending: List(), utterances: List() }
pure def seen(r: Relay, id: str): bool = r.utterances.some(u => u.id == id)
pure def stageIs(r: Relay, id: str, stage: UtteranceStage): bool = r.utterances.some(u => u.id == id and u.stage == stage)
pure def heardOf(r: Relay, id: str): bool = r.utterances.some(u => u.id == id and u.heard)
pure def speaking(r: Relay, id: str): bool = stageIs(r, id, UtteranceOpen) or stageIs(r, id, UtteranceFinishing)
pure def withUtterance(r: Relay, id: str, stage: UtteranceStage): Relay =
  if (not(seen(r, id))) { ...r, utterances: r.utterances.append({ id: id, stage: stage, heard: false }) }
  else { ...r, utterances: r.utterances.listMap(u => if (u.id == id) { ...u, stage: stage } else u) }
pure def withHeard(r: Relay, id: str, heard: bool): Relay = { ...r, utterances: r.utterances.listMap(u => if (u.id == id) { ...u, heard: heard } else u) }
pure def roomFor(r: Relay, id: str): bool = seen(r, id) or r.utterances.length() < maxUtterancesPerWindow * r.windows
pure def quiet(r: Relay): RelayAnswer = { relay: r, frames: List() }
pure def answer(r: Relay, frame: ServerFrame): RelayAnswer = { relay: r, frames: List(frame) }
pure def isSttFrame(f: ServerFrame): bool = match f { | SttFrame(e) => true | _ => false }
pure def isTurnFrame(f: ServerFrame): bool = match f { | SttFrame(e) => e.kind != SttConnected | _ => false }
pure def relayWellFormed(r: Relay): bool =
  r.utterances.every(u => r.utterances.select(v => v.id == u.id).length() == 1)
  and (r.phase == RelayAwaitingHello implies (not(r.errorReasons) and not(r.extend) and not(r.sttConnected) and r.windows == 0 and r.utterances == List()))
  and (r.phase == RelayOpening implies (r.windows == 0 and r.utterances == List() and r.pending.length() <= maxPendingFrames))
  and r.pending.every(f => isSttFrame(f)) and (r.pending.some(f => isTurnFrame(f)) implies r.sttConnected)
  and (r.phase != RelayOpening implies r.pending == List())
  and (r.phase == RelayLive implies (r.windows >= 1 and r.utterances.length() <= maxUtterancesPerWindow * r.windows))
pure def lawStepKeepsTheRelayWellFormed(r: Relay, input: RelayInput): bool =
  relayWellFormed(relayAtUpgrade) and (relayWellFormed(r) implies relayWellFormed(relayStep(r, input).relay))
```

### Every end of a socket is one error and a close code for its cause, except a stop the device asked for, and only funding carries a reason

A live device's `stop` closes with 1000 and no error. Any other end sends
one `error`, then closes: `unauthorized` (4401) for a wrong token, no hello
within 5 s, or a refused credential; `unavailable` (4402) when funding
refused a window; `closed` (4410) when the session is over (deadline passed
unrenewed, owner revoked it, account deleting); `protocol` (1008) for a
frame that breaks the protocol, a budget or the id cap; `unavailable` (1008)
for a provider or service outage. An ended relay answers nothing. Only a
funding end carries a reason, `insufficient_credits` or (D19)
`allowance_exhausted`, and only to a hello that sent `errorReasons`.

```quint
pure val normalClose = 1000
pure val violationClose = 1008
pure val unauthorizedClose = 4401
pure val fundingClose = 4402
pure val sessionClosedClose = 4410
type EndCause = CauseUnauthorized | CauseProtocol | CauseOutage | CauseFunding({ funding: Shortfall }) | CauseSessionOver
pure def errorCodeOf(cause: EndCause): RelayErrorCode = match cause { | CauseUnauthorized => RelayUnauthorized | CauseProtocol => RelayProtocol | CauseSessionOver => RelayClosed | _ => RelayUnavailable }
pure def closeCodeOf(cause: EndCause): int = match cause { | CauseUnauthorized => unauthorizedClose | CauseFunding(f) => fundingClose | CauseSessionOver => sessionClosedClose | _ => violationClose }
pure def reasonShown(r: Relay, cause: EndCause): RelayReason =
  match cause { | CauseFunding(f) => if (r.errorReasons) FundingReason({ funding: f.funding }) else NoRelayReason | _ => NoRelayReason }
pure def endWith(r: Relay, cause: EndCause): RelayAnswer =
  { relay: { ...r, phase: RelayEnded, pending: List() }, frames: List(ErrorFrame({ code: errorCodeOf(cause), reason: reasonShown(r, cause) }), CloseFrame({ closeCode: closeCodeOf(cause) })) }
pure def isServerEnding(input: RelayInput): bool = match input { | FundingRefused(f) => true | CredentialRefused => true | SessionOver => true | ProviderFailed => true | _ => false }
pure def serverEnding(r: Relay, input: RelayInput): RelayAnswer = match input { | FundingRefused(f) => endWith(r, CauseFunding({ funding: f.funding }))
  | CredentialRefused => endWith(r, CauseUnauthorized) | SessionOver => endWith(r, CauseSessionOver) | ProviderFailed => endWith(r, CauseOutage) | _ => quiet(r) }
pure def isClientFrame(input: RelayInput): bool = match input { | ClientHello(h) => true | ClientPrepare(p) => true | ClientSpeak(p) => true
  | ClientFinish(p) => true | ClientCancel(p) => true | ClientStop => true | ClientAudio => true | ClientViolation => true | _ => false }
pure def isErrorFrame(f: ServerFrame): bool = match f { | ErrorFrame(e) => true | _ => false }
pure def isCloseFrame(f: ServerFrame): bool = match f { | CloseFrame(c) => true | _ => false }
pure def endsNow(r: Relay, a: RelayAnswer): bool = r.phase != RelayEnded and a.relay.phase == RelayEnded
pure def lawEveryEndIsOneErrorThenItsCloseOrAStop(r: Relay, input: RelayInput): bool = {
  val a = relayStep(r, input)
  val stopped = a.frames == List(CloseFrame({ closeCode: normalClose }))
  relayWellFormed(r) implies (
    (a.frames.some(f => isCloseFrame(f)) iff endsNow(r, a))
    and (stopped implies (input == ClientStop and r.phase == RelayLive))
    and (endsNow(r, a) implies (stopped or (a.frames.length() == 2 and isErrorFrame(a.frames.nthOr(0, ReadyFrame))
      and isCloseFrame(a.frames.nthOr(1, ReadyFrame)) and a.frames.nthOr(1, ReadyFrame) != CloseFrame({ closeCode: normalClose })))))
}
pure def hasReason(f: ServerFrame): bool = match f { | ErrorFrame(e) => e.reason != NoRelayReason | _ => false }
pure def isFundingRefusal(input: RelayInput): bool = match input { | FundingRefused(f) => true | _ => false }
pure def lawAReasonIsShownOnlyForFundingToAHelloThatAsked(r: Relay, input: RelayInput): bool =
  relayWellFormed(r) implies (relayStep(r, input).frames.some(f => hasReason(f)) implies (r.errorReasons and isFundingRefusal(input)))
pure def lawRefusedFundingClosesAsFundingNeverUnauthorized(r: Relay, funding: Shortfall): bool = {
  val a = relayStep(r, FundingRefused({ funding: funding }))
  r.phase != RelayEnded implies (a.frames == List(
    ErrorFrame({ code: RelayUnavailable, reason: if (r.errorReasons) FundingReason({ funding: funding }) else NoRelayReason }),
    CloseFrame({ closeCode: fundingClose })))
}
```

### Only the session token opens the relay, ready and then the held edges follow the first admitted window, and turn events follow connected

The first frame must be a hello whose token matches the session's digest;
its `errorReasons` and `extend` flags hold for the socket. Binary audio
first is `unavailable`; anything else first is `unauthorized`. The session
then admits the first window and starts opening both provider links. `ready`
is sent once, as soon as the listening link is open, followed by the edges held
while opening (so an early `connected` follows `ready` at once). It does not
wait for the speaking link, so a speaking link that is slow to open or refused
never delays listening, before a phrase is sent or while one waits. A device frame sent
while the relay is opening is refused as `unavailable`. `connected` is sent
once, and no turn event before it (a transcript over 16384 chars is a
provider failure). The shell forwards uplink audio to the provider only
while `acceptsAudio` holds. The device may record sooner. It sends that
audio only after `connected`, as fast as the socket carries it.

```quint
pure def deliver(r: Relay, frame: ServerFrame): RelayAnswer =
  if (r.phase == RelayLive) answer(r, frame)
  else if (r.pending.length() >= maxPendingFrames) endWith(r, CauseOutage)
  else quiet({ ...r, pending: r.pending.append(frame) })
pure def onStt(r: Relay, kind: SttEventKind, transcriptChars: CharCount): RelayAnswer =
  if (kind != SttConnected and transcriptChars > maxTranscriptChars) endWith(r, CauseOutage)
  else if ((kind == SttConnected) == r.sttConnected) quiet(r)
  else deliver({ ...r, sttConnected: true }, SttFrame({ kind: kind }))
pure def beforeHello(r: Relay, input: RelayInput): RelayAnswer = match input {
  | ClientHello(h) => if (h.tokenMatches) quiet({ ...r, phase: RelayOpening, errorReasons: h.errorReasons, extend: h.extend }) else endWith(r, CauseUnauthorized)
  | ClientAudio => endWith(r, CauseOutage)
  | HelloTimedOut => endWith(r, CauseUnauthorized)
  | _ => if (isServerEnding(input)) serverEnding(r, input) else if (isClientFrame(input)) endWith(r, CauseUnauthorized) else quiet(r)
}
pure def whileOpening(r: Relay, input: RelayInput): RelayAnswer = match input {
  | Admitted => { relay: { ...r, phase: RelayLive, windows: 1, pending: List() }, frames: List(ReadyFrame).concat(r.pending) }
  | ProviderStt(e) => onStt(r, e.kind, e.transcriptChars)
  | ProviderClosed(c) => linkClosed(r, c.link)
  | _ => if (isServerEnding(input)) serverEnding(r, input) else if (isClientFrame(input)) endWith(r, CauseOutage) else quiet(r)
}
pure def isTokenHello(input: RelayInput): bool = match input { | ClientHello(h) => h.tokenMatches | _ => false }
pure def lawOnlyTheSessionTokenOpensTheRelay(r: Relay, input: RelayInput): bool = {
  val a = relayStep(r, input)
  (r.phase == RelayAwaitingHello and a.relay.phase != RelayEnded and a.relay.phase != RelayAwaitingHello) implies (isTokenHello(input) and a.relay.phase == RelayOpening and a.frames == List())
}
pure def lawReadyThenHeldEdgesOnlyWhenTheOpeningIsAdmitted(r: Relay, input: RelayInput): bool = {
  val a = relayStep(r, input)
  relayWellFormed(r) implies (
    (a.frames.includes(ReadyFrame) iff (r.phase == RelayOpening and input == Admitted))
    and ((r.phase == RelayOpening and input == Admitted) implies a.frames == List(ReadyFrame).concat(r.pending))
    and (r.phase != RelayLive implies a.frames.every(f => f == ReadyFrame or isErrorFrame(f) or isCloseFrame(f) or (input == Admitted and r.pending.includes(f)))))
}
pure def acceptsAudio(r: Relay): bool = r.phase == RelayLive and r.sttConnected
pure def lawConnectedPrecedesTurnsAndAcceptedAudio(r: Relay, input: RelayInput): bool = {
  val a = relayStep(r, input)
  val sent = a.frames.concat(a.relay.pending)
  relayWellFormed(r) implies (
    (sent.some(f => isTurnFrame(f)) implies (a.relay.sttConnected or a.relay.phase == RelayEnded))
    and (a.frames.includes(SttFrame({ kind: SttConnected })) implies (not(r.sttConnected) or r.pending.includes(SttFrame({ kind: SttConnected }))))
    and ((a.relay.sttConnected and not(r.sttConnected) and a.relay.phase != RelayEnded) implies sent.includes(SttFrame({ kind: SttConnected }))))
}
```

### Device frames wait in one bounded queue, with room for the 20 s a device recorded while it connected

Frames the relay has not handled yet wait in the order they came. Control
frames and audio have separate bounds, so a burst of audio never uses up the
room for a `finish` or a `stop`. At most 64 control frames wait. Audio waits
up to 22 s, 704,000 bytes: the 20 s a device may have recorded before
`connected`, and 2 s more. That also covers a listening link that is closing
while its replacement opens. A chunk shorter than 20 ms counts as 20 ms, so tiny
chunks cannot fill the relay with frames. A frame that is neither text nor a
valid chunk counts as a control frame. A frame past either bound is a
`ClientViolation`, answered after the frames ahead of it that are not waiting
for a speaking link. A frame that waits for one keeps its room until it is sent
or dropped.

```quint
pure val pcmBytesPerMillisecond = 32
pure val heldAudioMillis: Millis = 20 * millisPerSecond
pure val maxQueuedAudioBytes = (heldAudioMillis + 2 * millisPerSecond) * pcmBytesPerMillisecond
pure val maxQueuedControlFrames = 64
pure val shortestQueuedChunkBytes = 640
type DeviceQueue = { controlFrames: int, audioBytes: int }
pure val emptyDeviceQueue: DeviceQueue = { controlFrames: 0, audioBytes: 0 }
pure def queuedChunkCost(bytes: int): int = if (bytes < shortestQueuedChunkBytes) shortestQueuedChunkBytes else bytes
pure def frameQueued(waiting: DeviceQueue, binary: bool, bytes: int): DeviceQueue =
  if (binary and validPcm(bytes, maxUplinkChunkBytes)) { ...waiting, audioBytes: waiting.audioBytes + queuedChunkCost(bytes) }
  else { ...waiting, controlFrames: waiting.controlFrames + 1 }
pure def frameHandled(waiting: DeviceQueue, binary: bool, bytes: int): DeviceQueue =
  if (binary and validPcm(bytes, maxUplinkChunkBytes)) { ...waiting, audioBytes: waiting.audioBytes - queuedChunkCost(bytes) }
  else { ...waiting, controlFrames: waiting.controlFrames - 1 }
pure def queueFits(waiting: DeviceQueue): bool =
  waiting.controlFrames <= maxQueuedControlFrames and waiting.audioBytes <= maxQueuedAudioBytes
pure def lawAHandledFrameFreesTheRoomItTook(waiting: DeviceQueue, binary: bool, bytes: int): bool =
  frameHandled(frameQueued(waiting, binary, bytes), binary, bytes) == waiting
pure def lawEveryQueuedFrameTakesRoom(waiting: DeviceQueue, binary: bool, bytes: int): bool = {
  val after = frameQueued(waiting, binary, bytes)
  after.controlFrames == waiting.controlFrames + 1 or after.audioBytes >= waiting.audioBytes + shortestQueuedChunkBytes
}
pure def lawAudioLeavesTheRoomForControlFrames(waiting: DeviceQueue, bytes: int): bool =
  validPcm(bytes, maxUplinkChunkBytes) implies frameQueued(waiting, true, bytes).controlFrames == waiting.controlFrames
pure val waitingValues = Set(emptyDeviceQueue, { controlFrames: 64, audioBytes: 0 }, { controlFrames: 3, audioBytes: 640000 }, { controlFrames: 0, audioBytes: 704000 })
pure val bytesValues = Set(0, 1, 2, 640, 2048, 3200, 3202)
```

### While live, frames follow the life of each utterance, and extended goes only to a hello that asked

`prepare`, or the first `tts` of an id, opens the utterance and is answered
with one `tts_prepared`; a new id beyond the window cap breaks the protocol.
A `tts` for an open utterance adds text, and `finish` moves it to finishing.
`cancel` cancels any id, and nothing more is sent for it. A frame for a
cancelled id, and `finish` for a done one, is ignored, since a cancel or the
provider's end may overtake queued phrases; `prepare` or `tts` for a
finishing or done id, and `finish` twice or for an unseen id, break the
protocol. Provider audio is forwarded for an open or finishing utterance; a
flush is acknowledged only after audio forwarded since the last
acknowledgement; the provider's completion is answered with `complete` and
ends the utterance, even before `finish` (the session then marks that TTS
settlement uncertain). A renewed window is announced only to
a hello with `extend`.

```quint
pure def opens(r: Relay, id: str): RelayAnswer =
  if (not(roomFor(r, id))) endWith(r, CauseProtocol)
  else if (not(seen(r, id))) answer(withUtterance(r, id, UtteranceOpen), PreparedFrame({ id: id }))
  else if (stageIs(r, id, UtteranceOpen) or stageIs(r, id, UtteranceCancelled)) quiet(r)
  else endWith(r, CauseProtocol)
pure def whileLive(r: Relay, input: RelayInput): RelayAnswer = match input {
  | ClientPrepare(p) => opens(r, p.id)
  | ClientSpeak(p) => opens(r, p.id)
  | ClientFinish(p) => if (stageIs(r, p.id, UtteranceOpen)) quiet(withUtterance(r, p.id, UtteranceFinishing))
      else if (stageIs(r, p.id, UtteranceCancelled) or stageIs(r, p.id, UtteranceDone)) quiet(r) else endWith(r, CauseProtocol)
  | ClientCancel(p) => if (roomFor(r, p.id)) quiet(withUtterance(r, p.id, UtteranceCancelled)) else endWith(r, CauseProtocol)
  | ClientStop => { relay: { ...r, phase: RelayEnded }, frames: List(CloseFrame({ closeCode: normalClose })) }
  | ClientAudio => quiet(r)
  | ClientHello(h) => endWith(r, CauseProtocol)
  | ClientViolation => endWith(r, CauseProtocol)
  | ProviderStt(e) => onStt(r, e.kind, e.transcriptChars)
  | ProviderAudio(p) => if (speaking(r, p.id)) answer(withHeard(r, p.id, true), AudioFrame({ id: p.id })) else quiet(r)
  | ProviderFlushed(p) => if (speaking(r, p.id) and heardOf(r, p.id)) answer(withHeard(r, p.id, false), FlushedFrame({ id: p.id })) else quiet(r)
  | ProviderCompleted(p) => if (speaking(r, p.id)) answer(withUtterance(r, p.id, UtteranceDone), CompleteFrame({ id: p.id })) else quiet(r)
  | WindowRenewed => if (r.extend) answer({ ...r, windows: r.windows + 1 }, ExtendedFrame) else quiet({ ...r, windows: r.windows + 1 })
  | ProviderClosed(c) => linkClosed(r, c.link)
  | _ => serverEnding(r, input)
}
pure def relayStep(r: Relay, input: RelayInput): RelayAnswer =
  if (r.phase == RelayEnded) quiet(r)
  else if (r.phase == RelayAwaitingHello) beforeHello(r, input)
  else if (r.phase == RelayOpening) whileOpening(r, input)
  else whileLive(r, input)
pure def lawUtteranceFramesFollowItsStage(r: Relay, input: RelayInput, id: str): bool = {
  val a = relayStep(r, input)
  relayWellFormed(r) implies (
    (a.frames.includes(PreparedFrame({ id: id })) implies (not(seen(r, id)) and stageIs(a.relay, id, UtteranceOpen)))
    and (a.frames.includes(FlushedFrame({ id: id })) implies (heardOf(r, id) and not(heardOf(a.relay, id))))
    and (a.frames.includes(CompleteFrame({ id: id })) implies (speaking(r, id) and stageIs(a.relay, id, UtteranceDone))))
}
pure def lawNothingIsSentForACancelledUtterance(r: Relay, input: RelayInput, id: str): bool = {
  val a = relayStep(r, input)
  (relayWellFormed(r) and stageIs(r, id, UtteranceCancelled)) implies (stageIs(a.relay, id, UtteranceCancelled)
    and not(a.frames.includes(PreparedFrame({ id: id })) or a.frames.includes(AudioFrame({ id: id }))
      or a.frames.includes(FlushedFrame({ id: id })) or a.frames.includes(CompleteFrame({ id: id }))))
}
pure def lawExtendedOnlyForAHelloThatAsked(r: Relay, input: RelayInput): bool =
  relayWellFormed(r) implies (relayStep(r, input).frames.includes(ExtendedFrame) implies r.extend)
pure val idValues = Set("u1", "u2")
pure val rValues = Set(
  { phase: RelayAwaitingHello, errorReasons: false, extend: false, sttConnected: false, windows: 0, pending: List(), utterances: List() },
  { phase: RelayOpening, errorReasons: true, extend: true, sttConnected: false, windows: 0, pending: List(), utterances: List() },
  { phase: RelayOpening, errorReasons: false, extend: false, sttConnected: true, windows: 0, pending: List(SttFrame({ kind: SttConnected }), SttFrame({ kind: StartOfTurn })), utterances: List() },
  { phase: RelayLive, errorReasons: false, extend: false, sttConnected: false, windows: 1, pending: List(), utterances: List() },
  { phase: RelayLive, errorReasons: true, extend: true, sttConnected: true, windows: 1, pending: List(), utterances: List({ id: "u1", stage: UtteranceOpen, heard: true }, { id: "u2", stage: UtteranceFinishing, heard: false }) },
  { phase: RelayLive, errorReasons: true, extend: false, sttConnected: true, windows: 2, pending: List(), utterances: List({ id: "u1", stage: UtteranceCancelled, heard: false }, { id: "u2", stage: UtteranceDone, heard: false }) },
  { phase: RelayEnded, errorReasons: true, extend: true, sttConnected: true, windows: 1, pending: List(), utterances: List({ id: "u1", stage: UtteranceFinishing, heard: true }) })
pure val inputValues = Set(
  ClientHello({ tokenMatches: true, errorReasons: true, extend: true }), ClientHello({ tokenMatches: false, errorReasons: true, extend: false }),
  ClientPrepare({ id: "u1" }), ClientPrepare({ id: "u3" }), ClientSpeak({ id: "u1", flush: true }), ClientSpeak({ id: "u2", flush: false }),
  ClientFinish({ id: "u1" }), ClientFinish({ id: "u2" }), ClientCancel({ id: "u1" }), ClientCancel({ id: "u4" }), ClientStop, ClientAudio, ClientViolation,
  HelloTimedOut, Admitted, WindowRenewed, ProviderStt({ kind: SttConnected, transcriptChars: 0 }), ProviderStt({ kind: EndOfTurn, transcriptChars: 12 }),
  ProviderStt({ kind: TranscriptUpdate, transcriptChars: 20000 }), ProviderAudio({ id: "u1" }), ProviderAudio({ id: "u2" }), ProviderFlushed({ id: "u1" }),
  ProviderFlushed({ id: "u2" }), ProviderCompleted({ id: "u1" }), ProviderCompleted({ id: "u2" }),
  ProviderFailed, ProviderClosed({ link: ListeningLink }), ProviderClosed({ link: SpeakingLink }), FundingRefused({ funding: AllowanceShort }), FundingRefused({ funding: CreditsShort }), CredentialRefused, SessionOver)
```

### A listening link that loses its open turn ends the relay

The shell remembers whether the current listening link has an unfinished
turn. A start or resume marks the turn open. A definitive end clears it;
an eager end keeps it open. If the listening link closes with a turn open,
the relay ends as an outage. The device cannot resume the lost turn on a
fresh listening link. If there is no open turn, the shell reports an idle
listening close.

```quint
pure def listeningTurnAfter(turnOpen: bool, kind: SttEventKind): bool =
  kind == StartOfTurn or kind == TurnResumed or (turnOpen and kind != EndOfTurn)
pure def listeningLinkEnd(turnOpen: bool): RelayInput =
  if (turnOpen) ProviderFailed else ProviderClosed({ link: ListeningLink })
pure def lawAnInterruptedListeningTurnEndsTheRelay(r: Relay): bool =
  r.phase == RelayLive implies relayStep(r, listeningLinkEnd(true)) == endWith(r, CauseOutage)
```

### A provider link that closes while idle is opened again when it is next needed, and one that closes under an unfinished utterance is an outage

The provider closes a socket that has carried nothing for a while, an STT
link without audio or a TTS link without text, and that is not an outage.
When a link's socket closes without a provider error, the shell logs which
link ended and its close code, with no user text, and opens a new link the
next time one is needed: STT for the next accepted audio, TTS for the next
phrase or `finish`. Preparing an utterance on the relay does not send anything
to the TTS provider. A TTS link that closes, or that fails with a provider
error, is an outage only if it has an unfinished utterance for which the relay
already sent a phrase or `finish`. Otherwise the shell logs it and forgets the
link. A listening link that fails and a new link that cannot open when it is
needed are provider failures.

The relay opens the first speaking link ahead, together with the listening link.
It is not needed yet, so if it cannot open, the shell logs that and the relay
goes on. A phrase or `finish` that finds no speaking link open waits for one,
and the `prepare`, `tts` and `finish` frames after it wait behind it in order.
Audio, listening events, `cancel`, `stop`, a revocation and the window's
deadline are handled meanwhile. A `cancel` drops the waiting frames of its id,
which are never sent or counted. One speaking link opens at a time: the frames
take a link that is already opening, and if that one fails they get one try of
their own. A frame waits at most one link-open budget from when it first needed
a link, both tries included, and then the relay ends as an outage.

If a provider socket is already closing when the shell would send a device
frame, the shell holds the frame and later device frames in their original
order and consumes the provider's remaining events through its close. An
idle close lets it try the held frame once on a replacement link, under the
then-current relay state and window budget. The shell publishes the frame's
transition and counts use only when it can send or the send had an uncertain
outcome. A write that might have reached a provider is never replayed. A
provider close that does not finish within the link-open budget ends the
relay as an outage. Cancelling work on the closing link cancels it locally.

```quint
pure def utteranceUnfinished(r: Relay, sent: Set[str]): bool =
  r.utterances.some(u => sent.contains(u.id) and (u.stage == UtteranceOpen or u.stage == UtteranceFinishing))
pure def speakingLinkEnd(r: Relay, sent: Set[str]): RelayInput =
  if (utteranceUnfinished(r, sent)) ProviderFailed else ProviderClosed({ link: SpeakingLink })
pure def speakingLinkTriedAgain(framesWait: bool, ownTry: bool): bool = framesWait and not(ownTry)
pure def speakingLinkUnopened(needed: bool): RelayInput = if (needed) ProviderFailed else ProviderClosed({ link: SpeakingLink })
pure def linkClosed(r: Relay, link: ProviderLink): RelayAnswer =
  if (link == ListeningLink and not(r.sttConnected)) endWith(r, CauseOutage) else quiet(r)
pure def lawAnIdleLinkThatClosesNeverEndsTheRelay(r: Relay, link: ProviderLink): bool =
  (link == SpeakingLink or r.sttConnected) implies relayStep(r, ProviderClosed({ link: link })) == quiet(r)
pure def lawASpeakingLinkThatClosesUnderAnUnfinishedUtteranceIsAnOutage(r: Relay, sent: Set[str]): bool =
  (r.phase == RelayLive and utteranceUnfinished(r, sent)) implies relayStep(r, speakingLinkEnd(r, sent)) == endWith(r, CauseOutage)
pure def lawASpeakingLinkThatEndsWithNothingUnfinishedKeepsTheRelay(r: Relay, sent: Set[str]): bool =
  not(utteranceUnfinished(r, sent)) implies relayStep(r, speakingLinkEnd(r, sent)) == quiet(r)
pure def lawASpeakingLinkThatCannotOpenIsAnOutageOnlyWhenNeeded(r: Relay, needed: bool): bool =
  (r.phase == RelayOpening or r.phase == RelayLive) implies relayStep(r, speakingLinkUnopened(needed)) == (if (needed) endWith(r, CauseOutage) else quiet(r))
pure val sentValues = Set(Set(), Set("u1"), Set("u2"))
pure val linkValues = Set(ListeningLink, SpeakingLink)
```

### A listening link that closes before connected is an outage

The device waits for the first `connected` event before it sends the audio it
recorded. If that listening link closes while the relay is opening or after `ready` but
before `connected`, the relay reports `unavailable` and closes. The device
can then start a fresh session.

```quint
pure def lawTheListeningLinkThatClosesBeforeConnectedIsAnOutage(r: Relay): bool =
  ((r.phase == RelayOpening or r.phase == RelayLive) and not(r.sttConnected)) implies
    relayStep(r, ProviderClosed({ link: ListeningLink })) == endWith(r, CauseOutage)
```

## Story: Start speech only from a consent I gave

> As a person, I want a speech session to spend a fresh consent for my own
> current credential once, so that nobody can start listening for me
> without my consent.

### Consent lasts five minutes, is bound to its account and credential, and is consumed atomically before a session is minted

The consent row belongs to the signed-in account, organization and credential.
The session request can record consent directly or use the nonce an installed
client acquired earlier with that credential. The transaction that inserts
the session also spends the consent. A refused or failed mint rolls the
consumption back. The session starts unminted and minting requires spent consent.
The initial window lives at most one minute and never past the credential.
Only a digest of the newly drawn session token is stored.

```quint
pure val consentLifetime: Millis = 5 * millisPerMinute
pure val sessionLifetime: Millis = millisPerMinute
pure val windowLength: Millis = millisPerMinute
pure val windowTtsChars: CharCount = 4096
type SessionPhase = Unminted | Minted | Starting | Active | Retiring | Closed
type Session = { phase: SessionPhase, tokenDigest: str, mintedAt: Millis, expiresAt: Millis, credentialExpiresAt: Millis, admittedWindows: int, settledWindows: Set[int] }
pure val initial: Session = { phase: Unminted, tokenDigest: "", mintedAt: 0, expiresAt: 0, credentialExpiresAt: 0, admittedWindows: 0, settledWindows: Set() }
pure def firstSessionDeadline(now: Millis, credentialExpiresAt: Millis): Millis =
  if (now + sessionLifetime < credentialExpiresAt) now + sessionLifetime else credentialExpiresAt
pure def canMint(s: Session, tokenDigest: str, expiresAt: Millis, credentialExpiresAt: Millis, now: Millis, consentConsumed: bool): bool =
  s.phase == Unminted and consentConsumed and tokenDigest != "" and now >= 0 and credentialExpiresAt > now and expiresAt == firstSessionDeadline(now, credentialExpiresAt)
pure def mint(s: Session, tokenDigest: str, expiresAt: Millis, credentialExpiresAt: Millis, now: Millis, consentConsumed: bool): Session =
  { ...s, phase: Minted, tokenDigest: tokenDigest, mintedAt: now, expiresAt: expiresAt, credentialExpiresAt: credentialExpiresAt }
pure def alwaysSessionDeadlinesAreBounded(s: Session): bool =
  if (s.phase == Unminted) s.tokenDigest == "" and s.mintedAt == 0 and s.expiresAt == 0 and s.credentialExpiresAt == 0 and s.admittedWindows == 0 and s.settledWindows.size() == 0
  else s.tokenDigest != "" and s.mintedAt >= 0 and s.expiresAt > s.mintedAt and s.expiresAt <= s.credentialExpiresAt
pure def stepSessionIdentityNeverChangesAfterMint(before: Session, after: Session): bool =
  before.phase != Unminted implies (after.tokenDigest == before.tokenDigest and after.mintedAt == before.mintedAt and after.credentialExpiresAt == before.credentialExpiresAt)
pure def lawMissingConsentNeverMints(s: Session, tokenDigest: str, expiresAt: Millis, credentialExpiresAt: Millis, now: Millis): bool =
  not(canMint(s, tokenDigest, expiresAt, credentialExpiresAt, now, false))
pure def sometimesSessionMinted(s: Session): bool = s.phase == Minted
pure val tokenDigestValues = Set("session-digest")
pure val nowValues = Set(0, 1, 59999, 60000, 119999, 120000)
pure val expiresAtValues = Set(1, 60000, 119999, 120000, 180000)
pure val credentialExpiresAtValues = Set(60000, 120000, 180000)
```

### A minted session opens one socket before its deadline and never opens another

The socket must still prove the token at hello before it admits a window or
opens a provider. Claiming the socket alone grants neither funding nor
microphone access. Its first window is admitted only after that proof.

```quint
pure def sessionLive(s: Session, now: Millis): bool = now >= s.mintedAt and now < s.expiresAt
pure def canOpenSocket(s: Session, now: Millis): bool = s.phase == Minted and sessionLive(s, now)
pure def openSocket(s: Session, now: Millis): Session = { ...s, phase: Starting }
pure def alwaysUnopenedSessionsHaveNoWindows(s: Session): bool =
  (s.phase == Unminted or s.phase == Minted or s.phase == Starting) implies (s.admittedWindows == 0 and s.settledWindows.size() == 0)
pure def stepOpeningIsClaimedOnce(before: Session, via: str, after: Session): bool =
  (after.phase == Starting and before.phase != Starting) implies (via == "openSocket" and before.phase == Minted)
pure def sometimesSocketClaimed(s: Session): bool = s.phase == Starting
```

## Story: Keep a live session funded and close it with receipts

> As a person, I want each speech window funded and counted once, and every
> admitted window settled before the session closes, so that retries cannot
> charge twice or start speech after I stop it.

### Window funding, daily use and the admitted window commit together

On a database-backed deployment, the service locks the organization before
the session, reads the current clock and daily usage, and reserves both
speech directions in that same transaction. It writes the consecutive
window, session state and daily usage before committing. This also serializes the first daily window when
no usage row exists. An unsettled, current window can be retried while the
session is active and before its deadline without reserving or counting it
again. An expired or settled window cannot be reopened. A failed admission
rolls back its own funding; it never releases another attempt's holds.
Window 1's admission and the dispatch of its holds commit in one
transaction before either provider link opens. The relay admits a renewed
window ahead and dispatches it when it begins to serve. Deployments with
durable cache reservations commit the equivalent records in the cache.
Deployments using read-only admission read funding and daily use once,
then queue the window outcome after delivery under the [read-only admission rule](../identity/requestAuth.md#a-read-only-deployment-returns-inference-before-accounting-and-revalidates-verified-accounts-after-idle-time).

The first window ends at the session's deadline. A later window ends one
window after the moment it is admitted, never past the credential. A renewal
must extend the live window’s deadline. A renewal asked for before the live
window ends never reaches further than one window: the device refuses an `extended` end further away than that and its
clock slack, and ends the session as a protocol error.

Discovered during boundary review: reserving shared hold keys before the
winning window transaction let a competing attempt release the winner's
funding, and locking an absent usage row did not serialize first admissions.
The generated guard consumes actual funding and allowance observations;
atomic database persistence remains a shell boundary checked by journeys.

```quint
pure def nextWindowDeadline(s: Session, window: int, now: Millis): Millis =
  if (window == 1) s.expiresAt else if (now + windowLength < s.credentialExpiresAt) now + windowLength else s.credentialExpiresAt
pure def windowRequestAdmitted(s: Session, window: int, expiresAt: Millis, now: Millis): bool =
  (s.phase == Starting or s.phase == Active) and sessionLive(s, now)
  and window == s.admittedWindows + 1 and expiresAt == nextWindowDeadline(s, window, now) and expiresAt > now
  and (window == 1 or expiresAt > s.expiresAt)
pure def canAdmitWindow(s: Session, window: int, expiresAt: Millis, now: Millis, funded: bool, allowanceAvailable: bool): bool =
  windowRequestAdmitted(s, window, expiresAt, now) and funded and allowanceAvailable
pure def admitWindow(s: Session, window: int, expiresAt: Millis, now: Millis, funded: bool, allowanceAvailable: bool): Session =
  { ...s, phase: Active, expiresAt: expiresAt, admittedWindows: window }
pure def retryWindowAdmitted(s: Session, window: int, windowSettled: bool, now: Millis): bool =
  s.phase == Active and sessionLive(s, now) and window == s.admittedWindows and not(windowSettled) and not(s.settledWindows.contains(window))
pure def alwaysSettledWindowsWereAdmitted(s: Session): bool =
  s.admittedWindows >= 0 and s.settledWindows.forall(window => window >= 1 and window <= s.admittedWindows)
pure def alwaysActiveSessionsHaveAWindow(s: Session): bool = s.phase == Active implies s.admittedWindows >= 1
pure def stepWindowsAreAdmittedConsecutively(before: Session, via: str, after: Session): bool =
  if (via == "admitWindow") after.admittedWindows == before.admittedWindows + 1 else after.admittedWindows == before.admittedWindows
pure def lawRefusedFundingNeverAdmits(s: Session, window: int, expiresAt: Millis, now: Millis, allowanceAvailable: bool): bool =
  not(canAdmitWindow(s, window, expiresAt, now, false, allowanceAvailable))
pure def lawRefusedAllowanceNeverAdmits(s: Session, window: int, expiresAt: Millis, now: Millis, funded: bool): bool =
  not(canAdmitWindow(s, window, expiresAt, now, funded, false))
pure def lawARenewedWindowEndsWithinOneWindowOfItsAdmission(s: Session, window: int, expiresAt: Millis, now: Millis): bool =
  (window >= 2 and windowRequestAdmitted(s, window, expiresAt, now)) implies expiresAt <= now + windowLength
pure def sometimesSessionActive(s: Session): bool = s.phase == Active
pure def sometimesSessionExtended(s: Session): bool = s.admittedWindows >= 2
pure val windowValues = Set(0, 1, 2, 3)
pure val sValues = Set(
  { ...initial, phase: Starting, tokenDigest: "session-digest", expiresAt: 60000, credentialExpiresAt: 180000 },
  { ...initial, phase: Active, tokenDigest: "session-digest", expiresAt: 60000, credentialExpiresAt: 180000, admittedWindows: 1 },
  { ...initial, phase: Active, tokenDigest: "session-digest", expiresAt: 60000, credentialExpiresAt: 120000, admittedWindows: 1 },
  { ...initial, phase: Active, tokenDigest: "session-digest", expiresAt: 119999, credentialExpiresAt: 180000, admittedWindows: 2, settledWindows: Set(1) })
pure val weight_admitWindow = 5
```

### Each admitted window settles once, and a retiring session closes only after all its receipts

Stopping, revocation, a credential withdrawal, an account deletion or a
missed deadline retires a session. Retirement refuses new windows while
existing windows finish settlement. Closing waits for every admitted
window's receipt. The metering owner decides each direction's known,
unknown or released settlement and keeps that receipt idempotent.

A renewal keeps the socket: the relay that admitted the next window goes on
serving it. When the relay ends it retires the session first and then waits
for a renewal it already started, so a window admitted while the relay was
ending is among the windows it settles; that window carried no speech and
is released at zero.

While the session is active, only a window that a later admitted window
replaces may settle: the relay settles it once its own end passes and the
next window serves, at the audio and text it carried, so each renewal needs
credit for the live window and the next one rather than for every window so
far. The live window settles only after the session retires, and it carries
the charge for a provider that did not confirm its close.

```quint
pure def canSettleWindow(s: Session, window: int): bool =
  ((s.phase == Active and window < s.admittedWindows) or s.phase == Retiring)
  and window >= 1 and window <= s.admittedWindows and not(s.settledWindows.contains(window))
pure def settleWindow(s: Session, window: int): Session = { ...s, settledWindows: s.settledWindows.union(Set(window)) }
pure def canRetire(s: Session): bool = s.phase == Minted or s.phase == Starting or s.phase == Active
pure def retire(s: Session): Session = { ...s, phase: Retiring }
pure def allWindowsSettled(s: Session): bool =
  s.admittedWindows >= 0 and s.settledWindows.size() == s.admittedWindows and s.settledWindows.forall(window => window >= 1 and window <= s.admittedWindows)
pure def canClose(s: Session): bool = s.phase == Retiring and allWindowsSettled(s)
pure def close(s: Session): Session = { ...s, phase: Closed }
pure def alwaysClosedSessionsHaveEveryReceipt(s: Session): bool = s.phase == Closed implies allWindowsSettled(s)
pure def stepRetirementNeverReopens(before: Session, after: Session): bool =
  (before.phase == Retiring or before.phase == Closed) implies (after.phase == Retiring or after.phase == Closed)
pure def stepReceiptsNeverDisappear(before: Session, after: Session): bool = before.settledWindows.subseteq(after.settledWindows)
pure def sometimesEarlierWindowSettledWhileActive(s: Session): bool = s.phase == Active and s.settledWindows.size() >= 1
pure def sometimesSessionRetiring(s: Session): bool = s.phase == Retiring
pure def sometimesSessionClosed(s: Session): bool = s.phase == Closed
```

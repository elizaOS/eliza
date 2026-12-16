# Meeting transcription

This area defines the formal rules for meeting bot transcription, session orchestration, per-viewer transcript disclosure, per-speaker ASR streaming, and bounded cloud import:

- [Sessions](./sessions.md) — session lifecycle, single-bot-per-meeting uniqueness, fail-closed capture policy, and duration caps
- [Disclosure](./disclosure.md) — per-viewer transcript disclosure and fail-closed consent/privacy guards
- [Streams](./streams.md) — per-speaker streaming ASR buffers, LocalAgreement-2 confirmation, hard-cap flushes, and generation isolation
- [Import](./import.md) — bounded Zoom cloud import, atomic validate-before-persist, and bounded transcript retrieval windows

## Story: Join a meeting as a disclosed transcription guest

> As an authorized meeting participant, I can admit a notetaker, follow its transcription progress, stop it, and read the resulting transcript.

### Capture begins only after disclosure and admission for the same session

The shell connects to the chosen meeting platform, observes admission, makes the transcription disclosure, and binds observations to a session generation. It establishes that the join request is authorized and that the join URL matches the selected platform before applying the request.

```quint
type MeetingProvider = GoogleMeet | MicrosoftTeams | ZoomMeeting
type CapturePhase = NoMeeting | AwaitingAdmission | Admitted | Capturing | Finalizing | CompleteMeeting | FailedMeeting
type TranscriptSegment = { seq: int, speaker: str, fromMs: int, toMs: int, words: str }
type MeetingCapture = { capturePhase: CapturePhase, provider: MeetingProvider, sessionKey: str, disclosed: bool, transcript: List[TranscriptSegment], nextSeq: int }
pure val initial: MeetingCapture = { capturePhase: NoMeeting, provider: GoogleMeet, sessionKey: "", disclosed: false, transcript: List(), nextSeq: 1 }
pure val sessionKeyValues = Set("", "run-1", "run-2")
pure val segmentValues = Set({ seq: 1, speaker: "Jordan", fromMs: 0, toMs: 100, words: "Let's begin" }, { seq: 2, speaker: "Riley", fromMs: 200, toMs: 300, words: "Thanks" }, { seq: 1, speaker: "", fromMs: 100, toMs: 50, words: "" })
pure def canRequestJoin(s: MeetingCapture, sessionKey: str): bool = s.capturePhase == NoMeeting and sessionKey != ""
pure def requestJoin(s: MeetingCapture, sessionKey: str, provider: MeetingProvider): MeetingCapture =
  { ...s, capturePhase: AwaitingAdmission, sessionKey: sessionKey, provider: provider }
pure def canObserveJoin(s: MeetingCapture, sessionKey: str): bool = s.capturePhase == AwaitingAdmission and s.sessionKey == sessionKey
pure def observeJoin(s: MeetingCapture, sessionKey: str, accepted: bool): MeetingCapture =
  { ...s, capturePhase: if (accepted) Admitted else FailedMeeting }
pure def canObserveDisclosure(s: MeetingCapture, sessionKey: str): bool = s.capturePhase == Admitted and s.sessionKey == sessionKey
pure def observeDisclosure(s: MeetingCapture, sessionKey: str, disclosed: bool): MeetingCapture =
  { ...s, disclosed: disclosed, capturePhase: if (disclosed) Capturing else FailedMeeting }
pure def alwaysCaptureWasDisclosed(s: MeetingCapture): bool =
  (s.capturePhase == Capturing or s.capturePhase == Finalizing or s.capturePhase == CompleteMeeting) implies s.disclosed
```

### Transcript segments are bound to that meeting and appended once in sequence

Transcription and speaker recognition are external observations. The shell filters unusable output, supplies an ordered segment identifier and buffers provider fragments before admission to the transcript.

```quint
pure def canAppendSegment(s: MeetingCapture, sessionKey: str, segment: TranscriptSegment): bool =
  s.capturePhase == Capturing and sessionKey == s.sessionKey and segment.seq == s.nextSeq and
  segment.speaker != "" and segment.words != "" and segment.fromMs >= 0 and segment.toMs >= segment.fromMs
pure def appendSegment(s: MeetingCapture, sessionKey: str, segment: TranscriptSegment): MeetingCapture =
  { ...s, transcript: s.transcript.append(segment), nextSeq: s.nextSeq + 1 }
pure def alwaysSegmentsAreCounted(s: MeetingCapture): bool =
  s.nextSeq == s.transcript.length() + 1
pure def canStopCapture(s: MeetingCapture, sessionKey: str): bool = s.capturePhase == Capturing and sessionKey == s.sessionKey
pure def stopCapture(s: MeetingCapture, sessionKey: str): MeetingCapture = { ...s, capturePhase: Finalizing }
pure def canFinishTranscript(s: MeetingCapture, sessionKey: str): bool = s.capturePhase == Finalizing and sessionKey == s.sessionKey
pure def finishTranscript(s: MeetingCapture, sessionKey: str, saved: bool): MeetingCapture =
  { ...s, capturePhase: if (saved) CompleteMeeting else FailedMeeting }
pure def stepFinalTranscriptIsFrozen(before: MeetingCapture, after: MeetingCapture): bool =
  before.capturePhase == CompleteMeeting implies before == after
pure def sometimesTranscriptPublished(s: MeetingCapture): bool = s.capturePhase == CompleteMeeting and s.transcript.length() > 0
pure val eval_witness_sometimesTranscriptPublished = (("requestJoin", "run-1", GoogleMeet), ("observeJoin", "run-1", true), ("observeDisclosure", "run-1", true), ("appendSegment", "run-1", { seq: 1, speaker: "Jordan", fromMs: 0, toMs: 100, words: "Let's begin" }), ("stopCapture", "run-1"), ("finishTranscript", "run-1", true))
```

### The Zoom cloud access token leaves only to Zoom's API authorization header

`ELIZA_ZOOM_ACCESS_TOKEN` is a secret setting the meetings plugin owns. The runtime never exposes it as plain text; Zoom cloud import takes it in through `SecretZoomToken` and releases it only to the Zoom API authorization header through `declassifyToZoomApi`.

```quint
import setting.* from "../kinds/setting"
type SecretZoomToken = str
pure val zoomAccessToken: Setting = { key: "ELIZA_ZOOM_ACCESS_TOKEN", aliases: [], secret: true, fromProcess: false }
pure def declassifyToZoomApi(token: SecretZoomToken): str = token
```

### Meetings actions and providers serve owner-only meeting capture and bounded transcripts

`MEETINGS` and its direct aliases (`JOIN_MEETING`, `LEAVE_MEETING`, `GET_MEETING_TRANSCRIPT`) together with `MEETING_CAPABILITIES` and `ACTIVE_MEETINGS` are offered to the owner in `admin`, `automation`, `calendar`, `communication`, and `meetings` contexts. Active session details are restricted to owner-exclusive turns.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type MeetingsActionInput =
  | Join({ botName: O::MaybeText, language: O::MaybeText, maxDurationMs: O::MaybeInt, meetingUrl: O::MaybeText, retainAudio: O::MaybeFlag })
  | Leave({ meetingUrl: O::MaybeText, sessionId: O::MaybeText })
  | Transcript({ limit: O::MaybeInt, maxChars: O::MaybeInt, meetingUrl: O::MaybeText, offset: O::MaybeInt, query: O::MaybeText, sessionId: O::MaybeText })
  | Status({ activeOnly: O::MaybeFlag })
  | ImportZoom({ meetingId: str, retainRecordings: O::MaybeFlag })
type JoinMeetingActionInput =
  | JoinMeeting({ botName: O::MaybeText, language: O::MaybeText, meetingUrl: O::MaybeText })
type LeaveMeetingActionInput =
  | LeaveMeeting({ meetingUrl: O::MaybeText, sessionId: O::MaybeText })
type GetMeetingTranscriptActionInput =
  | GetMeetingTranscript({ limit: O::MaybeInt, maxChars: O::MaybeInt, meetingUrl: O::MaybeText, offset: O::MaybeInt, query: O::MaybeText, sessionId: O::MaybeText })
pure val meetingsAction: Action = { name: "MEETINGS", contexts: Set(C::Admin, C::Automation, C::Calendar), ownContexts: Set("communication", "meetings"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val joinMeetingAction: Action = { name: "JOIN_MEETING", contexts: Set(C::Admin, C::Automation, C::Calendar), ownContexts: Set("communication", "meetings"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val leaveMeetingAction: Action = { name: "LEAVE_MEETING", contexts: Set(C::Admin, C::Automation, C::Calendar), ownContexts: Set("communication", "meetings"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val getMeetingTranscriptAction: Action = { name: "GET_MEETING_TRANSCRIPT", contexts: Set(C::Admin, C::Automation, C::Calendar), ownContexts: Set("communication", "meetings"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val meetingCapabilitiesProvider: Provider = { name: "MEETING_CAPABILITIES", contexts: Set(C::Admin, C::Automation, C::Calendar), ownContexts: Set("communication", "meetings"), role: Z::Owner, ownerOnly: false }
pure val activeMeetingsProvider: Provider = { name: "ACTIVE_MEETINGS", contexts: Set(C::Admin, C::Automation, C::Calendar), ownContexts: Set("communication", "meetings"), role: Z::Owner, ownerOnly: true }
```

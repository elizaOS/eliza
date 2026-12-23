# Speech session

One consented realtime speech session, from the consent a person gives to
the last receipt of its last window. The wire on its one socket is
[the relay protocol](./speechRelay.md). [Metering](../shared/metering.md)
accounts for each window's two speech directions. The daily realtime allowance is
[the plan catalog's](../billing/plans.md). The device side is
`spec/os/voice/cloudSpeech.md`.

The routes are `POST /api/v1/voice/speech/session`, `POST
/api/v1/voice/speech/consent` for installed clients that request a nonce, `GET
/api/v1/voice/speech/ws?sessionId=` and `POST
/api/v1/voice/speech/session/:id/revoke`. The session request can carry the
consent itself, so current clients start speech in one authenticated request. JSON, the token, its
digest, the socket, the provider calls and the database stay in
`packages/cloud-worker/src/services/speech-session.vibe`. On a database-backed deployment, one session is one row of
`speech_sessions`; the shell loads it, steps it with the generated adapter
and writes it back by compare-and-set, in the same transaction as the
window's holds and the day's usage.

On a cache-backed deployment the consent, socket claim, revocation and UTC
day counter live in the environment's shared cache. One atomic operation
spends the consent and publishes the session. One socket claims it before
the hello deadline and runs the session machine until it closes. Its
windows queue receipts for settlement in the background. With durable
admission the relay checks cached credential validity on renewal and while
listening for revocation. With read-only admission each window reads its
credential, funding and socket status together once. It honors the known
credential deadline locally and observes remote revocation when admitting
the next window. The window releases its account refresh, rate counters,
day usage and receipts after it ends, including cancellation or refusal.
After switching to [cache-backed metered admission](../shared/metering.md#a-call-reaches-its-provider-only-after-its-hold-is-durably-marked-dispatched),
background maintenance transfers still-live consents and unclaimed sockets from the
database store while holding their row locks. A retry leaves spent consents, claimed
sockets and revoked sessions spent, claimed and revoked through their expiry.

The session route and the relay time their phases, by name and duration
only, never by account or content. The session route has
`speech_identity_rate` (request authentication and the plan's rate limit,
until the route begins) and `speech_consent_mint` (the atomic operation that
spends consent and records the session). The nonce route adds
`speech_consent_write` for recording a consent. The relay, under the upgrade's request
id, has `speech_socket_claim` (accepting the socket), `speech_token_check`
(the hello's token), `speech_first_window` (admitting window 1 and, with
reservation-backed admission, atomically marking both holds dispatched) and `speech_stt_connect` and
`speech_tts_connect` (each provider link it opens). In production each phase
is logged as it ends, `cloud_speech_phase_v1` with the route, the request id,
the duration and whether the phase returned or threw; in staging an HTTP
answer carries its phases in `Server-Timing` instead.

## Story: Start speech only from a consent I gave

> As a person, I want a speech session to start only from a request that
> states or spends the consent I gave with my own credential, so that nobody can
> start listening for me without my consent.

### Consent, mint and revoke admit a live device key or session of an active account

The socket itself authenticates only by the token in its hello.

```quint
import types.* from "../shared/types"
import plans.* from "../billing/plans"
import metering as M from "../shared/metering"
import requestAuth as Ra from "../identity/requestAuth"
import speechRelay as Rl from "./speechRelay"
pure val speechRouteClass: Ra::RouteClass = Ra::KeyOrSessionRoute
```

### A consent lasts five minutes and belongs to the account and credential that asked for it

The session request's body is either `{"consent": true}` or
`{"consentNonce": "..."}`. The first form gives consent in the same request
that mints the session. A database-backed deployment records the spent consent
under a fresh UUID in the mint transaction. A cache-backed deployment issues
the ticket directly from the signed request. An installed client can acquire the nonce at the consent route before sending the second
form. That nonce is valid only for the account, organization and credential
that issued it. The reaper removes expired unspent consents.

```quint
pure val consentLifetime: Millis = 5 * millisPerMinute
pure val sessionLifetime: Millis = millisPerMinute
type RetireCause = DeviceStopped | OwnerRevoked | CredentialWithdrawn | AccountDeleting | RelayFailed | DeadlinePassed | FundingEnded({ funding: Rl::Shortfall })
type SessionPhase = AwaitingConsent | Consented | Minted | Starting | Active | Retiring({ cause: RetireCause }) | Closed({ cause: RetireCause })
type Renewal = RenewalOpen | RenewalRefused({ funding: Rl::Shortfall })
type Session = { phase: SessionPhase, account: str, credential: str, consentExpiresAt: Millis, tokenDigest: str, credentialExpiresAt: Millis,
  expiresAt: Millis, extend: bool, renewal: Renewal, windows: int, sttSettled: Set[int], ttsSettled: Set[int] }
pure val initial: Session = { phase: AwaitingConsent, account: "", credential: "", consentExpiresAt: 0, tokenDigest: "", credentialExpiresAt: 0,
  expiresAt: 0, extend: false, renewal: RenewalOpen, windows: 0, sttSettled: Set(), ttsSettled: Set() }
pure def canConsent(s: Session, account: str, credential: str, now: Millis): bool = s.phase == AwaitingConsent and account != "" and credential != "" and now >= 0
pure def consent(s: Session, account: str, credential: str, now: Millis): Session =
  { ...s, phase: Consented, account: account, credential: credential, consentExpiresAt: now + consentLifetime }
pure def sometimesConsented(s: Session): bool = s.phase == Consented
pure val accountValues = Set("a1", "a2")
pure val credentialValues = Set("k1", "k2")
pure val nowValues = Set(0, 50000, 55000, 60000, 110000, 170000, 400000)
```

### The consent credential mints one session before expiry when its daily speech policy permits it

Minting spends that consent and answers `{version: 1, sessionId, token,
expiresAt, wsUrl}` with the header `X-Eliza-Speech-Extend: 1`. The token is
32 random bytes as 43 unpadded base64url characters with no prefix, which
devices check before they open the socket, and only its digest is kept;
`wsUrl` is `wss://<api host>/api/v1/voice/speech/ws?sessionId=<id>`. The
deadline is one minute away, or the credential's expiry (the `expiresAt` of
`requestAuth`'s `Caller`) if that is sooner. Omitted consent, `false`, or a
missing, expired, foreign or spent nonce gives `403 speech_consent_required`.
Wrong field types or a body that mixes both forms give `400 invalid_request`.
For an ordinary account, a day with too little realtime speech left for a full
window gives `402 allowance_exhausted` with `resetsAt` and leaves the consent
unchanged. An approved complimentary account still spends its valid consent.

```quint
type Verdict = Granted | Declined({ refusal: Refusal })
pure def firstDeadline(now: Millis, credentialExpiresAt: Millis): Millis = M::minOf(now + sessionLifetime, credentialExpiresAt)
pure def consentHolds(s: Session, account: str, credential: str, now: Millis): bool =
  s.phase == Consented and account == s.account and credential == s.credential and now < s.consentExpiresAt
pure def mintDecision(consentValid: bool, now: Millis, speechUsed: Millis, complimentaryCompute: bool): Verdict =
  if (not(consentValid)) Declined({ refusal: refuse(SpeechConsentRequired) })
  else if (not(realtimeSpeechAdmits(speechUsed, windowLength, complimentaryCompute))) Declined({ refusal: refuseAllowance(realtimeSpeechResetsAt(now)) })
  else Granted
pure def mintVerdict(s: Session, account: str, credential: str, now: Millis, speechUsed: Millis, complimentaryCompute: bool): Verdict =
  mintDecision(consentHolds(s, account, credential, now), now, speechUsed, complimentaryCompute)
pure def canMint(s: Session, account: str, credential: str, tokenDigest: str, now: Millis, credentialExpiresAt: Millis, speechUsed: Millis, complimentaryCompute: bool): bool =
  tokenDigest != "" and credentialExpiresAt > now and mintVerdict(s, account, credential, now, speechUsed, complimentaryCompute) == Granted
pure def mint(s: Session, account: str, credential: str, tokenDigest: str, now: Millis, credentialExpiresAt: Millis, speechUsed: Millis, complimentaryCompute: bool): Session =
  { ...s, phase: Minted, tokenDigest: tokenDigest, credentialExpiresAt: credentialExpiresAt, expiresAt: firstDeadline(now, credentialExpiresAt) }
pure def lawEveryMintRefusalIsConsentOrAllowance(consentValid: bool, now: Millis, speechUsed: Millis, complimentaryCompute: bool): bool = {
  val v = mintDecision(consentValid, now, speechUsed, complimentaryCompute)
  match v {
    | Declined(d) => wellFormed(d.refusal) and (if (consentValid) d.refusal.code == AllowanceExhausted else d.refusal.code == SpeechConsentRequired)
    | Granted => consentValid
  }
}
pure def stepTheConsentIsSpentOnlyByMinting(before: Session, via: str, after: Session): bool =
  (before.phase == Consented and after.phase != Consented) implies via == "mint"
pure def sometimesMinted(s: Session): bool = s.phase == Minted
pure val tokenDigestValues = Set("d1")
pure val credentialExpiresAtValues = Set(100000, 86400000)
pure val weight_mint = 3
```

### A minted session accepts one socket before its deadline, and every other upgrade is session_closed

Accepting the socket moves the session to `Starting` durably before the
relay reads its hello; a second upgrade, or one past the deadline, is
`410 session_closed`. The relay must still see the token's hello within
`Rl::helloDeadline` before any window is admitted.

```quint
pure def canOpenSocket(s: Session, now: Millis): bool = s.phase == Minted and now < s.expiresAt
pure def openSocket(s: Session, now: Millis): Session = { ...s, phase: Starting }
pure def socketVerdict(s: Session, now: Millis): Verdict = if (canOpenSocket(s, now)) Granted else Declined({ refusal: refuse(SessionClosed) })
pure def stepOnlyOneSocketIsAccepted(before: Session, via: str, after: Session): bool =
  (after.phase == Starting and before.phase != Starting) implies (via == "openSocket" and before.phase == Minted)
pure def sometimesSocketAccepted(s: Session): bool = s.phase == Starting
```

### Only a consent becomes a session, and a session keeps its owner, its token and its credential's expiry

```quint
pure def isRetiring(p: SessionPhase): bool = match p { | Retiring(r) => true | _ => false }
pure def isClosed(p: SessionPhase): bool = match p { | Closed(r) => true | _ => false }
pure def isOver(p: SessionPhase): bool = isRetiring(p) or isClosed(p)
pure def causeOf(p: SessionPhase): RetireCause = match p { | Retiring(r) => r.cause | Closed(r) => r.cause | _ => RelayFailed }
pure def alwaysASessionComesFromItsConsent(s: Session): bool =
  (s.phase == AwaitingConsent implies (s.account == "" and s.credential == "" and not(s.extend)))
  and (s.phase != AwaitingConsent implies (s.account != "" and s.credential != ""))
  and ((s.phase == AwaitingConsent or s.phase == Consented) iff s.tokenDigest == "")
  and (s.tokenDigest != "" implies s.expiresAt <= s.credentialExpiresAt)
pure def stepIdentityNeverChanges(before: Session, after: Session): bool =
  (before.account != "" implies (after.account == before.account and after.credential == before.credential))
  and (before.tokenDigest != "" implies (after.tokenDigest == before.tokenDigest and after.credentialExpiresAt == before.credentialExpiresAt))
```

## Story: Keep a live session funded and close it with receipts

> As a person paying for speech, I want each minute of a live session paid
> for before it runs and counted once against my day, and the session
> closed only when every minute has its receipt, so that a retry never
> charges twice and nothing runs after I stop it.

### A window lasts a minute and carries at most 60 s of audio in, or 80 s in the first, 4096 characters and 8 MiB of audio out

A window holds `{speech, organization, sessionId, stt:n}` and `{…, tts:n}`,
numbered from 1; each quote is the window's maximum at the provider's price.
The first window has one exception to the 60 s: a device may record for up to
20 s while it connects (`Rl::heldAudioMillis`), so window 1 carries at most 80 s
of audio, its transcription quote covers 80 s, and a charge for measured audio never exceeds its hold. Every later window
carries at most 60 s. A window over its budget is a protocol end of the relay.
A per-call limit on what a live window may cost covers the largest window, the
first: 80 s of audio and 4096 characters at the configured rates
(`windowLimitCovers`).
Each window counts one minute of the day, window 1 included: the day counts
live time, and the audio held while connecting is only charged
([the daily limit](../billing/plans.md)). Its day usage is
written once per window key, so a retried admission counts nothing again.

```quint
pure val windowLength: Millis = millisPerMinute
pure def windowSttMillis(window: int): Millis = if (window == 1) windowLength + Rl::heldAudioMillis else windowLength
pure val windowTtsChars: CharCount = 4096
pure val windowOutputBytes = 8 * 1024 * 1024
pure val maxWindows = 10
pure def sttMillis(pcmBytes: int): Millis = pcmBytes / Rl::pcmBytesPerMillisecond
pure def withinWindowBudget(window: int, pcmBytes: int, ttsChars: CharCount, outputBytes: int): bool =
  pcmBytes >= 0 and pcmBytes <= windowSttMillis(window) * Rl::pcmBytesPerMillisecond and ttsChars >= 0 and ttsChars <= windowTtsChars and outputBytes >= 0 and outputBytes <= windowOutputBytes
pure def windowCost(window: int, microsPerSecond: int, microsPerCharacter: int): int =
  windowSttMillis(window) / millisPerSecond * microsPerSecond + windowTtsChars * microsPerCharacter
pure def windowLimitCovers(windowLimit: int, microsPerSecond: int, microsPerCharacter: int): bool =
  windowLimit >= windowCost(1, microsPerSecond, microsPerCharacter)
pure def lawACoveredLimitCoversEveryWindow(windowLimit: int, window: int, microsPerSecond: int, microsPerCharacter: int): bool =
  (window >= 1 and microsPerSecond >= 0 and windowLimitCovers(windowLimit, microsPerSecond, microsPerCharacter)) implies windowLimit >= windowCost(window, microsPerSecond, microsPerCharacter)
pure def holdKeyOf(organization: str, sessionId: str, window: int, direction: SpeechDirection): HoldKey =
  { service: MeteredSpeech, caller: organization, requestId: sessionId, part: SpeechWindow({ direction: direction, window: window }) }
pure def lawEachWindowAndDirectionHasItsOwnHold(organization: str, sessionId: str, window: int, other: int, direction: SpeechDirection, otherDirection: SpeechDirection): bool =
  holdKeyOf(organization, sessionId, window, direction) == holdKeyOf(organization, sessionId, other, otherDirection) implies (window == other and direction == otherDirection)
pure def lawAudioWithinBudgetFitsTheWindow(window: int, pcmBytes: int): bool =
  withinWindowBudget(window, pcmBytes, 0, 0) implies sttMillis(pcmBytes) <= windowSttMillis(window)
pure val otherValues = Set(1, 2)
pure val windowLimitValues = Set(0, 128880, 130880)
pure val microsPerSecondValues = Set(0, 100)
pure val microsPerCharacterValues = Set(0, 30)
pure val pcmBytesValues = Set(0, 1920000, 1920032, 2560000, 2560032)
```

### A window is admitted only when the day has room for it and both its holds are funded

The applicable daily allowance is checked first. An ordinary day with no
room is `allowance_exhausted`. An unfunded hold is `insufficient_credits`.
Complimentary approval exempts only the day cap and is checked at a fresh
or renewed window, independently of the payment lane. Window 1 is admitted
after the hello. Durable reservation deployments mark both holds dispatched
in that admission. A refusal ends the session before audio. Later windows renew 10 s or less
before the deadline, only for a hello with `extend` and at most 10 in all;
a renewed window ends one window after it is renewed, never past the
credential; the relay then sends `extended`. Each admission checks both full-window quotes. A recorded window counts
in full even when its credential ends the window early. A Worker using
read-only admission reads day usage, funding and socket status together, then
records the window after it ends. A deployment with durable reservations holds both quotes at admission. A refused renewal keeps the session to
its prior deadline.

On deployments with durable reservations, the database gives one cache
ownership of the user and UTC day.
The cache starts with the usage already recorded there. While the cache
owns that day, database admission refuses new windows for the same user,
including requests from another organization. The cache admits the
window, reserves its two directional holds, and records a daily-use
receipt in one operation. The first admission commits both dispatch markers
in that operation before either provider connection starts. Later windows
are marked dispatched when the relay starts using them.

The database applies each window receipt once in sequence. The cache
keeps pending receipts until the database has recorded them, including
after midnight or grant revocation. Each receipt captures whether its
window had complimentary approval at admission. A stored receipt with no
approval field represents ordinary capped admission. The database releases
ownership only when the cache has stopped admission and the database agrees
with its final sequence and
total. During drain, an ownership that never activated can be released
without a window receipt once the shell has verified that no cache owner
could use it.

The shell locks one SQL row per user and UTC day and binds cached ownership
to a single activation generation. The cache uses that generation to commit
the day change, both holds and the receipt together. Database delivery checks
the exact immutable receipt on replay and commits its cursor and total
together. Receipt persistence and the cross-store transfer are shell duties.

```quint
type Funding = Funded | ShortOf({ funding: Rl::Shortfall })
pure val sequenceValues = Set(0, 1, 2, 4)
pure val appliedThroughValues = Set(0, 1, 2, 4)
pure def payableDailySpeechReceipt(speechUsed: Millis, appliedThrough: int, sequence: int, complimentaryCompute: bool): bool =
  M::nextDisposition(appliedThrough, sequence) and realtimeSpeechAdmits(speechUsed, windowLength, complimentaryCompute)
pure def dailySpeechAfterReceipt(speechUsed: Millis, appliedThrough: int, sequence: int, complimentaryCompute: bool): Millis =
  if (payableDailySpeechReceipt(speechUsed, appliedThrough, sequence, complimentaryCompute)) speechUsed + windowLength else speechUsed
pure def lawOnlyTheNextSpeechWindowChangesTheDay(speechUsed: Millis, appliedThrough: int, sequence: int, complimentaryCompute: bool): bool =
  sequence != appliedThrough + 1 implies dailySpeechAfterReceipt(speechUsed, appliedThrough, sequence, complimentaryCompute) == speechUsed
pure def lawARecordedDailySpeechTotalNeverFalls(speechUsed: Millis, appliedThrough: int, sequence: int, complimentaryCompute: bool): bool =
  dailySpeechAfterReceipt(speechUsed, appliedThrough, sequence, complimentaryCompute) >= speechUsed
pure def lawAnExemptReceiptAtTheCapCountsExactlyOnce(appliedThrough: int, sequence: int): bool =
  dailySpeechAfterReceipt(realtimeSpeechPerDay, appliedThrough, sequence, true) ==
    (if (M::nextDisposition(appliedThrough, sequence)) realtimeSpeechPerDay + windowLength else realtimeSpeechPerDay) and
  dailySpeechAfterReceipt(realtimeSpeechPerDay, appliedThrough, sequence, false) == realtimeSpeechPerDay

type SpeechDayPhase = DatabaseDay | PreparedDay | HostedDay | FencedDay
type SpeechDay = { phase: SpeechDayPhase, user: str, utcDay: Millis, generation: str,
  accepted: int, applied: int, used: Millis, recorded: Millis }
pure def mayUseDatabaseDay(owner: SpeechDay, user: str, utcDay: Millis): bool =
  owner.phase == DatabaseDay and owner.user == user and owner.utcDay == utcDay
pure def claimSpeechDay(owner: SpeechDay, user: str, utcDay: Millis, generation: str): SpeechDay =
  if (mayUseDatabaseDay(owner, user, utcDay) and generation != "")
    { ...owner, phase: PreparedDay, generation: generation, used: owner.recorded, accepted: 0, applied: 0 }
  else owner
pure def activateSpeechDay(owner: SpeechDay, generation: str): SpeechDay =
  if (owner.phase == PreparedDay and owner.generation == generation and generation != "") { ...owner, phase: HostedDay }
  else owner
pure def lawAClaimedSpeechDayCannotChangeOwner(owner: SpeechDay, user: str, utcDay: Millis, generation: str): bool =
  owner.phase != DatabaseDay implies (claimSpeechDay(owner, user, utcDay, generation) == owner and not(mayUseDatabaseDay(owner, user, utcDay)))

type HostedWindow = { owner: SpeechDay, funds: M::FundingEscrow }
pure def bothDirectionsFunded(funds: M::FundingEscrow, lane: M::FundingLane, sttQuote: Micros, ttsQuote: Micros, now: Millis): bool =
  M::sponsorshipFits(lane, MeteredSpeech) and M::escrowOffers(funds, lane, sttQuote, now) and
    M::escrowOffers(M::escrowReserve(funds, lane, sttQuote), lane, ttsQuote, now)
pure def admitHostedWindow(hosted: HostedWindow, generation: str, lane: M::FundingLane, sttQuote: Micros, ttsQuote: Micros, now: Millis, complimentaryCompute: bool): HostedWindow =
  if (hosted.owner.phase != HostedDay or hosted.owner.generation != generation or hosted.owner.utcDay != utcDayStart(now) or
    not(realtimeSpeechAdmits(hosted.owner.used, windowLength, complimentaryCompute)) or not(bothDirectionsFunded(hosted.funds, lane, sttQuote, ttsQuote, now))) hosted
  else { owner: { ...hosted.owner, used: hosted.owner.used + windowLength, accepted: hosted.owner.accepted + 1 },
    funds: M::escrowReserve(M::escrowReserve(hosted.funds, lane, sttQuote), lane, ttsQuote) }
pure def lawAnUnfundedSpeechDirectionAdmitsNothing(hosted: HostedWindow, generation: str, lane: M::FundingLane, sttQuote: Micros, ttsQuote: Micros, now: Millis, complimentaryCompute: bool): bool =
  not(bothDirectionsFunded(hosted.funds, lane, sttQuote, ttsQuote, now)) implies
    admitHostedWindow(hosted, generation, lane, sttQuote, ttsQuote, now, complimentaryCompute) == hosted
pure def lawAnAdmittedSpeechWindowDebitsBothAndCountsOnce(hosted: HostedWindow, generation: str, lane: M::FundingLane, sttQuote: Micros, ttsQuote: Micros, now: Millis, complimentaryCompute: bool): bool = {
  val after = admitHostedWindow(hosted, generation, lane, sttQuote, ttsQuote, now, complimentaryCompute)
  after != hosted implies (after.owner.accepted == hosted.owner.accepted + 1 and after.owner.used == hosted.owner.used + windowLength and M::validFundingEscrow(after.funds))
}
pure def projectSpeechWindow(owner: SpeechDay, generation: str, sequence: int, sameReceipt: bool, complimentaryCompute: bool): SpeechDay =
  if ((owner.phase == HostedDay or owner.phase == FencedDay) and sequence <= owner.accepted and
    M::dispositionCourse(owner.applied, sequence, owner.generation == generation, sameReceipt) == M::RecordDisposition and
    payableDailySpeechReceipt(owner.recorded, owner.applied, sequence, complimentaryCompute))
    { ...owner, applied: sequence, recorded: dailySpeechAfterReceipt(owner.recorded, owner.applied, sequence, complimentaryCompute) }
  else owner
pure def lawSpeechReplayAndGapsDoNotMoveTheDay(owner: SpeechDay, generation: str, sequence: int, sameReceipt: bool, complimentaryCompute: bool): bool =
  (owner.generation != generation or not(M::nextDisposition(owner.applied, sequence))) implies
    projectSpeechWindow(owner, generation, sequence, sameReceipt, complimentaryCompute) == owner
pure def fenceSpeechDay(owner: SpeechDay, generation: str): SpeechDay =
  if (owner.phase == HostedDay and owner.generation == generation) { ...owner, phase: FencedDay }
  else owner
pure def releaseSpeechDay(owner: SpeechDay, generation: str): SpeechDay =
  if (M::releaseBarrier(owner.phase == FencedDay, true, owner.applied, owner.accepted, owner.generation == generation, owner.used == owner.recorded))
    { ...owner, phase: DatabaseDay, generation: "" }
  else owner
pure def lawSpeechDayReturnsOnlyAfterBothLedgersAgree(owner: SpeechDay, generation: str): bool =
  releaseSpeechDay(owner, generation) != owner implies (owner.phase == FencedDay and owner.generation == generation and
    owner.applied == owner.accepted and owner.used == owner.recorded and releaseSpeechDay(owner, generation).recorded == owner.recorded)
pure val hostedDay: SpeechDay =
  { phase: HostedDay, user: "owner", utcDay: 0, generation: "day1", accepted: 2, applied: 1, used: 120000, recorded: 60000 }
pure val ownerValues: Set[SpeechDay] = Set(
  { ...hostedDay, phase: DatabaseDay, generation: "", accepted: 0, applied: 0, used: 0, recorded: 0 },
  { ...hostedDay, phase: PreparedDay, accepted: 0, applied: 0, used: 60000, recorded: 60000 },
  hostedDay, { ...hostedDay, phase: FencedDay, applied: 2, recorded: 120000 })
pure val hostedValues: Set[HostedWindow] = Set(
  { owner: hostedDay, funds: M::escrowOf(2, 3, M::OpenEscrow, 900000) },
  { owner: { ...hostedDay, used: realtimeSpeechPerDay - windowLength + 1 }, funds: M::escrowOf(6, 10, M::OpenEscrow, 900000) })
pure val generationValues = Set("", "day1", "different")
pure val userValues = Set("owner", "different")
pure val utcDayValues = Set(0, 86400000)
pure val sttQuoteValues = Set(0, 2, 4)
pure val ttsQuoteValues = Set(0, 2, 4)

pure val renewalLead: Millis = 10 * millisPerSecond
pure def fundingOf(speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): Funding =
  if (not(realtimeSpeechAdmits(speechUsed, windowLength, complimentaryCompute))) ShortOf({ funding: Rl::AllowanceShort })
  else if (not(holdsFunded)) ShortOf({ funding: Rl::CreditsShort }) else Funded
pure def shortfallOf(f: Funding): Rl::Shortfall = match f { | ShortOf(x) => x.funding | _ => Rl::CreditsShort }
pure def canAdmitFirstWindow(s: Session, now: Millis, extend: bool, speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): bool =
  s.phase == Starting and now < s.expiresAt and fundingOf(speechUsed, holdsFunded, complimentaryCompute) == Funded
pure def admitFirstWindow(s: Session, now: Millis, extend: bool, speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): Session = { ...s, phase: Active, extend: extend, windows: 1 }
pure def canRefuseFirstWindow(s: Session, now: Millis, speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): bool =
  s.phase == Starting and now < s.expiresAt and fundingOf(speechUsed, holdsFunded, complimentaryCompute) != Funded
pure def refuseFirstWindow(s: Session, now: Millis, speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): Session =
  { ...s, phase: Retiring({ cause: FundingEnded({ funding: shortfallOf(fundingOf(speechUsed, holdsFunded, complimentaryCompute)) }) }) }
pure def nextDeadline(s: Session, now: Millis): Millis = M::minOf(now + windowLength, s.credentialExpiresAt)
pure def renewalDue(s: Session, now: Millis): bool =
  s.phase == Active and s.extend and s.renewal == RenewalOpen and s.windows < maxWindows
  and now >= s.expiresAt - renewalLead and now < s.expiresAt and nextDeadline(s, now) > s.expiresAt
pure def canRenew(s: Session, now: Millis, speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): bool =
  renewalDue(s, now) and fundingOf(speechUsed, holdsFunded, complimentaryCompute) == Funded
pure def renew(s: Session, now: Millis, speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): Session = { ...s, expiresAt: nextDeadline(s, now), windows: s.windows + 1 }
pure def canRefuseRenewal(s: Session, now: Millis, speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): bool =
  renewalDue(s, now) and fundingOf(speechUsed, holdsFunded, complimentaryCompute) != Funded
pure def refuseRenewal(s: Session, now: Millis, speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): Session =
  { ...s, renewal: RenewalRefused({ funding: shortfallOf(fundingOf(speechUsed, holdsFunded, complimentaryCompute)) }) }
pure def lawARenewalEndsWithinOneWindowOfIt(s: Session, now: Millis, speechUsed: Millis, holdsFunded: bool, complimentaryCompute: bool): bool =
  canRenew(s, now, speechUsed, holdsFunded, complimentaryCompute) implies renew(s, now, speechUsed, holdsFunded, complimentaryCompute).expiresAt <= now + windowLength
pure def lawAShortWindowIsNeverFunded(speechUsed: Millis, complimentaryCompute: bool): bool =
  fundingOf(speechUsed, false, complimentaryCompute) != Funded and
  fundingOf(realtimeSpeechPerDay - windowLength + 1, true, false) == ShortOf({ funding: Rl::AllowanceShort })
pure def alwaysWindowsFollowThePhase(s: Session): bool =
  s.windows >= 0 and s.windows <= maxWindows
  and ((s.phase == AwaitingConsent or s.phase == Consented or s.phase == Minted or s.phase == Starting) implies s.windows == 0)
  and (s.phase == Active implies s.windows >= 1)
  and (s.windows >= 2 implies s.extend)
pure def stepWindowsAreAdmittedOneAtATime(before: Session, via: str, after: Session): bool =
  after.windows != before.windows implies (after.windows == before.windows + 1 and (via == "admitFirstWindow" or via == "renew"))
pure def sometimesActive(s: Session): bool = s.phase == Active
pure def sometimesExtended(s: Session): bool = s.windows >= 2
pure def sometimesRenewalRefused(s: Session): bool = s.phase == Active and s.renewal != RenewalOpen
pure def fundingEnded(c: RetireCause): bool = match c { | FundingEnded(f) => true | _ => false }
pure def sometimesFirstWindowRefused(s: Session): bool = isRetiring(s.phase) and s.windows == 0 and fundingEnded(causeOf(s.phase))
pure val sValues = Set(
  { ...initial, phase: Starting, account: "a1", credential: "k1", tokenDigest: "d1", credentialExpiresAt: 86400000, expiresAt: 60000, extend: true },
  { ...initial, phase: Active, account: "a1", credential: "k1", tokenDigest: "d1", credentialExpiresAt: 86400000, expiresAt: 60000, extend: true, windows: 1 },
  { ...initial, phase: Active, account: "a1", credential: "k1", tokenDigest: "d1", credentialExpiresAt: 100000, expiresAt: 60000, extend: true, windows: 1 },
  { ...initial, phase: Active, account: "a1", credential: "k1", tokenDigest: "d1", credentialExpiresAt: 86400000, expiresAt: 110000, extend: true, windows: 2 })
pure val weight_admitFirstWindow = 4
pure val weight_renew = 4
```

### A stop, a revocation, a withdrawn credential, a deleting account, a failed relay or a passed deadline retires the session, and the relay hears each as its own end

Once the relay is ready, the device's `stop` retires its active session
normally. The session becomes active when its first window is admitted.
A `stop` sent while the relay is opening follows the relay's rule for an
early device frame. The owner's revoke route, a revoked credential or an
account entering `Deleting` ends any minted
session. A relay that ended on its own (no hello in time, a wrong token, a
protocol break, a provider outage) retires an opened one. At the deadline
a session retires as `FundingEnded` if its renewal was refused, else as
`DeadlinePassed`. Retiring refuses new windows; the relay is told the end
through `relayInputsOf`, so funding is never `unauthorized`.

```quint
pure def isLive(p: SessionPhase): bool = p == Minted or p == Starting or p == Active
pure def canRetire(s: Session, cause: RetireCause): bool =
  if (cause == DeviceStopped) s.phase == Active
  else if (cause == RelayFailed) (s.phase == Starting or s.phase == Active)
  else if (cause == CredentialWithdrawn or cause == AccountDeleting) isLive(s.phase)
  else false
pure def retire(s: Session, cause: RetireCause): Session = { ...s, phase: Retiring({ cause: cause }) }
pure def canRevoke(s: Session, account: str): bool = isLive(s.phase) and account == s.account
pure def revoke(s: Session, account: str): Session = { ...s, phase: Retiring({ cause: OwnerRevoked }) }
pure def expiryCause(r: Renewal): RetireCause = match r { | RenewalRefused(x) => FundingEnded({ funding: x.funding }) | _ => DeadlinePassed }
pure def canExpire(s: Session, now: Millis): bool = isLive(s.phase) and now >= s.expiresAt
pure def expire(s: Session, now: Millis): Session = { ...s, phase: Retiring({ cause: expiryCause(s.renewal) }) }
pure def relayInputsOf(cause: RetireCause): List[Rl::RelayInput] = match cause {
  | FundingEnded(f) => List(Rl::FundingRefused({ funding: f.funding }))
  | CredentialWithdrawn => List(Rl::CredentialRefused)
  | DeviceStopped => List()
  | RelayFailed => List()
  | _ => List(Rl::SessionOver)
}
pure def lawOnlyARevokedCredentialEndsTheRelayAsUnauthorized(cause: RetireCause): bool =
  relayInputsOf(cause).includes(Rl::CredentialRefused) iff cause == CredentialWithdrawn
pure def stepRetirementIsFinal(before: Session, after: Session): bool =
  isOver(before.phase) implies (isOver(after.phase) and after.windows == before.windows and after.renewal == before.renewal)
pure val causeValues = Set(DeviceStopped, OwnerRevoked, CredentialWithdrawn, AccountDeleting, RelayFailed, DeadlinePassed, FundingEnded({ funding: Rl::CreditsShort }), FundingEnded({ funding: Rl::AllowanceShort }))
pure def sometimesRevokedByOwner(s: Session): bool = s.phase == Retiring({ cause: OwnerRevoked })
pure def sometimesEndedAtTheOldDeadlineAfterARefusal(s: Session): bool = isRetiring(s.phase) and s.windows >= 1 and fundingEnded(causeOf(s.phase))
```

### Each window settles each direction once, an earlier window while the next one serves and the live one while retiring, and a session closes only with every receipt

A direction whose hold was never marked dispatched releases it. A direction
marked dispatched that the live relay confirms never started settles at
known zero. When the provider was attempted, a final outcome settles the
measured PCM bytes / 32000 seconds or TTS `CharCount` submitted. An attempt
with no final outcome settles its quote. A crash sweeper with an unresolved
dispatch marker and no live observation also settles the quote. The session
records a direction's receipt after metering settles the hold.

A window that a renewal replaced settles while the session is active, once
its own end passes and the next window serves. Its audio and text are final
then, so attempted directions settle as measured. A renewal needs credit for
the live window and the next one, not for every window so far. The live
window settles only while retiring and can still have an unknown provider
outcome.

```quint
type ProviderUse = NotDispatched | ConfirmedUnsent | ProviderAttempted({ finalOutcome: bool })
type Settlement = ReleaseHold | ChargeZero | ChargeQuote | ChargeMeasured
pure def providerUseOf(dispatched: bool, started: bool, finalOutcome: bool): ProviderUse =
  if (not(dispatched)) NotDispatched
  else if (not(started)) ConfirmedUnsent
  else ProviderAttempted({ finalOutcome: finalOutcome })
pure def settlementOf(provider: ProviderUse): Settlement =
  match provider {
    | NotDispatched => ReleaseHold
    | ConfirmedUnsent => ChargeZero
    | ProviderAttempted(result) => if (result.finalOutcome) ChargeMeasured else ChargeQuote
  }
pure def lawAnEndedWindowIsNeverChargedItsQuote(dispatched: bool, started: bool): bool =
  settlementOf(providerUseOf(dispatched, started, true)) != ChargeQuote
pure def lawAConfirmedUnsentDirectionSettlesZero(finalOutcome: bool): bool =
  settlementOf(providerUseOf(true, false, finalOutcome)) == ChargeZero
pure def lawAnUnconfirmedProviderAttemptSettlesItsQuote(finalOutcome: bool): bool =
  not(finalOutcome) implies settlementOf(providerUseOf(true, true, finalOutcome)) == ChargeQuote
pure def settledIn(s: Session, direction: SpeechDirection): Set[int] = if (direction == Transcribe) s.sttSettled else s.ttsSettled
pure def canRecordReceipt(s: Session, window: int, direction: SpeechDirection): bool =
  (isRetiring(s.phase) or (s.phase == Active and window < s.windows))
  and window >= 1 and window <= s.windows and not(settledIn(s, direction).contains(window))
pure def recordReceipt(s: Session, window: int, direction: SpeechDirection): Session =
  if (direction == Transcribe) { ...s, sttSettled: s.sttSettled.union(Set(window)) } else { ...s, ttsSettled: s.ttsSettled.union(Set(window)) }
pure def allSettled(s: Session): bool = s.sttSettled.size() == s.windows and s.ttsSettled.size() == s.windows
pure def canClose(s: Session): bool = isRetiring(s.phase) and allSettled(s)
pure def close(s: Session): Session = { ...s, phase: Closed({ cause: causeOf(s.phase) }) }
pure def alwaysReceiptsComeOnlyFromEndedWindows(s: Session): bool =
  s.sttSettled.forall(w => w >= 1 and w <= s.windows) and s.ttsSettled.forall(w => w >= 1 and w <= s.windows)
  and (not(isOver(s.phase)) implies (s.sttSettled.forall(w => w < s.windows) and s.ttsSettled.forall(w => w < s.windows)))
  and (isClosed(s.phase) implies allSettled(s))
pure def stepReceiptsAndCauseNeverChange(before: Session, after: Session): bool =
  before.sttSettled.subseteq(after.sttSettled) and before.ttsSettled.subseteq(after.ttsSettled)
  and (isOver(before.phase) implies causeOf(after.phase) == causeOf(before.phase))
pure def sometimesEarlierWindowSettledWhileActive(s: Session): bool = s.phase == Active and s.sttSettled.size() >= 1
pure def sometimesRetiringWithAnOpenReceipt(s: Session): bool = isRetiring(s.phase) and s.windows >= 1 and not(allSettled(s))
pure def sometimesClosedAfterTwoWindows(s: Session): bool = isClosed(s.phase) and s.windows >= 2
pure def sometimesClosedByTheDevice(s: Session): bool = s.phase == Closed({ cause: DeviceStopped })
pure val windowValues = Set(1, 2, 3)
pure val weight_recordReceipt = 6
pure val weight_close = 3
```

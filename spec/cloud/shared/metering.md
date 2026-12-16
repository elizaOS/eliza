# Metering

For reservation-backed chat, batch and realtime speech, and Maps, the cloud
reserves funding and marks a hold dispatched before calling the provider.
It settles that hold once. The standalone Eliza Worker reserves and records
dispatch for chat, batch speech and each realtime speech direction before
provider work, including sponsored work. The deployment's supplier permit
is linked to the same receipt. Alpha releases pinned to the read-only Worker
and the Grace Worker use [read-only admission](../identity/requestAuth.md#a-read-only-deployment-returns-inference-before-accounting-and-revalidates-verified-accounts-after-idle-time)
for chat, speech and map tiles. Their calls can share a funding observation and finish
before the Worker records an outcome. Sponsored inference, speech and maps
record the provider's cost against the deployment. This spec owns the `Hold` machine
and the one lost-reply and replay policy; the services keep only validation,
quote, actual cost and admission order. `billing/funds` and `billing/allowance`
apply each hold step to the credit balance and the allowance period in the
same transaction. Sources are develop `packages/cloud/shared/src/lib/services/credits.ts`
(`reserve`, `reconcile`, `COST_BUFFER`) and the Quint models
`billing_reservations`, `billing_sweep` and `subscription_funding_reservations`.

One hold is one row keyed by its `HoldKey`. The shell loads the row, steps it
with the generated adapter and writes it back by compare-and-set; the 5 minute
sweep claims stale rows with `SKIP LOCKED`. Importers use `FundingLane`,
`Hold`, `initial`, `admission`, `reserve`, `markDispatched`, `settleKnown`,
`settleUnknown`, `release`, `sweep`, `fundable`, `splitHold(lane, reserved,
allowanceAvailable)`, `allowanceCharge` and `creditCharge`.

## Story: Never overdraw an account

> As an account owner, I want every paid call to hold money I have before it
> runs, my plan's allowance first, so that no call spends money I do not have.

### A hold reserves half again the quote, capped at what the funding lane offers

The quote is the service's estimate in µUSD, 0 or more. The buffered
quote is 150 % of that estimate, rounded down, with a minimum of 1 µUSD.
`billing/entitlements` chooses the funding lane. An account-funded hold
reserves the smaller of the buffered quote and the available funds, so a
free call on an empty account holds 0. Sponsored inference, speech and maps
reserve the whole buffered quote against the deployment, without using
account funds. `Refused` means the plan could not be read and funds nothing.

```quint
import types.* from "./types"
type FundingLane = AllowanceThenCredits | CreditsOnly | Refused | SponsoredInference | SponsoredSpeech | SponsoredMaps
pure def deploymentFunded(lane: FundingLane): bool = lane == SponsoredInference or lane == SponsoredSpeech or lane == SponsoredMaps
pure def sponsorshipFits(lane: FundingLane, service: MeteredService): bool =
  if (lane == SponsoredInference) service == MeteredInference
  else if (lane == SponsoredSpeech) service == MeteredSpeech
  else if (lane == SponsoredMaps) service == MeteredMaps else true
type HoldPhase = Unfunded | Reserved | Dispatched | Settled | Released
type ChargeBasis = NotCharged | Measured | Quoted
type Hold = { phase: HoldPhase, key: HoldKey, quote: Micros, reserved: Micros, fromAllowance: Micros, fromCredits: Micros, charged: Micros, uncollected: Micros, basis: ChargeBasis, since: Millis, sponsored: bool }
type HoldSplit = { allowancePart: Micros, creditPart: Micros }
pure val holdMarginPercent: int = 150
pure def minOf(a: int, b: int): int = if (a < b) a else b
pure def maxOf(a: int, b: int): int = if (a > b) a else b
pure def reservedFor(quote: Micros): Micros = maxOf(quote * holdMarginPercent / 100, 1)
pure def laneOffers(lane: FundingLane, allowanceAvailable: Micros, creditAvailable: Micros): Micros =
  if (lane == AllowanceThenCredits) allowanceAvailable + creditAvailable
  else if (lane == CreditsOnly) creditAvailable
  else 0
pure def validAmounts(quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): bool =
  quote >= 0 and allowanceAvailable >= 0 and creditAvailable >= 0
pure def fundable(lane: FundingLane, quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): bool =
  validAmounts(quote, allowanceAvailable, creditAvailable) and lane != Refused and (deploymentFunded(lane) or laneOffers(lane, allowanceAvailable, creditAvailable) >= quote)
pure def holdAmount(lane: FundingLane, quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): Micros =
  if (deploymentFunded(lane)) reservedFor(quote) else minOf(reservedFor(quote), laneOffers(lane, allowanceAvailable, creditAvailable))
pure def lawHoldCoversQuoteWithinOffer(lane: FundingLane, quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): bool =
  fundable(lane, quote, allowanceAvailable, creditAvailable) implies (holdAmount(lane, quote, allowanceAvailable, creditAvailable) >= quote and
    (if (deploymentFunded(lane)) holdAmount(lane, quote, allowanceAvailable, creditAvailable) == reservedFor(quote) else holdAmount(lane, quote, allowanceAvailable, creditAvailable) <= laneOffers(lane, allowanceAvailable, creditAvailable)))
pure val quoteValues = Set(0, 1, 2, 3, 4)
pure val allowanceAvailableValues = Set(0, 2, 5)
pure val creditAvailableValues = Set(0, 1, 3, 6)
```

### The allowance pays first, credits pay the rest, and neither part exceeds what it offers

`CreditsOnly` never touches the allowance. Account-funded settlement charges
the allowance part first as well (`allowanceCharge`), and only credits pay
beyond the hold. Sponsored calls hold and charge zero from either account
source, even when provider usage exceeds the quote.

```quint
pure def splitHold(lane: FundingLane, reserved: Micros, allowanceAvailable: Micros): HoldSplit =
  if (lane == AllowanceThenCredits) { allowancePart: minOf(allowanceAvailable, reserved), creditPart: reserved - minOf(allowanceAvailable, reserved) }
  else if (deploymentFunded(lane)) { allowancePart: 0, creditPart: 0 }
  else { allowancePart: 0, creditPart: reserved }
pure def lawSplitStaysWithinEachSource(lane: FundingLane, quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): bool = {
  val reserved = holdAmount(lane, quote, allowanceAvailable, creditAvailable)
  val parts = splitHold(lane, reserved, allowanceAvailable)
  fundable(lane, quote, allowanceAvailable, creditAvailable) implies
    (parts.allowancePart + parts.creditPart == (if (deploymentFunded(lane)) 0 else reserved) and
      parts.allowancePart >= 0 and parts.allowancePart <= allowanceAvailable and parts.creditPart >= 0 and parts.creditPart <= creditAvailable)
}
pure def lawCreditsOnlyAfterTheAllowance(quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): bool = {
  val parts = splitHold(AllowanceThenCredits, holdAmount(AllowanceThenCredits, quote, allowanceAvailable, creditAvailable), allowanceAvailable)
  (fundable(AllowanceThenCredits, quote, allowanceAvailable, creditAvailable) and parts.creditPart > 0) implies parts.allowancePart == allowanceAvailable
}
pure def allowanceCharge(h: Hold): Micros = if (h.sponsored) 0 else minOf(h.charged, h.fromAllowance)
pure def creditCharge(h: Hold): Micros = if (h.sponsored) 0 else h.charged - allowanceCharge(h)
pure def lawSponsoredHoldsNeverChargeAccountFunds(h: Hold): bool =
  h.sponsored implies (allowanceCharge(h) == 0 and creditCharge(h) == 0)
```

### A known key answers its hold unchanged, and a fresh key is admitted only when the lane can fund its quote

This is the one replay policy. The shell loads the key's row in the same
transaction and passes `initial` for an unknown key. A known key answers its
hold whatever its funding now when `sameRequest` (the stored request digest
matches; inference always passes true, D16), else `409 idempotency_conflict`.
A fresh key is refused `503 service_unavailable` when the plan is unreadable
or an amount is negative. Otherwise an account-funded request is refused
`402 insufficient_credits` if its available funds fall below the quote.
Sponsored inference, speech and maps admit the quote even when both account
balances are zero. A sponsored lane reserves only for its own service:
sponsored inference for inference, sponsored speech for speech, and sponsored
maps for maps. No row is written for a refusal.

```quint
type Admission = AdmitHold | ReplayHold | RefuseHold({ code: RefusalCode })
pure def admission(h: Hold, sameRequest: bool, lane: FundingLane, quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): Admission =
  if (h.phase != Unfunded) (if (sameRequest) ReplayHold else RefuseHold({ code: IdempotencyConflict }))
  else if (lane == Refused or not(validAmounts(quote, allowanceAvailable, creditAvailable))) RefuseHold({ code: ServiceUnavailable })
  else if (fundable(lane, quote, allowanceAvailable, creditAvailable)) AdmitHold
  else RefuseHold({ code: InsufficientCredits })
pure val initial: Hold = { phase: Unfunded, key: { service: MeteredInference, caller: "", requestId: "", part: WholeRequest }, quote: 0, reserved: 0, fromAllowance: 0, fromCredits: 0, charged: 0, uncollected: 0, basis: NotCharged, since: 0, sponsored: false }
pure def holdKeyOf(h: Hold): HoldKey = { service: h.key.service, caller: h.key.caller, requestId: h.key.requestId, part: h.key.part }
pure def canReserve(h: Hold, key: HoldKey, quote: Micros, lane: FundingLane, allowanceAvailable: Micros, creditAvailable: Micros, now: Millis): bool =
  h.phase == Unfunded and now >= 0 and sponsorshipFits(lane, key.service) and fundable(lane, quote, allowanceAvailable, creditAvailable)
pure def reserve(h: Hold, key: HoldKey, quote: Micros, lane: FundingLane, allowanceAvailable: Micros, creditAvailable: Micros, now: Millis): Hold = {
  val reserved = holdAmount(lane, quote, allowanceAvailable, creditAvailable)
  val parts = splitHold(lane, reserved, allowanceAvailable)
  { ...h, phase: Reserved, key: { service: key.service, caller: key.caller, requestId: key.requestId, part: key.part }, quote: quote, reserved: reserved, fromAllowance: parts.allowancePart, fromCredits: parts.creditPart, since: now, sponsored: deploymentFunded(lane) }
}
pure val keyValues = Set({ service: MeteredInference, caller: "c1", requestId: "r1", part: WholeRequest }, { service: MeteredSpeech, caller: "c1", requestId: "s1", part: SpeechWindow({ direction: Transcribe, window: 1 }) }, { service: MeteredMaps, caller: "c1", requestId: "m1", part: WholeRequest })
pure val nowValues = Set(0, 900000, 8100000)
pure def stepTermsFixedOnceReserved(before: Hold, after: Hold): bool =
  before.phase != Unfunded implies (after.key == before.key and after.quote == before.quote and after.reserved == before.reserved and after.fromAllowance == before.fromAllowance and after.fromCredits == before.fromCredits and after.sponsored == before.sponsored)
```

### A reserved hold covers its quote and splits only account-funded holds between allowance and credits

```quint
pure def alwaysHoldSplitsExactly(h: Hold): bool =
  h.phase != Unfunded implies (h.quote >= 0 and h.reserved >= h.quote and h.fromAllowance >= 0 and h.fromCredits >= 0 and h.fromAllowance + h.fromCredits == (if (h.sponsored) 0 else h.reserved) and h.since >= 0 and (h.sponsored implies (h.key.service == MeteredInference or h.key.service == MeteredSpeech or h.key.service == MeteredMaps)))
pure def sometimesAllowanceAndCreditsShareAHold(h: Hold): bool = h.fromAllowance > 0 and h.fromCredits > 0
```

### Durable cache admission requires reserved organization funds for an account-funded call

On deployments with durable reservations, the database holds allowance and
credits before the cache admits an account-funded call. Sponsored inference and speech still use dispatch receipts,
without reserving either source from the account. In a deployment that reserves
funds, these calls use the same open funding generation as account-funded calls.
Each organization has one active funding lease shared by all its
credentials. The cache allocates the allowance first for eligible calls,
keeps every live reservation, and deducts settled charges from those same
funds. A known charge beyond the reservation can use idle credits.
An unknown charge uses the original quote. An undispatched release
uses none of the hold. An expired or fenced lease refuses new reservations.

A map tile takes a dispatch receipt in the cache, as an inference call
does: from the organization's lease when it is account-funded, and against
the deployment when Maps is sponsored. Every other Maps request keeps its
request and answer in the database. Sponsored Maps holds
only deployment funding and leaves cache leases alone. Account-funded
Maps first tries its normal reservation in the database. If it needs idle
money from the active cache lease, the cache records a return against that
lease for the same Maps request and moves those funds out of the pool.
The database records the return in the lease sequence and reserves the
Maps hold in the same transaction. If that request is interrupted, the
next sweep can return the funds without admitting a Maps call.

The database records settled charges, releases and returns in the order
assigned by the cache. A replay must match the exact receipt previously
recorded for that sequence. A gap, a different generation, or mismatched
receipt content cannot advance the ledger. The database returns idle
funds after the cache is fenced, all live reservations have ended, every
receipt through the final sequence is recorded, and the remaining
balances agree. Only a fenced lease is released this way.

The shell binds receipt identity to the original hold or Maps request.
SQL locks the organization's lease and changes its receipt cursor, balances
and any Maps hold in the same transaction. The cache reserves and enqueues
in one durable write. During drain, the shell also releases a prepared lease
when it verifies the lease never activated. The model below gives the balance
and disposition decisions for one organization's activated lease.

```quint
type EscrowBucket = { granted: Micros, held: Micros, spent: Micros, returned: Micros }
type EscrowPhase = PreparedEscrow | OpenEscrow | FencedEscrow | ReleasedEscrow
type FundingEscrow = { allowance: EscrowBucket, credit: EscrowBucket, phase: EscrowPhase, expiresAt: Millis }
pure def escrowRemaining(bucket: EscrowBucket): Micros = bucket.granted - bucket.held - bucket.spent - bucket.returned
pure def validEscrowBucket(bucket: EscrowBucket): bool =
  bucket.held >= 0 and bucket.spent >= 0 and bucket.returned >= 0 and escrowRemaining(bucket) >= 0
pure def validFundingEscrow(escrow: FundingEscrow): bool =
  validEscrowBucket(escrow.allowance) and validEscrowBucket(escrow.credit)
pure def escrowOffers(escrow: FundingEscrow, lane: FundingLane, quote: Micros, now: Millis): bool =
  escrow.phase == OpenEscrow and now < escrow.expiresAt and validFundingEscrow(escrow) and
    fundable(lane, quote, escrowRemaining(escrow.allowance), escrowRemaining(escrow.credit))
pure def escrowReserve(escrow: FundingEscrow, lane: FundingLane, quote: Micros): FundingEscrow = {
  val a = escrowRemaining(escrow.allowance)
  val c = escrowRemaining(escrow.credit)
  val parts = splitHold(lane, holdAmount(lane, quote, a, c), a)
  { ...escrow,
    allowance: { ...escrow.allowance, held: escrow.allowance.held + parts.allowancePart },
    credit: { ...escrow.credit, held: escrow.credit.held + parts.creditPart } }
}
pure def unusedBucket(available: Micros): EscrowBucket = { granted: available, held: 0, spent: 0, returned: 0 }
pure def escrowOf(allowanceAvailable: Micros, creditAvailable: Micros, phase: EscrowPhase, expiresAt: Millis): FundingEscrow =
  { allowance: unusedBucket(allowanceAvailable), credit: unusedBucket(creditAvailable), phase: phase, expiresAt: expiresAt }
pure val escrowValues = Set(escrowOf(0, 0, OpenEscrow, 900000), escrowOf(6, 10, FencedEscrow, 900000),
  { allowance: { granted: 6, held: 2, spent: 1, returned: 1 }, credit: { granted: 10, held: 3, spent: 1, returned: 1 }, phase: OpenEscrow, expiresAt: 900000 })
pure def lawCachedReservationsStayWithinLeasedFunding(escrow: FundingEscrow, lane: FundingLane, quote: Micros, now: Millis): bool =
  escrowOffers(escrow, lane, quote, now) implies validFundingEscrow(escrowReserve(escrow, lane, quote))
pure def lawFencedOrExpiredFundingCannotAdmit(allowanceAvailable: Micros, creditAvailable: Micros, lane: FundingLane, quote: Micros, now: Millis): bool =
  not(escrowOffers(escrowOf(allowanceAvailable, creditAvailable, FencedEscrow, now + 1), lane, quote, now)) and
  not(escrowOffers(escrowOf(allowanceAvailable, creditAvailable, OpenEscrow, now), lane, quote, now))

type EscrowOutcome = MeasuredEscrow({ actual: Micros }) | QuotedEscrow | UndispatchedEscrow
pure def terminalEscrowHold(escrow: FundingEscrow, hold: Hold, settlementKind: EscrowOutcome): Hold = match settlementKind {
  | MeasuredEscrow(x) => settleKnown(hold, x.actual, escrowRemaining(escrow.credit))
  | QuotedEscrow => settleUnknown(hold)
  | UndispatchedEscrow => release(hold)
}
pure def escrowContainsHold(escrow: FundingEscrow, hold: Hold): bool =
  validFundingEscrow(escrow) and not(hold.sponsored) and hold.quote >= 0 and
    hold.fromAllowance >= 0 and hold.fromAllowance <= escrow.allowance.held and
    hold.fromCredits >= 0 and hold.fromCredits <= escrow.credit.held and
    hold.fromAllowance + hold.fromCredits == hold.reserved and hold.reserved >= hold.quote
pure def escrowPays(escrow: FundingEscrow, hold: Hold, settlementKind: EscrowOutcome): bool =
  escrowContainsHold(escrow, hold) and match settlementKind {
    | MeasuredEscrow(x) => canSettleKnown(hold, x.actual, escrowRemaining(escrow.credit))
    | QuotedEscrow => canSettleUnknown(hold)
    | UndispatchedEscrow => canRelease(hold) and hold.charged == 0
  }
pure def settleEscrowBucket(bucket: EscrowBucket, reserved: Micros, charged: Micros): EscrowBucket =
  { ...bucket, held: bucket.held - reserved, spent: bucket.spent + charged }
pure def escrowAfterSettlement(escrow: FundingEscrow, hold: Hold, settlementKind: EscrowOutcome): FundingEscrow = {
  val terminal = terminalEscrowHold(escrow, hold, settlementKind)
  { ...escrow,
    allowance: settleEscrowBucket(escrow.allowance, hold.fromAllowance, allowanceCharge(terminal)),
    credit: settleEscrowBucket(escrow.credit, hold.fromCredits, creditCharge(terminal)) }
}
pure val escrowHoldValues: Set[Hold] = Set(
  { ...initial, phase: Reserved, quote: 2, reserved: 3, fromAllowance: 1, fromCredits: 2 },
  { ...initial, phase: Dispatched, quote: 2, reserved: 3, fromAllowance: 1, fromCredits: 2 })
pure val escrowOutcomeValues = Set(MeasuredEscrow({ actual: 0 }), MeasuredEscrow({ actual: 9 }), QuotedEscrow, UndispatchedEscrow)
pure def lawEscrowSettlementConservesFunding(escrow: FundingEscrow, escrowHold: Hold, escrowOutcome: EscrowOutcome): bool =
  escrowPays(escrow, escrowHold, escrowOutcome) implies validFundingEscrow(escrowAfterSettlement(escrow, escrowHold, escrowOutcome))

pure def escrowCanReturn(escrow: FundingEscrow, part: HoldSplit, now: Millis): bool =
  escrow.phase == OpenEscrow and now < escrow.expiresAt and validFundingEscrow(escrow) and
    part.allowancePart >= 0 and part.allowancePart <= escrowRemaining(escrow.allowance) and
    part.creditPart >= 0 and part.creditPart <= escrowRemaining(escrow.credit)
pure def escrowAfterReturn(escrow: FundingEscrow, part: HoldSplit): FundingEscrow =
  { ...escrow,
    allowance: { ...escrow.allowance, returned: escrow.allowance.returned + part.allowancePart },
    credit: { ...escrow.credit, returned: escrow.credit.returned + part.creditPart } }
pure val partValues: Set[HoldSplit] = Set({ allowancePart: 1, creditPart: 1 }, { allowancePart: 2, creditPart: 3 })
pure def lawMapsReturnsOnlyIdleFunding(escrow: FundingEscrow, part: HoldSplit, now: Millis): bool =
  escrowCanReturn(escrow, part, now) implies validFundingEscrow(escrowAfterReturn(escrow, part))

type DispositionCourse = RecordDisposition | ReplayDisposition | RefuseDisposition
pure def nextDisposition(appliedThrough: int, sequence: int): bool =
  sequence > 0 and sequence == appliedThrough + 1
pure def nextFencedDisposition(appliedThrough: int, sequence: int, fence: int): bool =
  sequence <= fence and nextDisposition(appliedThrough, sequence)
pure def dispositionCourse(appliedThrough: int, sequence: int, sameGeneration: bool, sameReceipt: bool): DispositionCourse =
  if (not(sameGeneration) or sequence <= 0) RefuseDisposition
  else if (nextDisposition(appliedThrough, sequence)) RecordDisposition
  else if (sequence <= appliedThrough and sameReceipt) ReplayDisposition
  else RefuseDisposition
pure def lawFundingDispositionAdvancesOnlyOne(appliedThrough: int, sequence: int, sameGeneration: bool, sameReceipt: bool): bool =
  (dispositionCourse(appliedThrough, sequence, sameGeneration, sameReceipt) == RecordDisposition) iff
    (sameGeneration and nextDisposition(appliedThrough, sequence))
pure def lawFundingDispositionReplaysOnlyTheSameReceipt(appliedThrough: int, sequence: int, sameGeneration: bool, sameReceipt: bool): bool =
  (dispositionCourse(appliedThrough, sequence, sameGeneration, sameReceipt) == ReplayDisposition) iff
    (sameGeneration and sameReceipt and sequence > 0 and sequence <= appliedThrough)
pure def lawFundingDispositionCannotAdvancePastFence(appliedThrough: int, sequence: int, terminalSequence: int): bool =
  sequence > terminalSequence implies not(nextFencedDisposition(appliedThrough, sequence, terminalSequence))
pure def releaseBarrier(fenced: bool, noLiveHolds: bool, appliedThrough: int, terminalSequence: int, sameGeneration: bool, sameRemainder: bool): bool =
  fenced and noLiveHolds and sameGeneration and sameRemainder and terminalSequence >= 0 and appliedThrough == terminalSequence
pure def lawFundingCannotReleaseBeforeAllDispositions(fenced: bool, noLiveHolds: bool, appliedThrough: int, terminalSequence: int, sameGeneration: bool, sameRemainder: bool): bool =
  releaseBarrier(fenced, noLiveHolds, appliedThrough, terminalSequence, sameGeneration, sameRemainder) implies
    (fenced and noLiveHolds and appliedThrough == terminalSequence and sameGeneration and sameRemainder)
pure def releaseEscrow(escrow: FundingEscrow, appliedThrough: int, terminalSequence: int, sameGeneration: bool, sameRemainder: bool): FundingEscrow =
  if (validFundingEscrow(escrow) and releaseBarrier(escrow.phase == FencedEscrow,
    escrow.allowance.held == 0 and escrow.credit.held == 0, appliedThrough, terminalSequence, sameGeneration, sameRemainder))
    { ...escrowAfterReturn(escrow, { allowancePart: escrowRemaining(escrow.allowance), creditPart: escrowRemaining(escrow.credit) }), phase: ReleasedEscrow }
  else escrow
pure def lawLeaseReleaseReturnsOnlyRemainingFunding(escrow: FundingEscrow, appliedThrough: int, terminalSequence: int, sameGeneration: bool, sameRemainder: bool): bool = {
  val after = releaseEscrow(escrow, appliedThrough, terminalSequence, sameGeneration, sameRemainder)
  after != escrow implies (validFundingEscrow(after) and escrowRemaining(after.allowance) == 0 and escrowRemaining(after.credit) == 0 and
    after.allowance.spent == escrow.allowance.spent and after.credit.spent == escrow.credit.spent)
}
pure val appliedThroughValues = Set(0, 1, 2, 4)
pure val sequenceValues = Set(0, 1, 2, 4)
pure val terminalSequenceValues = Set(0, 1, 2, 4)
```

## Story: Settle every call once

> As an account owner, I want every paid call charged once, for what it cost
> when that is known and for its quote when the reply was lost, so that I
> never pay twice and never pay for a call that never reached a provider.

### A call reaches its provider only after its hold is durably marked dispatched

For deployments that reserve funds in the cache, the durable dispatch record
lives in the shared cache. It includes the request key, owner, quote, observed lane and, for an
account-funded call, its exact reservation against a database funding lease.
The ledger worker consumes the original reservation and outcome idempotently.
It records the exact quote and charges the delegated funds. The provider
call and response do not wait for the ledger.

The cache for dispatch receipts must persist writes across process restarts
and retain keys until the application removes them. Admission refuses a call
when it cannot durably claim its key. After the ledger commits, the cache
drops the pending receipt. It keeps a small replay marker for every chat:
even when the server chooses the request ID it returns that ID in
`X-Request-Id`, and callers can send it back on a later chat. An explicitly
keyed synthesis keeps the same marker. Batch transcription and synthesis
without an idempotency key use fresh private IDs, so their completion removes
the marker too. A realtime window retains its marker until the session
credential expires, after which the session can never open or resume again.
Pending ledger receipts survive every replay deadline until acknowledged.

At deployment cutover, stop admitting new metered calls on the old revision,
including speech consent, session mint and socket claim, and drain work
already admitted there before opening the cache-backed revision on the same
ledger. Staging and production use distinct namespaces. On its first
credential refresh for each organization the new deployment imports the
ledger's replayable keys in bounded pages before making the grant available.
Its persisted cursor lets another refresh resume after interruption.

For rollback, set the durable `admission:drain` key in the deployment's
cache namespace and keep its scheduled sweeps running. The cache refuses
new chat, batch and realtime speech admissions and new Maps returns from
the lease, while already admitted work can finish. Maps can still reserve
available funds in the database outside the lease. The sweeps reconcile
interrupted SQL retirement of existing cached tickets without migrating new
tickets. Wait for those sweeps to finish, for the due queues for usage, Maps
returns, funding leases, speech receipts and speech days to empty, and for
the corresponding database ownership rows to be released before reopening
admission on the database revision. The database keeps each daily quota and
each settled idempotency key. Preserve the drained cache. A new cutover
after database admission uses a fresh durable cache that imports from the
reconciled ledger.

The shell commits `markDispatched` before the first provider byte; a crash
before that commit leaves a hold that was never dispatched. Standalone chat
and batch speech recheck the credential and account, then check the funding
lane and mark dispatch under the same organization lock used to revoke its
grant. They release the hold when standing is lost. A realtime window locks
the organization when admitting the window and captures both directions'
funding then. Cache-backed services use the standing and lane in the grant
observed for this request.

```quint
pure def canMarkDispatched(h: Hold, now: Millis): bool = h.phase == Reserved and now >= h.since
pure def markDispatched(h: Hold, now: Millis): Hold = { ...h, phase: Dispatched, since: now }
pure def mayCallProvider(h: Hold): bool = h.phase == Dispatched
pure def sometimesDispatched(h: Hold): bool = h.phase == Dispatched
```

### A known outcome charges the actual cost, beyond the hold only from free credits, and leaves the rest uncollected

`creditFree` is the credit balance not held by any hold at settlement. A
dispatched call is never released: a refusal or terminal error after dispatch
settles as a known outcome at its observed price, 0 when nothing was served.
The cached worker uses idle leased credits when it records the outcome.
If any measured cost remains, the ledger can collect it from credits outside
the lease that are still free when the receipt is committed.
For a sponsored call, the deployment pays the cost submitted at settlement
in full. The service decides which observed costs it submits.

```quint
pure def canSettleKnown(h: Hold, actual: Micros, creditFree: Micros): bool = h.phase == Dispatched and actual >= 0 and creditFree >= 0
pure def settleKnown(h: Hold, actual: Micros, creditFree: Micros): Hold = {
  val charged = if (h.sponsored) actual else minOf(actual, h.reserved + creditFree)
  { ...h, phase: Settled, basis: Measured, charged: charged, uncollected: actual - charged }
}
pure val actualValues = Set(0, 1, 3, 9)
pure val creditFreeValues = Set(0, 2)
pure def alwaysUncollectedOnlyBeyondTheHold(h: Hold): bool = h.uncollected > 0 implies (h.basis == Measured and h.charged >= h.reserved)
pure def sometimesRefundedPart(h: Hold): bool = h.basis == Measured and h.charged > 0 and h.charged < h.reserved
pure def sometimesOverageCollected(h: Hold): bool = h.basis == Measured and h.charged > h.reserved and h.uncollected == 0
pure def sometimesOverageUncollected(h: Hold): bool = h.uncollected > 0
pure def sometimesSettledAtZero(h: Hold): bool = h.basis == Measured and h.charged == 0
```

### A dispatched call whose outcome is unknown is charged its quote, and one never dispatched is charged nothing

`settleUnknown` is for a dispatched call whose service cannot compute an
actual cost; `release` is for a call that never reached a provider. Each
service spec says which of its outcomes is which.

```quint
pure def canSettleUnknown(h: Hold): bool = h.phase == Dispatched
pure def settleUnknown(h: Hold): Hold = { ...h, phase: Settled, basis: Quoted, charged: h.quote, uncollected: 0 }
pure def canRelease(h: Hold): bool = h.phase == Reserved
pure def release(h: Hold): Hold = { ...h, phase: Released }
pure def alwaysChargeMatchesPhase(h: Hold): bool =
  h.charged >= 0 and h.uncollected >= 0 and (h.phase == Settled iff h.basis != NotCharged) and (h.phase != Settled implies (h.charged == 0 and h.uncollected == 0)) and (h.basis == Quoted implies (h.charged == h.quote and h.uncollected == 0))
pure def stepChargedOnlyAfterDispatch(before: Hold, after: Hold): bool = (after.phase == Settled and before.phase != Settled) implies before.phase == Dispatched
pure def sometimesLostReplyChargedItsQuote(h: Hold): bool = h.basis == Quoted
pure def sometimesReleasedUncharged(h: Hold): bool = h.phase == Released
```

### A settled or released hold never changes again

A second writer (the request and the sweep race) finds the hold terminal
and moves no money.

```quint
pure def stepTerminalIsFinal(before: Hold, after: Hold): bool = (before.phase == Settled or before.phase == Released) implies after == before
```

### The sweep releases a hold reserved for 15 minutes or more and charges the quote of one dispatched for 2 hours or more

One run orders stale rows by `(since, key)` and moves its cursor past every
row it visits, a failed one included, so a row that fails to settle is retried
only in the next run and never blocks later rows; the shell's sweep test
covers this.

```quint
type SweepAction = SweepNothing | SweepRelease | SweepSettleUnknown
pure val reservedTimeout: Millis = 15 * millisPerMinute
pure val dispatchedTimeout: Millis = 2 * millisPerHour
pure def sweepActionFor(h: Hold, now: Millis): SweepAction =
  if (h.phase == Reserved and now - h.since >= reservedTimeout) SweepRelease
  else if (h.phase == Dispatched and now - h.since >= dispatchedTimeout) SweepSettleUnknown
  else SweepNothing
pure def canSweep(h: Hold, now: Millis): bool = sweepActionFor(h, now) != SweepNothing
pure def sweep(h: Hold, now: Millis): Hold = if (sweepActionFor(h, now) == SweepRelease) release(h) else settleUnknown(h)
```

### Public provider work consumes one locally held permit from a bounded shared reservation

Before the standalone public Worker starts a provider operation, it consumes one
permit held only by its own isolate. The background issuer reserves the verified
worst-case supplier cost for that operation against the UTC day's deployment,
provider, organization and account limits. It also reserves applicable credential
and plan rate capacity in every minute during which the permit can dispatch.
Every dimension must fit in the same transaction. A missing supplier ceiling, expired account observation, missing
permit or unavailable issuer refuses dispatch. Credentials and funding must be
current within sixty seconds and eligible at dispatch. A permit expires no
later than its observation, credential, funding or UTC day ends. Unused permits
lost with an isolate and lost settlements continue to count for the period.
A surviving isolate can return capacity it proves unused. A measured supplier
upper bound and money actually collected from the customer can reduce the
reserved loss once for that physical attempt. A sponsored accounting entry
collects no customer money, and retries cannot reuse a prior payment.

```quint
pure def providerCapacityRemaining(ceiling: int, reserved: int, units: int): int =
  if (ceiling <= reserved or reserved < 0 or units <= 0) 0 else (ceiling - reserved) / units
pure def lawIssuedProviderCapacityFits(ceiling: int, reserved: int, units: int): bool =
  (ceiling >= reserved and reserved >= 0 and units > 0) implies
    reserved + providerCapacityRemaining(ceiling, reserved, units) * units <= ceiling
```

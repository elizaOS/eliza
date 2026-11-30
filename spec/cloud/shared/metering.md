# Metering

Each paid chat, speech or maps request settles one funding key. A standalone
service reserves funding and marks dispatch before sending the request. A
cache-backed inference or speech service checks the quote against its read
of the account and sends the request immediately. It records the outcome in
the background. Sponsored inference records the provider's cost against the
deployment. This spec owns the `Hold` machine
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

The quote is the service's estimate in µUSD, 0 or more. The hold is 150 % of
it and at least 1 µUSD (develop's `COST_BUFFER` and `MIN_RESERVATION`), but
never more than the lane offers, so a call the account can pay at its quote
still runs; a free call on an empty lane holds 0. `billing/entitlements` chooses the
lane and passes it in. Sponsored inference holds its buffered provider quote
against the deployment with no account funding requirement. `Refused` means
the plan could not be read and funds nothing.

```quint
import types.* from "./types"
type FundingLane = AllowanceThenCredits | CreditsOnly | Refused | SponsoredInference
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
  validAmounts(quote, allowanceAvailable, creditAvailable) and lane != Refused and (lane == SponsoredInference or laneOffers(lane, allowanceAvailable, creditAvailable) >= quote)
pure def holdAmount(lane: FundingLane, quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): Micros =
  if (lane == SponsoredInference) reservedFor(quote) else minOf(reservedFor(quote), laneOffers(lane, allowanceAvailable, creditAvailable))
pure def lawHoldCoversQuoteWithinOffer(lane: FundingLane, quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): bool =
  fundable(lane, quote, allowanceAvailable, creditAvailable) implies (holdAmount(lane, quote, allowanceAvailable, creditAvailable) >= quote and
    (if (lane == SponsoredInference) holdAmount(lane, quote, allowanceAvailable, creditAvailable) == reservedFor(quote) else holdAmount(lane, quote, allowanceAvailable, creditAvailable) <= laneOffers(lane, allowanceAvailable, creditAvailable)))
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
  else if (lane == SponsoredInference) { allowancePart: 0, creditPart: 0 }
  else { allowancePart: 0, creditPart: reserved }
pure def lawSplitStaysWithinEachSource(lane: FundingLane, quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): bool = {
  val reserved = holdAmount(lane, quote, allowanceAvailable, creditAvailable)
  val parts = splitHold(lane, reserved, allowanceAvailable)
  fundable(lane, quote, allowanceAvailable, creditAvailable) implies
    (parts.allowancePart + parts.creditPart == (if (lane == SponsoredInference) 0 else reserved) and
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
A fresh key is refused `402 insufficient_credits` when the lane offers less
than the quote, and `503 service_unavailable` when the plan is unreadable or
an amount is negative (a cloud fault, not a lack of money). No row is written
for a refusal.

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
  h.phase == Unfunded and now >= 0 and (lane != SponsoredInference or Set(MeteredInference, MeteredSpeech).contains(key.service)) and fundable(lane, quote, allowanceAvailable, creditAvailable)
pure def reserve(h: Hold, key: HoldKey, quote: Micros, lane: FundingLane, allowanceAvailable: Micros, creditAvailable: Micros, now: Millis): Hold = {
  val reserved = holdAmount(lane, quote, allowanceAvailable, creditAvailable)
  val parts = splitHold(lane, reserved, allowanceAvailable)
  { ...h, phase: Reserved, key: { service: key.service, caller: key.caller, requestId: key.requestId, part: key.part }, quote: quote, reserved: reserved, fromAllowance: parts.allowancePart, fromCredits: parts.creditPart, since: now, sponsored: lane == SponsoredInference }
}
pure val keyValues = Set({ service: MeteredInference, caller: "c1", requestId: "r1", part: WholeRequest }, { service: MeteredSpeech, caller: "c1", requestId: "s1", part: SpeechWindow({ direction: Transcribe, window: 1 }) })
pure val nowValues = Set(0, 900000, 8100000)
pure def stepTermsFixedOnceReserved(before: Hold, after: Hold): bool =
  before.phase != Unfunded implies (after.key == before.key and after.quote == before.quote and after.reserved == before.reserved and after.fromAllowance == before.fromAllowance and after.fromCredits == before.fromCredits and after.sponsored == before.sponsored)
```

### A reserved hold covers its quote and splits only account-funded holds between allowance and credits

```quint
pure def alwaysHoldSplitsExactly(h: Hold): bool =
  h.phase != Unfunded implies (h.quote >= 0 and h.reserved >= h.quote and h.fromAllowance >= 0 and h.fromCredits >= 0 and h.fromAllowance + h.fromCredits == (if (h.sponsored) 0 else h.reserved) and h.since >= 0 and (h.sponsored implies Set(MeteredInference, MeteredSpeech).contains(h.key.service)))
pure def sometimesAllowanceAndCreditsShareAHold(h: Hold): bool = h.fromAllowance > 0 and h.fromCredits > 0
```

## Story: Settle every call once

> As an account owner, I want every paid call charged once, for what it cost
> when that is known and for its quote when the reply was lost, so that I
> never pay twice and never pay for a call that never reached a provider.

### A cached call dispatches under observed funding and records its outcome in the background

A cache-backed call reads its account, funding and any observable chat replay
marker in one cache operation. It can dispatch immediately when the observed
lane funds its quote. Concurrent calls can spend the same observed funds.
The ledger reserves what remains, records the original quote and actual cost,
and records any cost beyond the available funds as uncollected.

When the provider answers, fails or the caller disconnects, the Worker
schedules its outcome under the request lifetime. A background write
atomically stores the first outcome for the organization's key and adds it to
the settlement queue. Response headers, stream frames, the final frame and
the response body never wait for this write or the ledger. A pending receipt
survives process restarts until the ledger commits. If the cache write
fails, the background task attempts the ledger directly. Losing the Worker
before either store receives the outcome can leave that call unbilled.

A chat whose first outcome is visible refuses the same key. Concurrent
requests can reach the provider before either outcome is visible. The ledger
commits at most one charge for their shared key. The cache keeps chat replay
markers, including for a server-generated ID returned in `X-Request-Id`.
Speech receipts leave the cache after ledger commit. The ledger continues
to deduplicate keyed synthesis and realtime windows.
Durability and retention of pending receipts require persistence across
cache restarts and eviction disabled.

At deployment cutover, stop admitting new metered calls on the old revision,
including speech consent, session mint and socket claim, and drain work
already admitted there before opening the cache-backed revision on the same
ledger. Staging and production
use distinct namespaces. On its first credential refresh for each
organization the new deployment imports the ledger's replayable chat keys in
bounded pages before making the grant available. Its persisted cursor lets
another refresh resume after interruption. Overlapping revisions would
otherwise be able to send the same request to a provider: each could admit it
before a receipt in its own store was visible, although the ledger enforces
a single usage row for the key. Rollback likewise stops new cached admissions,
drains in-flight calls and commits pending receipts before reopening database
admission. Preserve the cache through rollback. If the database-admission
revision has since accepted calls, reimport from the reconciled ledger into
a fresh durable cache before switching admission again.

Standalone services check the current credential, account and lane, release
the hold if standing is lost, and commit `markDispatched` before calling the
provider. Cached services use the standing and funding observed for this
request.

```quint
pure def canMarkDispatched(h: Hold, now: Millis): bool = h.phase == Reserved and now >= h.since
pure def markDispatched(h: Hold, now: Millis): Hold = { ...h, phase: Dispatched, since: now }
pure def mayCallProvider(h: Hold): bool = h.phase == Dispatched
pure def cachedAdmission(replayed: bool, lane: FundingLane, quote: Micros, allowanceAvailable: Micros, creditAvailable: Micros): Admission =
  if (replayed) ReplayHold else admission(initial, true, lane, quote, allowanceAvailable, creditAvailable)
pure def sometimesDispatched(h: Hold): bool = h.phase == Dispatched
```

### A known outcome charges the actual cost, beyond the hold only from free credits, and leaves the rest uncollected

`creditFree` is the credit balance not held by any hold at settlement. A
dispatched call is never released: a refusal or terminal error after dispatch
settles as a known outcome at its observed price, 0 when nothing was served.
For sponsored inference, the deployment pays the observed price in full,
including any overage.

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

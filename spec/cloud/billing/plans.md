# Plan catalog

The plans the cloud sells, what each includes and the request rates each
allows. The catalog is fixed in code: an operator changes it only with
a release. Downstream readers
are the products' plan screens, which list the paid plans by price and choose
an upgrade or a downgrade by order. `spec/cloud/deployment.md` checks at
start-up that the payment provider sells each paid plan at these terms;
which plan an organization has is `spec/cloud/billing/entitlements.md`.

## Story: Offer the paid plans as the provider sells them

> As a person choosing a plan, I want to see each paid plan with its monthly
> price and what it includes, so that I know what I pay for before I pay.

### A plan is free, Plus or Pro, and only Plus and Pro are paid

Free is what an account has without a subscription or a grant. Paid plans
are sold monthly in US dollars, one seat, without trial. The shell renders
the keys as `free`, `plus_monthly` and `pro_monthly`; an unknown key on the
wire is refused by the schema before any spec sees it.

```quint
import types.* from "../shared/types"
type PlanKey = Free | PlusMonthly | ProMonthly
type PlanTerms = { name: str, rank: int, priceMicros: Micros, allowanceMicros: Micros, completionsRpm: int, standardRpm: int }
pure val catalogVersion: str = "v1"
pure val freePlan: PlanTerms = { name: "Free", rank: 0, priceMicros: 0, allowanceMicros: 0, completionsRpm: 60, standardRpm: 30 }
pure val plusPlan: PlanTerms = { name: "Plus", rank: 1, priceMicros: 30000000, allowanceMicros: 25000000, completionsRpm: 120, standardRpm: 60 }
pure val proPlan: PlanTerms = { name: "Pro", rank: 2, priceMicros: 100000000, allowanceMicros: 90000000, completionsRpm: 300, standardRpm: 120 }
pure def termsOf(key: PlanKey): PlanTerms = if (key == ProMonthly) proPlan else if (key == PlusMonthly) plusPlan else freePlan
pure def isPaid(key: PlanKey): bool = key != Free
```

### Only the free plan is free, and a paid plan costs whole cents each month

The wire carries the price as `amountCents`, so a price that is not a whole
number of cents could not be sold as written.

```quint
pure def priceOf(key: PlanKey): Micros = termsOf(key).priceMicros
pure def amountCentsOf(key: PlanKey): int = centsOf(priceOf(key))
pure def lawOnlyTheFreePlanIsFree(key: PlanKey): bool = (priceOf(key) == 0) iff not(isPaid(key))
pure def lawPriceIsWholeCents(key: PlanKey): bool = isWholeCents(priceOf(key))
```

### Every paid plan includes a monthly allowance smaller than its price, and the free plan includes none

The allowance is spent before credits and expires at the end of its period
(`spec/cloud/billing/allowance.md`); it is never carried over. Keeping it
below the price means a plan never gives away more than it earns.

```quint
pure def allowanceOf(key: PlanKey): Micros = termsOf(key).allowanceMicros
pure def hasAllowance(key: PlanKey): bool = allowanceOf(key) > 0
pure def lawAllowanceOnlyWithAPaidPlan(key: PlanKey): bool = hasAllowance(key) iff isPaid(key)
pure def lawAllowanceBelowPrice(key: PlanKey): bool = allowanceOf(key) >= 0 and (isPaid(key) implies allowanceOf(key) < priceOf(key))
```

### The plan list shows the paid plans only, cheapest first

The public plan list includes Plus and includes Pro when its provider price
and product are configured in this deployment. Checkout and plan changes
require a configured provider binding for their paid plans.

The public plan list answers `{plans: [{key, name, amountCents, currency:
"usd", interval: "month", allowance: {amountUsd}}]}`. `allowance.amountUsd`
is `allowanceMicros` / 1,000,000 written as a decimal string with exactly six
fraction digits (25000000 → `"25.000000"`).

```quint
type PlanOffer = { key: PlanKey, name: str, amountCents: int, allowanceMicros: Micros }
pure val paidPlanKeys: List[PlanKey] = List(PlusMonthly, ProMonthly)
pure def offerOf(key: PlanKey): PlanOffer = { key: key, name: termsOf(key).name, amountCents: amountCentsOf(key), allowanceMicros: allowanceOf(key) }
pure val planOffers: List[PlanOffer] = paidPlanKeys.listMap(k => offerOf(k))
pure def availablePlanOffers(proConfigured: bool): List[PlanOffer] =
  if (proConfigured) planOffers else List(offerOf(PlusMonthly))
pure def lawOnlyPaidPlansAreOffered(key: PlanKey): bool = paidPlanKeys.includes(key) iff isPaid(key)
pure def lawOffersAreCheapestFirst(offerIndex: int): bool = (offerIndex >= 0 and offerIndex + 1 < planOffers.length()) implies planOffers.nthOr(offerIndex, offerOf(Free)).amountCents < planOffers.nthOr(offerIndex + 1, offerOf(Free)).amountCents
pure val offerIndexValues = Set(0, 1)
```

## Story: Move between plans in one order

> As a subscriber, I want a plan change called an upgrade only when I get
> more, so that I am never charged more now for a plan that gives me less.

### Plans rank free below Plus below Pro, and a higher rank costs more, includes a larger allowance and never allows fewer requests

```quint
pure def rankOf(key: PlanKey): int = termsOf(key).rank
pure def lawHigherRankIncludesMore(a: PlanKey, b: PlanKey): bool = rankOf(a) < rankOf(b) implies (priceOf(a) < priceOf(b) and allowanceOf(a) < allowanceOf(b) and termsOf(a).completionsRpm <= termsOf(b).completionsRpm and termsOf(a).standardRpm <= termsOf(b).standardRpm)
pure def lawRankIdentifiesThePlan(a: PlanKey, b: PlanKey): bool = rankOf(a) == rankOf(b) implies a == b
```

### Every change from one paid plan to another is an upgrade or a downgrade, by rank, and the reverse change goes the other way

Moving to the free plan is a cancellation and moving from it is a checkout;
neither is a plan change (`spec/cloud/billing/subscriptionCommands.md`,
`spec/cloud/billing/checkout.md`).

```quint
pure def isPlanChange(source: PlanKey, target: PlanKey): bool = isPaid(source) and isPaid(target) and source != target
pure def isUpgrade(source: PlanKey, target: PlanKey): bool = isPlanChange(source, target) and rankOf(target) > rankOf(source)
pure def isDowngrade(source: PlanKey, target: PlanKey): bool = isPlanChange(source, target) and rankOf(target) < rankOf(source)
pure def lawEveryPlanChangeHasADirection(source: PlanKey, target: PlanKey): bool = isPlanChange(source, target) implies (isUpgrade(source, target) != isDowngrade(source, target))
pure def lawDowngradeUndoesUpgrade(source: PlanKey, target: PlanKey): bool = isUpgrade(source, target) iff isDowngrade(target, source)
```

## Story: Limit requests by plan

> As the operator, I want each plan to allow a fixed number of requests a
> minute in each class, so that one account cannot crowd out the others.

### Each plan allows a positive number of requests a minute in each of two classes, each class under its own limit name

Chat completions are one class; batch speech, maps and every other metered
route are the standard class. The plan is the organization's effective plan
(`spec/cloud/billing/entitlements.md`), and the organization id is the
subject. A plan change applies the new limit in the current window
(`spec/cloud/shared/rateLimit.md`). An active verified account with a direct
complimentary compute grant skips its organization plan counter for chat
and speech. Credential, ingress, Maps and other service limits still apply.

```quint
type RateClass = CompletionsRequests | StandardRequests
pure val planRateWindow: Millis = millisPerMinute
pure def requestsPerMinute(key: PlanKey, rateClass: RateClass): int = if (rateClass == CompletionsRequests) termsOf(key).completionsRpm else termsOf(key).standardRpm
pure def planRateLimitName(rateClass: RateClass): str = if (rateClass == CompletionsRequests) "planCompletions" else "planStandard"
pure def organizationRateApplies(complimentaryCompute: bool, computeRequest: bool): bool =
  not(complimentaryCompute and computeRequest)
pure def lawOnlyApprovedComputeCanOmitThePlanRate(complimentaryCompute: bool, computeRequest: bool): bool =
  not(organizationRateApplies(complimentaryCompute, computeRequest)) implies (complimentaryCompute and computeRequest)
pure def lawEveryPlanAllowsSomeRequests(key: PlanKey, rateClass: RateClass): bool = requestsPerMinute(key, rateClass) > 0
pure def lawClassesNeverShareALimit(a: RateClass, b: RateClass): bool = planRateLimitName(a) == planRateLimitName(b) implies a == b
```

## Story: Share realtime speech fairly

> As the operator, I want ordinary accounts to share a daily speech limit
> across their devices and every live session to have a deadline, so that
> each window is checked against the access I approved.

### Without complimentary approval, a speech window must fit within the account's remaining 120 minutes for the observed UTC day

All devices of an account share its organization's day, which resets at midnight
UTC. Every window requests at least one millisecond. An ordinary window must fit
within the time remaining from the daily 120 minutes. A deployment with durable
reservations counts a full window at admission, enforcing the daily cap across
simultaneous sessions. Read-only Workers check the recorded day once per window
and count usage after the window ends. Concurrent windows can see the same
remaining minutes. A Worker that terminates before recording a window can leave
it uncounted.

The day counts the time a session is live, not the length of its audio. The
first window of a session can also carry up to 20 s its device recorded while
connecting. That audio is held and charged with the window but uses none of
the 120 minutes, because the person was not yet connected. A day of 120
one-minute sessions can therefore carry up to 160 minutes of audio.

An active direct complimentary compute grant exempts its account from the cap.
Recorded complimentary windows count toward the same day if the grant is
revoked. Every window still checks funding and has a deadline.

```quint
pure val realtimeSpeechPerDay: Millis = 120 * millisPerMinute
pure def utcDayStart(dayNow: Millis): Millis = (dayNow / millisPerDay) * millisPerDay
pure def realtimeSpeechResetsAt(dayNow: Millis): Millis = utcDayStart(dayNow) + millisPerDay
pure def realtimeSpeechAvailable(speechUsed: Millis): Millis = if (speechUsed >= realtimeSpeechPerDay) 0 else realtimeSpeechPerDay - speechUsed
pure def realtimeSpeechAdmits(speechUsed: Millis, speechRequested: Millis, complimentaryCompute: bool): bool =
  speechRequested >= 1 and (complimentaryCompute or speechRequested <= realtimeSpeechAvailable(speechUsed))
pure def lawLessUseNeverRefusesMore(speechUsed: Millis, speechUsedBefore: Millis, speechRequested: Millis, complimentaryCompute: bool): bool =
  (speechUsedBefore <= speechUsed and realtimeSpeechAdmits(speechUsed, speechRequested, complimentaryCompute)) implies
    realtimeSpeechAdmits(speechUsedBefore, speechRequested, complimentaryCompute)
pure def lawOrdinaryUseCannotCrossTheDailyCap(speechUsed: Millis, speechRequested: Millis): bool =
  (speechUsed >= 0 and realtimeSpeechAdmits(speechUsed, speechRequested, false)) implies speechUsed + speechRequested <= realtimeSpeechPerDay
pure def lawAComplimentaryRequestHasNoDailyCap(speechUsed: Millis, speechRequested: Millis): bool =
  speechRequested > 0 implies realtimeSpeechAdmits(speechUsed, speechRequested, true)
pure def lawResetIsTheNextMidnight(dayNow: Millis): bool = dayNow >= 0 implies (dayNow < realtimeSpeechResetsAt(dayNow) and realtimeSpeechResetsAt(dayNow) <= dayNow + millisPerDay and realtimeSpeechResetsAt(dayNow) % millisPerDay == 0)
pure val dayNowValues = Set(0, 1, 86399999, 86400000, 86400001)
pure val speechUsedValues = Set(0, 7140000, 7199999, 7200000, 7260000)
pure val speechUsedBeforeValues = Set(0, 7140000, 7200000)
pure val speechRequestedValues = Set(1, 60000)
```

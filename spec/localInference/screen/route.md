# Where speech goes

Where the device sends the owner's voice to be heard and its replies to be
spoken: the owner's own provider key, the cloud when signed in and within
its limits, or the speech models on this phone. Every build carries the
phone's models, so the phone is always the fallback. A component with no
state of its own: [Voice](./index.md) holds one route and moves it only
through these rules.

## Story: Choose where speech is processed

> As the owner, I want my speech processed by the best service I set up,
> and on this phone when there is none, without having to choose each time.

### The route knows the owner's account or key, whether Cloud has limited it, the owner's answer to the disclosure, and a hold after a failure

The account's key tells one Cloud account or provider key from another; a
hold names the key it was placed for. Times are in milliseconds.

```quint
type Account = SignedOut | CloudAccount | OwnKey | OwnKeyWithoutVoice
type Way = OnPhone | ViaCloud | ViaOwnKey
type Route = { account: Account, key: int, limited: bool, consent: bool, declined: bool, holdKey: int, holdUntil: int }

pure val signedOut: Route =
  { account: SignedOut, key: 0, limited: false, consent: false, declined: false, holdKey: 0, holdUntil: 0 }

pure val rValues: Set[Route] =
  Set(signedOut)
    .union(Set({ ...signedOut, account: CloudAccount, key: 1, consent: true }))
    .union(Set({ ...signedOut, account: CloudAccount, key: 1, limited: true, consent: true }))
    .union(Set({ ...signedOut, account: OwnKey, key: 2, limited: true, consent: true }))
    .union(Set({ ...signedOut, account: CloudAccount, key: 1, holdKey: 1, holdUntil: 60000 }))
    .union(Set({ ...signedOut, account: OwnKeyWithoutVoice, key: 3, consent: true }))
pure val keyValues = Set(1, 2)
pure val nowValues = Set(0, 59000, 60000, 700000, 4000000)
pure val waitValues = Set(0, 20000, 120000, 5000000)
```

### The owner's own key with a voice is used first, then Cloud when signed in and not limited, otherwise this phone

A key without a voice, or no account at all, keeps speech on the phone.
Cloud's limits do not apply to the owner's own key.

```quint
pure def networked(r: Route): bool = r.account == CloudAccount or r.account == OwnKey

pure def held(r: Route, now: int): bool = r.holdUntil > 0 and r.holdKey == r.key and now < r.holdUntil

pure def wanted(r: Route, now: int): Way =
  if (not(networked(r)) or held(r, now)) OnPhone
  else if (r.account == OwnKey) ViaOwnKey
  else if (r.limited) OnPhone
  else ViaCloud

pure def lawYourOwnKeyIgnoresCloudLimits(r: Route, now: int): bool =
  (r.account == OwnKey and not(held(r, now))) implies wanted({ ...r, limited: true }, now) == ViaOwnKey

pure def lawWithoutAnAccountSpeechStaysOnThePhone(r: Route, now: int): bool =
  not(networked(r)) implies wanted(r, now) == OnPhone
```

### Speech leaves the phone only after the owner has agreed to the disclosure for that account

The disclosure says what is sent, and to whom. Declining keeps speech on the
phone and is not asked again for that account; a new account or key starts
unanswered. Signing in to the cloud is itself the answer for that account,
as in the earlier voice client, so only a new key of the
owner's own asks afresh.

```quint
pure def way(r: Route, now: int): Way = if (r.consent) wanted(r, now) else OnPhone

pure def asksConsent(r: Route, now: int): bool = wanted(r, now) != OnPhone and not(r.consent) and not(r.declined)

pure def decide(r: Route, agree: bool): Route = { ...r, consent: agree, declined: not(agree) }

pure def changeAccount(r: Route, account: Account, key: int): Route =
  { ...r, account: account, key: key, consent: false, declined: false }

pure def limit(r: Route, limited: bool): Route = { ...r, limited: limited }

pure def lawAudioLeavesThePhoneOnlyWithConsent(r: Route, now: int): bool =
  way(r, now) != OnPhone implies r.consent

pure def lawTheDisclosureIsAnsweredOnce(r: Route, agree: bool, now: int): bool =
  not(asksConsent(decide(r, agree), now))

pure def lawANewAccountAsksAgain(r: Route, account: Account, key: int, now: int): bool =
  way(changeAccount(r, account, key), now) == OnPhone
```

### Settings names where speech goes as the owner set it up: this phone, the cloud or the owner's own key, leaving out a hold after a failure

A hold lasts at most an hour and lifts by itself, so Privacy names the
route the owner chose, as the earlier voice client named it on its Voice row,
and it is where speech goes whenever no hold is in force.

```quint
pure def chosen(r: Route): Way = if (r.consent) wanted({ ...r, holdUntil: 0 }, 0) else OnPhone

pure def lawSettingsNamesWhereSpeechGoesWithoutAHold(r: Route, now: int): bool =
  not(held(r, now)) implies chosen(r) == way(r, now)
```

## Story: Keep talking when the network fails

> As the owner, I want a conversation to carry on on this phone when the
> network service fails, and the phone not to keep trying a service that just
> failed.

### A failure of the network service holds speech on the phone: a minute after a brief failure, ten minutes after the account was refused, and the server's wait after a rate limit, never more than an hour

A rate limit with no stated wait holds for a minute. A sign-in failure falls
back without a hold. A failure that is not the network's, such as a
cancelled request or a recording with no speech, changes nothing. How long
each failure holds, and which ones fall back, is the
[speech route](../speechRoute.md)'s rule: a brief failure is its offline
or failing server, and a failure that is not the network's is its refused
request.

```quint
import speechRoute as SR from "../speechRoute"

type Fault = Brief | AccountRefused | RateLimited | SignInNeeded | NotTheNetwork

pure def failureOf(fault: Fault, wait: int): SR::SpeechFailure =
  if (fault == Brief) SR::Offline
  else if (fault == AccountRefused) SR::AccountRefused
  else if (fault == RateLimited) SR::RateLimited({ retryAfterMs: wait })
  else if (fault == SignInNeeded) SR::SignInNeeded
  else SR::RequestRefused

pure def holdFor(fault: Fault, wait: int): int = SR::holdMsFor(failureOf(fault, wait))

pure def fallsBack(fault: Fault): bool = SR::fallsBack(failureOf(fault, 0))

pure def noteFailure(r: Route, fault: Fault, wait: int, now: int): Route =
  if (holdFor(fault, wait) > 0 and networked(r)) { ...r, holdKey: r.key, holdUntil: now + holdFor(fault, wait) } else r

pure def lawABriefFailureHoldsAMinute(r: Route, now: int): bool =
  networked(r) implies noteFailure(r, Brief, 0, now).holdUntil == now + SR::briefHoldMs

pure def lawARefusedAccountHoldsTenMinutes(r: Route, wait: int, now: int): bool =
  networked(r) implies noteFailure(r, AccountRefused, wait, now).holdUntil == now + SR::accountHoldMs

pure def lawARateLimitHoldsForTheServersWait(r: Route, wait: int, now: int): bool =
  (networked(r) and wait > 0 and wait <= SR::longestHoldMs) implies noteFailure(r, RateLimited, wait, now).holdUntil == now + wait

pure def lawAHoldIsNeverLongerThanAnHour(r: Route, fault: Fault, wait: int, now: int): bool =
  val after = noteFailure(r, fault, wait, now)
  after == r or after.holdUntil <= now + SR::longestHoldMs

pure def lawAFailureOutsideTheNetworkChangesNothing(r: Route, wait: int, now: int): bool =
  noteFailure(r, NotTheNetwork, wait, now) == r and noteFailure(r, SignInNeeded, wait, now) == r
```

### While the hold lasts speech stays on the phone, and it lapses on its own

```quint
pure def lawAHeldRouteStaysOnThePhone(r: Route, fault: Fault, wait: int, now: int): bool =
  (networked(r) and holdFor(fault, wait) > 0 and now >= 0) implies way(noteFailure(r, fault, wait, now), now) == OnPhone

pure def lawAHoldLapses(r: Route): bool = not(held(r, r.holdUntil))
```

### A hold belongs to the account or key it was placed for

```quint
pure def lawAHoldBelongsToItsAccount(r: Route, account: Account, key: int, now: int): bool =
  key != r.holdKey implies not(held(changeAccount(r, account, key), now))
```

### When the phone's own speech is unavailable, nothing is held, since the network is all there is

```quint
pure def clearHold(r: Route): Route = { ...r, holdKey: 0, holdUntil: 0 }

pure def lawWithoutThePhonesSpeechNothingIsHeld(r: Route, now: int): bool = not(held(clearHold(r), now))
```

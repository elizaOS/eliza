# X Auth Sessions and Rate Limits

Single-flight OAuth2 PKCE refresh, account session epochs, Cloud credential origin boundaries, and fail-closed request-queue retries for X.

## Story: Prevent OAuth2 refresh races and credential leaks across accounts

> As an X account owner, I want concurrent token refreshes serialized into a single flight, stale store reads prevented from clobbering rotated tokens, and Cloud API keys confined to owned Cloud origins.

### Only one OAuth2 refresh runs at a time and account rotation advances the session epoch

An OAuth2 refresh can begin only when no refresh is already in flight and the session is bound. Completing a refresh advances the token version and clears the in-flight flag. Rotating an account advances the epoch and invalidates any prior token cache generation.

```quint
type XAuthMode = XModeEnv | XModeOauth | XModeBroker
type XAuthState = {
  mode: XAuthMode,
  epoch: int,
  tokenVersion: int,
  refreshInFlight: bool,
  refreshInFlightEpoch: int,
  rateLimitBackoffSec: int,
  readRetriesUsed: int,
  maxReadRetries: int
}
pure val initial: XAuthState = {
  mode: XModeEnv,
  epoch: 1,
  tokenVersion: 0,
  refreshInFlight: false,
  refreshInFlightEpoch: 0,
  rateLimitBackoffSec: 0,
  readRetriesUsed: 0,
  maxReadRetries: 3
}
pure val modeValues = Set(XModeEnv, XModeOauth, XModeBroker)
pure val nextEpochValues = Set(0, 1, 2, 3, 4)
pure val backoffSecValues = Set(-1, 0, 15, 60)
pure def canBeginRefresh(s: XAuthState): bool = s.mode == XModeOauth and not(s.refreshInFlight)
pure def beginRefresh(s: XAuthState): XAuthState = { ...s, refreshInFlight: true, refreshInFlightEpoch: s.epoch }
pure def canCompleteRefresh(s: XAuthState): bool = s.refreshInFlight and s.refreshInFlightEpoch == s.epoch
pure def completeRefresh(s: XAuthState): XAuthState = { ...s, refreshInFlight: false, tokenVersion: s.tokenVersion + 1 }
pure def canFailRefresh(s: XAuthState): bool = s.refreshInFlight
pure def failRefresh(s: XAuthState): XAuthState = { ...s, refreshInFlight: false }
pure def canRotateSession(s: XAuthState, mode: XAuthMode, nextEpoch: int): bool = nextEpoch > s.epoch
pure def rotateSession(s: XAuthState, mode: XAuthMode, nextEpoch: int): XAuthState = { ...s, mode: mode, epoch: nextEpoch, refreshInFlight: false, refreshInFlightEpoch: 0, rateLimitBackoffSec: 0, readRetriesUsed: 0 }
pure def canRecordRateLimit(s: XAuthState, backoffSec: int): bool = backoffSec > 0
pure def recordRateLimit(s: XAuthState, backoffSec: int): XAuthState = { ...s, rateLimitBackoffSec: backoffSec }
pure def canClearRateLimit(s: XAuthState): bool = s.rateLimitBackoffSec > 0
pure def clearRateLimit(s: XAuthState): XAuthState = { ...s, rateLimitBackoffSec: 0 }
pure def canRetryTransientRead(s: XAuthState): bool = s.readRetriesUsed < s.maxReadRetries
pure def retryTransientRead(s: XAuthState): XAuthState = { ...s, readRetriesUsed: s.readRetriesUsed + 1 }
pure def canResetReadRetries(s: XAuthState): bool = s.readRetriesUsed > 0
pure def resetReadRetries(s: XAuthState): XAuthState = { ...s, readRetriesUsed: 0 }
```

### Session epochs and token versions never decrease and retry budgets stay bounded

In every reachable state, the session epoch is positive, token versions and rate-limit backoffs are non-negative, read retries never exceed `maxReadRetries`, and an in-flight refresh always matches the active epoch.

```quint
pure def alwaysAuthInvariants(s: XAuthState): bool = s.epoch >= 1 and s.tokenVersion >= 0 and s.rateLimitBackoffSec >= 0 and s.readRetriesUsed >= 0 and s.readRetriesUsed <= s.maxReadRetries and s.maxReadRetries == 3 and (s.refreshInFlight implies (s.mode == XModeOauth and s.refreshInFlightEpoch == s.epoch))
pure def stepEpochAndTokenMonotonic(before: XAuthState, after: XAuthState): bool = after.epoch >= before.epoch and after.tokenVersion >= before.tokenVersion
pure def sometimesTokenRefreshed(s: XAuthState): bool = s.tokenVersion >= 1
pure def sometimesRateLimitCleared(s: XAuthState): bool = s.rateLimitBackoffSec == 0 and s.epoch >= 2
pure def sometimesReadRetryBudgetReached(s: XAuthState): bool = s.readRetriesUsed == s.maxReadRetries
pure val eval_witness_sometimesTokenRefreshed = (("rotateSession", XModeOauth, 2), "beginRefresh", "completeRefresh")
pure val eval_witness_sometimesRateLimitCleared = (("rotateSession", XModeBroker, 2), ("recordRateLimit", 60), "clearRateLimit")
pure val eval_witness_sometimesReadRetryBudgetReached = ("retryTransientRead", "retryTransientRead", "retryTransientRead")
pure val eval_refuse_canRecordRateLimit = { backoffSec: 0 }
pure val eval_refuse_canRotateSession = { mode: XModeEnv, nextEpoch: 1 }
```

## Story: Enforce fail-closed retry, OAuth state, and Cloud credential boundaries

> As an X account owner, I want writes never retried on ambiguous failures, OAuth callbacks to reject missing or mismatched state, and Cloud credentials never sent to unowned endpoints.

### Writes never retry and credentials stay confined to verified endpoints and matching OAuth state

Only explicitly tagged transient reads may retry. Cloud API key delegation requires both an owned origin/path boundary and a non-empty key. OAuth callbacks require non-empty matching state and PKCE verifier.

```quint
type XRetryPolicy = XNoRetry | XTransientReadRetry
pure def xMayRetryRequest(policy: XRetryPolicy, isTransientError: bool, attempt: int, maxRetries: int): bool = policy == XTransientReadRetry and isTransientError and attempt >= 0 and attempt < maxRetries
pure def xMayDelegateCloudKey(endpointOwned: bool, hasKey: bool): bool = endpointOwned and hasKey
pure def xOAuthCallbackValid(expectedState: str, receivedState: str, hasCode: bool, hasVerifier: bool): bool = expectedState != "" and expectedState == receivedState and hasCode and hasVerifier
pure def lawWriteNeverRetries(isTransientError: bool, attempt: int, maxRetries: int): bool = not(xMayRetryRequest(XNoRetry, isTransientError, attempt, maxRetries))
pure def lawCloudKeyNeverLeaksToCustomEndpoint(hasKey: bool): bool = not(xMayDelegateCloudKey(false, hasKey))
pure def lawOAuthRejectsMissingState(expectedState: str, hasCode: bool, hasVerifier: bool): bool = not(xOAuthCallbackValid(expectedState, "", hasCode, hasVerifier))
```

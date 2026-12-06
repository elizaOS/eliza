# Notification summaries

Opt-in, privacy-screened notification summarization and a bounded recent digest
served by the optional `@elizaos/agent/notifications` module under
`/api/notifications/summaries`. The module keeps summarization and cloud
fallback off until the owner enables them, screens every notification through
one canonical fail-closed privacy classifier before any model runs, frames
untrusted sender text as external data, re-screens model output through the
same classifier before returning or storing it, enforces a local RAM floor,
keeps conversations out of promotional bundles, and bounds the recent digest to
50 clear entries.

**Threat model.** Notifications carry sensitive credentials, financial alerts,
private messages, and arbitrary text authored by untrusted remote senders. This
spec defends against five threats:

1. **Unconsented disclosure and cloud exfiltration.** Both
   `summarizationEnabled` and `cloudFallbackEnabled` default to `false`. Until
   the owner explicitly opts in to summarization, every request redacts without
   invoking any model and records nothing in the digest. Until the owner
   explicitly opts in to cloud fallback and the active router mode permits
   cloud inference, notification payloads never leave the device.
2. **Sensitive notification leakage.** One-time passcodes (OTP, PIN, 2FA, and
   verification codes including short forms such as `"Your code is 123456"`,
   `"Your PIN is 4821"`, and bare or hyphenated 4 to 8 digit codes), password
   managers, authenticators, permission or settings dialogs, credential-reset
   or recovery secrets, banking or wallet packages and financial alerts,
   secret-visibility notices, private notices while the device is locked,
   notices received while the user profile is locked, malformed package names,
   and owner-opted-out packages fail closed in one canonical privacy classifier
   before any model call and never enter the digest.
3. **Untrusted sender prompt injection.** Notification titles, senders, and
   bodies come from untrusted external senders and third-party apps. Before a
   clear notification reaches any language model, the host serializes its
   untrusted fields inside `@elizaos/core` external-content boundary markers as
   reference data only and instructs the model to emit strict JSON without
   following instructions embedded in the notification.
4. **Tainted or leaky model output.** Even after input screening, a model may
   echo boundary markers, repeat prompt-injection instructions, emit control
   characters or verbose preambles, exceed 140 characters, or hallucinate
   OTP, PIN, credential, or financial text. Every candidate model output is
   sanitized, bounded to 140 characters, scanned for suspicious injection and
   boundary markers, and re-screened through the exact same canonical privacy
   classifier. Any unsafe output is discarded and fails closed to the
   deterministic offline fallback (or redaction if fallback text is non-clear).
5. **Memory exhaustion and lingering retention.** Running a local model below
   1024 MiB of free memory risks out-of-memory termination on constrained
   devices, so local inference runs only when the local engine is ready and
   free memory is at least 1024 MiB. The recent digest holds at most 50 clear
   entries, never stores redacted items, and immediately purges matching
   entries when summarization is disabled, a package is opted out, or the owner
   clears the digest.

## Story: Summarize notifications without leaking secrets or exceeding consent

> As the owner, I want notification summarization and cloud fallback to stay
> off until I opt in, never expose one-time codes, credentials, financial
> alerts, locked screens, or opted-out apps to a model or digest, isolate
> untrusted sender text from model instructions, and keep only a bounded digest
> of clear summaries.

### Summarization and cloud fallback start off until the owner enables them

The initial policy disables both summarization and cloud fallback and keeps an
empty opt-out set and an empty digest.

```quint
type Sensitivity =
  | SensitivityClear
  | SensitivityDisabled
  | SensitivityInvalidPackage
  | SensitivityUserLocked
  | SensitivityOptedOut
  | SensitivityVisibilitySecret
  | SensitivityVisibilityPrivateLocked
  | SensitivityOtpCode
  | SensitivityCredential
  | SensitivityFinancial

type NotificationVisibility = VisibilityPublic | VisibilityPrivate | VisibilitySecret
type RouterMode = RouterAuto | RouterLocalOnly | RouterCloudOnly | RouterOffline
type InferenceBackend = BackendLocal | BackendCloud | BackendFallback | BackendRedacted
type BundleKind = BundlePromotions | BundleNews | BundleSocial | BundleRecommendations | BundleOther
type ModelOutcome = ModelClear | ModelLeaky | ModelInjected | ModelFailed

type NotificationSignal = {
  packageValid: bool,
  packageName: str,
  userUnlocked: bool,
  deviceLocked: bool,
  visibility: NotificationVisibility,
  sensitiveContent: Sensitivity,
  isConversation: bool,
  bundleHint: BundleKind
}

type DigestEntry = {
  id: str,
  packageName: str,
  bundle: BundleKind,
  backend: InferenceBackend
}

type SummaryOutcome = {
  id: str,
  packageName: str,
  redacted: bool,
  sensitivity: Sensitivity,
  backend: InferenceBackend,
  bundle: BundleKind,
  usedLocal: bool,
  usedCloud: bool
}

type SummaryState = {
  summarizationEnabled: bool,
  cloudFallbackEnabled: bool,
  optedOutPackages: Set[str],
  digest: List[DigestEntry],
  lastOutcome: SummaryOutcome,
  hasOutcome: bool
}

pure val minLocalFreeRamMb: int = 1024
pure val maxDigestEntries: int = 50
pure val emptyOutcome: SummaryOutcome = {
  id: "", packageName: "", redacted: true, sensitivity: SensitivityDisabled,
  backend: BackendRedacted, bundle: BundleOther, usedLocal: false, usedCloud: false
}
pure val initial: SummaryState = {
  summarizationEnabled: false,
  cloudFallbackEnabled: false,
  optedOutPackages: Set(),
  digest: List(),
  lastOutcome: emptyOutcome,
  hasOutcome: false
}
```

### One canonical privacy screen blocks sensitive, locked, invalid, opted-out and disabled notifications

Every notification passes through `screenSensitivity` before inference. The
disabled switch, malformed package names, direct-boot locked profiles,
owner-opted-out packages, secret visibility, private visibility on a locked
device, and sensitive OTP, credential, or financial classifications all fail
closed.

```quint
pure def screenSensitivity(
  summarizationEnabled: bool,
  optedOutPackages: Set[str],
  notice: NotificationSignal
): Sensitivity =
  if (not(summarizationEnabled)) SensitivityDisabled
  else if (not(notice.packageValid)) SensitivityInvalidPackage
  else if (not(notice.userUnlocked)) SensitivityUserLocked
  else if (optedOutPackages.contains(notice.packageName)) SensitivityOptedOut
  else if (notice.visibility == VisibilitySecret) SensitivityVisibilitySecret
  else if (notice.deviceLocked and notice.visibility == VisibilityPrivate) SensitivityVisibilityPrivateLocked
  else notice.sensitiveContent

pure val optedOutPackagesValues = Set(Set(), Set("com.example.chat"), Set("com.example.shop"))
pure val noticeValues = Set(
  { packageValid: true, packageName: "com.example.chat", userUnlocked: true, deviceLocked: false, visibility: VisibilityPublic, sensitiveContent: SensitivityClear, isConversation: true, bundleHint: BundleSocial },
  { packageValid: true, packageName: "com.example.shop", userUnlocked: true, deviceLocked: false, visibility: VisibilityPublic, sensitiveContent: SensitivityClear, isConversation: false, bundleHint: BundlePromotions },
  { packageValid: true, packageName: "com.example.sms", userUnlocked: true, deviceLocked: false, visibility: VisibilityPublic, sensitiveContent: SensitivityOtpCode, isConversation: true, bundleHint: BundleOther },
  { packageValid: true, packageName: "com.example.vault", userUnlocked: true, deviceLocked: false, visibility: VisibilityPublic, sensitiveContent: SensitivityCredential, isConversation: false, bundleHint: BundleOther },
  { packageValid: true, packageName: "com.example.bank", userUnlocked: true, deviceLocked: false, visibility: VisibilityPublic, sensitiveContent: SensitivityFinancial, isConversation: false, bundleHint: BundleOther },
  { packageValid: true, packageName: "com.example.chat", userUnlocked: true, deviceLocked: true, visibility: VisibilityPrivate, sensitiveContent: SensitivityClear, isConversation: true, bundleHint: BundleSocial },
  { packageValid: true, packageName: "com.example.chat", userUnlocked: true, deviceLocked: false, visibility: VisibilitySecret, sensitiveContent: SensitivityClear, isConversation: false, bundleHint: BundleNews },
  { packageValid: true, packageName: "com.example.chat", userUnlocked: false, deviceLocked: true, visibility: VisibilityPublic, sensitiveContent: SensitivityClear, isConversation: false, bundleHint: BundleNews },
  { packageValid: false, packageName: "../bad", userUnlocked: true, deviceLocked: false, visibility: VisibilityPublic, sensitiveContent: SensitivityClear, isConversation: false, bundleHint: BundleOther }
)

pure def lawDisabledAlwaysRedacts(optedOutPackages: Set[str], notice: NotificationSignal): bool =
  screenSensitivity(false, optedOutPackages, notice) == SensitivityDisabled
pure def lawInvalidPackageAlwaysRedacts(optedOutPackages: Set[str], notice: NotificationSignal): bool =
  not(notice.packageValid) implies screenSensitivity(true, optedOutPackages, notice) != SensitivityClear
pure def lawUserLockedAlwaysRedacts(optedOutPackages: Set[str], notice: NotificationSignal): bool =
  not(notice.userUnlocked) implies screenSensitivity(true, optedOutPackages, notice) != SensitivityClear
pure def lawSecretVisibilityAlwaysRedacts(optedOutPackages: Set[str], notice: NotificationSignal): bool =
  notice.visibility == VisibilitySecret implies screenSensitivity(true, optedOutPackages, notice) != SensitivityClear
pure def lawOptedOutAlwaysRedacts(optedOutPackages: Set[str], notice: NotificationSignal): bool =
  optedOutPackages.contains(notice.packageName) implies screenSensitivity(true, optedOutPackages, notice) != SensitivityClear
pure def lawLockedPrivateAlwaysRedacts(optedOutPackages: Set[str], notice: NotificationSignal): bool =
  (notice.deviceLocked and notice.visibility == VisibilityPrivate) implies screenSensitivity(true, optedOutPackages, notice) != SensitivityClear
pure def lawSensitiveContentAlwaysRedacts(optedOutPackages: Set[str], notice: NotificationSignal): bool =
  notice.sensitiveContent != SensitivityClear implies screenSensitivity(true, optedOutPackages, notice) != SensitivityClear
```

### Local inference requires readiness and at least 1024 MiB of free RAM, and cloud requires explicit consent and router permission

Local inference is tried only in `auto` or `local-only` router modes when the
local engine is ready and free memory is at least 1024 MiB. Cloud inference is
tried only when `cloudFallbackEnabled` is true, the cloud backend is ready, and
the router mode is `auto` or `cloud-only`. Any leaky, injected, or failed model
output is discarded rather than accepted; when neither model yields a verified
clear summary, the deterministic offline fallback answers.

```quint
pure val freeRamMbValues = Set(512, 1023, 1024, 2048)

pure def localEligible(localReady: bool, freeRamMb: int): bool =
  localReady and freeRamMb >= minLocalFreeRamMb

pure def cloudEligible(cloudFallbackEnabled: bool, routerMode: RouterMode, cloudReady: bool): bool =
  cloudFallbackEnabled and cloudReady and (routerMode == RouterAuto or routerMode == RouterCloudOnly)

pure def mayTryLocal(routerMode: RouterMode, localReady: bool, freeRamMb: int): bool =
  (routerMode == RouterAuto or routerMode == RouterLocalOnly) and localEligible(localReady, freeRamMb)

pure def selectBackend(
  sensitivity: Sensitivity,
  cloudFallbackEnabled: bool,
  routerMode: RouterMode,
  localReady: bool,
  freeRamMb: int,
  cloudReady: bool,
  localOutcome: ModelOutcome,
  cloudOutcome: ModelOutcome
): InferenceBackend =
  if (sensitivity != SensitivityClear) BackendRedacted
  else if (mayTryLocal(routerMode, localReady, freeRamMb) and localOutcome == ModelClear) BackendLocal
  else if (cloudEligible(cloudFallbackEnabled, routerMode, cloudReady) and cloudOutcome == ModelClear) BackendCloud
  else BackendFallback

pure def lawLowRamSkipsLocal(routerMode: RouterMode, freeRamMb: int): bool =
  freeRamMb < minLocalFreeRamMb implies not(mayTryLocal(routerMode, true, freeRamMb))
pure def lawCloudRequiresConsentAndRouter(cloudFallbackEnabled: bool, routerMode: RouterMode, cloudReady: bool): bool =
  (not(cloudFallbackEnabled) or routerMode == RouterLocalOnly or routerMode == RouterOffline) implies not(cloudEligible(cloudFallbackEnabled, routerMode, cloudReady))
pure def lawTaintedModelFailsClosed(routerMode: RouterMode, localOutcome: ModelOutcome, cloudOutcome: ModelOutcome): bool =
  (localOutcome != ModelClear and cloudOutcome != ModelClear) implies
    selectBackend(SensitivityClear, true, routerMode, true, minLocalFreeRamMb, true, localOutcome, cloudOutcome) == BackendFallback
```

### Conversations stay out of promotional bundles

Direct person-to-person conversations always resolve to `other` rather than
being grouped into promotional, news, social, or recommendation bundles.

```quint
pure def resolveBundle(isConversation: bool, bundleHint: BundleKind): BundleKind =
  if (isConversation) BundleOther else bundleHint

pure def lawConversationsStayOther(bundleHint: BundleKind): bool =
  resolveBundle(true, bundleHint) == BundleOther
```

### Summarizing records only clear summaries in a digest bounded to 50 entries

Summarizing needs a non-empty notification id. A redacted notification never
invokes a local or cloud model and never appends to the digest, and without
cloud consent no notification invokes the cloud model. A clear notification
records its verified summary in the digest, dropping the oldest entry when the
digest already holds 50 entries.

```quint
pure val idValues = Set("n1", "n2", "n3")

pure def appendBoundedDigest(entries: List[DigestEntry], entry: DigestEntry): List[DigestEntry] = {
  val longer = entries.append(entry)
  if (longer.length() > maxDigestEntries) longer.tail() else longer
}

pure def canSummarize(
  s: SummaryState,
  id: str,
  notice: NotificationSignal,
  routerMode: RouterMode,
  localReady: bool,
  freeRamMb: int,
  cloudReady: bool,
  localOutcome: ModelOutcome,
  cloudOutcome: ModelOutcome
): bool = id != ""

pure def summarize(
  s: SummaryState,
  id: str,
  notice: NotificationSignal,
  routerMode: RouterMode,
  localReady: bool,
  freeRamMb: int,
  cloudReady: bool,
  localOutcome: ModelOutcome,
  cloudOutcome: ModelOutcome
): SummaryState = {
  val sensitivity = screenSensitivity(s.summarizationEnabled, s.optedOutPackages, notice)
  val bundle = resolveBundle(notice.isConversation, notice.bundleHint)
  val triedLocal = sensitivity == SensitivityClear and mayTryLocal(routerMode, localReady, freeRamMb)
  val localWon = triedLocal and localOutcome == ModelClear
  val triedCloud = sensitivity == SensitivityClear and not(localWon) and cloudEligible(s.cloudFallbackEnabled, routerMode, cloudReady)
  val backend = selectBackend(sensitivity, s.cloudFallbackEnabled, routerMode, localReady, freeRamMb, cloudReady, localOutcome, cloudOutcome)
  val recorded: SummaryOutcome = {
    id: id,
    packageName: notice.packageName,
    redacted: sensitivity != SensitivityClear,
    sensitivity: sensitivity,
    backend: backend,
    bundle: bundle,
    usedLocal: triedLocal,
    usedCloud: triedCloud
  }
  val nextDigest =
    if (sensitivity == SensitivityClear)
      appendBoundedDigest(s.digest, { id: id, packageName: notice.packageName, bundle: bundle, backend: backend })
    else s.digest
  { ...s, digest: nextDigest, lastOutcome: recorded, hasOutcome: true }
}

pure def alwaysRedactedOutcomeNeverInvokesModels(s: SummaryState): bool =
  (s.hasOutcome and s.lastOutcome.redacted) implies
    (not(s.lastOutcome.usedLocal) and not(s.lastOutcome.usedCloud) and s.lastOutcome.backend == BackendRedacted)

pure def stepSummarizeRespectsConsentAndRedaction(before: SummaryState, via: str, after: SummaryState): bool =
  (via == "summarize" and after.hasOutcome) implies (
    (not(before.summarizationEnabled) implies (after.lastOutcome.redacted and not(after.lastOutcome.usedLocal) and not(after.lastOutcome.usedCloud)))
    and (not(before.cloudFallbackEnabled) implies not(after.lastOutcome.usedCloud))
    and (after.lastOutcome.redacted implies after.digest == before.digest)
  )
```

### Disabling summarization or opting out a package immediately purges matching digest entries

Updating policy persists the owner's consent toggles and package opt-outs, and
immediately clears the whole digest when summarization is turned off or strips
every entry belonging to an opted-out package. Clearing the digest empties it
at any time.

```quint
pure def canUpdatePolicy(
  s: SummaryState,
  summarizationEnabled: bool,
  cloudFallbackEnabled: bool,
  optedOutPackages: Set[str]
): bool = true

pure def updatePolicy(
  s: SummaryState,
  summarizationEnabled: bool,
  cloudFallbackEnabled: bool,
  optedOutPackages: Set[str]
): SummaryState = {
  val nextDigest =
    if (not(summarizationEnabled)) List()
    else s.digest.select(entry => not(optedOutPackages.contains(entry.packageName)))
  {
    ...s,
    summarizationEnabled: summarizationEnabled,
    cloudFallbackEnabled: cloudFallbackEnabled,
    optedOutPackages: optedOutPackages,
    digest: nextDigest
  }
}

pure def canClearDigest(s: SummaryState): bool = true

pure def clearDigest(s: SummaryState): SummaryState = {
  ...s,
  digest: List()
}

pure def alwaysDigestIsBoundedAndConsented(s: SummaryState): bool =
  s.digest.length() <= maxDigestEntries
    and (not(s.summarizationEnabled) implies s.digest.length() == 0)
    and s.digest.every(entry => not(s.optedOutPackages.contains(entry.packageName)) and entry.backend != BackendRedacted)

pure def stepDisablingPurgesDigest(before: SummaryState, via: str, after: SummaryState): bool =
  (via == "updatePolicy" and not(after.summarizationEnabled)) implies after.digest.length() == 0
```

### Clear notifications can be summarized locally, via consented cloud, or deterministically, while sensitive ones redact and opt-out purges the digest

```quint
pure def sometimesSummarizedLocally(s: SummaryState): bool =
  s.hasOutcome and not(s.lastOutcome.redacted) and s.lastOutcome.backend == BackendLocal and s.digest.length() > 0
pure def sometimesSummarizedInCloudWithConsent(s: SummaryState): bool =
  s.cloudFallbackEnabled and s.hasOutcome and not(s.lastOutcome.redacted) and s.lastOutcome.backend == BackendCloud
pure def sometimesDeterministicFallbackUsed(s: SummaryState): bool =
  s.hasOutcome and not(s.lastOutcome.redacted) and s.lastOutcome.backend == BackendFallback
pure def sometimesSensitiveNotificationRedacted(s: SummaryState): bool =
  s.summarizationEnabled and s.hasOutcome and s.lastOutcome.redacted and s.lastOutcome.sensitivity == SensitivityOtpCode and not(s.lastOutcome.usedLocal) and not(s.lastOutcome.usedCloud)
pure def sometimesDigestPurgedOnOptOut(s: SummaryState): bool =
  s.summarizationEnabled and s.optedOutPackages.contains("com.example.chat") and s.digest.length() == 0
```

### Each change to notification summaries has a route of its own that sends its step, and status and digest are read over two more

```quint
import endpoint.* from "../kinds/endpoint"
pure val statusRoute: Endpoint = { method: Get, path: "/api/notifications/summaries/status", does: "", as: "", machine: reflected }
pure val digestRoute: Endpoint = { method: Get, path: "/api/notifications/summaries/digest", does: "", as: "", machine: reflected }
pure val policyRoute: Endpoint = { method: Put, path: "/api/notifications/summaries/policy", does: "updatePolicy", as: "", machine: reflected }
pure val summarizeRoute: Endpoint = { method: Post, path: "/api/notifications/summaries/summarize", does: "summarize", as: "", machine: reflected }
pure val clearDigestRoute: Endpoint = { method: Post, path: "/api/notifications/summaries/digest/clear", does: "clearDigest", as: "", machine: reflected }
```

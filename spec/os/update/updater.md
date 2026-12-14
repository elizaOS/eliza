# System updater

The system updater is the privileged app in the image that installs OS
updates through Android's A/B update engine, for one enrolled device and one
candidate at a time. This machine is its durable journal
(`packages/os/aosp/system-updater/src/ai/eliza/systemupdater/UpdateJournal.java`
on develop) and the decisions its single job makes around it
(`UpdateRunner.java`, `UpdateChannel.java`, `PackageVerifier.java`,
`EngineInstaller.java`). The shell writes each journal state atomically and
reads it back before it calls Android, so a process death never repeats an
apply or a restart. Each job deletes the package, payload and partial files
of every candidate except the one an unsettled journal names, so a settled
or withdrawn candidate never keeps the storage the next update needs. Whether the image includes the updater, and its
enrollment overlay (manifest URL, hosts, product, device, OTA certificate),
belong to `image/product.md`; boot checks of SELinux, the bootloader and
verified boot belong to `update/operator.md`, never to the device.

## Story: Install a verified update once

> As a device owner on an enrolled channel, I want my phone to install an OS
> update only after it verified it, exactly once, and only when the phone is
> idle, so that an interrupted or unexpected update never leaves it running
> something unverified or replays an install.

### A journal that is not idle binds two different builds and a digest, and an apply or restart phase binds a boot

Builds are fingerprints and a boot is the device's boot count; the shell
checks that a digest is 64 lowercase hex characters. A boot identity is
recorded when the apply intent is written and kept until the journal is
settled.

```quint
type JournalPhase = Idle | Downloading | Verified | ApplyIntent | Applying | RebootReady | RebootIntent | RecoveryIntent | Complete | SourceRetained | Failed | Unknown
type RestartHold = NotHeld | HeldForConditions | HeldOfferUnavailable | HeldNoOffer | HeldOfferChanged | HeldForEngine | HeldOwnerWithdrawal
type RecoveredCandidate = { source: str, target: str, digest: str }
type SystemUpdate = { phase: JournalPhase, source: str, target: str, digest: str, intentBoot: str, applyCalls: int, restartHold: RestartHold, withdrawn: bool, spentFinishNonce: str, recovered: List[RecoveredCandidate] }
pure val initial: SystemUpdate = { phase: Idle, source: "", target: "", digest: "", intentBoot: "", applyCalls: 0, restartHold: NotHeld, withdrawn: false, spentFinishNonce: "", recovered: List() }
pure def movedTo(p: JournalPhase, s: SystemUpdate): SystemUpdate = { ...s, phase: p, restartHold: NotHeld }
pure def bootBound(p: JournalPhase): bool = p == ApplyIntent or p == Applying or p == RebootReady or p == RebootIntent or p == RecoveryIntent
pure def alwaysJournalBound(s: SystemUpdate): bool =
  if (s.phase == Idle) s.source == "" and s.target == "" and s.digest == "" and s.intentBoot == "" and s.applyCalls == 0
  else s.source != "" and s.target != "" and s.source != s.target and s.digest != ""
pure def alwaysIntentHasBoot(s: SystemUpdate): bool = bootBound(s.phase) implies s.intentBoot != ""
```

### A candidate is admitted only for the same product and device, with a newer build and no lower patch levels

Discovery reads a manifest the shell bounds and parses: at most 65,536
bytes, schema 1, fetched over HTTPS from an enrolled host on port 443 with no
user information and at most 3 redirects, naming a package of at most
12 GiB. It offers a candidate only for the enrolled product and device, with
a newer build date (`YYYYMMDD`) and a different fingerprint. The package's
signed metadata then admits it only if neither its security nor its vendor
patch level (`YYYYMMDD`) is lower than the installed one; a wipe, a
downgrade or a non-A/B package is refused by the shell. The operator applies
the same admission over a cable.

```quint
type Release = { fingerprint: str, product: str, device: str, buildDate: int, securityPatch: int, vendorPatch: int }
type ManifestFacts = { manifestBytes: int, https: bool, enrolledHost: bool, userInfo: bool, redirects: int, packageBytes: int }
pure val maxManifestBytes = 65536
pure val maxRedirects = 3
pure val maxPackageBytes = 12884901888
pure def manifestAdmitted(m: ManifestFacts): bool = m.manifestBytes > 0 and m.manifestBytes <= maxManifestBytes and m.https and m.enrolledHost and not(m.userInfo) and m.redirects >= 0 and m.redirects <= maxRedirects and m.packageBytes > 0 and m.packageBytes <= maxPackageBytes
pure def offered(installed: Release, candidate: Release): bool = candidate.fingerprint != "" and candidate.fingerprint != installed.fingerprint and candidate.product == installed.product and candidate.device == installed.device and candidate.buildDate > installed.buildDate
pure def candidateAdmitted(installed: Release, candidate: Release): bool = offered(installed, candidate) and candidate.securityPatch >= installed.securityPatch and candidate.vendorPatch >= installed.vendorPatch
```

### A download needs the download conditions and an install or restart also needs an idle phone

Downloading needs the system user, unlocked and not a managed profile,
charging or at least 50 % battery, a validated unmetered network and no
device update policy. Installing and restarting also need the screen off,
the phone-state permission and no call.

```quint
type DeviceConditions = { systemUser: bool, unlocked: bool, managedProfile: bool, charging: bool, batteryPercent: int, unmeteredNetwork: bool, updatePolicySet: bool, screenOn: bool, phoneStateGranted: bool, inCall: bool }
pure def downloadAllowed(c: DeviceConditions): bool = c.systemUser and c.unlocked and not(c.managedProfile) and (c.charging or c.batteryPercent >= 50) and c.unmeteredNetwork and not(c.updatePolicySet)
pure def installAllowed(c: DeviceConditions): bool = downloadAllowed(c) and not(c.screenOn) and c.phoneStateGranted and not(c.inCall)
pure val idlePhone: DeviceConditions = { systemUser: true, unlocked: true, managedProfile: false, charging: false, batteryPercent: 50, unmeteredNetwork: true, updatePolicySet: false, screenOn: false, phoneStateGranted: true, inCall: false }
pure val conditionsValues = Set(idlePhone, { ...idlePhone, screenOn: true }, { ...idlePhone, batteryPercent: 20 })
```

### A download starts only from a settled journal and never replays the previous target

A new candidate is journaled only from `Idle`, `Complete` or
`SourceRetained`; the previous target is never downloaded again, and the
apply count starts afresh for the new candidate.

```quint
pure val installedRelease: Release = { fingerprint: "b1", product: "product", device: "device", buildDate: 20260101, securityPatch: 20260101, vendorPatch: 20260101 }
pure val installedValues = Set(installedRelease)
pure val candidateValues = Set({ ...installedRelease, fingerprint: "b2", buildDate: 20260201, securityPatch: 20260201 }, { ...installedRelease, fingerprint: "b3", buildDate: 20260301, vendorPatch: 20251201 }, { ...installedRelease, fingerprint: "b4", device: "other", buildDate: 20260301 })
pure val digestValues = Set("d1", "d2")
pure val goodManifest: ManifestFacts = { manifestBytes: 2048, https: true, enrolledHost: true, userInfo: false, redirects: 1, packageBytes: 1000000 }
pure val manifestValues = Set(goodManifest, { ...goodManifest, enrolledHost: false }, { ...goodManifest, redirects: 4 })
pure def candidateRecovered(s: SystemUpdate, source: str, target: str, digest: str): bool =
  s.recovered.foldl(false, (found, candidate) => found or candidate == { source: source, target: target, digest: digest })
pure def canDownload(s: SystemUpdate, installed: Release, candidate: Release, digest: str, manifest: ManifestFacts, conditions: DeviceConditions): bool =
  (s.phase == Idle or s.phase == Complete or s.phase == SourceRetained) and candidate.fingerprint != s.target and installed.fingerprint != "" and digest != "" and not(candidateRecovered(s, installed.fingerprint, candidate.fingerprint, digest)) and offered(installed, candidate) and manifestAdmitted(manifest) and downloadAllowed(conditions)
pure def download(s: SystemUpdate, installed: Release, candidate: Release, digest: str, manifest: ManifestFacts, conditions: DeviceConditions): SystemUpdate =
  { ...initial, phase: Downloading, source: installed.fingerprint, target: candidate.fingerprint, digest: digest, recovered: s.recovered }
pure def stepNeverReplaysPreviousTarget(before: SystemUpdate, via: str, after: SystemUpdate): bool = via == "download" implies (after.target != before.target and after.target != after.source)
```

### A download publishes only bytes that hash to the candidate, and resets a wrong file

The partial file is named by the candidate's digest (`<sha256>.partial`) and
locked; a peer holding the lock leaves it alone. Retained bytes are hashed
before they are resumed with one ranged request; a server that ignores the
range restarts the file. A pause (cancellation, or the 8-minute window)
keeps what was written. An oversized file, or a complete one whose digest
differs, is reset and fails. The verified file becomes `<sha256>.zip` only by
the atomic rename of [atomic publication](../../core/atomicPublication.md),
whose receipt the attempt returns.

```quint
import atomicPublication as P from "../../core/atomicPublication"
type PartialFile = NoBytes | GoodPrefix | WrongPrefix | GoodComplete | WrongComplete | Oversized
type FetchOutcome = RangeHonoured | RangeIgnored | FetchPaused | FetchRefused
type DownloadAttempt = { kept: PartialFile, receipt: P::PublicationReceipt, ranged: bool }
pure def downloadAttempt(partial: PartialFile, peerLocked: bool, fetch: FetchOutcome): DownloadAttempt =
  if (peerLocked) { kept: partial, receipt: P::PendingReceipt, ranged: false }
  else if (partial == Oversized or partial == WrongComplete) { kept: NoBytes, receipt: P::FailureReceipt, ranged: false }
  else if (partial == GoodComplete) { kept: NoBytes, receipt: P::SuccessReceipt, ranged: false }
  else if (fetch == FetchPaused) { kept: if (partial == NoBytes) GoodPrefix else partial, receipt: P::PendingReceipt, ranged: partial != NoBytes }
  else if (fetch == FetchRefused) { kept: partial, receipt: P::FailureReceipt, ranged: partial != NoBytes }
  else if (fetch == RangeHonoured and partial == WrongPrefix) { kept: NoBytes, receipt: P::FailureReceipt, ranged: true }
  else { kept: NoBytes, receipt: P::SuccessReceipt, ranged: fetch == RangeHonoured and partial != NoBytes }
pure def lawPublishesOnlyMatchingBytes(partial: PartialFile, peerLocked: bool, fetch: FetchOutcome): bool = {
  val a = downloadAttempt(partial, peerLocked, fetch)
  a.receipt == P::SuccessReceipt implies (not(peerLocked) and a.kept == NoBytes and partial != Oversized and partial != WrongComplete and (partial == WrongPrefix implies fetch == RangeIgnored))
}
pure def lawWrongFileIsReset(partial: PartialFile, peerLocked: bool, fetch: FetchOutcome): bool = {
  val a = downloadAttempt(partial, peerLocked, fetch)
  (not(peerLocked) and (partial == Oversized or partial == WrongComplete)) implies (a.kept == NoBytes and a.receipt == P::FailureReceipt and not(a.ranged))
}
pure def lawLockedOrPausedKeepsBytes(partial: PartialFile, peerLocked: bool, fetch: FetchOutcome): bool = {
  val a = downloadAttempt(partial, peerLocked, fetch)
  a.receipt == P::PendingReceipt implies (a.kept == partial or (partial == NoBytes and a.kept == GoodPrefix))
}
pure def lawResumeOnlyFromRetainedBytes(partial: PartialFile, peerLocked: bool, fetch: FetchOutcome): bool = downloadAttempt(partial, peerLocked, fetch).ranged implies (partial == GoodPrefix or partial == WrongPrefix)
```

### A candidate is verified only for the installed build, candidate and digest its download recorded

Verification checks the whole package digest and length, the platform
signature against the enrolled OTA certificate and the signed metadata;
those checks are the shell's, and their verdict reaches the journal as
`verify` or `reject`. A package refused before any apply fails without a
boot identity.

```quint
pure def canVerify(s: SystemUpdate, installed: Release, candidate: Release, digest: str): bool =
  s.phase == Downloading and installed.fingerprint == s.source and candidate.fingerprint == s.target and digest == s.digest and candidateAdmitted(installed, candidate)
pure def verify(s: SystemUpdate, installed: Release, candidate: Release, digest: str): SystemUpdate = movedTo(Verified, s)
pure def canReject(s: SystemUpdate): bool = s.phase == Downloading or s.phase == Verified
pure def reject(s: SystemUpdate): SystemUpdate = movedTo(Failed, s)
pure def sometimesRejectedBeforeApply(s: SystemUpdate): bool = s.phase == Failed and s.applyCalls == 0
```

### An apply intent is persisted before the one apply call, and only for a verified candidate the offer still matches

The intent needs an idle engine, a boot identity, an idle phone and an offer
that still names the candidate. If the phone or the boot changes before the
engine is called, the intent is withdrawn back to `Verified`. The engine is
called once, after the intent is durable; `applyAccepted` records that call.

```quint
type Offer = NoOffer | OfferUnavailable | Offered({ fingerprint: str, digest: str })
type EngineStatus = EngineIdle | EngineBusy | EngineNeedsReboot | EngineUnavailable
pure val bootValues = Set("", "boot1", "boot2")
pure val engineValues = Set(EngineIdle, EngineBusy, EngineNeedsReboot)
pure val offerValues = Set(NoOffer, OfferUnavailable, Offered({ fingerprint: "b2", digest: "d1" }), Offered({ fingerprint: "b2", digest: "d2" }), Offered({ fingerprint: "b3", digest: "d2" }))
pure def offerMatches(offer: Offer, s: SystemUpdate): bool = match offer { | Offered(o) => o.fingerprint == s.target and o.digest == s.digest | _ => false }
pure def canApplyIntent(s: SystemUpdate, boot: str, engine: EngineStatus, conditions: DeviceConditions, offer: Offer): bool =
  s.phase == Verified and boot != "" and engine == EngineIdle and installAllowed(conditions) and offerMatches(offer, s)
pure def applyIntent(s: SystemUpdate, boot: str, engine: EngineStatus, conditions: DeviceConditions, offer: Offer): SystemUpdate = { ...movedTo(ApplyIntent, s), intentBoot: boot }
pure def canWithdrawApplyIntent(s: SystemUpdate, boot: str, conditions: DeviceConditions): bool = s.phase == ApplyIntent and (boot != s.intentBoot or not(installAllowed(conditions)))
pure def withdrawApplyIntent(s: SystemUpdate, boot: str, conditions: DeviceConditions): SystemUpdate = { ...movedTo(Verified, s), intentBoot: "" }
pure def canApplyAccepted(s: SystemUpdate, boot: str): bool = s.phase == ApplyIntent and boot == s.intentBoot and s.applyCalls == 0
pure def applyAccepted(s: SystemUpdate, boot: str): SystemUpdate = { ...movedTo(Applying, s), applyCalls: 1 }
pure def alwaysAppliedAtMostOnce(s: SystemUpdate): bool =
  (s.applyCalls == 0 or s.applyCalls == 1) and
  ((s.phase == Downloading or s.phase == Verified) implies (s.applyCalls == 0 and s.intentBoot == "")) and
  (s.phase == ApplyIntent implies s.applyCalls == 0) and
  ((s.phase == Applying or s.phase == RebootReady or s.phase == RebootIntent or s.phase == RecoveryIntent) implies s.applyCalls == 1) and
  (s.phase == Failed implies (s.applyCalls == 1 iff s.intentBoot != ""))
pure def stepApplyCalledOnlyFromItsIntent(before: SystemUpdate, via: str, after: SystemUpdate): bool =
  (after.phase == ApplyIntent and before.phase != ApplyIntent) implies before.phase == Verified
```

### Only the attempt's own result ends an apply, and a stopped job never cancels it

The engine owns an accepted apply: a job stop leaves it running. The
attempt's callback in the boot that called it decides `RebootReady` (error
code 0) or `Failed`; a callback seen in another boot makes the outcome
`Unknown`. Detaching after 30 minutes, or any failure after the call, is a
`reconcile` with the source build, which also makes it `Unknown`.

```quint
pure val errorCodeValues = Set(0, 1)
pure def canCompletedApply(s: SystemUpdate, boot: str, errorCode: int): bool = s.phase == Applying
pure def completedApply(s: SystemUpdate, boot: str, errorCode: int): SystemUpdate = movedTo(if (boot != s.intentBoot) Unknown else if (errorCode == 0) RebootReady else Failed, s)
pure def stepApplyEndsOnlyByResultOrReconcile(before: SystemUpdate, via: str, after: SystemUpdate): bool =
  ((before.phase == ApplyIntent or before.phase == Applying) and after.phase != before.phase) implies (via == "completedApply" or via == "reconcile" or (before.phase == ApplyIntent and (via == "applyAccepted" or via == "withdrawApplyIntent")))
pure def sometimesApplyFailed(s: SystemUpdate): bool = s.phase == Failed and s.applyCalls == 1
```

### A restart is requested only while the phone, the offer and the engine all allow it

An authenticated owner withdrawal holds the already-applied candidate. The
job otherwise checks, in this order, an idle phone, that the offer can be read,
that it is still offered, that it is the same candidate, and that the engine
reports `UPDATED_NEED_REBOOT`; the first that fails holds the restart and
keeps the applied candidate. The restart intent is written before the
reboot call and withdrawn if the phone stops being idle before it. A
withdrawn candidate never restarts.

```quint
pure def restartBlocker(conditions: DeviceConditions, offer: Offer, engine: EngineStatus, s: SystemUpdate): RestartHold =
  if (s.withdrawn) HeldOwnerWithdrawal
  else if (not(installAllowed(conditions))) HeldForConditions
  else if (offer == OfferUnavailable) HeldOfferUnavailable
  else if (offer == NoOffer) HeldNoOffer
  else if (not(offerMatches(offer, s))) HeldOfferChanged
  else if (engine != EngineNeedsReboot) HeldForEngine
  else NotHeld
pure def canHoldRestart(s: SystemUpdate, conditions: DeviceConditions, offer: Offer, engine: EngineStatus): bool = s.phase == RebootReady and restartBlocker(conditions, offer, engine, s) != NotHeld
pure def holdRestart(s: SystemUpdate, conditions: DeviceConditions, offer: Offer, engine: EngineStatus): SystemUpdate = { ...s, restartHold: restartBlocker(conditions, offer, engine, s) }
pure def canRebootIntent(s: SystemUpdate, conditions: DeviceConditions, offer: Offer, engine: EngineStatus): bool = s.phase == RebootReady and restartBlocker(conditions, offer, engine, s) == NotHeld
pure def rebootIntent(s: SystemUpdate, conditions: DeviceConditions, offer: Offer, engine: EngineStatus): SystemUpdate = movedTo(RebootIntent, s)
pure def canWithdrawRebootIntent(s: SystemUpdate, conditions: DeviceConditions): bool = s.phase == RebootIntent and not(installAllowed(conditions))
pure def withdrawRebootIntent(s: SystemUpdate, conditions: DeviceConditions): SystemUpdate = movedTo(RebootReady, s)
pure def alwaysHoldKeepsAppliedCandidate(s: SystemUpdate): bool = s.restartHold != NotHeld implies s.phase == RebootReady
pure def sometimesRestartHeldForChangedOffer(s: SystemUpdate): bool = s.restartHold == HeldOfferChanged
pure def sometimesRestartRequested(s: SystemUpdate): bool = s.phase == RebootIntent
```

### An owner decision can recover a withdrawn applied candidate or finish a superseded one

An absent, changed or unavailable offer holds automatic reboot. The release
owner can sign a decision for the exact applied candidate on one device and
boot. The updater binds the proof to its enrolled product, device and OTA
certificate, source and candidate fingerprints, package digest, candidate
timestamp (`0` when the journal recorded none) and current engine state. A
private, one-use device nonce and one hour of the device's own uptime bind
the file-picker exchange. An old, wrong or unsigned decision leaves the
candidate held.

A signed withdrawal is written to the journal, and from then on the
updater never restarts into the candidate: only a new download clears it.
The model takes the exact signed decision when the journal is `RebootReady`,
the engine needs a reboot and the download conditions above hold. It first
marks the candidate withdrawn, then enters `RecoveryIntent`. The updater
writes both in one journal entry, consumes the decision, and asks the engine
to keep the source slot active. The reset can run while the phone is in use
because it restarts nothing. A recovery whose settled journal would
exceed the journal's bound is not attempted and waits for review. A recovery
settles only when that reset call returns with the engine idle while the
source build runs. An idle engine or a new boot alone is not proof: the
engine can read idle before it has moved the active slot back. A recovery
intent seen again on the source build, in any boot, calls the reset again. A
withdrawal recorded by this updater is recovered the same way if the source
build is running after a restart (`reconciledPhase` maps a persisted
`RebootReady` with `withdrawn` in a later boot to `RecoveryIntent`).

An upgrade keeps an exact withdrawal already recorded by the previous
updater. That legacy hold requires a fresh recovery decision in the original
boot. If the source is running in a later boot without a persisted recovery
intent, the updater shell routes that legacy hold to review with an unknown
outcome.

Finishing a superseded build requires the normal idle conditions,
`UPDATED_NEED_REBOOT` and an exact newer offer that still matches the
signed decision; when that offer is gone, the normal restart rules apply.
The updater keeps the signed decision across process death until it durably records the restart intent and the spent nonce together. A canceled or uncertain restart keeps that nonce spent, including when the sidecar containing the signature still exists. A fresh signed request can authorize another finish.
Neither decision applies the payload again.

The journal excludes the recovered source, target and package digest if
the channel offers it again. The phone reports the withdrawn offer and
keeps the source build active. A different eligible signed update can
advance through normal admission. An abandoned download or a reboot into the
same source does not remove the exclusion. It clears when the newly admitted
target boots.

On an enrolled system-user test phone, open **System update**, choose
**Save owner request**, and select the decision for the held build. Send the
saved file to the release custodian over the private operator channel. The
custodian verifies the device, both build fingerprints, the applied digest
and the authorization to finish or recover. They sign the exact file using
the enrolled OTA release authority, with RSA PKCS#1 v1.5 and SHA-256.
**Import owner signature** takes the raw detached signature. The device
rechecks the receipt, recovers at once, or finishes when idle.

```quint
type OwnerAction = FinishSuperseded | RecoverWithdrawn
type OwnerProof = { decision: OwnerAction, source: str, target: str, digest: str, boot: str, nonce: str, signature: bool, currentDevice: bool, fresh: bool, unused: bool }
pure val ownerRecoveryProof: OwnerProof = { decision: RecoverWithdrawn, source: "b1", target: "b2", digest: "d1", boot: "boot1", nonce: "n1", signature: true, currentDevice: true, fresh: true, unused: true }
pure val ownerFinishProof: OwnerProof = { ...ownerRecoveryProof, decision: FinishSuperseded }
pure val proofValues = Set(
  ownerRecoveryProof, ownerFinishProof, { ...ownerRecoveryProof, signature: false })
pure def ownerMatches(proof: OwnerProof, boot: str, s: SystemUpdate): bool =
  proof.signature and proof.currentDevice and proof.fresh and proof.unused and proof.source == s.source and proof.target == s.target and proof.digest == s.digest and proof.boot == boot and boot == s.intentBoot
pure def canOwnerWithdrawal(s: SystemUpdate, conditions: DeviceConditions, engine: EngineStatus, boot: str, proof: OwnerProof): bool =
  s.phase == RebootReady and downloadAllowed(conditions) and engine == EngineNeedsReboot and ownerMatches(proof, boot, s) and proof.decision == RecoverWithdrawn
pure def ownerWithdrawal(s: SystemUpdate, conditions: DeviceConditions, engine: EngineStatus, boot: str, proof: OwnerProof): SystemUpdate =
  { ...s, withdrawn: true, restartHold: HeldOwnerWithdrawal }
pure def canOwnerRebootIntent(s: SystemUpdate, conditions: DeviceConditions, offer: Offer, engine: EngineStatus, boot: str, proof: OwnerProof, successorMatches: bool): bool =
  s.phase == RebootReady and not(s.withdrawn) and installAllowed(conditions) and engine == EngineNeedsReboot and ownerMatches(proof, boot, s) and proof.decision == FinishSuperseded and proof.nonce != "" and proof.nonce != s.spentFinishNonce and successorMatches and
    (match offer { | Offered(o) => o.fingerprint != s.target and o.digest != s.digest | _ => false })
pure def ownerRebootIntent(s: SystemUpdate, conditions: DeviceConditions, offer: Offer, engine: EngineStatus, boot: str, proof: OwnerProof, successorMatches: bool): SystemUpdate = { ...movedTo(RebootIntent, s), spentFinishNonce: proof.nonce }
pure def canOwnerRecoveryIntent(s: SystemUpdate, conditions: DeviceConditions, engine: EngineStatus, boot: str, proof: OwnerProof): bool =
  s.phase == RebootReady and s.withdrawn and downloadAllowed(conditions) and engine == EngineNeedsReboot and ownerMatches(proof, boot, s) and proof.decision == RecoverWithdrawn
pure def ownerRecoveryIntent(s: SystemUpdate, conditions: DeviceConditions, engine: EngineStatus, boot: str, proof: OwnerProof): SystemUpdate = movedTo(RecoveryIntent, s)
pure def recoveredHere(s: SystemUpdate): List[RecoveredCandidate] = s.recovered.append({ source: s.source, target: s.target, digest: s.digest })
pure def canConfirmOwnerRecovery(s: SystemUpdate, engine: EngineStatus, booted: str, resetReturned: bool): bool =
  s.phase == RecoveryIntent and resetReturned and engine == EngineIdle and booted == s.source
pure def confirmOwnerRecovery(s: SystemUpdate, engine: EngineStatus, booted: str, resetReturned: bool): SystemUpdate =
  { ...movedTo(SourceRetained, s), recovered: recoveredHere(s) }
pure def alwaysWithdrawalOnlyForApplied(s: SystemUpdate): bool =
  (s.withdrawn implies s.applyCalls == 1) and (s.phase == RecoveryIntent implies s.withdrawn)
pure def stepOwnerDecisionNeverReapplies(before: SystemUpdate, via: str, after: SystemUpdate): bool =
  (via == "ownerWithdrawal" or via == "ownerRebootIntent" or via == "ownerRecoveryIntent" or via == "confirmOwnerRecovery") implies (before.applyCalls == 1 and after.applyCalls == before.applyCalls and after.target == before.target and after.digest == before.digest)
pure def stepFinishNonceSurvivesRestart(before: SystemUpdate, via: str, after: SystemUpdate): bool =
  (via == "ownerRebootIntent" implies (after.spentFinishNonce != "" and after.spentFinishNonce != before.spentFinishNonce and after.phase == RebootIntent)) and
  ((via != "ownerRebootIntent" and via != "download" and via != "withdraw") implies after.spentFinishNonce == before.spentFinishNonce)
pure def stepOwnerWithdrawalBlocksRestart(before: SystemUpdate, via: str, after: SystemUpdate): bool =
  before.withdrawn implies after.phase != RebootIntent
pure def stepWithdrawalClearsOnlyForANewCandidate(before: SystemUpdate, via: str, after: SystemUpdate): bool =
  after.withdrawn != before.withdrawn implies ((via == "ownerWithdrawal" and after.withdrawn) or ((via == "download" or via == "withdraw") and not(after.withdrawn)))
pure def recoverySettled(before: SystemUpdate, after: SystemUpdate): bool = before.phase == RecoveryIntent and after.phase == SourceRetained
pure def stepRecoveryExcludesExactCandidate(before: SystemUpdate, via: str, after: SystemUpdate): bool =
  (recoverySettled(before, after) implies (via == "confirmOwnerRecovery" and after.recovered == recoveredHere(before))) and
  (via == "download" implies not(candidateRecovered(before, after.source, after.target, after.digest))) and
  ((not(recoverySettled(before, after)) and (via != "reconcile" or after.phase != Complete)) implies before.recovered == after.recovered)
pure def sometimesOwnerRecoveryRequested(s: SystemUpdate): bool = s.phase == RecoveryIntent
pure def sometimesFinishSpentAfterRestart(s: SystemUpdate): bool = s.phase == RebootReady and s.spentFinishNonce == ownerFinishProof.nonce
pure def sometimesRecoveryRetriedInALaterBoot(s: SystemUpdate): bool = s.phase == SourceRetained and s.withdrawn and s.intentBoot == "boot1" and s.recovered.length() > 0
pure val ownerTarget = { ...installedRelease, fingerprint: "b2", buildDate: 20260201 }
pure val ownerTargetOffer = Offered({ fingerprint: "b2", digest: "d1" })
pure val ownerSuccessor = { ...installedRelease, fingerprint: "b3", buildDate: 20260301 }
pure val ownerSuccessorOffer = Offered({ fingerprint: "b3", digest: "d2" })
pure val eval_witness_sometimesFinishSpentAfterRestart = (
  ("download", installedRelease, ownerTarget, "d1", goodManifest, idlePhone),
  ("verify", installedRelease, ownerTarget, "d1"),
  ("applyIntent", "boot1", EngineIdle, idlePhone, ownerTargetOffer),
  ("applyAccepted", "boot1"), ("completedApply", "boot1", 0),
  ("ownerRebootIntent", idlePhone, ownerSuccessorOffer, EngineNeedsReboot, "boot1", ownerFinishProof, true),
  ("reconcile", "b1", "boot1"))
pure val eval_witness_sometimesOwnerRecoveryRequested = (
  ("download", installedRelease, ownerTarget, "d1", goodManifest, idlePhone),
  ("verify", installedRelease, ownerTarget, "d1"),
  ("applyIntent", "boot1", EngineIdle, idlePhone, ownerTargetOffer),
  ("applyAccepted", "boot1"), ("completedApply", "boot1", 0),
  ("ownerWithdrawal", idlePhone, EngineNeedsReboot, "boot1", ownerRecoveryProof),
  ("ownerRecoveryIntent", idlePhone, EngineNeedsReboot, "boot1", ownerRecoveryProof))
pure val eval_witness_sometimesRecoveryRetriedInALaterBoot = (
  ("download", installedRelease, ownerTarget, "d1", goodManifest, idlePhone),
  ("verify", installedRelease, ownerTarget, "d1"),
  ("applyIntent", "boot1", EngineIdle, idlePhone, ownerTargetOffer),
  ("applyAccepted", "boot1"), ("completedApply", "boot1", 0),
  ("ownerWithdrawal", idlePhone, EngineNeedsReboot, "boot1", ownerRecoveryProof),
  ("ownerRecoveryIntent", idlePhone, EngineNeedsReboot, "boot1", ownerRecoveryProof),
  ("reconcile", "b1", "boot2"),
  ("confirmOwnerRecovery", EngineIdle, "b1", true))
pure def sometimesDifferentUpdateAfterOwnerRecovery(s: SystemUpdate): bool =
  s.phase == RebootReady and s.recovered.length() > 0 and not(candidateRecovered(s, s.source, s.target, s.digest))
pure val eval_witness_sometimesDifferentUpdateAfterOwnerRecovery = (
  ("download", installedRelease, ownerTarget, "d1", goodManifest, idlePhone),
  ("verify", installedRelease, ownerTarget, "d1"),
  ("applyIntent", "boot1", EngineIdle, idlePhone, ownerTargetOffer),
  ("applyAccepted", "boot1"), ("completedApply", "boot1", 0),
  ("ownerWithdrawal", idlePhone, EngineNeedsReboot, "boot1", ownerRecoveryProof),
  ("ownerRecoveryIntent", idlePhone, EngineNeedsReboot, "boot1", ownerRecoveryProof),
  ("confirmOwnerRecovery", EngineIdle, "b1", true),
  ("download", installedRelease, ownerSuccessor, "d2", goodManifest, idlePhone),
  "withdraw",
  ("download", installedRelease, ownerSuccessor, "d2", goodManifest, idlePhone),
  ("verify", installedRelease, ownerSuccessor, "d2"),
  ("applyIntent", "boot2", EngineIdle, idlePhone, ownerSuccessorOffer),
  ("applyAccepted", "boot2"), ("completedApply", "boot2", 0))
```

### An owner's withdrawal ends with the source build kept once the engine's reset returns

After a signed withdrawal is recorded, the updater writes its recovery
intent and calls the engine's reset; the reset is assumed to return, with
the engine idle while the source build runs. The journal then reaches
`SourceRetained`. A withdrawal kept from the previous updater has no recovery
intent written with it: for that hold, the outcome also assumes the owner
gives the fresh signed recovery decision in the original boot while the
phone and the engine allow it. Only a restart before that settles it otherwise: booting
the withdrawn candidate is `Complete`, and an unreadable boot or an
unreadable or unexpected build is `Unknown`, for review. A withdrawn candidate is never left waiting for a
restart that will not come.

```quint
pure val fair_ownerRecoveryIntent = "weak"
pure val fair_confirmOwnerRecovery = "weak"
pure def leadsToRecoverySettled(s: SystemUpdate, later: SystemUpdate): bool =
  (s.withdrawn and (s.phase == RebootReady or s.phase == RecoveryIntent)) implies
    (later.phase == SourceRetained or later.phase == Complete or later.phase == Unknown)
```

### A held restart is requested once the phone, the engine and the offer or a finish decision allow it again and again

An applied candidate that is not withdrawn is never held for ever by a
journal state: if the phone is idle, the engine reports
`UPDATED_NEED_REBOOT` and the channel offers the exact candidate, or a newer
build that a valid, unspent finish decision names, again and again, the
restart intent is written. Otherwise only the owner's withdrawal or another
boot's verdict (`Complete` or `Unknown`) ends the hold.

```quint
pure val fair_rebootIntent = "strong"
pure val fair_ownerRebootIntent = "strong"
pure def leadsToRestartRequested(s: SystemUpdate, later: SystemUpdate): bool =
  (s.phase == RebootReady and not(s.withdrawn)) implies
    (later.phase == RebootIntent or later.withdrawn or later.phase == Complete or later.phase == Unknown)
```

### After a restart the journal follows the booted build, and an unknown outcome is never replayed

At every job start the journal is reconciled with the installed fingerprint
and the boot: the target installed is `Complete`; a build that is neither
source nor target, an unreadable build or boot, or `Complete` with the
source installed is `Unknown`; an apply intent seen again, or an applied
candidate still on the source in a different boot, is `Unknown`, unless the
owner withdrew it, when it becomes a recovery intent; a restart intent seen
in another boot with the source installed is `SourceRetained`, which is not
evidence of a rollback, and one seen again in its own boot returns to
`RebootReady`, since no restart happened; a recovery intent with the source
installed stays one, to be reset again. `Unknown` and a failed apply wait
for review: only booting the target settles them.

```quint
pure val bootedValues = Set("", "b1", "b2", "b3")
pure def reconciledPhase(s: SystemUpdate, booted: str, boot: str): JournalPhase =
  if (s.phase == Idle) Idle
  else if (booted == "" or boot == "") Unknown
  else if (booted == s.target) Complete
  else if (booted != s.source or s.phase == Complete) Unknown
  else if (s.phase == RebootReady and s.intentBoot != boot) (if (s.withdrawn) RecoveryIntent else Unknown)
  else if (s.phase == ApplyIntent or s.phase == Applying) Unknown
  else if (s.phase == RebootIntent) (if (s.intentBoot != boot) SourceRetained else RebootReady)
  else s.phase
pure def canReconcile(s: SystemUpdate, booted: str, boot: str): bool = s.phase != Idle
pure def reconcile(s: SystemUpdate, booted: str, boot: str): SystemUpdate = {
  val phase = reconciledPhase(s, booted, boot)
  { ...movedTo(phase, s), recovered: if (phase == Complete) List() else s.recovered }
}
pure def stepUnknownIsNeverReplayed(before: SystemUpdate, via: str, after: SystemUpdate): bool =
  before.phase == Unknown implies ((after.phase == Unknown or after.phase == Complete) and after.applyCalls == before.applyCalls)
pure def sometimesUpdateComplete(s: SystemUpdate): bool = s.phase == Complete and s.applyCalls == 1
pure def sometimesSourceRetained(s: SystemUpdate): bool = s.phase == SourceRetained and s.applyCalls == 1
pure def sometimesOutcomeUnknown(s: SystemUpdate): bool = s.phase == Unknown and s.applyCalls == 1
```

### Only an unapplied candidate, or one refused before its apply, can be withdrawn

The shell withdraws a candidate the offer no longer names. It can do so
only while the candidate is downloading or verified, or after it failed
without an apply intent; the journal returns to `Idle`. An
applied or uncertain update is never discarded.

```quint
pure def canWithdraw(s: SystemUpdate): bool = s.phase == Downloading or s.phase == Verified or (s.phase == Failed and s.intentBoot == "")
pure def withdraw(s: SystemUpdate): SystemUpdate = { ...initial, recovered: s.recovered }
pure def stepAppliedUpdateIsNeverDiscarded(before: SystemUpdate, via: str, after: SystemUpdate): bool = (after.phase == Idle and before.phase != Idle) implies before.applyCalls == 0
pure val weight_download = 6
pure val weight_verify = 10
pure val weight_applyIntent = 20
pure val weight_applyAccepted = 10
pure val weight_completedApply = 8
pure val weight_holdRestart = 6
pure val weight_rebootIntent = 20
pure val weight_reconcile = 3
```

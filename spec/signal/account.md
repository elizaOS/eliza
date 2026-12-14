# Signal account

The owner's own Signal account, held by the agent. The owner can create a new primary Signal account (E.164 phone verification via SMS or Voice, manual CAPTCHA handoff when challenged, 6-digit verification code, identity/prekey registration, profile and Signal PIN setup), link an existing Signal account as a secondary device (`sgnl://linkdevice?uuid=...&pub_key=...` QR provisioning with expiry), link or unlink companion devices when operating as a Primary device (strictly owner-reviewed), or migrate from another device via Signal PIN (SVR2 with 10-try lockout), direct device-to-device transfer with owner-confirmed 6-digit SAS code, or encrypted backup passphrase import. Verification codes, PINs, CAPTCHA tokens, backup passphrases, provisioning keys and identity keys are secrets that reach only the Signal server or encrypted local keystore through egress modules.

## Story: Create, link, manage and migrate my Signal account safely

> As the owner, I want to create a new Signal account, link an existing account as a secondary device, link or unlink companion devices from my primary phone, or transfer my account via PIN, direct device transfer or encrypted backup, with all sensitive screens and secrets protected and clean session wipe on sign-out or revocation.

### Account state tracks onboarding, mode, in-flight work, timers, migration state and companion reviews

Secrets never appear in UI status snapshots or logs; they leave only via their declared egress declassifiers. `Actor` distinguishes the `Owner` (human on the phone), the `Service` (Signal server/local keystore callbacks), and an `Outsider` whom no transition admits.

```quint
import outside as O from "./outside"

type SecretVerifyCode = str
type SecretPin = str
type SecretCaptchaToken = str
type SecretBackupPassphrase = str
type SecretProvisionKey = str
type SecretIdentityKey = str

pure def declassifyToSignalServerVerifyCode(code: SecretVerifyCode): str = code
pure def declassifyToSignalServerPin(pin: SecretPin): str = pin
pure def declassifyToSignalServerCaptcha(token: SecretCaptchaToken): str = token
pure def declassifyToLocalKeystoreBackupPassphrase(passphrase: SecretBackupPassphrase): str = passphrase
pure def declassifyToLocalKeystoreProvisionKey(key: SecretProvisionKey): str = key
pure def declassifyToLocalKeystoreIdentityKey(key: SecretIdentityKey): str = key

type Actor = Owner | Service | Outsider
type AccountMode = NoMode | PrimaryDevice | LinkedDevice
type Transport = Sms | Voice
type TransferMethod = NoTransfer | Svr2PinRecovery | DirectDeviceTransfer | EncryptedBackupImport

type Stage =
  | SignedOut
  | ModeChoice
  | RegisterPhone
  | RegisterCaptcha
  | RegisterVerify
  | RegisterProfilePin
  | LinkSecondaryQr
  | LinkSecondaryNaming
  | MigrateChoose
  | MigrateSvrPin
  | MigrateDeviceTransfer
  | MigrateBackupImport
  | Authenticated
  | SessionExpired

type Work =
  | Idle
  | Restoring
  | RequestingCode
  | SubmittingCaptcha
  | VerifyingCode
  | Registering
  | SavingProfilePin
  | PollingProvisioning
  | FinishingLink
  | LinkingCompanion
  | UnlinkingDevice
  | StartingTransfer
  | Migrating
  | LoggingOut

type Trouble =
  | Fine
  | InvalidPhone
  | CaptchaRequired
  | WrongCode
  | ExpiredCode
  | FloodWait
  | PinMismatch
  | PinLocked
  | QrExpired
  | InvalidLinkUri
  | TransferSasMismatch
  | BackupCorrupt
  | SessionRevoked
  | Unreachable

type CodeOutcome =
  | CodeSent({ resendAfter: int })
  | CodeNeedsCaptcha
  | CodeFailed({ trouble: Trouble, wait: int })

type VerifyOutcome =
  | CodeAccepted
  | VerifyFailed({ trouble: Trouble, wait: int })

type AuthOutcome =
  | AuthReady({ mode: AccountMode, deviceId: int, linkedDevices: int })
  | AuthStoreFailed
  | AuthFailed({ trouble: Trouble, wait: int })

type Account = {
  stage: Stage, mode: AccountMode, work: Work, ticket: int, credentialRev: int,
  aciSet: bool, deviceId: int, floodUntil: int, resendAt: int, qrExpiresAt: int,
  pinTriesLeft: int, transferMethod: TransferMethod, sasPending: bool,
  companionReview: O::Review, companionUri: str, companionOp: O::Attempt,
  unlinkReview: O::Review, unlinkTarget: int, unlinkOp: O::Attempt,
  linkedDevices: int, clock: int, trouble: Trouble,
}

type Effect =
  | RequestVerificationCode({ ticket: int, phone: str, transport: Transport })
  | SubmitCaptchaToken({ ticket: int, token: SecretCaptchaToken })
  | ResendVerificationCode({ ticket: int, transport: Transport })
  | SubmitVerifyCode({ ticket: int, code: SecretVerifyCode })
  | RegisterPrimaryIdentity({ ticket: int })
  | SaveProfileAndPin({ ticket: int, displayName: str, pin: SecretPin, regLock: bool })
  | StartProvisioning({ ticket: int, deviceName: str, expiresAt: int })
  | FinishDeviceLink({ ticket: int, deviceName: str })
  | SendProvisionEnvelope({ id: int, uri: str })
  | UnlinkCompanionDevice({ id: int, deviceId: int })
  | SubmitSvr2Recovery({ ticket: int, pin: SecretPin })
  | StartTransferSession({ ticket: int })
  | ApplyTransferredStore({ ticket: int })
  | AbortTransferSession
  | ImportEncryptedBackup({ ticket: int, passphrase: SecretBackupPassphrase })
  | CheckStoredSession({ ticket: int })
  | StopOnboarding
  | WipeLocal({ credentialRev: int })
  | StartSync({ credentialRev: int })
  | StopSync

type Moved = { state: Account, out: List[Effect] }

pure val maxPinTries = 10
pure val qrLifetimeMs = 300000

pure val initial: Account = {
  stage: SignedOut, mode: NoMode, work: Idle, ticket: 0, credentialRev: 0,
  aciSet: false, deviceId: 0, floodUntil: 0, resendAt: 0, qrExpiresAt: 0,
  pinTriesLeft: maxPinTries, transferMethod: NoTransfer, sasPending: false,
  companionReview: O::unreviewed, companionUri: "", companionOp: O::plan(0),
  unlinkReview: O::unreviewed, unlinkTarget: 0, unlinkOp: O::plan(0),
  linkedDevices: 0, clock: 0, trouble: Fine,
}

pure val phoneValues = Set("", "+15550100")
pure val codeValues = Set("123456")
pure val pinValues = Set("1234")
pure val tokenValues = Set("signalcaptcha://tok")
pure val passphraseValues = Set("11111-22222-33333-44444-55555-66666")
pure val displayNameValues = Set("", "Alice")
pure val deviceNameValues = Set("", "Alpha Phone")
pure val uriValues = Set("", "sgnl://linkdevice?uuid=u1&pub_key=k1")
pure val targetDeviceIdValues = Set(0, 1, 2)
pure val ticketValues = 1.to(20)
pure val idValues = 1.to(10)
pure val credentialRevValues = Set(0, 1, 2, 3)
pure val nowValues = Set(0, 30000, 60000, 400000)
pure val codeOutcomeValues = Set(
  CodeSent({ resendAfter: 30000 }),
  CodeSent({ resendAfter: 0 }),
  CodeNeedsCaptcha,
  CodeFailed({ trouble: FloodWait, wait: 30000 }),
  CodeFailed({ trouble: InvalidPhone, wait: 0 }),
)
pure val verifyOutcomeValues = Set(
  CodeAccepted,
  VerifyFailed({ trouble: WrongCode, wait: 0 }),
  VerifyFailed({ trouble: ExpiredCode, wait: 0 }),
  VerifyFailed({ trouble: FloodWait, wait: 30000 }),
)
pure val authOutcomeValues = Set(
  AuthReady({ mode: PrimaryDevice, deviceId: 1, linkedDevices: 0 }),
  AuthReady({ mode: LinkedDevice, deviceId: 2, linkedDevices: 0 }),
  AuthStoreFailed,
  AuthFailed({ trouble: PinMismatch, wait: 0 }),
  AuthFailed({ trouble: BackupCorrupt, wait: 0 }),
  AuthFailed({ trouble: SessionRevoked, wait: 0 }),
  AuthFailed({ trouble: Unreachable, wait: 0 }),
)
pure val weight_phoneSubmitted = 3
pure val weight_captchaSubmitted = 3
pure val weight_codeVerified = 3
pure val weight_registrationCompleted = 3
pure val weight_profilePinSaved = 3
pure val weight_provisioningReceived = 3
pure val weight_linkFinished = 3
pure val weight_companionLinkAnswered = 3
pure val weight_unlinkAnswered = 3
pure val weight_transferSasReady = 3
pure val weight_migrationFinished = 3
pure val weight_loggedOut = 3
pure val weight_restored = 3

pure def later(s: Account, now: int): int = if (now >= s.clock) now else s.clock

pure def waited(s: Account, trouble: Trouble, wait: int, t: int): int =
  if (trouble == FloodWait and wait > 0) t + wait else s.floodUntil

pure def validAuthReady(mode: AccountMode, deviceId: int, linkedDevices: int): bool =
  linkedDevices >= 0 and (
    (mode == PrimaryDevice and deviceId == 1)
    or (mode == LinkedDevice and deviceId > 1 and linkedDevices == 0)
  )

pure def becomeAuthenticated(mode: AccountMode, deviceId: int, linkedDevices: int, s: Account, t: int): Moved =
  val rev = s.credentialRev + 1
  {
    state: {
      ...s,
      stage: Authenticated, mode: mode, work: Idle, aciSet: true, deviceId: deviceId,
      credentialRev: rev, qrExpiresAt: 0, transferMethod: NoTransfer, sasPending: false,
      companionReview: O::dismiss(s.companionReview), companionUri: "",
      unlinkReview: O::dismiss(s.unlinkReview), unlinkTarget: 0,
      linkedDevices: if (mode == PrimaryDevice) linkedDevices else 0,
      clock: t, trouble: Fine,
    },
    out: List(StartSync({ credentialRev: rev })),
  }

pure def failToSignedOut(t: int, trouble: Trouble, s: Account): Moved =
  {
    state: {
      ...s,
      stage: SignedOut, mode: NoMode, work: Idle, aciSet: false, deviceId: 0,
      qrExpiresAt: 0, transferMethod: NoTransfer, sasPending: false,
      companionReview: O::dismiss(s.companionReview), companionUri: "",
      unlinkReview: O::dismiss(s.unlinkReview), unlinkTarget: 0,
      linkedDevices: 0, clock: t, trouble: trouble,
    },
    out: List(StopOnboarding),
  }
```

### Every onboarding, migration, companion-linking or unlink-review screen is sensitive

```quint
pure def sensitive(s: Account): bool =
  s.stage != Authenticated or s.companionReview.showing or s.unlinkReview.showing

pure def lawUnauthenticatedAccountIsAlwaysSensitive(stage: Stage): bool =
  stage != Authenticated implies sensitive({ ...initial, stage: stage })
```

### Onboarding opens to a choice of creating a new account, linking an existing account, or migrating from another device

```quint
pure def canOpenOnboarding(s: Account, by: Actor): bool =
  by == Owner and (s.stage == SignedOut or s.stage == SessionExpired) and s.work == Idle

pure def openOnboarding(s: Account, by: Actor): Account =
  { ...s, stage: ModeChoice, mode: NoMode, transferMethod: NoTransfer, sasPending: false, pinTriesLeft: maxPinTries, trouble: Fine }

pure def canChoosePrimary(s: Account, by: Actor): bool =
  by == Owner and s.stage == ModeChoice and s.work == Idle

pure def choosePrimary(s: Account, by: Actor): Account =
  { ...s, stage: RegisterPhone, mode: PrimaryDevice, trouble: Fine }

pure def canChooseLinked(s: Account, by: Actor): bool =
  by == Owner and s.stage == ModeChoice and s.work == Idle

pure def chooseLinked(s: Account, by: Actor): Account =
  { ...s, stage: LinkSecondaryQr, mode: LinkedDevice, qrExpiresAt: 0, trouble: Fine }

pure def canChooseMigrate(s: Account, method: TransferMethod, by: Actor): bool =
  by == Owner and (s.stage == ModeChoice or s.stage == MigrateChoose) and s.work == Idle and method != NoTransfer

pure def chooseMigrate(s: Account, method: TransferMethod, by: Actor): Account =
  val nextStage = match method {
    | Svr2PinRecovery => MigrateSvrPin
    | DirectDeviceTransfer => MigrateDeviceTransfer
    | EncryptedBackupImport => MigrateBackupImport
    | NoTransfer => MigrateChoose
  }
  { ...s, stage: nextStage, mode: PrimaryDevice, transferMethod: method, sasPending: false, trouble: Fine }

pure def canCancelOnboarding(s: Account, by: Actor): bool =
  by == Owner and s.work == Idle and s.stage != SignedOut and s.stage != Authenticated and s.stage != SessionExpired

pure def cancelOnboarding(s: Account, by: Actor): Moved =
  { state: { ...s, stage: ModeChoice, mode: NoMode, qrExpiresAt: 0, transferMethod: NoTransfer, sasPending: false, trouble: Fine }, out: List(StopOnboarding) }
```

### Creating a new primary account verifies E.164 phone, handles manual CAPTCHA handoff, registers identity keys and sets profile and PIN

```quint
pure def canSubmitPhone(s: Account, phone: str, transport: Transport, now: int, by: Actor): bool =
  by == Owner and s.stage == RegisterPhone and s.mode == PrimaryDevice and s.work == Idle and phone != "" and now >= s.clock and now >= s.floodUntil

pure def submitPhone(s: Account, phone: str, transport: Transport, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: RequestingCode, ticket: ticket, clock: now, trouble: Fine }, out: List(RequestVerificationCode({ ticket: ticket, phone: phone, transport: transport })) }

pure def canResendCode(s: Account, transport: Transport, now: int, by: Actor): bool =
  by == Owner and s.stage == RegisterVerify and s.mode == PrimaryDevice and s.work == Idle and now >= s.clock and now >= s.floodUntil and now >= s.resendAt

pure def resendCode(s: Account, transport: Transport, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: RequestingCode, ticket: ticket, clock: now, trouble: Fine }, out: List(ResendVerificationCode({ ticket: ticket, transport: transport })) }

pure def canPhoneSubmitted(s: Account, ticket: int, by: Actor): bool =
  by == Service and s.work == RequestingCode and ticket == s.ticket

pure def phoneSubmitted(s: Account, ticket: int, codeOutcome: CodeOutcome, now: int, by: Actor): Account =
  val t = later(s, now)
  match codeOutcome {
    | CodeSent(d) => { ...s, stage: RegisterVerify, work: Idle, clock: t, resendAt: t + (if (d.resendAfter > 0) d.resendAfter else 0), trouble: Fine }
    | CodeNeedsCaptcha => { ...s, stage: RegisterCaptcha, work: Idle, clock: t, trouble: CaptchaRequired }
    | CodeFailed(f) => { ...s, work: Idle, clock: t, floodUntil: waited(s, f.trouble, f.wait, t), trouble: if (f.trouble == Fine) Unreachable else f.trouble }
  }

pure def canSubmitCaptcha(s: Account, now: int, by: Actor): bool =
  by == Owner and s.stage == RegisterCaptcha and s.mode == PrimaryDevice and s.work == Idle and now >= s.clock and now >= s.floodUntil

pure def submitCaptcha(s: Account, token: SecretCaptchaToken, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: SubmittingCaptcha, ticket: ticket, clock: now, trouble: Fine }, out: List(SubmitCaptchaToken({ ticket: ticket, token: token })) }

pure def canCaptchaSubmitted(s: Account, ticket: int, by: Actor): bool =
  by == Service and s.work == SubmittingCaptcha and ticket == s.ticket

pure def captchaSubmitted(s: Account, ticket: int, codeOutcome: CodeOutcome, now: int, by: Actor): Account =
  val t = later(s, now)
  match codeOutcome {
    | CodeSent(d) => { ...s, stage: RegisterVerify, work: Idle, clock: t, resendAt: t + (if (d.resendAfter > 0) d.resendAfter else 0), trouble: Fine }
    | CodeNeedsCaptcha => { ...s, stage: RegisterCaptcha, work: Idle, clock: t, trouble: CaptchaRequired }
    | CodeFailed(f) => { ...s, work: Idle, clock: t, floodUntil: waited(s, f.trouble, f.wait, t), trouble: if (f.trouble == Fine) Unreachable else f.trouble }
  }

pure def canVerifyCode(s: Account, now: int, by: Actor): bool =
  by == Owner and s.stage == RegisterVerify and s.mode == PrimaryDevice and s.work == Idle and now >= s.clock and now >= s.floodUntil

pure def verifyCode(s: Account, code: SecretVerifyCode, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: VerifyingCode, ticket: ticket, clock: now, trouble: Fine }, out: List(SubmitVerifyCode({ ticket: ticket, code: code })) }

pure def canCodeVerified(s: Account, ticket: int, by: Actor): bool =
  by == Service and s.work == VerifyingCode and ticket == s.ticket

pure def codeVerified(s: Account, ticket: int, verifyOutcome: VerifyOutcome, now: int, by: Actor): Moved =
  val t = later(s, now)
  val nextTicket = s.ticket + 1
  match verifyOutcome {
    | CodeAccepted =>
      { state: { ...s, work: Registering, ticket: nextTicket, clock: t, trouble: Fine }, out: List(RegisterPrimaryIdentity({ ticket: nextTicket })) }
    | VerifyFailed(f) =>
      if (f.trouble == ExpiredCode) { state: { ...s, stage: RegisterPhone, work: Idle, clock: t, trouble: ExpiredCode }, out: List() }
      else { state: { ...s, work: Idle, clock: t, floodUntil: waited(s, f.trouble, f.wait, t), trouble: if (f.trouble == Fine) WrongCode else f.trouble }, out: List() }
  }

pure def canRegistrationCompleted(s: Account, ticket: int, by: Actor): bool =
  by == Service and s.work == Registering and ticket == s.ticket

pure def registrationCompleted(s: Account, ticket: int, ok: bool, now: int, by: Actor): Account =
  val t = later(s, now)
  if (ok) { ...s, stage: RegisterProfilePin, work: Idle, clock: t, trouble: Fine }
  else { ...s, stage: RegisterPhone, work: Idle, clock: t, trouble: Unreachable }

pure def canSetupProfilePin(s: Account, displayName: str, now: int, by: Actor): bool =
  by == Owner and s.stage == RegisterProfilePin and s.mode == PrimaryDevice and s.work == Idle and displayName != "" and now >= s.clock

pure def setupProfilePin(s: Account, displayName: str, pin: SecretPin, regLock: bool, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: SavingProfilePin, ticket: ticket, clock: now, trouble: Fine }, out: List(SaveProfileAndPin({ ticket: ticket, displayName: displayName, pin: pin, regLock: regLock })) }

pure def canProfilePinSaved(s: Account, ticket: int, by: Actor): bool =
  by == Service and s.work == SavingProfilePin and ticket == s.ticket

pure def profilePinSaved(s: Account, ticket: int, authOutcome: AuthOutcome, now: int, by: Actor): Moved =
  val t = later(s, now)
  match authOutcome {
    | AuthReady(r) =>
      if (r.mode == PrimaryDevice and r.deviceId == 1 and r.linkedDevices >= 0) becomeAuthenticated(PrimaryDevice, 1, r.linkedDevices, s, t)
      else failToSignedOut(t, Unreachable, s)
    | AuthStoreFailed => failToSignedOut(t, Unreachable, s)
    | AuthFailed(f) => { state: { ...s, work: Idle, clock: t, floodUntil: waited(s, f.trouble, f.wait, t), trouble: if (f.trouble == Fine) Unreachable else f.trouble }, out: List() }
  }
```

### Linking an existing Signal account as a secondary device issues a time-bounded QR code and finishes after device naming

```quint
pure def canStartLinkQr(s: Account, deviceName: str, now: int, by: Actor): bool =
  by == Owner and s.stage == LinkSecondaryQr and s.mode == LinkedDevice and s.work == Idle and deviceName != "" and now >= s.clock and now >= s.floodUntil

pure def startLinkQr(s: Account, deviceName: str, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  val expiresAt = now + qrLifetimeMs
  {
    state: { ...s, work: PollingProvisioning, ticket: ticket, qrExpiresAt: expiresAt, clock: now, trouble: Fine },
    out: List(StartProvisioning({ ticket: ticket, deviceName: deviceName, expiresAt: expiresAt })),
  }

pure def canProvisioningReceived(s: Account, ticket: int, now: int, by: Actor): bool =
  by == Service and s.stage == LinkSecondaryQr and s.work == PollingProvisioning and ticket == s.ticket and now >= s.clock

pure def provisioningReceived(s: Account, ticket: int, ok: bool, now: int, by: Actor): Account =
  if (not(ok) or now >= s.qrExpiresAt) { ...s, work: Idle, qrExpiresAt: 0, clock: now, trouble: if (now >= s.qrExpiresAt) QrExpired else Unreachable }
  else { ...s, stage: LinkSecondaryNaming, work: Idle, clock: now, trouble: Fine }

pure def canConfirmLinkDeviceName(s: Account, deviceName: str, now: int, by: Actor): bool =
  by == Owner and s.stage == LinkSecondaryNaming and s.mode == LinkedDevice and s.work == Idle and deviceName != "" and now >= s.clock

pure def confirmLinkDeviceName(s: Account, deviceName: str, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: FinishingLink, ticket: ticket, clock: now, trouble: Fine }, out: List(FinishDeviceLink({ ticket: ticket, deviceName: deviceName })) }

pure def canLinkFinished(s: Account, ticket: int, by: Actor): bool =
  by == Service and s.stage == LinkSecondaryNaming and s.work == FinishingLink and ticket == s.ticket

pure def linkFinished(s: Account, ticket: int, authOutcome: AuthOutcome, now: int, by: Actor): Moved =
  val t = later(s, now)
  match authOutcome {
    | AuthReady(r) =>
      if (r.mode == LinkedDevice and r.deviceId > 1) becomeAuthenticated(LinkedDevice, r.deviceId, 0, s, t)
      else failToSignedOut(t, Unreachable, s)
    | AuthStoreFailed => failToSignedOut(t, Unreachable, s)
    | AuthFailed(f) => { state: { ...s, stage: LinkSecondaryQr, work: Idle, qrExpiresAt: 0, clock: t, trouble: if (f.trouble == Fine) Unreachable else f.trouble }, out: List() }
  }
```

### Only an authenticated Primary device can link or unlink companion devices, always behind Owner review, and device 1 can never be unlinked

```quint
pure def canStageCompanionLink(s: Account, uri: str, by: Actor): bool =
  by == Owner and s.stage == Authenticated and s.mode == PrimaryDevice and s.work == Idle
    and not(s.companionReview.showing) and not(s.unlinkReview.showing) and uri != ""

pure def stageCompanionLink(s: Account, uri: str, by: Actor): Account =
  { ...s, companionReview: O::present(O::revise(s.companionReview)), companionUri: uri, trouble: Fine }

pure def canConfirmCompanionLink(s: Account, by: Actor): bool =
  by == Owner and s.stage == Authenticated and s.mode == PrimaryDevice and s.work == Idle
    and O::canConfirm(s.companionReview) and s.companionUri != ""

pure def confirmCompanionLink(s: Account, by: Actor): Moved =
  val op = O::dispatch(O::plan(s.companionOp.id + 1))
  {
    state: { ...s, work: LinkingCompanion, companionReview: O::confirm(s.companionReview), companionUri: "", companionOp: op, trouble: Fine },
    out: List(SendProvisionEnvelope({ id: op.id, uri: s.companionUri })),
  }

pure def canDismissCompanionLink(s: Account, by: Actor): bool =
  by == Owner and s.companionReview.showing and s.work == Idle

pure def dismissCompanionLink(s: Account, by: Actor): Account =
  { ...s, companionReview: O::dismiss(s.companionReview), companionUri: "" }

pure def canCompanionLinkAnswered(s: Account, id: int, by: Actor): bool =
  by == Service and s.stage == Authenticated and s.mode == PrimaryDevice and s.work == LinkingCompanion and O::canConclude(s.companionOp, id)

pure def companionLinkAnswered(s: Account, id: int, ok: bool, known: bool, by: Actor): Account =
  {
    ...s,
    work: Idle,
    companionOp: O::conclude(s.companionOp, ok, known),
    linkedDevices: if (ok and known) s.linkedDevices + 1 else s.linkedDevices,
    trouble: if (ok and known) Fine else InvalidLinkUri,
  }

pure def canStageUnlinkDevice(s: Account, targetDeviceId: int, by: Actor): bool =
  by == Owner and s.stage == Authenticated and s.mode == PrimaryDevice and s.work == Idle
    and not(s.unlinkReview.showing) and not(s.companionReview.showing) and targetDeviceId > 1 and s.linkedDevices > 0

pure def stageUnlinkDevice(s: Account, targetDeviceId: int, by: Actor): Account =
  { ...s, unlinkReview: O::present(O::revise(s.unlinkReview)), unlinkTarget: targetDeviceId, trouble: Fine }

pure def canConfirmUnlinkDevice(s: Account, by: Actor): bool =
  by == Owner and s.stage == Authenticated and s.mode == PrimaryDevice and s.work == Idle
    and O::canConfirm(s.unlinkReview) and s.unlinkTarget > 1 and s.linkedDevices > 0

pure def confirmUnlinkDevice(s: Account, by: Actor): Moved =
  val op = O::dispatch(O::plan(s.unlinkOp.id + 1))
  {
    state: { ...s, work: UnlinkingDevice, unlinkReview: O::confirm(s.unlinkReview), unlinkTarget: 0, unlinkOp: op, trouble: Fine },
    out: List(UnlinkCompanionDevice({ id: op.id, deviceId: s.unlinkTarget })),
  }

pure def canDismissUnlinkDevice(s: Account, by: Actor): bool =
  by == Owner and s.unlinkReview.showing and s.work == Idle

pure def dismissUnlinkDevice(s: Account, by: Actor): Account =
  { ...s, unlinkReview: O::dismiss(s.unlinkReview), unlinkTarget: 0 }

pure def canUnlinkAnswered(s: Account, id: int, by: Actor): bool =
  by == Service and s.stage == Authenticated and s.mode == PrimaryDevice and s.work == UnlinkingDevice and O::canConclude(s.unlinkOp, id)

pure def unlinkAnswered(s: Account, id: int, ok: bool, known: bool, by: Actor): Account =
  {
    ...s,
    work: Idle,
    unlinkOp: O::conclude(s.unlinkOp, ok, known),
    linkedDevices: if (ok and known and s.linkedDevices > 0) s.linkedDevices - 1 else s.linkedDevices,
    trouble: if (ok and known) Fine else Unreachable,
  }

pure def lawLinkedDeviceCannotLinkCompanions(s: Account, uri: str): bool =
  s.mode != PrimaryDevice implies not(canStageCompanionLink(s, uri, Owner))

pure def lawPrimaryDeviceOneCannotBeUnlinked(s: Account): bool =
  not(canStageUnlinkDevice(s, 1, Owner))
```

### Migrating from another device enforces SVR2 10-try PIN lockout, owner-confirmed 6-digit SAS transfer, and authenticated encrypted backup import

```quint
pure def canSubmitMigratePin(s: Account, now: int, by: Actor): bool =
  by == Owner and s.stage == MigrateSvrPin and s.work == Idle and s.pinTriesLeft > 0 and now >= s.clock and now >= s.floodUntil

pure def submitMigratePin(s: Account, pin: SecretPin, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: Migrating, ticket: ticket, clock: now, trouble: Fine }, out: List(SubmitSvr2Recovery({ ticket: ticket, pin: pin })) }

pure def isAuthReady(authOutcome: AuthOutcome): bool = match authOutcome {
  | AuthReady(_) => true
  | _ => false
}

pure def canStartDeviceTransfer(s: Account, now: int, by: Actor): bool =
  by == Owner and s.stage == MigrateDeviceTransfer and s.work == Idle and not(s.sasPending) and now >= s.clock

pure def startDeviceTransfer(s: Account, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: StartingTransfer, ticket: ticket, clock: now, trouble: Fine }, out: List(StartTransferSession({ ticket: ticket })) }

pure def canTransferSasReady(s: Account, ticket: int, by: Actor): bool =
  by == Service and s.stage == MigrateDeviceTransfer and s.work == StartingTransfer and ticket == s.ticket and not(s.sasPending)

pure def transferSasReady(s: Account, ticket: int, now: int, by: Actor): Account =
  { ...s, work: Idle, sasPending: true, clock: later(s, now), trouble: Fine }

pure def canConfirmTransferSas(s: Account, now: int, by: Actor): bool =
  by == Owner and s.stage == MigrateDeviceTransfer and s.work == Idle and s.sasPending and now >= s.clock

pure def confirmTransferSas(s: Account, matched: bool, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  if (matched)
    { state: { ...s, work: Migrating, ticket: ticket, sasPending: false, clock: now, trouble: Fine }, out: List(ApplyTransferredStore({ ticket: ticket })) }
  else
    { state: { ...s, sasPending: false, clock: now, trouble: TransferSasMismatch }, out: List(AbortTransferSession) }

pure def canImportBackup(s: Account, now: int, by: Actor): bool =
  by == Owner and s.stage == MigrateBackupImport and s.work == Idle and now >= s.clock

pure def importBackup(s: Account, passphrase: SecretBackupPassphrase, now: int, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: Migrating, ticket: ticket, clock: now, trouble: Fine }, out: List(ImportEncryptedBackup({ ticket: ticket, passphrase: passphrase })) }

pure def canMigrationFinished(s: Account, ticket: int, authOutcome: AuthOutcome, by: Actor): bool =
  by == Service and (s.stage == MigrateSvrPin or s.stage == MigrateDeviceTransfer or s.stage == MigrateBackupImport)
    and ticket == s.ticket
    and (s.work == Migrating or (s.stage == MigrateDeviceTransfer and s.work == StartingTransfer and not(isAuthReady(authOutcome))))

pure def migrationFinished(s: Account, ticket: int, authOutcome: AuthOutcome, now: int, by: Actor): Moved =
  val t = later(s, now)
  val remaining = if (s.pinTriesLeft > 0) s.pinTriesLeft - 1 else 0
  match authOutcome {
    | AuthReady(r) =>
      if (validAuthReady(r.mode, r.deviceId, r.linkedDevices)) becomeAuthenticated(r.mode, r.deviceId, r.linkedDevices, s, t)
      else failToSignedOut(t, Unreachable, s)
    | AuthStoreFailed => failToSignedOut(t, Unreachable, s)
    | AuthFailed(f) =>
      if (s.stage == MigrateSvrPin and f.trouble == PinMismatch)
        { state: { ...s, work: Idle, pinTriesLeft: remaining, clock: t, trouble: if (remaining == 0) PinLocked else PinMismatch }, out: List() }
      else
        { state: { ...s, work: Idle, clock: t, floodUntil: waited(s, f.trouble, f.wait, t), trouble: if (f.trouble == Fine) Unreachable else f.trouble }, out: List() }
  }
```

### Restoring on restart, revocation and sign-out maintain session durability and wipe secrets cleanly

```quint
pure def canBeginRestore(s: Account, by: Actor): bool =
  by == Service and s.stage == SignedOut and s.work == Idle

pure def beginRestore(s: Account, by: Actor): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: Restoring, ticket: ticket, trouble: Fine }, out: List(CheckStoredSession({ ticket: ticket })) }

pure def canRestored(s: Account, ticket: int, by: Actor): bool =
  by == Service and s.stage == SignedOut and s.work == Restoring and ticket == s.ticket

pure def restored(s: Account, ticket: int, authOutcome: AuthOutcome, by: Actor): Moved =
  val rev = s.credentialRev + 1
  match authOutcome {
    | AuthReady(r) =>
      if (validAuthReady(r.mode, r.deviceId, r.linkedDevices)) becomeAuthenticated(r.mode, r.deviceId, r.linkedDevices, s, s.clock)
      else { state: { ...s, work: Idle, trouble: Unreachable }, out: List() }
    | AuthStoreFailed => failToSignedOut(s.clock, Unreachable, s)
    | AuthFailed(f) =>
      if (f.trouble == SessionRevoked)
        { state: { ...s, stage: SessionExpired, work: LoggingOut, ticket: s.ticket + 1, credentialRev: rev, trouble: SessionRevoked }, out: List(WipeLocal({ credentialRev: rev })) }
      else { state: { ...s, work: Idle, trouble: Unreachable }, out: List() }
  }

pure def canRevoked(s: Account, credentialRev: int, by: Actor): bool =
  by == Service and s.stage == Authenticated and s.work == Idle and s.credentialRev == credentialRev

pure def revoked(s: Account, credentialRev: int, by: Actor): Moved =
  val rev = s.credentialRev + 1
  {
    state: {
      ...s,
      stage: SessionExpired, mode: NoMode, work: LoggingOut, ticket: s.ticket + 1,
      aciSet: false, deviceId: 0, credentialRev: rev, linkedDevices: 0,
      companionReview: O::dismiss(s.companionReview), companionUri: "",
      unlinkReview: O::dismiss(s.unlinkReview), unlinkTarget: 0,
      trouble: SessionRevoked,
    },
    out: List(StopSync, WipeLocal({ credentialRev: rev })),
  }

pure def canSignOut(s: Account, by: Actor): bool =
  by == Owner and s.stage == Authenticated and s.work == Idle

pure def signOut(s: Account, by: Actor): Moved =
  val ticket = s.ticket + 1
  val rev = s.credentialRev + 1
  {
    state: {
      ...s,
      stage: SignedOut, mode: NoMode, work: LoggingOut, ticket: ticket,
      aciSet: false, deviceId: 0, credentialRev: rev, linkedDevices: 0,
      companionReview: O::dismiss(s.companionReview), companionUri: "",
      unlinkReview: O::dismiss(s.unlinkReview), unlinkTarget: 0,
      trouble: Fine,
    },
    out: List(StopSync, WipeLocal({ credentialRev: rev })),
  }

pure def canLoggedOut(s: Account, ticket: int, by: Actor): bool =
  by == Service and s.work == LoggingOut and ticket == s.ticket

pure def loggedOut(s: Account, ticket: int, by: Actor): Account =
  { ...s, work: Idle }
```

### Account invariants hold across every onboarding, linking, migration and wipe transition

```quint
pure def alwaysAccountConsistent(s: Account): bool = and {
  s.ticket >= 0,
  s.credentialRev >= 0,
  s.deviceId >= 0,
  s.linkedDevices >= 0,
  0 <= s.pinTriesLeft and s.pinTriesLeft <= maxPinTries,
  s.pinTriesLeft == 0 implies not(canSubmitMigratePin(s, s.clock, Owner)),
  s.stage == Authenticated implies (
    s.aciSet and s.credentialRev > 0
      and ((s.mode == PrimaryDevice and s.deviceId == 1) or (s.mode == LinkedDevice and s.deviceId > 1 and s.linkedDevices == 0))
  ),
  s.stage != Authenticated implies (
    not(s.aciSet) and s.deviceId == 0 and s.linkedDevices == 0
      and not(s.companionReview.showing) and not(s.unlinkReview.showing)
  ),
  s.mode != PrimaryDevice implies (not(s.companionReview.showing) and not(s.unlinkReview.showing) and s.linkedDevices == 0),
  s.companionReview.showing implies s.companionUri != "",
  s.unlinkReview.showing implies (s.unlinkTarget > 1 and s.linkedDevices > 0),
  s.work == Restoring implies s.stage == SignedOut,
  s.work == RequestingCode implies (s.stage == RegisterPhone or s.stage == RegisterVerify),
  s.work == SubmittingCaptcha implies s.stage == RegisterCaptcha,
  s.work == VerifyingCode implies s.stage == RegisterVerify,
  s.work == Registering implies s.stage == RegisterVerify,
  s.work == SavingProfilePin implies s.stage == RegisterProfilePin,
  s.work == PollingProvisioning implies s.stage == LinkSecondaryQr,
  s.work == FinishingLink implies s.stage == LinkSecondaryNaming,
  s.work == LinkingCompanion implies (s.stage == Authenticated and s.mode == PrimaryDevice and not(s.companionReview.showing)),
  s.work == UnlinkingDevice implies (s.stage == Authenticated and s.mode == PrimaryDevice and not(s.unlinkReview.showing)),
  s.work == StartingTransfer implies (s.stage == MigrateDeviceTransfer and not(s.sasPending)),
  s.work == Migrating implies (s.stage == MigrateSvrPin or s.stage == MigrateDeviceTransfer or s.stage == MigrateBackupImport),
  s.work == LoggingOut implies (s.stage == SignedOut or s.stage == SessionExpired),
}

pure def stepSignOutWipesSession(before: Account, via: str, after: Account, out: List[Effect]): bool =
  (via == "signOut" or via == "revoked") implies (
    after.stage != Authenticated and after.work == LoggingOut
      and not(after.aciSet) and after.deviceId == 0
      and after.credentialRev == before.credentialRev + 1
      and out.includes(StopSync) and out.includes(WipeLocal({ credentialRev: after.credentialRev }))
  )

pure def stepCompanionLinkRequiresPrimaryAndOwnerReview(before: Account, via: str, after: Account, out: List[Effect]): bool =
  out.every(e => match e {
    | SendProvisionEnvelope(p) =>
      via == "confirmCompanionLink" and before.stage == Authenticated and before.mode == PrimaryDevice
        and O::canConfirm(before.companionReview) and p.uri == before.companionUri and not(after.companionReview.showing)
    | UnlinkCompanionDevice(u) =>
      via == "confirmUnlinkDevice" and before.stage == Authenticated and before.mode == PrimaryDevice
        and O::canConfirm(before.unlinkReview) and u.deviceId == before.unlinkTarget and u.deviceId > 1 and not(after.unlinkReview.showing)
    | ApplyTransferredStore(_) =>
      via == "confirmTransferSas" and before.stage == MigrateDeviceTransfer and before.sasPending and not(after.sasPending)
    | _ => true
  })

pure def stepTicketsAndRevisionsNeverGoBack(before: Account, after: Account): bool =
  after.ticket >= before.ticket and after.credentialRev >= before.credentialRev and after.clock >= before.clock

pure def holdsSignalCredential(s: Account, revision: int): bool =
  s.stage == Authenticated and s.credentialRev == revision

pure def leadsToAccountWorkEnds(s: Account, after: Account): bool = s.work != Idle implies after.work == Idle

pure val fair_phoneSubmitted = "weak"
pure val fair_captchaSubmitted = "weak"
pure val fair_codeVerified = "weak"
pure val fair_registrationCompleted = "weak"
pure val fair_profilePinSaved = "weak"
pure val fair_provisioningReceived = "weak"
pure val fair_linkFinished = "weak"
pure val fair_companionLinkAnswered = "weak"
pure val fair_unlinkAnswered = "weak"
pure val fair_transferSasReady = "weak"
pure val fair_migrationFinished = "weak"
pure val fair_loggedOut = "weak"
pure val fair_restored = "weak"

pure def sometimesPrimaryRegistered(s: Account): bool = s.stage == Authenticated and s.mode == PrimaryDevice and s.deviceId == 1
pure val eval_witness_sometimesPrimaryRegistered = (
  ("openOnboarding", Owner), ("choosePrimary", Owner),
  ("submitPhone", "+15550100", Sms, 0, Owner), ("phoneSubmitted", 1, CodeNeedsCaptcha, 0, Service),
  ("submitCaptcha", "signalcaptcha://tok", 0, Owner), ("captchaSubmitted", 2, CodeSent({ resendAfter: 0 }), 0, Service),
  ("verifyCode", "123456", 0, Owner), ("codeVerified", 3, CodeAccepted, 0, Service),
  ("registrationCompleted", 4, true, 0, Service),
  ("setupProfilePin", "Alice", "1234", true, 0, Owner),
  ("profilePinSaved", 5, AuthReady({ mode: PrimaryDevice, deviceId: 1, linkedDevices: 0 }), 0, Service)
)

pure def sometimesLinkedSecondary(s: Account): bool = s.stage == Authenticated and s.mode == LinkedDevice and s.deviceId > 1
pure val eval_witness_sometimesLinkedSecondary = (
  ("openOnboarding", Owner), ("chooseLinked", Owner),
  ("startLinkQr", "Alpha Phone", 0, Owner), ("provisioningReceived", 1, true, 30000, Service),
  ("confirmLinkDeviceName", "Alpha Phone", 30000, Owner),
  ("linkFinished", 2, AuthReady({ mode: LinkedDevice, deviceId: 2, linkedDevices: 0 }), 30000, Service)
)

pure def sometimesCompanionLinkedAndUnlinked(s: Account): bool = s.stage == Authenticated and s.mode == PrimaryDevice and s.unlinkOp.outcome == O::Confirmed
pure val eval_witness_sometimesCompanionLinkedAndUnlinked = (
  ("beginRestore", Service), ("restored", 1, AuthReady({ mode: PrimaryDevice, deviceId: 1, linkedDevices: 0 }), Service),
  ("stageCompanionLink", "sgnl://linkdevice?uuid=u1&pub_key=k1", Owner), ("confirmCompanionLink", Owner),
  ("companionLinkAnswered", 1, true, true, Service),
  ("stageUnlinkDevice", 2, Owner), ("confirmUnlinkDevice", Owner),
  ("unlinkAnswered", 1, true, true, Service)
)

pure def sometimesTransferSasConfirmed(s: Account): bool = s.stage == Authenticated and s.credentialRev >= 1
pure val eval_witness_sometimesTransferSasConfirmed = (
  ("openOnboarding", Owner), ("chooseMigrate", DirectDeviceTransfer, Owner),
  ("startDeviceTransfer", 0, Owner), ("transferSasReady", 1, 0, Service),
  ("confirmTransferSas", true, 0, Owner),
  ("migrationFinished", 2, AuthReady({ mode: PrimaryDevice, deviceId: 1, linkedDevices: 0 }), 0, Service)
)

pure def sometimesBackupImported(s: Account): bool = s.stage == Authenticated and s.mode == PrimaryDevice
pure val eval_witness_sometimesBackupImported = (
  ("openOnboarding", Owner), ("chooseMigrate", EncryptedBackupImport, Owner),
  ("importBackup", "11111-22222-33333-44444-55555-66666", 0, Owner),
  ("migrationFinished", 1, AuthReady({ mode: PrimaryDevice, deviceId: 1, linkedDevices: 0 }), 0, Service)
)

pure def sometimesSvrPinMismatch(s: Account): bool = s.stage == MigrateSvrPin and s.pinTriesLeft < maxPinTries
pure val eval_witness_sometimesSvrPinMismatch = (
  ("openOnboarding", Owner), ("chooseMigrate", Svr2PinRecovery, Owner),
  ("submitMigratePin", "1234", 0, Owner),
  ("migrationFinished", 1, AuthFailed({ trouble: PinMismatch, wait: 0 }), 0, Service)
)

pure def sometimesSignedOutAfterAuth(s: Account): bool = s.stage == SignedOut and s.credentialRev >= 2 and s.work == Idle
pure val eval_witness_sometimesSignedOutAfterAuth = (
  ("beginRestore", Service), ("restored", 1, AuthReady({ mode: PrimaryDevice, deviceId: 1, linkedDevices: 0 }), Service),
  ("signOut", Owner), ("loggedOut", 2, Service)
)
```

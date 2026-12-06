# Telegram account

The owner's own Telegram user account, held by the agent over MTProto. The owner signs in from the device with a phone number, the code Telegram sends and an optional two-factor cloud password, or by scanning a QR code with another signed-in Telegram app; the device sends each step to the agent, and the agent shows back where sign-in stands. A bot account is never admitted. Codes, passwords and the session are secrets: they reach Telegram and the agent's private store, never the state the device is shown. The session survives a restart of the agent, and signing out or a revocation wipes it.

## Story: Sign in to my Telegram user account

> As the owner, I want to sign in to my own Telegram user account with my phone number or a QR code, handle a two-factor password and Telegram's rate limits cleanly, and have the agent forget the account the moment I sign out or Telegram revokes the session.

### Sign-in holds the stage, the in-flight request's ticket, the account, the credential revision, the flood-wait and resend deadlines, the QR expiry, the clock and the trouble

Sign-in also holds which request is in flight, its work, which is Idle when none is. Account 0 is none and credential revision 0 has never signed in. Verification codes and two-factor passwords are secrets, carried only by what the agent sends to Telegram: `declassifyToTelegramSignIn` lets a code out to Telegram's sign-in call alone, and `declassifyToTelegramPasswordCheck` a password to its password check alone. Session bytes travel between Telegram and local storage outside the sign-in state and its results.

```quint
type SecretCode = str
type SecretPassword = str
pure def declassifyToTelegramSignIn(code: SecretCode): str = code
pure def declassifyToTelegramPasswordCheck(password: SecretPassword): str = password

type Step = SignedOut | PhoneEntry | CodePending | QrPending | TwoFactorRequired | Authenticated | SessionExpired
type Work = Idle | Restoring | SendingCode | VerifyingCode | CheckingPassword | PollingQr | LoggingOut
type Trouble = Fine | InvalidPhone | WrongCode | ExpiredCode | WrongPassword | FloodWait | Unreachable | BotRefused | SessionRevoked
type SendOutcome = CodeDelivered({ resendAfter: int }) | SendFailed({ trouble: Trouble, wait: int })
type AuthOutcome = AuthStoredUser({ account: int }) | AuthStoreFailed | AuthNeeds2fa | AuthBot | AuthFailed({ trouble: Trouble, wait: int })
type Auth = {
  stage: Step, work: Work, ticket: int, account: int, credentialRev: int,
  floodUntil: int, resendAt: int, qrExpiresAt: int, clock: int, trouble: Trouble,
}

type Effect =
  | SendPhoneCode({ ticket: int, phone: str })
  | ResendPhoneCode({ ticket: int })
  | VerifyPhoneCode({ ticket: int, code: SecretCode })
  | CheckCloudPassword({ ticket: int, password: SecretPassword })
  | StartQrLogin({ ticket: int, resume: bool })
  | StopLogin
  | CheckStoredSession({ ticket: int })
  | LogOutRemote({ ticket: int, account: int })
  | WipeLocal({ credentialRev: int })
  | StartSync({ credentialRev: int })
  | StopSync
type Moved = { state: Auth, out: List[Effect] }

pure val initial: Auth = {
  stage: SignedOut, work: Idle, ticket: 0, account: 0, credentialRev: 0,
  floodUntil: 0, resendAt: 0, qrExpiresAt: 0, clock: 0, trouble: Fine,
}

pure val phoneValues = Set("", "+15550100")
pure val codeValues = Set("12345")
pure val passwordValues = Set("cloud-pass")
pure val ticketValues = 0.to(20)
pure val expiresAtValues = Set(0, 30000, 60000)
pure val nowValues = Set(0, 30000, 60000)
pure val sendOutcomeValues = Set(
  CodeDelivered({ resendAfter: 30000 }),
  CodeDelivered({ resendAfter: 0 }),
  SendFailed({ trouble: FloodWait, wait: 30000 }),
  SendFailed({ trouble: ExpiredCode, wait: 0 }),
  SendFailed({ trouble: Unreachable, wait: 0 }),
)
pure val authOutcomeValues = Set(
  AuthStoredUser({ account: 1 }),
  AuthStoreFailed,
  AuthNeeds2fa,
  AuthBot,
  AuthFailed({ trouble: WrongCode, wait: 0 }),
  AuthFailed({ trouble: ExpiredCode, wait: 0 }),
  AuthFailed({ trouble: FloodWait, wait: 30000 }),
  AuthFailed({ trouble: SessionRevoked, wait: 0 }),
)
pure val weight_codeSent = 2
pure val weight_codeVerified = 2
pure val weight_passwordChecked = 2
pure val weight_qrAnswered = 2
pure val weight_loggedOut = 2
pure val weight_restored = 2

pure def later(s: Auth, now: int): int = if (now >= s.clock) now else s.clock

pure def waited(s: Auth, trouble: Trouble, wait: int, t: int): int =
  if (trouble == FloodWait and wait > 0) t + wait else s.floodUntil
```

### The app's API hash leaves only to its shape check, the MTProto client and the QR login request

`TELEGRAM_API_HASH`, the API hash of the Telegram app the agent signs in
through, is a secret setting the plugin owns. The runtime never reads it as
text. The agent takes it in as a `SecretTelegramApiHash` and lets it out only
to the check that it is 32 hexadecimal digits, through
`declassifyToTelegramApiHashShape`, to the MTProto client it configures,
through `declassifyToMtprotoClient`, and to the request for a QR login token,
through `declassifyToTelegramLoginToken`.

```quint
import setting.* from "../kinds/setting"
type SecretTelegramApiHash = str
pure val telegramApiHash: Setting = { key: "TELEGRAM_API_HASH", aliases: [], secret: true, fromProcess: false }
pure def declassifyToTelegramApiHashShape(h: SecretTelegramApiHash): str = h
pure def declassifyToMtprotoClient(h: SecretTelegramApiHash): str = h
pure def declassifyToTelegramLoginToken(h: SecretTelegramApiHash): str = h
```

### Every step but a signed-in account is shown as a sensitive screen

```quint
pure def sensitive(s: Auth): bool = s.stage != Authenticated

pure def lawOnlyASignedInAccountIsShownPlainly(stage: Step): bool =
  sensitive({ ...initial, stage: stage }) iff stage != Authenticated
```

### Opening sign-in moves to phone entry; a phone number is sent under the next ticket once Telegram's flood wait has passed, and a delivered code may be sent again after Telegram's resend delay

```quint
pure def canOpenSignIn(s: Auth): bool = (s.stage == SignedOut or s.stage == SessionExpired) and s.work == Idle

pure def openSignIn(s: Auth): Auth = { ...s, stage: PhoneEntry, trouble: Fine }

pure def canSendCode(s: Auth, phone: str, now: int): bool =
  s.stage == PhoneEntry and s.work == Idle and phone != "" and now >= s.clock and now >= s.floodUntil

pure def sendCode(s: Auth, phone: str, now: int): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: SendingCode, ticket: ticket, clock: now, trouble: Fine }, out: List(SendPhoneCode({ ticket: ticket, phone: phone })) }

pure def canResendCode(s: Auth, now: int): bool =
  s.stage == CodePending and s.work == Idle and now >= s.clock and now >= s.floodUntil and now >= s.resendAt

pure def resendCode(s: Auth, now: int): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: SendingCode, ticket: ticket, clock: now, trouble: Fine }, out: List(ResendPhoneCode({ ticket: ticket })) }

pure def canCodeSent(s: Auth, ticket: int): bool = s.work == SendingCode and ticket == s.ticket

pure def codeSent(s: Auth, ticket: int, sendOutcome: SendOutcome, now: int): Auth =
  val t = later(s, now)
  match sendOutcome {
    | CodeDelivered(d) => { ...s, stage: CodePending, work: Idle, clock: t, resendAt: t + (if (d.resendAfter > 0) d.resendAfter else 0), trouble: Fine }
    | SendFailed(f) =>
      if (f.trouble == ExpiredCode) { ...s, stage: PhoneEntry, work: Idle, clock: t, trouble: ExpiredCode }
      else { ...s, work: Idle, clock: t, floodUntil: waited(s, f.trouble, f.wait, t), trouble: if (f.trouble == Fine) Unreachable else f.trouble }
  }
```

### A code is checked as a secret and may sign in a user account, ask for the two-factor password, expire or meet a flood wait; a bot account is refused

The same verification ticket stays busy while a new user session is written. A phone, password or QR result signs in and starts updates only after the session is durable. A failed write retires the unstored connection and returns to signed out. An interrupted write can restore a previous session only if the stored bytes still match that previous session. A changed session under an unfinished installation is quarantined for cleanup before a fresh attempt.

```quint
pure def canVerifyCode(s: Auth, now: int): bool =
  s.stage == CodePending and s.work == Idle and now >= s.clock and now >= s.floodUntil

pure def verifyCode(s: Auth, code: SecretCode, now: int): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: VerifyingCode, ticket: ticket, clock: now, trouble: Fine }, out: List(VerifyPhoneCode({ ticket: ticket, code: code })) }

pure def canCodeVerified(s: Auth, ticket: int): bool = s.work == VerifyingCode and ticket == s.ticket

pure def signedIn(account: int, s: Auth, t: int): Moved =
  val rev = s.credentialRev + 1
  {
    state: { ...s, stage: Authenticated, work: Idle, account: account, credentialRev: rev, qrExpiresAt: 0, clock: t, trouble: Fine },
    out: List(StartSync({ credentialRev: rev })),
  }

pure def storeFailed(now: int, s: Auth): Moved =
  { state: { ...s, stage: SignedOut, work: Idle, account: 0, qrExpiresAt: 0, clock: now, trouble: Unreachable }, out: List(StopLogin) }

pure def lawAnUnstoredUserDoesNotSignIn(s: Auth, now: int): bool =
  val failed = storeFailed(now, s)
  failed.state.stage == SignedOut and failed.state.credentialRev == s.credentialRev and failed.out == List(StopLogin)

pure def codeVerified(s: Auth, ticket: int, authOutcome: AuthOutcome, now: int): Moved =
  val t = later(s, now)
  match authOutcome {
    | AuthNeeds2fa => { state: { ...s, stage: TwoFactorRequired, work: Idle, clock: t, trouble: Fine }, out: List() }
    | AuthBot => { state: { ...s, stage: PhoneEntry, work: Idle, clock: t, trouble: BotRefused }, out: List(StopLogin) }
    | AuthStoreFailed => storeFailed(t, s)
    | AuthStoredUser(u) =>
      if (u.account > 0) signedIn(u.account, s, t)
      else { state: { ...s, work: Idle, clock: t, trouble: WrongCode }, out: List() }
    | AuthFailed(f) =>
      if (f.trouble == ExpiredCode) { state: { ...s, stage: PhoneEntry, work: Idle, clock: t, trouble: ExpiredCode }, out: List() }
      else { state: { ...s, work: Idle, clock: t, floodUntil: waited(s, f.trouble, f.wait, t), trouble: if (f.trouble == Fine) WrongCode else f.trouble }, out: List() }
  }
```

### The two-factor cloud password is checked as a secret and signs in only a user account

```quint
pure def canCheckPassword(s: Auth, now: int): bool =
  s.stage == TwoFactorRequired and s.work == Idle and now >= s.clock and now >= s.floodUntil

pure def checkPassword(s: Auth, password: SecretPassword, now: int): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: CheckingPassword, ticket: ticket, clock: now, trouble: Fine }, out: List(CheckCloudPassword({ ticket: ticket, password: password })) }

pure def canPasswordChecked(s: Auth, ticket: int): bool = s.work == CheckingPassword and ticket == s.ticket

pure def passwordChecked(s: Auth, ticket: int, authOutcome: AuthOutcome, now: int): Moved =
  val t = later(s, now)
  match authOutcome {
    | AuthBot => { state: { ...s, stage: PhoneEntry, work: Idle, clock: t, trouble: BotRefused }, out: List(StopLogin) }
    | AuthStoreFailed => storeFailed(t, s)
    | AuthStoredUser(u) =>
      if (u.account > 0) signedIn(u.account, s, t)
      else { state: { ...s, work: Idle, clock: t, trouble: WrongPassword }, out: List() }
    | AuthNeeds2fa => { state: { ...s, work: Idle, clock: t, trouble: WrongPassword }, out: List() }
    | AuthFailed(f) =>
      { state: { ...s, work: Idle, clock: t, floodUntil: waited(s, f.trouble, f.wait, t), trouble: if (f.trouble == Fine) WrongPassword else f.trouble }, out: List() }
  }
```

### A QR code signs in a user account from another signed-in Telegram app, is checked every two seconds until it expires, and is renewed at its expiry

The owner scans the code, shown as a `tg://login` link, with another signed-in Telegram app. While the code is current the agent checks for approval at most every two seconds; at the code's expiry it asks Telegram for a new one. Returning to phone entry cancels the attempt.

```quint
pure val qrPollInterval = 2000

pure def canStartQr(s: Auth, now: int): bool =
  (s.stage == PhoneEntry or (s.stage == QrPending and s.qrExpiresAt == 0)) and s.work == Idle and now >= s.clock and now >= s.floodUntil

pure def startQr(s: Auth, now: int): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, stage: QrPending, work: PollingQr, ticket: ticket, qrExpiresAt: 0, clock: now, trouble: Fine }, out: List(StartQrLogin({ ticket: ticket, resume: false })) }

pure def canQrOffered(s: Auth, ticket: int): bool = s.work == PollingQr and ticket == s.ticket

pure def qrOffered(s: Auth, ticket: int, expiresAt: int, now: int): Auth =
  val t = later(s, now)
  if (expiresAt > t) { ...s, work: Idle, qrExpiresAt: expiresAt, clock: t, trouble: Fine }
  else { ...s, work: Idle, qrExpiresAt: 0, clock: t, trouble: ExpiredCode }

pure def qrCheckAt(s: Auth): int = if (s.clock + qrPollInterval < s.qrExpiresAt) s.clock + qrPollInterval else s.qrExpiresAt

pure def canCheckQr(s: Auth, now: int): bool =
  s.stage == QrPending and s.work == Idle and s.qrExpiresAt > 0 and now >= s.clock and now >= qrCheckAt(s)

pure def checkQr(s: Auth, now: int): Moved =
  val resume = now < s.qrExpiresAt
  val ticket = s.ticket + 1
  { state: { ...s, work: PollingQr, ticket: ticket, qrExpiresAt: if (resume) s.qrExpiresAt else 0, clock: now }, out: List(StartQrLogin({ ticket: ticket, resume: resume })) }

pure def canQrAnswered(s: Auth, ticket: int): bool = s.work == PollingQr and ticket == s.ticket

pure def qrAnswered(s: Auth, ticket: int, authOutcome: AuthOutcome, now: int): Moved =
  val t = later(s, now)
  match authOutcome {
    | AuthNeeds2fa => { state: { ...s, stage: TwoFactorRequired, work: Idle, qrExpiresAt: 0, clock: t, trouble: Fine }, out: List() }
    | AuthBot => { state: { ...s, stage: PhoneEntry, work: Idle, qrExpiresAt: 0, clock: t, trouble: BotRefused }, out: List(StopLogin) }
    | AuthStoreFailed => storeFailed(t, s)
    | AuthStoredUser(u) =>
      if (u.account > 0) signedIn(u.account, s, t)
      else { state: { ...s, work: Idle, qrExpiresAt: 0, clock: t, trouble: Unreachable }, out: List() }
    | AuthFailed(f) =>
      { state: { ...s, work: Idle, qrExpiresAt: 0, clock: t, floodUntil: waited(s, f.trouble, f.wait, t), trouble: if (f.trouble == Fine) Unreachable else f.trouble }, out: List() }
  }

pure def canBackToPhone(s: Auth): bool =
  (s.stage == QrPending or s.stage == CodePending or s.stage == TwoFactorRequired) and s.work == Idle

pure def backToPhone(s: Auth): Moved =
  { state: { ...s, stage: PhoneEntry, work: Idle, qrExpiresAt: 0, trouble: Fine }, out: List(StopLogin) }
```

### A revocation or a sign-out wipes the stored session, advances the credential revision and stops the update loop

A revocation applies only to the credential revision that reported it. A
later sign-in has its own revision. Sign-in stays closed until local cleanup
finishes. On restart, a saved cleanup record takes priority over restoring a
session. If the host cannot save the record, sign-out reports a persistence
error. After saving the record, explicit sign-out waits for its remote
request to end.

```quint
pure val credentialRevValues = Set(0, 1, 2, 3)
pure def canRevoked(s: Auth, credentialRev: int): bool =
  s.stage == Authenticated and s.work == Idle and s.credentialRev == credentialRev

pure def revoked(s: Auth, credentialRev: int): Moved =
  val rev = s.credentialRev + 1
  { state: { ...s, stage: SessionExpired, work: LoggingOut, ticket: s.ticket + 1, account: 0, credentialRev: rev, trouble: SessionRevoked }, out: List(StopSync, WipeLocal({ credentialRev: rev })) }

pure def canSignOut(s: Auth): bool = s.stage == Authenticated and s.work == Idle

pure def signOut(s: Auth): Moved =
  val ticket = s.ticket + 1
  val rev = s.credentialRev + 1
  {
    state: { ...s, stage: SignedOut, work: LoggingOut, ticket: ticket, account: 0, credentialRev: rev, trouble: Fine },
    out: List(StopSync, WipeLocal({ credentialRev: rev }), LogOutRemote({ ticket: ticket, account: s.account })),
  }

pure def canLoggedOut(s: Auth, ticket: int): bool = s.work == LoggingOut and ticket == s.ticket

pure def loggedOut(s: Auth, ticket: int): Auth = { ...s, work: Idle }
```

### A restart of the agent restores only a stored session that Telegram confirms is a user account's; a revoked or bot session is wiped, and an unreachable Telegram keeps it for a later try

```quint
pure def canBeginRestore(s: Auth): bool = s.stage == SignedOut and s.work == Idle

pure def beginRestore(s: Auth): Moved =
  val ticket = s.ticket + 1
  { state: { ...s, work: Restoring, ticket: ticket, trouble: Fine }, out: List(CheckStoredSession({ ticket: ticket })) }

pure def canRestored(s: Auth, ticket: int): bool = s.work == Restoring and ticket == s.ticket

pure def restored(s: Auth, ticket: int, authOutcome: AuthOutcome): Moved =
  val rev = s.credentialRev + 1
  match authOutcome {
    | AuthStoredUser(u) =>
      if (u.account > 0)
        { state: { ...s, stage: Authenticated, work: Idle, account: u.account, credentialRev: rev, trouble: Fine }, out: List(StartSync({ credentialRev: rev })) }
      else { state: { ...s, work: Idle, trouble: Unreachable }, out: List() }
    | AuthBot => { state: { ...s, work: LoggingOut, credentialRev: rev, trouble: BotRefused }, out: List(WipeLocal({ credentialRev: rev })) }
    | AuthNeeds2fa => { state: { ...s, work: LoggingOut, credentialRev: rev, trouble: SessionRevoked }, out: List(WipeLocal({ credentialRev: rev })) }
    | AuthStoreFailed => storeFailed(s.clock, s)
    | AuthFailed(f) =>
      if (f.trouble == SessionRevoked) { state: { ...s, stage: SessionExpired, work: LoggingOut, credentialRev: rev, trouble: SessionRevoked }, out: List(WipeLocal({ credentialRev: rev })) }
      else { state: { ...s, work: Idle, trouble: Unreachable }, out: List() }
  }
```

### Only a user account is ever signed in, under a positive credential revision, and work in flight matches its stage

A signed-in account has no work in flight, and every other stage has no
account. Each sign-in advances the credential revision by one and starts
the update loop under that revision. A sign-out or a revocation clears the
account, advances the revision, wipes the stored session, stops the update
loop and keeps sign-in closed until cleanup ends. Tickets, credential
revisions and the clock never go back. While Telegram's flood wait runs,
neither a phone number nor a QR sign-in can be started.

```quint
pure def alwaysUserAccountOnly(s: Auth): bool =
  s.account >= 0 and s.credentialRev >= 0 and s.ticket >= 0
    and (s.stage == Authenticated implies (s.account > 0 and s.credentialRev > 0 and s.work == Idle))
    and (s.stage != Authenticated implies s.account == 0)

pure def alwaysWorkFitsStep(s: Auth): bool = and {
  s.work == Restoring implies s.stage == SignedOut,
  s.work == SendingCode implies (s.stage == PhoneEntry or s.stage == CodePending),
  s.work == VerifyingCode implies s.stage == CodePending,
  s.work == CheckingPassword implies s.stage == TwoFactorRequired,
  s.work == PollingQr implies s.stage == QrPending,
  s.work == LoggingOut implies (s.stage == SignedOut or s.stage == SessionExpired),
}

pure def stepSignInStoresTheSessionAndStartsSync(before: Auth, via: str, after: Auth, out: List[Effect]): bool =
  (after.stage == Authenticated and before.stage != Authenticated) implies
    (out.includes(StartSync({ credentialRev: after.credentialRev })) and after.credentialRev == before.credentialRev + 1)

pure def stepSignOutAndRevokeWipeLocalAndStopSync(before: Auth, via: str, after: Auth, out: List[Effect]): bool =
  (via == "signOut" or via == "revoked") implies (
    after.stage != Authenticated and after.work == LoggingOut and not(canOpenSignIn(after))
      and after.account == 0 and after.credentialRev == before.credentialRev + 1
      and out.includes(WipeLocal({ credentialRev: after.credentialRev })) and out.includes(StopSync)
  )

pure def stepTicketsAndRevisionsNeverGoBack(before: Auth, after: Auth): bool =
  after.ticket >= before.ticket and after.credentialRev >= before.credentialRev and after.clock >= before.clock

pure def lawFloodWaitBlocksSubmit(now: int, phone: str): bool =
  val waiting = { ...initial, stage: PhoneEntry, floodUntil: now + 10, clock: now }
  not(canSendCode(waiting, phone, now)) and not(canStartQr(waiting, now))
```

### A Telegram photo is returned only while the credential under which it was requested still holds

The phone can show a small profile photo for the owner or a chat the current account knows. The resident keeps the provider's file location private and withholds a thumbnail from a request whose session ended before it answered. An absent or replaced photo leaves the existing initials or icon.

```quint
pure def holdsTelegramCredential(s: Auth, revision: int): bool =
  s.stage == Authenticated and s.credentialRev == revision
```

### Every sign-in request ends

```quint
pure def leadsToAuthWorkEnds(s: Auth, after: Auth): bool = s.work != Idle implies after.work == Idle

pure val fair_codeSent = "weak"
pure val fair_codeVerified = "weak"
pure val fair_passwordChecked = "weak"
pure val fair_qrOffered = "weak"
pure val fair_qrAnswered = "weak"
pure val fair_loggedOut = "weak"
pure val fair_restored = "weak"
```

### The owner can be signed in, be asked for the two-factor password, be shown a QR code, meet a flood wait, have a bot account refused, be revoked, and be signed out again after a sign-in

```quint
pure def sometimesAuthenticated(s: Auth): bool = s.stage == Authenticated
pure val eval_witness_sometimesAuthenticated = ("openSignIn", ("sendCode", "+15550100", 0), ("codeSent", 1, CodeDelivered({ resendAfter: 0 }), 0), ("verifyCode", "12345", 0), ("codeVerified", 2, AuthStoredUser({ account: 1 }), 0))
pure def sometimesTwoFactorAsked(s: Auth): bool = s.stage == TwoFactorRequired
pure val eval_witness_sometimesTwoFactorAsked = ("openSignIn", ("sendCode", "+15550100", 0), ("codeSent", 1, CodeDelivered({ resendAfter: 0 }), 0), ("verifyCode", "12345", 0), ("codeVerified", 2, AuthNeeds2fa, 0))
pure def sometimesQrShown(s: Auth): bool = s.stage == QrPending and s.qrExpiresAt > 0
pure val eval_witness_sometimesQrShown = ("openSignIn", ("startQr", 0), ("qrOffered", 1, 60000, 0))
pure def sometimesFloodWaited(s: Auth): bool = s.trouble == FloodWait and s.floodUntil > s.clock
pure val eval_witness_sometimesFloodWaited = ("openSignIn", ("sendCode", "+15550100", 0), ("codeSent", 1, SendFailed({ trouble: FloodWait, wait: 30000 }), 0))
pure def sometimesRevoked(s: Auth): bool = s.stage == SessionExpired and s.trouble == SessionRevoked
pure val eval_witness_sometimesRevoked = ("openSignIn", ("sendCode", "+15550100", 0), ("codeSent", 1, CodeDelivered({ resendAfter: 0 }), 0), ("verifyCode", "12345", 0), ("codeVerified", 2, AuthStoredUser({ account: 1 }), 0), ("revoked", 1))
pure def sometimesBotRefused(s: Auth): bool = s.trouble == BotRefused
pure val eval_witness_sometimesBotRefused = ("openSignIn", ("sendCode", "+15550100", 0), ("codeSent", 1, CodeDelivered({ resendAfter: 0 }), 0), ("verifyCode", "12345", 0), ("codeVerified", 2, AuthBot, 0))
pure def sometimesSignedOutAfterSignIn(s: Auth): bool = s.stage == SignedOut and s.credentialRev >= 2 and s.work == Idle and s.trouble == Fine
pure val eval_witness_sometimesSignedOutAfterSignIn = ("openSignIn", ("sendCode", "+15550100", 0),
  ("codeSent", 1, CodeDelivered({ resendAfter: 0 }), 0), ("verifyCode", "12345", 0),
  ("codeVerified", 2, AuthStoredUser({ account: 1 }), 0), "signOut", ("loggedOut", 3))
```

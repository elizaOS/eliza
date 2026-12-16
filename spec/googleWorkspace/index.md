# Google Workspace connections

## Story: Use only the Google account and permissions I connected

> As an owner, I can choose among connected Google accounts for Gmail, Calendar, Drive, Meet and Contacts, and remove a connection without leaving old requests authorized.

### A user-account request must match the owner, the explicit account, the current credential generation and all required scopes

The shell keeps OAuth tokens and refresh state with the account credential store. It parses the callback, verifies that it corresponds to the pending account flow and records the scope actually returned by Google. Managed Gmail and Calendar products continue to use their existing account and policy owners.

```quint
type GoogleScope = GmailRead | GmailSend | GmailWrite | CalendarRead | CalendarWrite | DriveRead | DriveWrite | MeetRead | ContactsRead
type WorkspaceAccount = { accountOwner: str, accountId: str, credentialEpoch: int, scopes: Set[GoogleScope], connected: bool }
type WorkspaceRequest = { callerId: str, requestedAccount: str, seenEpoch: int, permissions: Set[GoogleScope] }
pure def workspaceAllowed(account: WorkspaceAccount, request: WorkspaceRequest): bool =
  account.connected and request.callerId != "" and request.requestedAccount != "" and account.accountOwner == request.callerId and
  account.accountId == request.requestedAccount and account.credentialEpoch == request.seenEpoch and
  request.permissions.size() > 0 and request.permissions.subseteq(account.scopes)
pure def lawWorkspaceNeverUsesAnotherAccount(account: WorkspaceAccount, request: WorkspaceRequest): bool =
  workspaceAllowed(account, request) implies (account.accountOwner == request.callerId and account.accountId == request.requestedAccount)
pure def lawDisconnectedGoogleAccountCannotBeUsed(account: WorkspaceAccount, request: WorkspaceRequest): bool =
  not(account.connected) implies not(workspaceAllowed(account, request))
```

### Google Chat service-account messages use their configured installation and space

The connector accepts only a verified Google Chat delivery from a bound app installation and enabled space. OAuth workspace credentials are never passed to this transport.

```quint
type ChatBinding = { installation: str, allowedSpaces: Set[str] }
type ChatDelivery = { appId: str, spaceId: str, eventId: str }
pure def chatDeliveryAllowed(binding: ChatBinding, delivery: ChatDelivery, verified: bool): bool =
  verified and binding.installation == delivery.appId and binding.installation != "" and
  delivery.eventId != "" and binding.allowedSpaces.contains(delivery.spaceId)
pure def lawUnverifiedChatDeliveryIsRefused(binding: ChatBinding, delivery: ChatDelivery): bool =
  not(chatDeliveryAllowed(binding, delivery, false))
```

## Story: Send Gmail to the confirmed recipient

> As an owner, I can address an email by an exact address or by a contact with a confirmed address. Conflicting evidence is refused.

### A contact match supplies only its stored confirmed address

When direct address tokens occur in a contact-mode request, each must agree with the contact's stored address. The model never treats a model-shaped address as evidence of the owner's intent.

```quint
type MailboxClaim = DirectAddress | ConfirmedContact
type AddressDecision = ChosenAddress({ email: str }) | NoAddress | AddressConflict
pure def selectRecipient(claim: MailboxClaim, storedEmail: str, exactEmails: List[str]): AddressDecision =
  if (claim == ConfirmedContact)
    (if (storedEmail == "") NoAddress
     else if (exactEmails.every(address => address == storedEmail)) ChosenAddress({ email: storedEmail })
     else AddressConflict)
  else if (exactEmails.length() == 1 and exactEmails[0] != "") ChosenAddress({ email: exactEmails[0] })
  else if (exactEmails.length() > 1) AddressConflict else NoAddress
pure def lawMissingContactEmailCannotSend(exactEmails: List[str]): bool =
  selectRecipient(ConfirmedContact, "", exactEmails) == NoAddress
pure def lawContactCannotSendToConflictingAddress(storedEmail: str, exactEmails: List[str]): bool =
  (storedEmail != "" and exactEmails.some(address => address != storedEmail)) implies
  selectRecipient(ConfirmedContact, storedEmail, exactEmails) == AddressConflict
pure val accountValues = Set({ accountOwner: "owner", accountId: "work", credentialEpoch: 2, scopes: Set(GmailRead, CalendarRead), connected: true }, { accountOwner: "owner", accountId: "work", credentialEpoch: 3, scopes: Set(), connected: false })
pure val requestValues = Set({ callerId: "owner", requestedAccount: "work", seenEpoch: 2, permissions: Set(GmailRead) }, { callerId: "other", requestedAccount: "work", seenEpoch: 1, permissions: Set(DriveRead) })
pure val bindingValues = Set({ installation: "chat-app", allowedSpaces: Set("team") })
pure val deliveryValues = Set({ appId: "chat-app", spaceId: "team", eventId: "event-1" }, { appId: "other", spaceId: "team", eventId: "" })
```

### An OAuth connection advances monotonically through connect, callback, refresh and revocation

Each Google Workspace account starts disconnected at epoch 0. Starting an
OAuth2 flow records the owner, explicit account identifier and pending state
token without granting scopes. Completing the callback requires the exact
owner, account and state token, a non-empty granted scope set and a positive
token expiry, and advances the credential epoch. Refreshing an active token
advances the epoch and extends the expiry. Revoking a pending or connected
account advances the epoch and clears all granted scopes so old requests can
never be authorized again.

```quint
type OAuthPhase = Disconnected | PendingOAuth | Connected | Revoked
type WorkspaceConnection = { phase: OAuthPhase, accountOwner: str, accountId: str, pendingState: str, credentialEpoch: int, scopes: Set[GoogleScope], expiresAt: int }
pure val initial: WorkspaceConnection = { phase: Disconnected, accountOwner: "", accountId: "", pendingState: "", credentialEpoch: 0, scopes: Set(), expiresAt: 0 }
pure def connectionAccount(s: WorkspaceConnection): WorkspaceAccount =
  { accountOwner: s.accountOwner, accountId: s.accountId, credentialEpoch: s.credentialEpoch, scopes: s.scopes, connected: s.phase == Connected }
pure def canBeginConnect(s: WorkspaceConnection, ownerId: str, accountId: str, stateToken: str): bool =
  s.phase != PendingOAuth and ownerId != "" and accountId != "" and stateToken != ""
pure def beginConnect(s: WorkspaceConnection, ownerId: str, accountId: str, stateToken: str): WorkspaceConnection =
  { phase: PendingOAuth, accountOwner: ownerId, accountId: accountId, pendingState: stateToken, credentialEpoch: s.credentialEpoch + 1, scopes: Set(), expiresAt: 0 }
pure def canCompleteConnect(s: WorkspaceConnection, ownerId: str, accountId: str, stateToken: str, grantedScopes: Set[GoogleScope], expiresAt: int): bool =
  s.phase == PendingOAuth and s.accountOwner == ownerId and s.accountId == accountId and s.pendingState == stateToken and grantedScopes.size() > 0 and expiresAt > 0
pure def completeConnect(s: WorkspaceConnection, ownerId: str, accountId: str, stateToken: str, grantedScopes: Set[GoogleScope], expiresAt: int): WorkspaceConnection =
  { phase: Connected, accountOwner: s.accountOwner, accountId: s.accountId, pendingState: "", credentialEpoch: s.credentialEpoch + 1, scopes: grantedScopes, expiresAt: expiresAt }
pure def canRefreshToken(s: WorkspaceConnection, ownerId: str, accountId: str, nextExpiresAt: int): bool =
  s.phase == Connected and s.accountOwner == ownerId and s.accountId == accountId and nextExpiresAt > s.expiresAt
pure def refreshToken(s: WorkspaceConnection, ownerId: str, accountId: str, nextExpiresAt: int): WorkspaceConnection =
  { ...s, credentialEpoch: s.credentialEpoch + 1, expiresAt: nextExpiresAt }
pure def canRevokeConnection(s: WorkspaceConnection, ownerId: str, accountId: str): bool =
  (s.phase == Connected or s.phase == PendingOAuth) and s.accountOwner == ownerId and s.accountId == accountId
pure def revokeConnection(s: WorkspaceConnection, ownerId: str, accountId: str): WorkspaceConnection =
  { phase: Revoked, accountOwner: s.accountOwner, accountId: s.accountId, pendingState: "", credentialEpoch: s.credentialEpoch + 1, scopes: Set(), expiresAt: 0 }
pure def alwaysConnectedHasOwnerAndScopes(s: WorkspaceConnection): bool =
  s.phase == Connected implies (s.accountOwner != "" and s.accountId != "" and s.credentialEpoch > 0 and s.scopes.size() > 0 and s.expiresAt > 0 and s.pendingState == "")
pure def alwaysRevokedHasNoScopes(s: WorkspaceConnection): bool =
  s.phase == Revoked implies (s.scopes.size() == 0 and s.pendingState == "" and not(connectionAccount(s).connected))
pure def stepCredentialEpochNeverRewinds(before: WorkspaceConnection, after: WorkspaceConnection): bool =
  before.credentialEpoch <= after.credentialEpoch
```

### Credential epoch is non-negative and pending OAuth flows carry owner, account and state

Discovered by the proof: without stating that `credentialEpoch >= 0` and that a
pending OAuth connection keeps a non-empty owner, account identifier and state
token, induction over `completeConnect` could start from an unreachable
`PendingOAuth` state with a negative epoch or blank identity.

```quint
pure def alwaysEpochNonNegativeAndPendingIdentified(s: WorkspaceConnection): bool =
  s.credentialEpoch >= 0 and (s.phase == PendingOAuth implies (s.accountOwner != "" and s.accountId != "" and s.pendingState != ""))
pure def sometimesWorkspaceConnected(s: WorkspaceConnection): bool =
  s.phase == Connected and s.credentialEpoch >= 3
pure val eval_witness_sometimesWorkspaceConnected = (
  ("beginConnect", "owner", "work", "state-1"),
  ("completeConnect", "owner", "work", "state-1", Set(GmailRead, CalendarRead), 100),
  ("refreshToken", "owner", "work", 200)
)
pure def sometimesWorkspaceRevoked(s: WorkspaceConnection): bool =
  s.phase == Revoked and s.credentialEpoch >= 3
pure val eval_witness_sometimesWorkspaceRevoked = (
  ("beginConnect", "owner", "work", "state-1"),
  ("completeConnect", "owner", "work", "state-1", Set(GmailRead), 100),
  ("revokeConnection", "owner", "work")
)
pure val ownerIdValues = Set("", "owner", "other")
pure val accountIdValues = Set("", "work", "personal")
pure val stateTokenValues = Set("", "state-1", "state-2")
pure val grantedScopesValues = Set(Set(), Set(GmailRead), Set(GmailRead, GmailSend, GmailWrite, CalendarRead, CalendarWrite, DriveRead, DriveWrite, MeetRead, ContactsRead))
pure val expiresAtValues = Set(0, 100, 200)
pure val nextExpiresAtValues = Set(50, 100, 200, 300)
```

### Google Workspace secrets leave only through authorized OAuth, API, sealing and webhook verification sinks

`GOOGLE_CLIENT_SECRET`, `GOOGLE_CHAT_SERVICE_ACCOUNT_KEY` and
`GOOGLE_WORKSPACE_SEAL_KEY` are secret settings owned by the plugin. OAuth
access and refresh tokens are sealed in the local credential store and leave
only through `declassifyToGoogleOAuthExchange`, `declassifyToGoogleBearer`,
`declassifyToGoogleTokenSeal` and `declassifyToGoogleChatVerify`.

```quint
import setting.* from "../kinds/setting"
type SecretGoogleClientSecret = str
type SecretGoogleToken = str
type SecretGoogleChatKey = str
pure val googleClientSecret: Setting = { key: "GOOGLE_CLIENT_SECRET", aliases: [], secret: true, fromProcess: true }
pure val googleChatServiceAccountKey: Setting = { key: "GOOGLE_CHAT_SERVICE_ACCOUNT_KEY", aliases: [], secret: true, fromProcess: true }
pure val googleWorkspaceSealKey: Setting = { key: "GOOGLE_WORKSPACE_SEAL_KEY", aliases: [], secret: true, fromProcess: true }
pure def declassifyToGoogleOAuthExchange(s: SecretGoogleClientSecret): str = s
pure def declassifyToGoogleBearer(t: SecretGoogleToken): str = t
pure def declassifyToGoogleTokenSeal(k: SecretGoogleToken): str = k
pure def declassifyToGoogleChatVerify(k: SecretGoogleChatKey): str = k
```

### The Google Workspace service, action and provider serve only the authenticated owner's connected accounts

The `google_workspace` service owns OAuth2 connection lifecycles and sealed
credentials. `GOOGLE_WORKSPACE` is offered to the owner in general and
`google-workspace` contexts for Gmail, Calendar, Drive, Meet and Contacts.
The `google-workspace-status` provider reports connected account summaries to
the owner alone.

```quint
import service.* from "../kinds/service"
import agent.* from "../kinds/agent"
pure val googleWorkspaceService: Service = { key: "google_workspace", allowsMultiple: false, drives: Map("beginConnect" -> "beginConnect", "completeConnect" -> "completeConnect", "refreshToken" -> "refreshToken", "revokeConnection" -> "revokeConnection"), reads: Set("currentAccount", "listConnectedAccounts"), machine: reflected }
type GoogleWorkspaceActionInput =
  | GmailSearch({ accountId: str, query: str })
  | GmailSend({ accountId: str, to: str, subject: str, body: str, fromContact: bool })
  | GmailDraft({ accountId: str, to: str, subject: str, body: str })
  | CalendarList({ accountId: str, calendarId: str })
  | CalendarCreate({ accountId: str, calendarId: str, summary: str, startIso: str, endIso: str })
  | CalendarUpdate({ accountId: str, calendarId: str, eventId: str, summary: str })
  | CalendarDelete({ accountId: str, calendarId: str, eventId: str })
  | DriveList({ accountId: str, query: str })
  | DriveFetch({ accountId: str, fileId: str })
  | DriveUpload({ accountId: str, name: str, mimeType: str, content: str })
  | MeetGet({ accountId: str, meetingCode: str })
  | ContactsSearch({ accountId: str, query: str })
pure val googleWorkspaceAction: Action = { name: "GOOGLE_WORKSPACE", contexts: Set(C::General), ownContexts: Set("google-workspace"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val googleWorkspaceProvider: Provider = { name: "google-workspace-status", contexts: Set(C::General), ownContexts: Set("google-workspace"), role: Z::Owner, ownerOnly: true }
```

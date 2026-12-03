# Local access

Who may call the agent's local API. The only device client is the
supervising host: the os bridge, which holds the per-launch token of the
[launch frame](../host/launch.md) and attaches it to every request as
`Authorization: Bearer`. Every other caller is anonymous and reaches only
the two public reads. There are no owner sessions, pairing codes or logout,
and no address, interface or header other than the token grants anything.
Which routes a product lists is the route gate, `access/routes.md`; roles
are core's [authorization](../../core/authorization.md).

## Story: Admit only the supervising host

> As the owner, I want only the host that launched my agent to use its
> local API, so that no other app on my device can read my conversations
> or act as me.

### Only the token of this launch makes a caller Root

The shell compares the presented token with the launch token in constant
time, and only the result of that comparison leaves the secret. A request
with no token, a wrong token or the token of an earlier launch is
`Anonymous`. The peer address is never an input: a loopback or socket peer
without the token is anonymous like any other.

```quint
import authorization as Z from "../../core/authorization"
import launch as L from "../host/launch"
import routes as R from "./routes"
type Caller = Root | Anonymous
pure def declassifyTokenMatches(launchToken: L::SecretLaunchToken, presented: L::SecretLaunchToken): bool =
  launchToken != "" and presented == launchToken
pure def callerOf(launchToken: L::SecretLaunchToken, presented: L::SecretLaunchToken): Caller =
  if (declassifyTokenMatches(launchToken, presented)) Root else Anonymous
pure val launchTokenValues = Set("", "k1")
pure val presentedValues = Set("", "k1", "k2")
pure def lawNoTokenIsNeverRoot(launchToken: L::SecretLaunchToken): bool = callerOf(launchToken, "") == Anonymous
```

### Only the agent's own health and auth status reads are public

`GET /api/health` and `GET /api/auth/status`, as the agent itself
registers them, are `Public`. Every other route is `RootOnly`, and a route
a plugin registers is `RootOnly` whatever class it declares: no plugin can
lower a route below Root. Methods are the route gate's.

```quint
type AccessClass = Public | RootOnly
type RouteOrigin = Builtin | FromPlugin({ declared: AccessClass })
type RouteKey = { verb: R::Method, path: str, origin: RouteOrigin }
pure def publicPath(path: str): bool = path == "/api/health" or path == "/api/auth/status"
pure def accessClass(r: RouteKey): AccessClass =
  if (r.origin == Builtin and r.verb == R::Get and publicPath(r.path)) Public else RootOnly
pure val rValues = Set(
  { verb: R::Get, path: "/api/health", origin: Builtin },
  { verb: R::Get, path: "/api/auth/status", origin: FromPlugin({ declared: Public }) },
  { verb: R::Post, path: "/api/auth/status", origin: Builtin },
  { verb: R::Get, path: "/api/auth/me", origin: Builtin },
  { verb: R::Get, path: "/api/plugin/x", origin: FromPlugin({ declared: Public }) },
  { verb: R::Post, path: "/api/conversations", origin: FromPlugin({ declared: RootOnly }) })
pure def lawPluginRouteIsRootOnlyWhateverItDeclares(r: RouteKey): bool = r.origin != Builtin implies accessClass(r) == RootOnly
```

### A Root-only route admits only a caller holding the launch token

An anonymous caller of a Root-only route is answered 401 before dispatch,
with no body beyond the error code. A refusal never grants access, and the
supervising host reaches every route.

```quint
type Entry = Allowed | Unauthorized
pure def entry(r: RouteKey, caller: Caller): Entry = if (accessClass(r) == Public or caller == Root) Allowed else Unauthorized
pure def lawAnonymousReachesOnlyTheTwoPublicReads(r: RouteKey, launchToken: L::SecretLaunchToken, presented: L::SecretLaunchToken): bool =
  entry(r, callerOf(launchToken, presented)) == Allowed implies
    ((r.origin == Builtin and r.verb == R::Get and publicPath(r.path)) or (launchToken != "" and presented == launchToken))
pure def lawSupervisingHostReachesEveryRoute(r: RouteKey, launchToken: L::SecretLaunchToken): bool =
  launchToken != "" implies entry(r, callerOf(launchToken, launchToken)) == Allowed
```

### Auth status tells any caller only whether it holds the token and which start it reached

`GET /api/auth/status` answers `{authenticated, serverInstanceId}`.
`serverInstanceId` is the per-start id `/api/status` also reports, so a
client can tell a restarted agent from the one it checked. Nothing else is
disclosed to an anonymous caller.

```quint
type AuthStatus = { authenticated: bool, serverInstanceId: str }
pure def authStatus(caller: Caller, serverInstanceId: str): AuthStatus = { authenticated: caller == Root, serverInstanceId: serverInstanceId }
```

### A wallet key export carries one fresh native approval for this launch and address

Only an owner launch with a storage key and a local socket can authorize a
wallet key export. The verifier also needs the signed-in account and a
separate native approval key from that launch. Native owner authentication
precedes a proof bound to that key, the epoch, owner account, chain family,
address, request ID and expiry. The agent consumes a valid approval once and
refuses one that expires or is more than 30 seconds ahead of its last observed
time. Moving the clock back does not extend approval.

```quint
type NativeWalletHost = { localSocket: bool, role: L::CallerRole, hasStorageKey: bool, account: L::OwnerAccount }
pure def nativeWalletOwner(host: NativeWalletHost): L::OwnerAccount =
  if (host.localSocket and L::chatRole(host.role) == Z::Owner and host.hasStorageKey) host.account else L::NoAccount
pure val signedWalletHost: NativeWalletHost = { localSocket: true, role: L::ChatAsOwner, hasStorageKey: true,
  account: L::SignedIn({ userId: "owner", organizationId: "org" }) }
pure val hostValues = Set(signedWalletHost, { ...signedWalletHost, localSocket: false },
  { ...signedWalletHost, role: L::ChatAsUser }, { ...signedWalletHost, hasStorageKey: false }, { ...signedWalletHost, account: L::NoAccount })
pure def lawNativeWalletRequiresTheOwnerSocket(host: NativeWalletHost): bool =
  nativeWalletOwner(host) != L::NoAccount implies
    host.localSocket and host.role == L::ChatAsOwner and host.hasStorageKey and nativeWalletOwner(host) == host.account
```

### Each stage of a wallet key import carries its own native approval

The native wallet authority binds a preview to its exact input digest and
binds a finish to that digest, the preview identifier, the confirmed public
address and the choice to commit, cancel or recover the durable result. Each
proof is for one launch, owner, chain family and operation. The verifier
supplies the exact scope authenticated by the native signature. A missing or
different scope refuses approval. Each proof is fresh for at most 30 seconds
and consumed once across all operations of the launch. The verifier retains
at most 32 live consumed request IDs, and refuses another approval while 32
are live. A refused proof cannot fill that set.

```quint
type NativeWalletOperation = NativeExport | NativeImportPreview | NativeImportCommit | NativeImportCancel | NativeImportRecover
type NativeWalletFinish = CommitNativeWalletImport | CancelNativeWalletImport | RecoverNativeWalletImport
type NativeWalletTarget =
  | ExportWalletAddress({ family: str, address: str })
  | PreviewWalletDigest({ family: str, keyDigest: str })
  | FinishWalletPreview({ family: str, address: str, keyDigest: str, previewId: str, decision: NativeWalletFinish })
type NativeWalletScope = { epoch: int, userId: str, organizationId: str, target: NativeWalletTarget, requestId: str, expiresAt: int }
type NativeWalletProof = NoVerifiedWalletScope | VerifiedWalletScope({ scope: NativeWalletScope })
type UsedWalletApproval = { requestId: str, expiresAt: int }
type NativeWalletReplay = { observedAt: int, used: List[UsedWalletApproval] }
type NativeWalletApproval = { accepted: bool, replay: NativeWalletReplay }
pure val initialNativeWalletReplay: NativeWalletReplay = { observedAt: 0, used: List() }
pure def observeNativeWalletTime(s: NativeWalletReplay, now: int): NativeWalletReplay =
  { ...s, observedAt: if (now > s.observedAt) now else s.observedAt }
pure def nativeWalletFinishOperation(decision: NativeWalletFinish): NativeWalletOperation = match decision {
  | CommitNativeWalletImport => NativeImportCommit
  | CancelNativeWalletImport => NativeImportCancel
  | RecoverNativeWalletImport => NativeImportRecover
}
pure def nativeWalletOperationOf(target: NativeWalletTarget): NativeWalletOperation = match target {
  | ExportWalletAddress(_) => NativeExport
  | PreviewWalletDigest(_) => NativeImportPreview
  | FinishWalletPreview(finish) => nativeWalletFinishOperation(finish.decision)
}
pure def nativeWalletPurpose(operation: NativeWalletOperation): str = match operation {
  | NativeExport => "eliza.native.wallet-export.v1"
  | NativeImportPreview => "eliza.native.wallet-import-preview.v1"
  | NativeImportCommit => "eliza.native.wallet-import-commit.v1"
  | NativeImportCancel => "eliza.native.wallet-import-cancel.v1"
  | NativeImportRecover => "eliza.native.wallet-import-recover.v1"
}
pure def lawNativeWalletApprovalIsPurposeBound(requested: NativeWalletOperation, approved: NativeWalletOperation): bool =
  nativeWalletPurpose(requested) == nativeWalletPurpose(approved) implies requested == approved
pure def nativeWalletApprovalCurrent(s: NativeWalletReplay, scope: NativeWalletScope): bool =
  s.observedAt < scope.expiresAt and scope.expiresAt - s.observedAt <= 30000
    and not(s.used.some(entry => entry.requestId == scope.requestId))
pure def nativeWalletProofMatches(requested: NativeWalletScope, proof: NativeWalletProof): bool = match proof {
  | NoVerifiedWalletScope => false
  | VerifiedWalletScope(verified) => verified.scope == requested
}
pure def consumeNativeWalletApproval(s: NativeWalletReplay, requested: NativeWalletScope, proof: NativeWalletProof): NativeWalletApproval = {
  val live = s.used.select(entry => entry.expiresAt > s.observedAt)
  if (not(nativeWalletApprovalCurrent(s, requested)) or not(nativeWalletProofMatches(requested, proof))) { accepted: false, replay: s }
  else if (live.length() >= 32) { accepted: false, replay: { ...s, used: live } }
  else { accepted: true, replay: { ...s, used: live.append({ requestId: requested.requestId, expiresAt: requested.expiresAt }) } }
}
pure val exportScope: NativeWalletScope = { epoch: 1, userId: "owner", organizationId: "org", requestId: "request", expiresAt: 20000,
  target: ExportWalletAddress({ family: "evm", address: "address" }) }
pure val previewScope: NativeWalletScope = { ...exportScope, target: PreviewWalletDigest({ family: "evm", keyDigest: "digest" }) }
pure val requestedScopeValues = Set(exportScope, previewScope, { ...exportScope, epoch: 2 }, { ...exportScope, userId: "another" })
pure val anotherScopeValues = requestedScopeValues
pure val proofValues = Set(NoVerifiedWalletScope, VerifiedWalletScope({ scope: exportScope }), VerifiedWalletScope({ scope: previewScope }))
pure val sValues = Set(initialNativeWalletReplay, { ...initialNativeWalletReplay, observedAt: 20000 },
  { ...initialNativeWalletReplay, used: List({ requestId: "request", expiresAt: 20000 }) })
pure def lawWalletApprovalMatchesItsCompleteScope(s: NativeWalletReplay, requestedScope: NativeWalletScope, proof: NativeWalletProof): bool =
  consumeNativeWalletApproval(s, requestedScope, proof).accepted implies proof == VerifiedWalletScope({ scope: requestedScope })
pure def lawWalletApprovalConsumesTheRequestId(s: NativeWalletReplay, requestedScope: NativeWalletScope, anotherScope: NativeWalletScope): bool = {
  val proof = VerifiedWalletScope({ scope: requestedScope })
  val consumed = consumeNativeWalletApproval(s, requestedScope, proof)
  (consumed.accepted and requestedScope.requestId == anotherScope.requestId) implies not(nativeWalletApprovalCurrent(consumed.replay, anotherScope))
}
pure def lawWalletApprovalClockNeverGoesBack(s: NativeWalletReplay, now: int): bool =
  observeNativeWalletTime(s, now).observedAt >= s.observedAt
```

### An approval of scheduled Messages names the launch, owner, device, and exact review

A fresh native proof confirms the exact source review and the decision the
owner saw. It uses the launch's Messages review key and the signed purpose
`eliza.native.scheduled-messages-review.v1`, separate from the wallet.
The proof names the launch epoch, account, device enrollment and owner
generation, exact trigger, revision and delivery conversation, the digest
of the displayed review, the decision, the grant's expiry, and the review
ID and proof expiry. The proof is current for up to 30 seconds by the last observed time of that
launch. A valid signature verifies those fields for the grant store, which
alone consumes the review ID and changes the approved grant.
The private decision route exists only on the sealed local socket of a
signed-in owner launch. It checks the current installed device and locks
its enrollment incarnation with the saved communications recap before
changing the grant. A launch token alone carries no native approval.
The verifier compares the owner generation to the one in the private
launch frame, even if an older generation carries a correct signature.
To prepare what the owner will see, a different native signature names the
same launch, device, trigger, revision, original conversation and
decision, together with the review ID and proof expiry. The proposed grant
expiry is included on authorize. On preparation the host reads the
enrollment under the saved trigger's lock and adds its current private
incarnation to the terms to display and sign. It uses the saved expiry
on revoke. A preparation proof cannot approve or revoke a grant.

```quint
pure val nativeMessagesReviewPurpose = "eliza.native.scheduled-messages-review.v1"
pure val nativeMessagesReviewPreparePurpose = "eliza.native.scheduled-messages-review-prepare.v2"
pure def observeNativeMessagesReviewTime(observedAt: int, now: int): int =
  if (now > observedAt) now else observedAt
pure def nativeMessagesReviewFresh(observedAt: int, expiresAt: int): bool =
  observedAt < expiresAt and expiresAt - observedAt <= 30000
pure def lawNativeMessagesReviewDoesNotUseAnExpiredProof(observedAt: int, expiresAt: int): bool =
  nativeMessagesReviewFresh(observedAt, expiresAt) implies expiresAt > observedAt
pure def lawNativeMessagesReviewClockNeverGoesBack(observedAt: int, now: int): bool =
  observeNativeMessagesReviewTime(observedAt, now) >= observedAt
pure def lawNativeMessagesPreparationHasItsOwnPurpose(reviewPurpose: str): bool =
  reviewPurpose == nativeMessagesReviewPreparePurpose implies reviewPurpose != nativeMessagesReviewPurpose
pure val reviewPurposeValues = Set(nativeMessagesReviewPreparePurpose, nativeMessagesReviewPurpose)
```

### The Root caller is the local owner of this agent

`GET /api/auth/me` is Root-only and answers
`{identity: {kind: "owner", id: agentId}, access: {role: "OWNER", mode: "local"}}`,
where `agentId` is the identity the store keeps. The owner entity of the
agent holds core `Owner`. The token proves the host, not the speaker: the
principal of a chat turn holds the launch's `chatRole`, so a `ChatAsUser`
launch never speaks as the owner although its requests arrive as Root.

```quint
type OwnerIdentity = { kind: str, id: str }
type OwnerAccess = { role: Z::Role, mode: str }
type AuthMe = { identity: OwnerIdentity, access: OwnerAccess }
pure def authMe(agentId: str): AuthMe = { identity: { kind: "owner", id: agentId }, access: { role: Z::Owner, mode: "local" } }
pure def lawUserLaunchNeverSpeaksAsTheOwner(agentId: str): bool =
  Z::rank(L::chatRole(L::ChatAsUser)) < Z::rank(authMe(agentId).access.role)
```

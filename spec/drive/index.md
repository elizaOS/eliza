# Drive

The drive package (`@elizaos/plugin-drive` and its browser-safe companion
`@elizaos/plugin-drive-client`) browses, reads, creates, edits, organizes and
shares the owner's Google Drive, Docs, Sheets and Slides through the Cloud's
[managed Google Drive](../cloud/services/google/drive.md) routes and the
agent's [cloud link](../agent/models/binding.md). Neither package ever holds
raw Google OAuth tokens. Cached file lists and metadata belong strictly to the
active Cloud session and Google connection; every agent mutation requires
owner disclosure, `launch.google.driveChanges` consent and explicit owner
approval, and high-risk sharing or permanent-wipe actions never auto-run.

## Story: Connect and read Google Drive incrementally without leaking across accounts

> As an owner, I want Drive to ask for read access first, upgrade to write
> access only when I start a change, keep my existing Google grants intact,
> and drop cached Drive data whenever my session or selected account changes.

### Drive requests read first, upgrades to write without losing held capabilities, and scopes caches to one session and connection

Every Drive consent asks for `google.drive.read` and preserves every Google
capability the selected connection already holds (including Gmail and Calendar
via `include_granted_scopes=true`). An account is readable when connected with
a connection id and `google.drive.read`; it is writable only when it also holds
`google.drive.write`. Cached Drive metadata, thumbnails and unsent edit
proposals belong to one session and one verified Google link. The link
identifies the Cloud connection, Google subject and time of linking. Drop
the cache when any of these changes, when the link cannot be established
or when read access ends. Reconnecting the same address starts a new link.

```quint
import drive as D from "../cloud/services/google/drive"
type DriveGrantAsk = AskDriveRead | AskDriveWrite
type DriveGrantTier = DriveNoTier | DriveReadOnlyTier | DriveWriteTier
type DriveGrant = { connected: bool, hasConnection: bool, held: Set[D::DriveCapability] }
type DriveCacheIdentity = { session: str, link: D::DriveLink, readable: bool }
pure def driveAskedCapabilities(ask: DriveGrantAsk): Set[D::DriveCapability] =
  if (ask == AskDriveRead) Set(D::CapDriveRead) else Set(D::CapDriveRead, D::CapDriveWrite)
pure def driveConsentCapabilities(ask: DriveGrantAsk, held: Set[D::DriveCapability]): Set[D::DriveCapability] =
  driveAskedCapabilities(ask).union(held)
pure def driveAccountReadable(grant: DriveGrant): bool =
  grant.connected and grant.hasConnection and grant.held.contains(D::CapDriveRead)
pure def driveGrantTier(grant: DriveGrant): DriveGrantTier =
  if (not(driveAccountReadable(grant))) DriveNoTier
  else if (grant.held.contains(D::CapDriveWrite)) DriveWriteTier
  else DriveReadOnlyTier
pure def driveCacheKeyed(identity: DriveCacheIdentity): bool =
  identity.session != "" and D::knownDriveLink(identity.link) and identity.readable
pure def driveCacheDropped(before: DriveCacheIdentity, after: DriveCacheIdentity): bool =
  not(driveCacheKeyed(before)) or not(driveCacheKeyed(after)) or before.session != after.session or not(D::matchesDriveLink(before.link, after.link))
pure val heldValues = Set(Set(), Set(D::CapDriveRead), Set(D::CapDriveRead, D::CapDriveWrite))
pure val grantValues = Set(
  { connected: true, hasConnection: true, held: Set(D::CapDriveRead) },
  { connected: true, hasConnection: true, held: Set(D::CapDriveRead, D::CapDriveWrite) },
  { connected: true, hasConnection: false, held: Set(D::CapDriveRead) },
  { connected: false, hasConnection: true, held: Set(D::CapDriveRead, D::CapDriveWrite) })
pure val beforeValues = Set(
  { session: "s1", link: D::firstDriveLink, readable: true },
  { session: "s1", link: { ...D::firstDriveLink, linkedAt: "2026-01-01T00:00:00.001Z" }, readable: true },
  { session: "s1", link: { ...D::firstDriveLink, subject: "other" }, readable: true },
  { session: "s1", link: { ...D::firstDriveLink, grantId: "g2" }, readable: true },
  { session: "s1", link: D::noDriveLink, readable: true },
  { session: "s2", link: D::firstDriveLink, readable: true },
  { session: "s1", link: D::firstDriveLink, readable: false },
  { session: "", link: D::firstDriveLink, readable: true })
pure val afterValues = beforeValues
pure def lawEveryDriveConsentIncludesReadAndKeepsHeld(ask: DriveGrantAsk, held: Set[D::DriveCapability]): bool =
  driveConsentCapabilities(ask, held).contains(D::CapDriveRead) and held.subseteq(driveConsentCapabilities(ask, held))
pure def lawUnreadableDriveAccountHasNoTier(grant: DriveGrant): bool =
  not(driveAccountReadable(grant)) implies driveGrantTier(grant) == DriveNoTier
pure def lawAccountOrSessionChangeDropsDriveCache(before: DriveCacheIdentity, after: DriveCacheIdentity): bool =
  (before.session != after.session or before.link != after.link or not(after.readable)) implies driveCacheDropped(before, after)
```

### Every managed Drive transport failure classifies into one actionable client failure kind

`@elizaos/plugin-drive-client` maps every CloudLink or Cloud HTTP refusal into
one typed `DriveFailureKind` so screens and agent actions tell the owner
exactly what happened without guessing: network loss (`DriveOffline`),
revoked/expired Google grant (`DriveReauthRequired`), mismatched Google account
(`DriveAccountChanged`), missing Drive read/write scope
(`DriveCapabilityMissing`), Docs/Slides/Drive revision mismatch
(`DriveRevisionConflict`), 10 MiB Workspace export cap (`DriveExportTooLarge`),
another oversized request or response (`DriveContentTooLarge`), Cloud or
provider failure (`DriveServiceUnavailable`), Google
malware flag (`DriveAbuseWarning`), rate limit (`DriveRateLimited`), disabled
`google.driveChanges` switch (`DriveChangesOff`), or another non-retryable
refusal (`DriveRejected`).

```quint
type DriveFailureSource =
  | SrcConnectionLost
  | SrcChangesOff
  | SrcCloudStatus({ httpStatus: int, codeName: str, reasonName: str })
type DriveFailureKind =
  | DriveOffline | DriveReauthRequired | DriveAccountChanged | DriveCapabilityMissing | DriveRevisionConflict
  | DriveExportTooLarge | DriveContentTooLarge | DriveServiceUnavailable | DriveAbuseWarning | DriveRateLimited | DriveChangesOff | DriveRejected
pure def classifyDriveFailure(src: DriveFailureSource): DriveFailureKind = match src {
  | SrcConnectionLost => DriveOffline
  | SrcChangesOff => DriveChangesOff
  | SrcCloudStatus(s) =>
      if (s.httpStatus == 409 and s.codeName == "google_reauth_required") DriveReauthRequired
      else if (s.httpStatus == 403 and s.reasonName == "google_account_changed") DriveAccountChanged
      else if (s.httpStatus == 403 and s.reasonName == "capability_missing") DriveCapabilityMissing
      else if (s.httpStatus == 412 or (s.httpStatus == 409 and s.codeName == "stale_revision")) DriveRevisionConflict
      else if (s.httpStatus == 413 and s.reasonName == "export_size_limit_exceeded") DriveExportTooLarge
      else if (s.httpStatus == 413) DriveContentTooLarge
      else if (s.httpStatus == 403 and s.reasonName == "abuse_confirmation_required") DriveAbuseWarning
      else if (s.httpStatus == 429) DriveRateLimited
      else if (s.httpStatus >= 500) DriveServiceUnavailable
      else DriveRejected
}
pure val srcValues = Set(
  SrcConnectionLost,
  SrcChangesOff,
  SrcCloudStatus({ httpStatus: 409, codeName: "google_reauth_required", reasonName: "" }),
  SrcCloudStatus({ httpStatus: 403, codeName: "access_denied", reasonName: "google_account_changed" }),
  SrcCloudStatus({ httpStatus: 403, codeName: "access_denied", reasonName: "capability_missing" }),
  SrcCloudStatus({ httpStatus: 403, codeName: "access_denied", reasonName: "abuse_confirmation_required" }),
  SrcCloudStatus({ httpStatus: 412, codeName: "precondition_failed", reasonName: "" }),
  SrcCloudStatus({ httpStatus: 413, codeName: "content_too_large", reasonName: "" }),
  SrcCloudStatus({ httpStatus: 413, codeName: "content_too_large", reasonName: "export_size_limit_exceeded" }),
  SrcCloudStatus({ httpStatus: 429, codeName: "rate_limited", reasonName: "provider_rate_limited" }),
  SrcCloudStatus({ httpStatus: 503, codeName: "provider_unavailable", reasonName: "" }),
  SrcCloudStatus({ httpStatus: 400, codeName: "invalid_request", reasonName: "" }))
pure def lawChangesOffNeverMisclassifiedAsReauth(src: DriveFailureSource): bool =
  src == SrcChangesOff implies classifyDriveFailure(src) == DriveChangesOff
pure def lawPreconditionFailedIsAlwaysRevisionConflict(codeName: str, reasonName: str): bool =
  classifyDriveFailure(SrcCloudStatus({ httpStatus: 412, codeName: codeName, reasonName: reasonName })) == DriveRevisionConflict
pure def lawOnlyOversizedExportsSuggestDownload(src: DriveFailureSource): bool = match src {
  | SrcCloudStatus(s) => (classifyDriveFailure(src) == DriveExportTooLarge) iff (s.httpStatus == 413 and s.reasonName == "export_size_limit_exceeded")
  | _ => classifyDriveFailure(src) != DriveExportTooLarge
}
pure val codeNameValues = Set("", "precondition_failed", "stale_revision", "google_reauth_required")
pure val reasonNameValues = Set("", "google_account_changed", "capability_missing", "abuse_confirmation_required")
```

## Story: Let the assistant browse, edit and organize Drive only under owner consent and approval

> As an owner, I want my assistant to search, summarize, edit, organize and
> share Drive files on my behalf while keeping untrusted document text safely
> bounded, gating writes on my Drive consent switch, and requiring my explicit
> confirmation before any sharing or permanent deletion.

### Agent Drive operations enforce owner-only disclosure, CloudLink driveChanges consent, and non-bypassable owner approval for every write and high-risk action

Every Drive action and provider runs only when the caller is the owner in an
owner-only audience (`isOwner and ownerAlone`). For local navigation
(`OpShow`), the plugin uses `PrefDirect`. `ShowDrive` prepares a destination
for the host with the app, tab (default `home`) and any supplied folder,
file and account IDs. It reads no content and needs no Cloud link, Drive
grant or `launch.google.driveChanges` consent. Success means the destination
is ready. Only the host can confirm that it opened. Under `PrefReviewEach`,
the policy requires `explicitOwnerConfirmed` even for this metadata-only
operation.

Bounded read operations (`OpLook`) require a live Cloud link and
`CapDriveRead` and never set `acknowledgeAbuse=true`. Every write and high-risk operation
(`OpMake` create, `OpChange` edit/organize, and `OpHighRisk` sharing,
permissions, permanent delete, and empty trash) requires a live Cloud link,
`launch.google.driveChanges`, `CapDriveWrite`, and explicit owner confirmation
(`explicitOwnerConfirmed`) supplied exclusively by the host/phone's verified
owner-approval boundary (never by LLM action arguments) — none of them ever
auto-runs under `PrefDirect`. The host keeps the original approval card and,
after the owner confirms, passes it to `runApprovedDriveAction` once. A copied
card, message metadata and model arguments cannot grant approval. The action
rechecks the runtime, owner, room, exact Google link, full decoded input
and current sharing target before acting. Each request names the reviewed
connection, Google subject and link time. A read dispatched by the host for
a reviewed account must use that link on its first lookup. A missing or
different link, a different requested account or reuse of a completed
dispatch cannot fall back to an ordinary account lookup. Ordinary chat
reads still select a connected account by name or ID. The agent checks
the link again before disclosing results, including recent files and storage usage. An incomplete
link or a relink cannot carry over a review, even for the same subject. A different account, revision, payload,
recipient or decision requires fresh review. High-risk approval cards name
the exact file, verified target recipient or public badge and applicable role.

Stopping a request consumes its approval. The assistant checks for
cancellation while verifying the account and sharing target and again
before sending the change. A successful check that arrives after the stop
cannot start a write or send a notification. If a change has already
started, stopping it prevents further steps, including filling in a new
document or spreadsheet. The assistant asks the owner to check Drive
because it cannot tell whether the change took effect.

A write also stops without a verified result if Drive acknowledges a
change but a later step fails, including the final account check. The
assistant asks the owner to check Drive before retrying. A new document
without a revision cannot be reported as filled in. A refusal before any
change keeps its original reason. A failed check alone is no evidence
that the owner cancelled.

After sending a change, a lost connection, an unreadable success response
or a server failure (HTTP 5xx) leaves the result uncertain. The first
change may already have created a file or sent a sharing notification.
The assistant stops the chain and asks the owner to check Drive before
retrying. The same failures while checking the account before dispatch
keep their original cause. An explicit refusal of the first change,
including a permission denial or rate limit, also keeps its cause.

Docs and Slides edits both require the revision read by the caller. Providers
(`DRIVE_ACCESS`, `DRIVE_RECENT_CONTEXT`) emit at most 10 metadata-only recent
items and never auto-load file bodies into system prompts; agent file reads wrap
untrusted content in untrusted-data framing and cap extracted text at 64 KiB and
list reads at 50 items.

```quint
type DriveOpClass = OpShow | OpLook | OpMake | OpChange | OpHighRisk
type DriveApprovalPref = PrefReviewEach | PrefDirect
type DriveAgentPolicy = {
  isOwner: bool,
  ownerAlone: bool,
  cloudLinked: bool,
  driveChangesEnabled: bool,
  hasReadCap: bool,
  hasWriteCap: bool,
  approvalPref: DriveApprovalPref,
  explicitOwnerConfirmed: bool
}
type DriveAgentVerdict = AgentRunNow | AgentAwaitOwnerApproval | AgentRefused
type DriveWriteStatus = DriveWriteLive | DriveWriteStopped | DriveWriteUncertain
pure def driveWriteStatus(stopped: bool, dispatched: bool): DriveWriteStatus =
  if (not(stopped)) DriveWriteLive else if (dispatched) DriveWriteUncertain else DriveWriteStopped
pure def lawStoppedDriveWritesCannotContinue(dispatched: bool): bool =
  driveWriteStatus(true, dispatched) != DriveWriteLive and
    ((driveWriteStatus(true, dispatched) == DriveWriteUncertain) == dispatched)
pure def failedDriveWriteNeedsCheck(dispatched: bool, acknowledged: bool, unclearReply: bool): bool =
  dispatched and (acknowledged or unclearReply)
pure def lawPreflightCannotReportAnUncertainChange(unclearReply: bool): bool =
  not(failedDriveWriteNeedsCheck(false, false, unclearReply))
pure def lawTheFirstWriteCanHaveAnUncertainReply(unclearReply: bool): bool =
  failedDriveWriteNeedsCheck(true, false, unclearReply) == unclearReply and
    failedDriveWriteNeedsCheck(true, true, unclearReply)
pure val driveRecentContextMaxItems: int = 10
pure def driveProviderPayloadValid(itemCount: int, includesFileBodies: bool): bool =
  itemCount >= 0 and itemCount <= driveRecentContextMaxItems and not(includesFileBodies)
pure def driveAgentDecision(opClass: DriveOpClass, policy: DriveAgentPolicy): DriveAgentVerdict =
  if (not(policy.isOwner) or not(policy.ownerAlone)) AgentRefused
  else if (opClass == OpShow) (if (policy.explicitOwnerConfirmed or policy.approvalPref == PrefDirect) AgentRunNow else AgentAwaitOwnerApproval)
  else if (not(policy.cloudLinked)) AgentRefused
  else if (opClass == OpLook) (if (policy.hasReadCap) AgentRunNow else AgentRefused)
  else if (not(policy.driveChangesEnabled) or not(policy.hasWriteCap)) AgentRefused
  else if (policy.explicitOwnerConfirmed) AgentRunNow
  else AgentAwaitOwnerApproval
pure val policyValues: Set[DriveAgentPolicy] = {
  val base: DriveAgentPolicy = {
    isOwner: true, ownerAlone: true, cloudLinked: true, driveChangesEnabled: true,
    hasReadCap: true, hasWriteCap: true, approvalPref: PrefReviewEach, explicitOwnerConfirmed: false
  }
  Set(base,
    { ...base, explicitOwnerConfirmed: true },
    { ...base, approvalPref: PrefDirect },
    { ...base, approvalPref: PrefDirect, driveChangesEnabled: false, hasWriteCap: false },
    { ...base, approvalPref: PrefDirect, explicitOwnerConfirmed: true },
    { ...base, driveChangesEnabled: false, explicitOwnerConfirmed: true },
    { ...base, hasWriteCap: false, explicitOwnerConfirmed: true },
    { ...base, ownerAlone: false, explicitOwnerConfirmed: true },
    { ...base, isOwner: false, explicitOwnerConfirmed: true },
    { ...base, cloudLinked: false, explicitOwnerConfirmed: true })
}
pure val itemCountValues = Set(-1, 0, 5, 10, 11)
pure def lawSharedAudienceNeverRunsDriveAgent(opClass: DriveOpClass, policy: DriveAgentPolicy): bool =
  (not(policy.isOwner) or not(policy.ownerAlone)) implies driveAgentDecision(opClass, policy) == AgentRefused
pure def lawDriveWriteRequiresDriveChangesConsent(opClass: DriveOpClass, policy: DriveAgentPolicy): bool =
  (opClass != OpShow and opClass != OpLook and not(policy.driveChangesEnabled)) implies driveAgentDecision(opClass, policy) == AgentRefused
pure def lawEveryWriteOrHighRiskDriveActionRequiresOwnerConfirmation(opClass: DriveOpClass, policy: DriveAgentPolicy): bool =
  (opClass != OpShow and opClass != OpLook and not(policy.explicitOwnerConfirmed)) implies driveAgentDecision(opClass, policy) != AgentRunNow
pure def lawAllowListedShowRunsUnderDirectWithoutWriteConsent(policy: DriveAgentPolicy): bool =
  (policy.isOwner and policy.ownerAlone and policy.approvalPref == PrefDirect) implies driveAgentDecision(OpShow, policy) == AgentRunNow
pure def lawDriveProvidersNeverInjectFileBodies(itemCount: int, includesFileBodies: bool): bool =
  includesFileBodies implies not(driveProviderPayloadValid(itemCount, includesFileBodies))
```

### DRIVE_READ, DRIVE_EDIT, DRIVE_ORGANIZE, DRIVE_SHARE and the Drive providers are offered to the owner alone in general and drive contexts

`@elizaos/plugin-drive` registers the `drive` context (`sensitivity:
"personal"`, `cacheScope: "agent"`) and exposes four owner-only actions
(`DRIVE_READ`, `DRIVE_EDIT`, `DRIVE_ORGANIZE`, `DRIVE_SHARE`, each calling
`showsApp(action, "drive")`) plus two owner-only providers (`DRIVE_ACCESS` and
`DRIVE_RECENT_CONTEXT`). Every action input uses `Maybe*` optional fields so
the decoder preserves omissions without inventing defaults. No LLM input ever
accepts a `confirmed` boolean: owner confirmation is supplied exclusively by the
host/phone's verified approval boundary.

```quint
import agent.* from "../kinds/agent"
import actionInput as AI from "../core/actionInput"
type DriveReadInput =
  | ShowDrive({ fileId: AI::MaybeText, folderId: AI::MaybeText, tab: AI::MaybeText, accountId: AI::MaybeText })
  | ListFiles({ folderId: AI::MaybeText, corpora: AI::MaybeText, driveId: AI::MaybeText, trashed: AI::MaybeFlag, starred: AI::MaybeFlag, sharedWithMe: AI::MaybeFlag, limit: AI::MaybeInt, pageToken: AI::MaybeText, accountId: AI::MaybeText })
  | SearchFiles({ query: str, mimeType: AI::MaybeText, limit: AI::MaybeInt, pageToken: AI::MaybeText, accountId: AI::MaybeText })
  | GetFileMetadata({ fileId: str, accountId: AI::MaybeText })
  | ReadFile({ fileId: str, range: AI::MaybeText, maxBytes: AI::MaybeInt, accountId: AI::MaybeText })
  | ListComments({ fileId: str, limit: AI::MaybeInt, pageToken: AI::MaybeText, accountId: AI::MaybeText })
  | ListPermissions({ fileId: str, pageToken: AI::MaybeText, accountId: AI::MaybeText })
  | ListAccessProposals({ fileId: str, pageToken: AI::MaybeText, accountId: AI::MaybeText })
  | StorageQuota({ accountId: AI::MaybeText })
type DriveEditInput =
  | CreateDoc({ title: str, folderId: AI::MaybeText, initialText: AI::MaybeText, accountId: AI::MaybeText })
  | CreateSheet({ title: str, folderId: AI::MaybeText, sheetTitles: AI::MaybeTexts, accountId: AI::MaybeText })
  | CreateSlide({ title: str, folderId: AI::MaybeText, accountId: AI::MaybeText })
  | EditDoc({ fileId: str, requiredRevisionId: str, operationsJson: str, accountId: AI::MaybeText })
  | EditSheet({ fileId: str, range: str, valuesJson: str, valueInputOption: AI::MaybeText, accountId: AI::MaybeText })
  | EditSlide({ fileId: str, requiredRevisionId: str, operationsJson: str, accountId: AI::MaybeText })
  | AddComment({ fileId: str, content: str, quotedText: AI::MaybeText, accountId: AI::MaybeText })
type DriveOrganizeInput =
  | CreateFolder({ name: str, parentId: AI::MaybeText, accountId: AI::MaybeText })
  | UploadFile({ name: str, mimeType: str, parentId: AI::MaybeText, contentBase64: str, accountId: AI::MaybeText })
  | CopyFile({ fileId: str, name: AI::MaybeText, parentId: AI::MaybeText, targetMimeType: AI::MaybeText, accountId: AI::MaybeText })
  | RenameFile({ fileId: str, name: str, accountId: AI::MaybeText })
  | MoveFile({ fileId: str, addParentId: str, removeParentId: str, accountId: AI::MaybeText })
  | StarFile({ fileId: str, starred: bool, accountId: AI::MaybeText })
  | TrashFile({ fileId: str, accountId: AI::MaybeText })
  | RestoreFile({ fileId: str, accountId: AI::MaybeText })
  | DeletePermanently({ fileId: str, accountId: AI::MaybeText })
  | EmptyTrash({ driveId: AI::MaybeText, accountId: AI::MaybeText })
type DriveShareInput =
  | ShareFile({ fileId: str, permType: str, role: str, emailAddress: AI::MaybeText, domain: AI::MaybeText, sendNotificationEmail: AI::MaybeFlag, accountId: AI::MaybeText })
  | UpdatePermission({ fileId: str, permissionId: str, role: str, accountId: AI::MaybeText })
  | RevokePermission({ fileId: str, permissionId: str, accountId: AI::MaybeText })
  | ResolveAccessProposal({ fileId: str, proposalId: str, accept: bool, role: AI::MaybeText, sendNotification: AI::MaybeFlag, accountId: AI::MaybeText })
pure val driveRead: Action = { name: "DRIVE_READ", contexts: Set(C::General), ownContexts: Set("drive"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val driveEdit: Action = { name: "DRIVE_EDIT", contexts: Set(C::General), ownContexts: Set("drive"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val driveOrganize: Action = { name: "DRIVE_ORGANIZE", contexts: Set(C::General), ownContexts: Set("drive"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val driveShare: Action = { name: "DRIVE_SHARE", contexts: Set(C::General), ownContexts: Set("drive"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val driveAccessProvider: Provider = { name: "DRIVE_ACCESS", contexts: Set(C::General), ownContexts: Set("drive"), role: Z::Owner, ownerOnly: true }
pure val driveRecentContextProvider: Provider = { name: "DRIVE_RECENT_CONTEXT", contexts: Set(C::General), ownContexts: Set("drive"), role: Z::Owner, ownerOnly: true }
```

### The agent reads managed Drive through the device's broker when the host names one, and otherwise through its cloud link

When the host names the device's loopback Google broker
([cloud requests](../os/signIn/cloudRequests.md)) in
`ELIZA_MANAGED_DRIVE_READ_BROKER`, the agent sends every managed Drive read
there and none through its own cloud link: the broker attaches the mail lease,
which the agent never holds, where the cloud refuses the device key the agent
holds. The broker is named only as `http://127.0.0.1:<port>/__owner-gmail` with
a bearer of 64 URL-safe characters in `ELIZA_MANAGED_DRIVE_READ_BROKER_TOKEN`;
any other address or bearer offers no managed Drive, and the agent does not fall
back to its cloud link. Through the broker the agent only reads: a write never
goes to the broker and is delegated only to the agent's cloud link when present
(else refused as changes off). A host that names no broker leaves the agent
reading through its cloud link with the credential it was launched with. With
neither, the agent has no managed Google Drive.

```quint
type DriveReader = DeviceDriveBroker | CloudDriveLinkMode | DriveNotOffered
pure def driveReaderOf(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): DriveReader =
  if (brokerNamed) (if (brokerPrivate) DeviceDriveBroker else DriveNotOffered)
  else if (cloudLinked) CloudDriveLinkMode
  else DriveNotOffered
pure def lawANamedBrokerIsTheOnlyDriveReader(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): bool =
  brokerNamed implies driveReaderOf(brokerNamed, brokerPrivate, cloudLinked) != CloudDriveLinkMode
pure def lawDriveIsReadThroughABrokerOnlyWhenItIsPrivate(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): bool =
  (driveReaderOf(brokerNamed, brokerPrivate, cloudLinked) == DeviceDriveBroker) iff (brokerNamed and brokerPrivate)
pure def lawWithoutABrokerTheCloudLinkReadsDrive(brokerNamed: bool, brokerPrivate: bool, cloudLinked: bool): bool =
  (driveReaderOf(brokerNamed, brokerPrivate, cloudLinked) == CloudDriveLinkMode) iff (not(brokerNamed) and cloudLinked)
```

### The drive broker's bearer leaves only to its shape check and the authorization header of a broker read

`ELIZA_MANAGED_DRIVE_READ_BROKER_TOKEN` is a secret setting the drive plugin
owns, which the process environment, where the host names the broker, may
supply. The runtime never reads it as text. The agent takes it in as a
`SecretDriveBrokerBearer` and lets it out only to two sinks. Through
`declassifyToDriveBrokerBearerShape` it checks for 64 URL-safe characters.
Through `declassifyToDriveBrokerAuthorization` it sets the `Bearer` in the
`authorization` header of a read sent to the broker.

```quint
import setting.* from "../kinds/setting"
type SecretDriveBrokerBearer = str
pure val managedDriveReadBrokerToken: Setting = { key: "ELIZA_MANAGED_DRIVE_READ_BROKER_TOKEN", aliases: [], secret: true, fromProcess: true }
pure def declassifyToDriveBrokerBearerShape(b: SecretDriveBrokerBearer): str = b
pure def declassifyToDriveBrokerAuthorization(b: SecretDriveBrokerBearer): str = b
```

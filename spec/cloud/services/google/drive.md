# Managed Google Drive

The owner's Google Drive, Docs, Sheets and Slides, read and written by the
cloud with the grant of [the connection](./connection.md). Routes sit under
`/api/v1/eliza/google/drive/` (`Mail` session or device lease for reads;
`Session` for every mutation, upload, edit, share and delete). Every call
selects one grant of the caller's organization on the owner side by
`connection`'s selection rule, checks a usable connection holding the needed
Drive capability before and after contacting Google, disables automatic redirects
so bearer tokens never cross HTTP redirects, sets `Cache-Control: no-store` on every authenticated
response, and never exposes raw OAuth tokens in URLs, logs, errors or replies.

## Story: Authorize Drive access through the owner's Google connection

> As an owner, I want Google Drive read and write access to share my existing
> Google connection incrementally without losing Gmail or Calendar access, and
> every Drive route to verify my account, capability and token custody before
> touching Google.

### Drive capabilities map to Drive scopes from one table, with incremental consent keeping prior grants

`google.drive.read` requests `https://www.googleapis.com/auth/drive.readonly`,
which covers Drive v3 reads, exports, Shared Drives, permissions, comments,
revisions, storage quota, and read access to Docs v1, Sheets v4 and Slides v1.
`google.drive.write` requests `https://www.googleapis.com/auth/drive`, which
covers Drive mutations, uploads, sharing, comments and full writes to Docs v1,
Sheets v4 and Slides v1. Browser OAuth initiation passes
`include_granted_scopes=true` and `access_type=offline` so adding Drive keeps
already-granted Gmail and Calendar scopes intact. The non-sensitive
`drive.file` scope covers only app-created or picker-selected items and never
grants full `google.drive.read` or `google.drive.write` over the owner's
existing Drive corpus.

```quint
import types.* from "../../shared/types"
import connection as G from "./connection"
type DriveCapability = CapDriveRead | CapDriveWrite
type DriveScope = ScopeDriveReadonly | ScopeDrive | ScopeDriveFile
pure val allDriveCapabilities: List[DriveCapability] = List(CapDriveRead, CapDriveWrite)
pure val allDriveScopes: List[DriveScope] = List(ScopeDriveReadonly, ScopeDrive, ScopeDriveFile)
pure def driveScopesFor(cap: DriveCapability): List[DriveScope] =
  if (cap == CapDriveRead) List(ScopeDriveReadonly) else List(ScopeDrive)
pure def driveRequestedScopes(asked: List[DriveCapability]): List[DriveScope] =
  allDriveScopes.select(s => asked.some(k => driveScopesFor(k).includes(s)))
pure def driveGrantsCapability(scopes: List[DriveScope], cap: DriveCapability): bool =
  if (cap == CapDriveRead) scopes.includes(ScopeDriveReadonly) or scopes.includes(ScopeDrive)
  else scopes.includes(ScopeDrive)
pure def driveCapabilitiesOf(scopes: List[DriveScope]): List[DriveCapability] =
  allDriveCapabilities.select(k => driveGrantsCapability(scopes, k))
pure val askedValues = Set(List(), List(CapDriveRead), List(CapDriveWrite), List(CapDriveRead, CapDriveWrite))
pure val scopesValues = Set(List(), List(ScopeDriveReadonly), List(ScopeDrive), List(ScopeDriveFile), List(ScopeDriveReadonly, ScopeDriveFile), List(ScopeDrive, ScopeDriveReadonly))
pure def lawEveryAskedDriveCapabilityIsGrantedByItsScopes(asked: List[DriveCapability]): bool =
  asked.every(k => driveCapabilitiesOf(driveRequestedScopes(asked)).includes(k))
pure def lawDriveWriteImpliesDriveRead(scopes: List[DriveScope]): bool =
  driveGrantsCapability(scopes, CapDriveWrite) implies driveGrantsCapability(scopes, CapDriveRead)
pure def lawDriveFileAloneGrantsNeitherFullReadNorWrite(scopes: List[DriveScope]): bool =
  (scopes == List(ScopeDriveFile)) implies (not(driveGrantsCapability(scopes, CapDriveRead)) and not(driveGrantsCapability(scopes, CapDriveWrite)))
```

### Every Drive route checks its auth class, usable grant, expected account and allowlisted Google origin

Read surfaces (`files.list`, `files.get`, binary download, Workspace export,
long-running `files.download`, `drives.list`, `about.get`, `permissions.list`,
`accessproposals.list`, `comments.list`, `revisions.list`, Docs/Sheets/Slides
reads and slide thumbnails) require `Mail` auth (session or device lease, never
a bare device key) and `google.drive.read`. Write surfaces (uploads, creates,
renames, moves, stars, copies, trash/restore, permanent deletes, empty trash,
permission/access-proposal/comment mutations, and Docs/Sheets/Slides edits)
require `Session` auth and `google.drive.write`. The shared credential rules
refuse a live bare device key on a read with `403 access_denied` and
`device_key_not_allowed`. On a write they refuse that key with
`401 authentication_required` and `credential_unknown`, and a live device
lease with `403 access_denied` without a reason.
Once the caller is admitted, when `expectedAccountId` is named and differs
from an Active grant's Google subject, the cloud refuses with
`403 access_denied` reason `google_account_changed` before checking the
requested capability. A grant that is not Active gets its own connection
refusal instead.

An owner can reconnect the same Google account under the same connection
ID while a reviewed request is waiting on the phone. When the caller
supplies `expectedLinkedAt`, the connection ID (`grantId`), Google subject
(`expectedAccountId`) and exact UTC link time returned by the accounts
route must all match the selected grant. Supply the three together in
the route's query or JSON body. Duplicate query bindings and a link time
in the query of a body route are invalid. For a usable grant, a missing
or different part of that binding refuses the operation with
`403 access_denied` and `google_account_changed` before any Drive request.
Callers omitting the link time keep the existing selection and subject
checks. The worker never forwards this binding to Google.

Outbound Google API calls reach only the deployment's
allowlisted Google origins (`www.googleapis.com`, `docs.googleapis.com`,
`sheets.googleapis.com`, `slides.googleapis.com`, or the configured loopback
emulator). The worker rechecks the grant after Google responds before
returning data with `Cache-Control: no-store`. No call follows redirects
automatically. A resumable upload accepts a session only on the Drive API
origin. Its `308` progress response must have no location.

A download link can receive the bearer only on the Drive API origin.
The worker fetches signed media from `storage.googleapis.com`,
`drive.usercontent.google.com` or a subdomain of `googleusercontent.com`
without a bearer. Thumbnails and the one allowed download follow-up never
carry a bearer, even at the original origin. Provider URLs require HTTPS
on its standard port and no embedded credentials or OAuth query tokens.
When an emulator is configured, transfers stay under the configured base path on that
exact origin. For a download link, only a 301, 302, 303, 307 or 308 response
with a location permits a follow-up.

```quint
type DriveSurface =
  | SurfListFiles | SurfGetFile | SurfDownloadBinary | SurfExportWorkspace | SurfDownloadWorkspace
  | SurfListDrives | SurfAboutQuota | SurfListPermissions | SurfListAccessProposals | SurfListComments
  | SurfListRevisions | SurfReadDoc | SurfReadSheet | SurfReadSlide | SurfSlideThumbnail
  | SurfUploadFile | SurfCreateFile | SurfMutateFile | SurfCopyFile
  | SurfDeleteFile | SurfEmptyTrash | SurfManagePermission | SurfResolveAccessProposal | SurfManageComment
  | SurfEditDoc | SurfEditSheet | SurfEditSlide
type DriveAuthCaller = CallerSession | CallerDeviceLease | CallerDeviceKey
type DriveAccountMatch = MatchAnyAccount | MatchSameAccount | MatchOtherAccount
type DriveLink = { grantId: str, subject: str, linkedAt: str }
pure val noDriveLink: DriveLink = { grantId: "", subject: "", linkedAt: "" }
pure val firstDriveLink: DriveLink = { grantId: "g1", subject: "owner", linkedAt: "2026-01-01T00:00:00.000Z" }
pure val selectedValues = Set(noDriveLink, firstDriveLink, { ...firstDriveLink, linkedAt: "2026-01-01T00:00:00.001Z" },
  { ...firstDriveLink, subject: "other" }, { ...firstDriveLink, grantId: "g2" })
pure val expectedValues = selectedValues
pure def knownDriveLink(link: DriveLink): bool =
  link.grantId != "" and link.subject != "" and link.linkedAt != ""
pure def matchesDriveLink(expected: DriveLink, selected: DriveLink): bool =
  knownDriveLink(expected) and expected == selected
pure def lawAReconnectedDriveNeedsANewBinding(expected: DriveLink, selected: DriveLink): bool =
  expected.linkedAt != selected.linkedAt implies not(matchesDriveLink(expected, selected))
type DriveAuthority = {
  status: G::ConnectionStatus,
  access: G::AccessState,
  scopes: List[DriveScope],
  accountMatch: DriveAccountMatch,
  linkMatches: bool,
  caller: DriveAuthCaller,
  grantStillValidAfterFetch: bool
}
pure def isDriveWriteSurface(surface: DriveSurface): bool =
  Set(SurfUploadFile, SurfCreateFile, SurfMutateFile, SurfCopyFile, SurfDeleteFile,
    SurfEmptyTrash, SurfManagePermission, SurfResolveAccessProposal, SurfManageComment,
    SurfEditDoc, SurfEditSheet, SurfEditSlide).contains(surface)
pure def surfaceCapability(surface: DriveSurface): DriveCapability =
  if (isDriveWriteSurface(surface)) CapDriveWrite else CapDriveRead
pure def callerAdmittedForSurface(surface: DriveSurface, caller: DriveAuthCaller): bool =
  if (isDriveWriteSurface(surface)) caller == CallerSession
  else caller == CallerSession or caller == CallerDeviceLease
pure def driveRouteAllowed(surface: DriveSurface, auth: DriveAuthority): bool =
  callerAdmittedForSurface(surface, auth.caller)
  and G::useAllowed(auth.status, auth.access, driveGrantsCapability(auth.scopes, surfaceCapability(surface)))
  and auth.accountMatch != MatchOtherAccount
  and auth.linkMatches
  and auth.grantStillValidAfterFetch
pure def driveRouteRefusal(surface: DriveSurface, auth: DriveAuthority): Refusal =
  if (not(callerAdmittedForSurface(surface, auth.caller))) {
    if (auth.caller == CallerDeviceLease) refuse(AccessDenied)
    else if (isDriveWriteSurface(surface)) refuseFor(AuthenticationRequired, CredentialUnknown)
    else refuseFor(AccessDenied, DeviceKeyNotAllowed)
  }
  else if (auth.status == G::Active and auth.accountMatch == MatchOtherAccount) refuseFor(AccessDenied, GoogleAccountChanged)
  else if (not(G::useAllowed(auth.status, auth.access, driveGrantsCapability(auth.scopes, surfaceCapability(surface)))))
    G::useRefusal(auth.status, auth.access, driveGrantsCapability(auth.scopes, surfaceCapability(surface)))
  else if (not(auth.linkMatches)) refuseFor(AccessDenied, GoogleAccountChanged)
  else refuse(GoogleReauthRequired)
type OutboundOrigin = GoogleDriveOrigin | GoogleDocsOrigin | GoogleSheetsOrigin | GoogleSlidesOrigin | LoopbackEmulatorOrigin | GoogleMediaOrigin | UntrustedOrigin
pure def outboundGoogleAllowed(origin: OutboundOrigin, redirectError: bool, tokenInUrl: bool, noStoreHeader: bool): bool =
  origin != UntrustedOrigin and origin != GoogleMediaOrigin and redirectError and not(tokenInUrl) and noStoreHeader
type DriveTransfer = UploadSession | DownloadLink | DownloadFollowUp | SlideThumbnail
type TransferAuthorization = TransferDenied | TransferBearer | TransferNoBearer
pure def transferAuthorization(origin: OutboundOrigin, transfer: DriveTransfer): TransferAuthorization =
  if (origin == GoogleDriveOrigin or origin == LoopbackEmulatorOrigin) {
    if (transfer == UploadSession or transfer == DownloadLink) TransferBearer else TransferNoBearer
  }
  else if (origin == GoogleMediaOrigin and transfer != UploadSession) TransferNoBearer
  else TransferDenied
pure def lawOnlyInitialDriveTransfersCarryTheBearer(origin: OutboundOrigin, transfer: DriveTransfer): bool =
  (transferAuthorization(origin, transfer) == TransferBearer) iff
    ((origin == GoogleDriveOrigin or origin == LoopbackEmulatorOrigin) and (transfer == UploadSession or transfer == DownloadLink))
pure def lawUploadSessionCannotUseASignedMediaLink(origin: OutboundOrigin): bool =
  transferAuthorization(origin, UploadSession) != TransferNoBearer
pure def lawUnknownTransferOriginsAreDenied(transfer: DriveTransfer): bool =
  transferAuthorization(UntrustedOrigin, transfer) == TransferDenied
pure def transferRedirectAllowed(transfer: DriveTransfer, redirectStatus: int, hasLocation: bool): bool =
  if (transfer == UploadSession) redirectStatus == 308 and not(hasLocation)
  else transfer == DownloadLink and hasLocation and Set(301, 302, 303, 307, 308).contains(redirectStatus)
pure val redirectStatusValues = Set(200, 300, 301, 302, 303, 304, 307, 308, 309, 404)
pure def lawOnlyTheInitialDownloadCanFollowALocation(transfer: DriveTransfer, redirectStatus: int): bool =
  transferRedirectAllowed(transfer, redirectStatus, true) implies transfer == DownloadLink
pure def lawOnlyUploadProgressAcceptsARedirectWithoutLocation(transfer: DriveTransfer, redirectStatus: int): bool =
  transferRedirectAllowed(transfer, redirectStatus, false) implies (transfer == UploadSession and redirectStatus == 308)
pure val authValues: Set[DriveAuthority] = {
  val okRead: DriveAuthority = { status: G::Active, access: G::AccessLive, scopes: List(ScopeDriveReadonly), accountMatch: MatchSameAccount, linkMatches: true, caller: CallerDeviceLease, grantStillValidAfterFetch: true }
  val okWrite: DriveAuthority = { ...okRead, scopes: List(ScopeDrive), caller: CallerSession }
  Set(okRead, okWrite, { ...okRead, caller: CallerDeviceKey }, { ...okWrite, caller: CallerDeviceLease },
    { ...okRead, accountMatch: MatchOtherAccount }, { ...okRead, accountMatch: MatchOtherAccount, caller: CallerSession },
    { ...okRead, grantStillValidAfterFetch: false }, { ...okWrite, linkMatches: false },
    { ...okRead, status: G::Expired }, { ...okWrite, scopes: List(ScopeDriveReadonly) })
}
pure def lawDeviceKeyNeverCallsDrive(surface: DriveSurface, auth: DriveAuthority): bool =
  auth.caller == CallerDeviceKey implies (not(driveRouteAllowed(surface, auth))
    and driveRouteRefusal(surface, auth) == (if (isDriveWriteSurface(surface)) refuseFor(AuthenticationRequired, CredentialUnknown)
      else refuseFor(AccessDenied, DeviceKeyNotAllowed)))
pure def lawDeviceLeaseNeverWritesDrive(surface: DriveSurface, auth: DriveAuthority): bool =
  (isDriveWriteSurface(surface) and auth.caller == CallerDeviceLease) implies
    (not(driveRouteAllowed(surface, auth)) and driveRouteRefusal(surface, auth) == refuse(AccessDenied))
pure def lawWriteSurfaceRequiresDriveWrite(surface: DriveSurface, auth: DriveAuthority): bool =
  (isDriveWriteSurface(surface) and not(driveGrantsCapability(auth.scopes, CapDriveWrite))) implies not(driveRouteAllowed(surface, auth))
pure def lawAccountMismatchRefusesDriveCall(surface: DriveSurface, auth: DriveAuthority): bool =
  auth.accountMatch == MatchOtherAccount implies (not(driveRouteAllowed(surface, auth)) and wellFormed(driveRouteRefusal(surface, auth)))
pure def lawActiveAccountMismatchPrecedesScopeCheck(surface: DriveSurface, auth: DriveAuthority): bool =
  (callerAdmittedForSurface(surface, auth.caller) and auth.status == G::Active and auth.accountMatch == MatchOtherAccount)
    implies driveRouteRefusal(surface, auth) == refuseFor(AccessDenied, GoogleAccountChanged)
pure def lawRevokedDuringFetchWithholdsAnswer(surface: DriveSurface, auth: DriveAuthority): bool =
  not(auth.grantStillValidAfterFetch) implies not(driveRouteAllowed(surface, auth))
pure def lawDriveNeverDispatchesOnAReplacedLink(surface: DriveSurface, auth: DriveAuthority): bool =
  not(auth.linkMatches) implies not(driveRouteAllowed(surface, auth))
pure def lawOutboundGoogleNeverRedirectsOrLeaksToken(origin: OutboundOrigin, redirectError: bool, tokenInUrl: bool, noStoreHeader: bool): bool =
  outboundGoogleAllowed(origin, redirectError, tokenInUrl, noStoreHeader) implies
    (origin != UntrustedOrigin and redirectError and not(tokenInUrl) and noStoreHeader)
```

## Story: List, search, read, stream and export Drive files safely within bounds

> As an owner, I want Drive listing, searching, downloading, streaming and
> Workspace export to validate every identifier and query safely, respect
> Google's export and pagination limits, and never bypass malware warnings.

### Identifiers are strictly validated, Drive queries use one audited escaper, and listing stays bounded without looping

Every `fileId`, `driveId`, `permissionId`, `commentId`, `replyId`, `revisionId`
and `pageObjectId` is checked against `^[A-Za-z0-9_-]{1,256}$` before URL
interpolation; anything outside that pattern is `400 invalid_request`. Drive
`files.list` `q` predicates are built exclusively from structured filters
through one audited escaper that escapes `\` to `\\` and `'` to `\'`; raw
unstructured `q` strings from callers are refused. All Drive v3 file and drive
queries pass `supportsAllDrives=true` and `includeItemsFromAllDrives=true`.
`pageSize` defaults to 25 and allows at most 50; a value below 1 or above 50
is refused as `400 invalid_request` rather than clamped. A `pageToken` is 1 to
4,096 characters, and a Google reply whose `nextPageToken` equals the asked
`pageToken` or exceeds the requested `pageSize` is `502 provider_invalid_response`.

```quint
type DriveIdCheck = { idUnits: int, idValidAlphabet: bool }
type DriveListAsk = { pageSizeGiven: bool, pageSize: int, hasPageToken: bool, pageTokenUnits: int, supportsAllDrives: bool, includeItemsFromAllDrives: bool, usesEscaper: bool }
type DriveListOutcome = ListServed({ acceptedPageSize: int }) | ListRefused({ refusal: Refusal })
pure val driveIdMaxUnits: int = 256
pure val drivePageSizeDefault: int = 25
pure val drivePageSizeMax: int = 50
pure val drivePageTokenMaxUnits: int = 4096
pure def validDriveId(check: DriveIdCheck): bool =
  check.idValidAlphabet and check.idUnits >= 1 and check.idUnits <= driveIdMaxUnits
pure def driveListAdmission(ask: DriveListAsk): DriveListOutcome = {
  val chosen = if (ask.pageSizeGiven) ask.pageSize else drivePageSizeDefault
  if (not(ask.usesEscaper) or not(ask.supportsAllDrives) or not(ask.includeItemsFromAllDrives))
    ListRefused({ refusal: refuse(InvalidRequest) })
  else if (chosen < 1 or chosen > drivePageSizeMax)
    ListRefused({ refusal: refuse(InvalidRequest) })
  else if (ask.hasPageToken and (ask.pageTokenUnits < 1 or ask.pageTokenUnits > drivePageTokenMaxUnits))
    ListRefused({ refusal: refuse(InvalidRequest) })
  else ListServed({ acceptedPageSize: chosen })
}
pure def driveListPageValid(askedToken: str, nextToken: str, returnedCount: int, acceptedPageSize: int): bool =
  (nextToken == "" or nextToken != askedToken) and returnedCount >= 0 and returnedCount <= acceptedPageSize
pure val checkValues = Set({ idUnits: 0, idValidAlphabet: true }, { idUnits: 32, idValidAlphabet: true }, { idUnits: 256, idValidAlphabet: true }, { idUnits: 257, idValidAlphabet: true }, { idUnits: 12, idValidAlphabet: false })
pure val askValues: Set[DriveListAsk] = {
  val ok: DriveListAsk = { pageSizeGiven: false, pageSize: 0, hasPageToken: false, pageTokenUnits: 0, supportsAllDrives: true, includeItemsFromAllDrives: true, usesEscaper: true }
  Set(ok, { ...ok, pageSizeGiven: true, pageSize: 50 }, { ...ok, pageSizeGiven: true, pageSize: 51 }, { ...ok, pageSizeGiven: true, pageSize: 0 },
    { ...ok, hasPageToken: true, pageTokenUnits: 100 }, { ...ok, hasPageToken: true, pageTokenUnits: 4097 },
    { ...ok, usesEscaper: false }, { ...ok, supportsAllDrives: false })
}
pure val askedTokenValues = Set("", "tok1", "tok2")
pure val nextTokenValues = Set("", "tok1", "tok2")
pure val returnedCountValues = Set(0, 25, 50, 51)
pure val acceptedPageSizeValues = Set(25, 50)
pure def lawInvalidIdentifierRefusesBeforeGoogle(check: DriveIdCheck): bool =
  (not(check.idValidAlphabet) or check.idUnits < 1 or check.idUnits > driveIdMaxUnits) implies not(validDriveId(check))
pure def lawDriveListPageSizeIsBounded(ask: DriveListAsk): bool = {
  val res = driveListAdmission(ask)
  match res {
    | ListServed(s) => s.acceptedPageSize >= 1 and s.acceptedPageSize <= drivePageSizeMax and ask.usesEscaper and ask.supportsAllDrives and ask.includeItemsFromAllDrives
    | ListRefused(r) => wellFormed(r.refusal) and not(retryableOf(r.refusal))
  }
}
pure def lawDriveListNeverLoops(askedToken: str, nextToken: str, returnedCount: int, acceptedPageSize: int): bool =
  (askedToken != "" and nextToken == askedToken) implies not(driveListPageValid(askedToken, nextToken, returnedCount, acceptedPageSize))
```

### Binary downloads enforce streaming Range bounds, preview size caps, and default-false owner-only abuse acknowledgement

Binary downloads (`GET /drive/v3/files/{id}?alt=media`) support HTTP `Range`
streaming (`206 Partial Content`) through the authenticated proxy without
placing bearer tokens in URLs. A byte range must satisfy
`0 <= rangeStart <= rangeEnd < totalBytes` and span at most the per-chunk proxy
window (`8 MiB`). Inline preview caps bound untrusted content before reaching
the client: PDF preview `<= 20 MiB`, HTML preview `<= 512 KiB`, plain text
preview `<= 2 MiB`, agent text extraction `<= 64 KiB`, image preview
`<= 20 MiB` (never inline `<svg>` DOM mounting), and in-memory media Blob
preview `<= 25 MiB` (streaming proxy above 25 MiB). `acknowledgeAbuse` defaults
to `false`; when Google flags a file as abusive/malware, the download is
refused unless the owner directly confirms after seeing Google's warning. An
autonomous agent never sets `acknowledgeAbuse=true`.

```quint
type DownloadActor = ActorOwnerDirect | ActorAutonomousAgent
type PreviewKind = PreviewPdf | PreviewHtml | PreviewText | PreviewAgentText | PreviewImage | PreviewMediaBlob
type ByteRangeAsk = { rangeStart: int, rangeEnd: int, totalBytes: int }
type AbuseDownloadAsk = { abuseFlagged: bool, acknowledgeAbuse: bool, actor: DownloadActor }
type AbuseOutcome = DownloadProceeds | DownloadNeedsOwnerAbuseConfirm | DownloadRefusedAbuse
pure val kibibyte: int = 1024
pure val mebibyte: int = 1048576
pure val rangeChunkMaxBytes: int = 8 * mebibyte
pure def previewCapBytes(kind: PreviewKind): int = match kind {
  | PreviewPdf => 20 * mebibyte
  | PreviewHtml => 512 * kibibyte
  | PreviewText => 2 * mebibyte
  | PreviewAgentText => 64 * kibibyte
  | PreviewImage => 20 * mebibyte
  | PreviewMediaBlob => 25 * mebibyte
}
pure def previewFits(kind: PreviewKind, contentBytes: int): bool =
  contentBytes >= 0 and contentBytes <= previewCapBytes(kind)
pure def rangeValid(r: ByteRangeAsk): bool =
  r.totalBytes > 0 and r.rangeStart >= 0 and r.rangeStart <= r.rangeEnd and r.rangeEnd < r.totalBytes
  and (r.rangeEnd - r.rangeStart + 1) <= rangeChunkMaxBytes
pure def abuseDownloadOutcome(abuseAsk: AbuseDownloadAsk): AbuseOutcome =
  if (abuseAsk.actor == ActorAutonomousAgent and abuseAsk.acknowledgeAbuse) DownloadRefusedAbuse
  else if (not(abuseAsk.abuseFlagged)) DownloadProceeds
  else if (abuseAsk.actor == ActorOwnerDirect and abuseAsk.acknowledgeAbuse) DownloadProceeds
  else DownloadNeedsOwnerAbuseConfirm
pure val rValues = Set(
  { rangeStart: 0, rangeEnd: 1023, totalBytes: 2048 },
  { rangeStart: 0, rangeEnd: 8388607, totalBytes: 16777216 },
  { rangeStart: 0, rangeEnd: 8388608, totalBytes: 16777216 },
  { rangeStart: 500, rangeEnd: 100, totalBytes: 2048 },
  { rangeStart: 0, rangeEnd: 2048, totalBytes: 2048 },
  { rangeStart: -1, rangeEnd: 10, totalBytes: 2048 })
pure val abuseAskValues = Set(
  { abuseFlagged: false, acknowledgeAbuse: false, actor: ActorOwnerDirect },
  { abuseFlagged: true, acknowledgeAbuse: false, actor: ActorOwnerDirect },
  { abuseFlagged: true, acknowledgeAbuse: true, actor: ActorOwnerDirect },
  { abuseFlagged: false, acknowledgeAbuse: false, actor: ActorAutonomousAgent },
  { abuseFlagged: true, acknowledgeAbuse: false, actor: ActorAutonomousAgent },
  { abuseFlagged: true, acknowledgeAbuse: true, actor: ActorAutonomousAgent })
pure val contentBytesValues = Set(-1, 0, 65536, 65537, 524288, 524289, 2097152, 2097153, 20971520, 20971521, 26214400, 26214401)
pure def lawValidRangeIsNonEmptyAndWithinSize(r: ByteRangeAsk): bool =
  rangeValid(r) implies (r.rangeStart >= 0 and r.rangeEnd >= r.rangeStart and r.rangeEnd < r.totalBytes and r.rangeEnd - r.rangeStart + 1 <= rangeChunkMaxBytes)
pure def lawAgentNeverSetsAcknowledgeAbuse(abuseFlagged: bool): bool =
  abuseDownloadOutcome({ abuseFlagged: abuseFlagged, acknowledgeAbuse: true, actor: ActorAutonomousAgent }) == DownloadRefusedAbuse
pure def lawAbuseFlaggedFileRequiresExplicitOwnerConfirmation(abuseAsk: AbuseDownloadAsk): bool =
  (abuseAsk.abuseFlagged and abuseDownloadOutcome(abuseAsk) == DownloadProceeds) implies (abuseAsk.actor == ActorOwnerDirect and abuseAsk.acknowledgeAbuse)
pure def lawPreviewNeverExceedsItsCap(kind: PreviewKind, contentBytes: int): bool =
  previewFits(kind, contentBytes) implies (contentBytes >= 0 and contentBytes <= previewCapBytes(kind))
```

### Workspace exports admit only matching MIME pairs and enforce Google's strict 10 MiB export cap

`GET /drive/v3/files/{id}/export?mimeType=...` converts native Google
Workspace documents into supported export formats: Docs to PDF, DOCX, plain
text, Markdown, HTML or ODT; Sheets to XLSX, PDF, CSV or TSV; Slides to PPTX,
PDF or plain text; Drawings to PNG, JPEG, SVG or PDF. An unsupported pair or
negative output size is refused `400 invalid_request`. Google enforces a hard 10 MiB output limit on
`files.export` (`exportSizeLimitExceeded`, which `Range` cannot bypass); any
`files.export` exceeding 10 MiB is refused `413 content_too_large` with reason
`export_size_limit_exceeded` so the
caller can fall back to Google's long-running `POST /drive/v3/files/{id}/download`
(`files.download`, returning a 24-hour `downloadUri` fetched server-side).
If that link returns a redirect, the worker validates the next URL and makes
one fresh GET without the original headers. It refuses another redirect.

```quint
type WorkspaceMime = MimeGoogleDoc | MimeGoogleSheet | MimeGoogleSlide | MimeGoogleDrawing | MimeBinaryFile
type ExportMime = ExportPdf | ExportDocx | ExportPlainText | ExportMarkdown | ExportHtml | ExportOdt | ExportXlsx | ExportCsv | ExportTsv | ExportPptx | ExportPng | ExportJpeg | ExportSvg
type ExportOutcome = ExportServed | ExportRefused({ refusal: Refusal })
pure val workspaceExportMaxBytes: int = 10 * mebibyte
pure def exportMimeAllowed(src: WorkspaceMime, target: ExportMime): bool = match src {
  | MimeGoogleDoc => Set(ExportPdf, ExportDocx, ExportPlainText, ExportMarkdown, ExportHtml, ExportOdt).contains(target)
  | MimeGoogleSheet => Set(ExportXlsx, ExportPdf, ExportCsv, ExportTsv).contains(target)
  | MimeGoogleSlide => Set(ExportPptx, ExportPdf, ExportPlainText).contains(target)
  | MimeGoogleDrawing => Set(ExportPng, ExportJpeg, ExportSvg, ExportPdf).contains(target)
  | MimeBinaryFile => false
}
pure def exportOutcome(src: WorkspaceMime, target: ExportMime, outputBytes: int): ExportOutcome =
  if (outputBytes < 0 or not(exportMimeAllowed(src, target))) ExportRefused({ refusal: refuse(InvalidRequest) })
  else if (outputBytes > workspaceExportMaxBytes) ExportRefused({ refusal: refuseFor(ContentTooLarge, ExportSizeLimitExceeded) })
  else ExportServed
pure val outputBytesValues = Set(-1, 0, 1024, 10485760, 10485761)
pure def lawExportTargetMustMatchWorkspaceType(src: WorkspaceMime, target: ExportMime, outputBytes: int): bool =
  exportOutcome(src, target, outputBytes) == ExportServed implies exportMimeAllowed(src, target)
pure def lawExportOverTenMibIsRefused(src: WorkspaceMime, target: ExportMime, outputBytes: int): bool =
  outputBytes > workspaceExportMaxBytes implies exportOutcome(src, target, outputBytes) != ExportServed
pure def lawExportOverageReasonIsExact(src: WorkspaceMime, target: ExportMime, outputBytes: int): bool =
  (exportOutcome(src, target, outputBytes) == ExportRefused({ refusal: refuseFor(ContentTooLarge, ExportSizeLimitExceeded) })) iff
    (exportMimeAllowed(src, target) and outputBytes > workspaceExportMaxBytes)
pure def lawNegativeExportSizeIsInvalid(src: WorkspaceMime, target: ExportMime, outputBytes: int): bool =
  outputBytes < 0 implies exportOutcome(src, target, outputBytes) == ExportRefused({ refusal: refuse(InvalidRequest) })
pure def lawBinaryFileCannotUseWorkspaceExport(target: ExportMime, outputBytes: int): bool =
  exportOutcome(MimeBinaryFile, target, outputBytes) != ExportServed
```

## Story: Upload files reliably via multipart or 256 KiB-aligned resumable chunks

> As an owner, I want small files uploaded in one multipart call and larger
> files uploaded through resumable sessions whose chunks obey Google's 256 KiB
> alignment and complete only when every byte has landed.

### Multipart uploads are bounded to 5 MiB, and resumable sessions advance monotonically by 256 KiB-aligned non-final chunks

Files up to 5 MiB (`5,242,880` bytes) may use `uploadType=multipart`. Files
above 5 MiB (up to the 512 MiB mobile/worker cap) must use
`uploadType=resumable` (`X-Upload-Content-Type`, `X-Upload-Content-Length`),
where every non-final `PUT` chunk is a positive multiple of 256 KiB
(`262,144` bytes) and at most 8 MiB per worker hop, while the final chunk
lands at `uploadedBytes + chunkBytes == totalBytes`. A resumable session
probes progress on interruption with `Content-Range: bytes */total`. Only a
resumable chunk or probe `PUT` handles `308 Resume Incomplete` as progress,
and only without a `Location` header. The worker never follows a redirect on
a `PUT`. The session never overruns `totalBytes` and completes only after
Google acknowledges all bytes with a returned `fileId`.

The sealed session binds the owner and organization to the exact Drive
link that opened it. Each chunk and progress probe must match that link
even if the caller omits the link time. A token without a complete binding
cannot resume an upload. The owner starts a new session after a reconnect.

```quint
type UploadMode = ModeMultipart | ModeResumable | ModeUploadRefused
type UploadPhase = UploadIdle | UploadOpen | UploadDone | UploadAborted
type ResumableUpload = { phase: UploadPhase, totalBytes: int, uploadedBytes: int, chunksSent: int, link: DriveLink, resultFileId: str }
pure val multipartMaxBytes: int = 5 * mebibyte
pure val resumableMaxBytes: int = 512 * mebibyte
pure val resumableChunkQuantum: int = 256 * kibibyte
pure val resumableChunkMax: int = 8 * mebibyte
pure def uploadModeFor(totalBytes: int): UploadMode =
  if (totalBytes <= 0 or totalBytes > resumableMaxBytes) ModeUploadRefused
  else if (totalBytes <= multipartMaxBytes) ModeMultipart
  else ModeResumable
pure def validResumableChunk(uploadedBytes: int, chunkBytes: int, totalBytes: int): bool =
  chunkBytes > 0 and chunkBytes <= resumableChunkMax
  and uploadedBytes >= 0 and uploadedBytes + chunkBytes <= totalBytes
  and (uploadedBytes + chunkBytes == totalBytes or chunkBytes % resumableChunkQuantum == 0)
pure val totalBytesValues = Set(0, 1024, 600000, 5242880, 5242881, 6000000, 536870912, 536870913)
pure val chunkBytesValues = Set(0, 1024, 75712, 100000, 262144, 524288, 8388609)
pure val resultFileIdValues = Set("", "file_1")
pure def lawMultipartNeverExceedsFiveMib(totalBytes: int): bool =
  uploadModeFor(totalBytes) == ModeMultipart implies (totalBytes > 0 and totalBytes <= multipartMaxBytes)
pure def lawNonFinalResumableChunkIsMultipleOf256Kib(totalBytes: int, chunkBytes: int): bool =
  (validResumableChunk(0, chunkBytes, totalBytes) and chunkBytes < totalBytes) implies (chunkBytes % resumableChunkQuantum == 0)
pure val initial: ResumableUpload = { phase: UploadIdle, totalBytes: 0, uploadedBytes: 0, chunksSent: 0, link: noDriveLink, resultFileId: "" }
pure def canBeginUpload(u: ResumableUpload, selected: DriveLink, totalBytes: int): bool =
  u.phase == UploadIdle and knownDriveLink(selected) and totalBytes > 0 and totalBytes <= resumableMaxBytes
pure def beginUpload(u: ResumableUpload, selected: DriveLink, totalBytes: int): ResumableUpload =
  { phase: UploadOpen, totalBytes: totalBytes, uploadedBytes: 0, chunksSent: 0, link: selected, resultFileId: "" }
pure def canAppendChunk(u: ResumableUpload, selected: DriveLink, chunkBytes: int): bool =
  u.phase == UploadOpen and matchesDriveLink(u.link, selected)
  and validResumableChunk(u.uploadedBytes, chunkBytes, u.totalBytes) and u.uploadedBytes + chunkBytes < u.totalBytes
pure def appendChunk(u: ResumableUpload, selected: DriveLink, chunkBytes: int): ResumableUpload =
  { ...u, uploadedBytes: u.uploadedBytes + chunkBytes, chunksSent: u.chunksSent + 1 }
pure def canFinishUpload(u: ResumableUpload, selected: DriveLink, chunkBytes: int, resultFileId: str): bool =
  u.phase == UploadOpen and matchesDriveLink(u.link, selected)
  and resultFileId != "" and validResumableChunk(u.uploadedBytes, chunkBytes, u.totalBytes) and u.uploadedBytes + chunkBytes == u.totalBytes
pure def finishUpload(u: ResumableUpload, selected: DriveLink, chunkBytes: int, resultFileId: str): ResumableUpload =
  { ...u, phase: UploadDone, uploadedBytes: u.totalBytes, chunksSent: u.chunksSent + 1, resultFileId: resultFileId }
pure def canAbortUpload(u: ResumableUpload): bool = u.phase == UploadOpen
pure def abortUpload(u: ResumableUpload): ResumableUpload = { ...u, phase: UploadAborted }
pure val weight_beginUpload = 4
pure val weight_appendChunk = 5
pure val weight_finishUpload = 5
pure def alwaysUploadWithinBounds(u: ResumableUpload): bool =
  u.totalBytes >= 0 and u.totalBytes <= resumableMaxBytes
  and u.uploadedBytes >= 0 and u.uploadedBytes <= u.totalBytes
  and u.chunksSent >= 0
  and (u.phase == UploadIdle implies (u.totalBytes == 0 and u.uploadedBytes == 0 and u.chunksSent == 0 and u.link == noDriveLink and u.resultFileId == ""))
  and (u.phase != UploadIdle implies (knownDriveLink(u.link) and u.totalBytes > 0))
  and ((u.phase == UploadDone) iff (u.resultFileId != ""))
  and (u.phase == UploadDone implies (u.uploadedBytes == u.totalBytes and u.chunksSent >= 1))
pure def alwaysOpenUploadProgressIsQuantumAligned(u: ResumableUpload): bool =
  u.phase == UploadOpen implies (u.uploadedBytes % resumableChunkQuantum == 0)
pure def stepUploadProgressNeverRewinds(before: ResumableUpload, after: ResumableUpload): bool =
  before.phase != UploadIdle implies (after.totalBytes == before.totalBytes and after.link == before.link and after.uploadedBytes >= before.uploadedBytes and after.chunksSent >= before.chunksSent)
pure def stepTerminalUploadIsFinal(before: ResumableUpload, after: ResumableUpload): bool =
  (before.phase == UploadDone or before.phase == UploadAborted) implies after == before
pure def sometimesMultiChunkUploadDone(u: ResumableUpload): bool = u.phase == UploadDone and u.chunksSent >= 2
pure def sometimesUploadAborted(u: ResumableUpload): bool = u.phase == UploadAborted
pure val eval_witness_sometimesMultiChunkUploadDone = (("beginUpload", firstDriveLink, 600000), ("appendChunk", firstDriveLink, 262144), ("appendChunk", firstDriveLink, 262144), ("finishUpload", firstDriveLink, 75712, "file_1"))
```

## Story: Edit Docs, Sheets and Slides safely with optimistic concurrency, bounds and SSRF protection

> As an owner, I want structured Docs, Sheets and Slides reads and edits to
> prevent silent overwrite conflicts, bound spreadsheet and thumbnail loads,
> and refuse unsafe external image URLs.

### Docs v1 and Slides v1 edits require native Workspace files and an exact requiredRevisionId

`GET /v1/documents/{id}` passes `includeTabsContent=true` so multi-tab
documents read completely. `POST /v1/documents/{id}:batchUpdate` and
`POST /v1/presentations/{id}:batchUpdate` are admitted only for native
`application/vnd.google-apps.document` and
`application/vnd.google-apps.presentation` files (raw `.docx`/`.pptx` files
must be converted via `files.copy` first, else `400 invalid_request`) and must
supply `writeControl.requiredRevisionId` from the revision the caller read.
When Google returns HTTP 400 `FAILED_PRECONDITION`, the cloud answers
`412 precondition_failed` so the client refreshes and reconciles instead of
silently overwriting newer edits.

```quint
type DocEditAsk = { docMime: WorkspaceMime, requiredRevisionId: str, currentRevisionId: str }
type DocEditOutcome = DocEditApplied | DocEditRefused({ refusal: Refusal })
pure def isRevisionCheckedWorkspaceMime(mime: WorkspaceMime): bool =
  mime == MimeGoogleDoc or mime == MimeGoogleSlide
pure def docEditOutcome(edit: DocEditAsk): DocEditOutcome =
  if (not(isRevisionCheckedWorkspaceMime(edit.docMime)) or edit.requiredRevisionId == "") DocEditRefused({ refusal: refuse(InvalidRequest) })
  else if (edit.requiredRevisionId != edit.currentRevisionId) DocEditRefused({ refusal: refuse(PreconditionFailed) })
  else DocEditApplied
pure val editValues = Set(
  { docMime: MimeGoogleDoc, requiredRevisionId: "rev1", currentRevisionId: "rev1" },
  { docMime: MimeGoogleDoc, requiredRevisionId: "rev1", currentRevisionId: "rev2" },
  { docMime: MimeGoogleSlide, requiredRevisionId: "rev1", currentRevisionId: "rev1" },
  { docMime: MimeGoogleSlide, requiredRevisionId: "rev1", currentRevisionId: "rev2" },
  { docMime: MimeGoogleDoc, requiredRevisionId: "", currentRevisionId: "rev1" },
  { docMime: MimeBinaryFile, requiredRevisionId: "rev1", currentRevisionId: "rev1" })
pure def lawDocEditRequiresNativeDocAndMatchingRevision(edit: DocEditAsk): bool =
  docEditOutcome(edit) == DocEditApplied iff (isRevisionCheckedWorkspaceMime(edit.docMime) and edit.requiredRevisionId != "" and edit.requiredRevisionId == edit.currentRevisionId)
pure def lawDocEditConflictReturnsPreconditionFailed(edit: DocEditAsk): bool =
  (isRevisionCheckedWorkspaceMime(edit.docMime) and edit.requiredRevisionId != "" and edit.requiredRevisionId != edit.currentRevisionId)
    implies docEditOutcome(edit) == DocEditRefused({ refusal: refuse(PreconditionFailed) })
```

### Sheets v4 reads bound explicit A1 windows, and Slides v1 thumbnails expire after thirty minutes

Sheets metadata reads (`spreadsheets.get` with `includeGridData=false`) may
omit ranges. Grid and value reads require explicit A1 ranges. A request may
contain up to 20 ranges, each bounded to 200 rows by 50 columns. All Sheets
reads, including metadata, share a 2 MiB response limit. Sheets writes
(`values.update`, `values.append`, `spreadsheets.batchUpdate`) bound payloads
to 2 MiB and accept only `USER_ENTERED` or `RAW` (Sheets v4 does not offer
`writeControl.requiredRevisionId`, whereas Slides v1 `batchUpdate` supports
`writeControl.requiredRevisionId` like Docs v1; Drive v3 has no `If-Match`/ETag
header so PlainText edits compare `headRevisionId` best-effort before
`PATCH /upload`; Drive `revisions.list` covers both binary and Workspace files
via `exportLinks`, with `keepForever` and `alt=media` binary-only, and Docs,
Sheets and Slides `batchUpdate` support anchored `insertComment` /
`addCommentReply`). Slides thumbnail URLs from `pages.getThumbnail` (`SMALL`
200px, `MEDIUM` 800px, `LARGE` 1600px) expire 30 minutes (`1,800,000` ms) after
issuance and work for any bearer of the URL as the original requester, so they
must be fetched server-side and cached as bytes rather than logged, stored as
durable URLs or passed to the agent.

```quint
type SheetValueInput = ValueUserEntered | ValueRaw
type SheetReadAsk = { explicitRange: bool, rows: int, cols: int, payloadBytes: int }
type SlideThumbSize = ThumbSmall | ThumbMedium | ThumbLarge
pure val sheetPageMaxRows: int = 200
pure val sheetPageMaxCols: int = 50
pure val sheetRangeMaxCount: int = 20
pure val sheetPayloadMaxBytes: int = 2 * mebibyte
pure val slideThumbTtlMs: Millis = 30 * millisPerMinute
pure def sheetRangesAllowed(includeGridData: bool, rangeCount: int): bool =
  rangeCount >= 0 and rangeCount <= sheetRangeMaxCount and (not(includeGridData) or rangeCount > 0)
pure def sheetReadAllowed(sheet: SheetReadAsk): bool =
  sheet.explicitRange and sheet.rows >= 1 and sheet.rows <= sheetPageMaxRows
  and sheet.cols >= 1 and sheet.cols <= sheetPageMaxCols
  and sheet.payloadBytes >= 0 and sheet.payloadBytes <= sheetPayloadMaxBytes
pure def sheetWritePayloadFits(payloadBytes: int): bool =
  payloadBytes >= 0 and payloadBytes <= sheetPayloadMaxBytes
pure def slideThumbFresh(issuedAt: Millis, nowAt: Millis): bool =
  issuedAt >= 0 and nowAt >= issuedAt and nowAt - issuedAt < slideThumbTtlMs
pure val sheetValues = Set(
  { explicitRange: true, rows: 200, cols: 50, payloadBytes: 2097152 },
  { explicitRange: false, rows: 10, cols: 10, payloadBytes: 100 },
  { explicitRange: true, rows: 201, cols: 10, payloadBytes: 100 },
  { explicitRange: true, rows: 10, cols: 51, payloadBytes: 100 },
  { explicitRange: true, rows: 10, cols: 10, payloadBytes: 2097153 })
pure val payloadBytesValues = Set(-1, 0, 1024, 2097152, 2097153)
pure val includeGridDataValues = Set(false, true)
pure val rangeCountValues = Set(-1, 0, 1, 20, 21)
pure val issuedAtValues = Set(0, 1000)
pure val nowAtValues = Set(0, 1000, 1800000, 1800999, 1801000)
pure def lawOnlyMetadataCanOmitSheetRanges(includeGridData: bool, rangeCount: int): bool =
  sheetRangesAllowed(includeGridData, rangeCount) implies (rangeCount <= sheetRangeMaxCount and (rangeCount == 0 implies not(includeGridData)))
pure def lawSheetReadMustBeBounded(sheet: SheetReadAsk): bool =
  sheetReadAllowed(sheet) implies (sheet.explicitRange and sheet.rows <= sheetPageMaxRows and sheet.cols <= sheetPageMaxCols and sheet.payloadBytes <= sheetPayloadMaxBytes)
pure def lawSlideThumbnailExpiresAfterThirtyMinutes(issuedAt: Millis, nowAt: Millis): bool =
  (issuedAt >= 0 and nowAt >= issuedAt + slideThumbTtlMs) implies not(slideThumbFresh(issuedAt, nowAt))
```

### External image URLs for Docs and Slides block SSRF and enforce Google's media limits

`insertInlineImage` (Docs) and `createImage` (Slides) accept an external image
URL only when it uses `https`, has a public host with no embedded credentials,
is neither a blocked host nor a private/RFC1918/loopback/link-local/metadata IP,
is at most 2,000 characters long, references a PNG, JPEG or GIF at most 50 MiB
and 25 megapixels, and never follows redirects. Because Google stores the
inserted URL in the document (`content_uri` / `source_url`) visible to all file
collaborators, any signed upload URL must name one object, expire quickly and
carry no reusable credential. A URL check alone can only validate the location.
The worker requires trusted evidence of the exact content's size, dimensions
and format. The current edit routes receive only caller-supplied JSON, so
they reject unverified image insertions, replacements and background fills
before contacting Google. The managed client rejects the entire batch before
submission and the assistant explains how to remove the image operation
before requesting approval. Both check nested fields, ignoring case and
underscores in field names. The worker never probes an arbitrary URL.

```quint
pure val externalImageFields: Set[str] = Set("insertinlineimage", "createimage", "replaceimage", "replaceallshapeswithimage", "stretchedpicturefill")
pure def requiresVerifiedImage(normalizedField: str): bool = externalImageFields.contains(normalizedField)
type ExternalImageLocation = {
  isHttps: bool,
  hasHost: bool,
  hasCredentials: bool,
  blockedHost: bool,
  privateIp: bool,
  urlUnits: int
}
type ExternalImageUrl = {
  isHttps: bool,
  hasHost: bool,
  hasCredentials: bool,
  blockedHost: bool,
  privateIp: bool,
  urlUnits: int,
  verifiedContent: bool,
  imageBytes: int,
  imageMegapixels: int,
  supportedFormat: bool
}
pure val externalImageUrlMaxUnits: int = 2000
pure val externalImageMaxBytes: int = 50 * mebibyte
pure val externalImageMaxMegapixels: int = 25
pure def externalImageLocationAllowed(location: ExternalImageLocation): bool =
  location.isHttps and location.hasHost and not(location.hasCredentials) and not(location.blockedHost) and not(location.privateIp)
  and location.urlUnits >= 1 and location.urlUnits <= externalImageUrlMaxUnits
pure def externalImageUrlAllowed(img: ExternalImageUrl): bool =
  img.verifiedContent and externalImageLocationAllowed({
    isHttps: img.isHttps, hasHost: img.hasHost, hasCredentials: img.hasCredentials,
    blockedHost: img.blockedHost, privateIp: img.privateIp, urlUnits: img.urlUnits
  })
  and img.imageBytes > 0 and img.imageBytes <= externalImageMaxBytes
  and img.imageMegapixels > 0 and img.imageMegapixels <= externalImageMaxMegapixels
  and img.supportedFormat
pure val safeImg: ExternalImageUrl = {
  isHttps: true, hasHost: true, hasCredentials: false, blockedHost: false, privateIp: false,
  urlUnits: 64, verifiedContent: true, imageBytes: 1048576, imageMegapixels: 4, supportedFormat: true
}
pure val imgValues = Set(
  safeImg,
  { ...safeImg, verifiedContent: false },
  { ...safeImg, isHttps: false },
  { ...safeImg, hasCredentials: true },
  { ...safeImg, blockedHost: true },
  { ...safeImg, privateIp: true },
  { ...safeImg, urlUnits: 2001 },
  { ...safeImg, imageBytes: 52428801 },
  { ...safeImg, imageMegapixels: 26 },
  { ...safeImg, supportedFormat: false })
pure def lawExternalImageRequiresVerifiedContent(img: ExternalImageUrl): bool =
  externalImageUrlAllowed(img) implies img.verifiedContent
pure def lawExternalImageBlocksPrivateIpAndNonHttps(img: ExternalImageUrl): bool =
  (not(img.isHttps) or img.privateIp or img.blockedHost or img.hasCredentials) implies not(externalImageUrlAllowed(img))
pure def lawExternalImageRespectsGoogleBounds(img: ExternalImageUrl): bool =
  externalImageUrlAllowed(img) implies (img.urlUnits <= externalImageUrlMaxUnits and img.imageBytes <= externalImageMaxBytes and img.imageMegapixels <= externalImageMaxMegapixels)
```

## Story: Manage Trash, Sharing and Rate Limits without accidental loss or abuse

> As an owner, I want permanent deletes, Shared Drive trash cleanup, sharing
> changes and Google 429 rate limits handled honestly so nothing is wiped or
> exposed silently.

### Permanent deletes and empty trash require explicit owner confirmation, and Shared Drive trash wipes require Organizer (canDeleteChildren) permission

Google's `DELETE /drive/v3/files/trash` (`files.emptyTrash`) empties My Drive
trash and also accepts a `driveId` parameter to empty a Shared Drive's trash
when the caller holds Organizer/Manager permission (`canDeleteChildren`).
Per-file permanent deletion (`files.delete` with `supportsAllDrives=true`) in a
Shared Drive likewise requires Organizer/Manager permission. Every permanent
delete or empty-trash call requires explicit owner confirmation.

```quint
type DriveSpace = SpaceMyDrive | SpaceSharedDrive
type TrashOp = OpEmptyTrash | OpDeleteFilePermanently
type SharedDriveRole = RoleSharedViewer | RoleSharedContributor | RoleSharedContentManager | RoleSharedOrganizer
type TrashRequest = { space: DriveSpace, trashOp: TrashOp, role: SharedDriveRole, ownerConfirmed: bool }
type TrashOutcome = TrashAllowed | TrashRefused({ refusal: Refusal })
pure def trashRequestOutcome(req: TrashRequest): TrashOutcome =
  if (not(req.ownerConfirmed)) TrashRefused({ refusal: refuse(AccessDenied) })
  else if (req.space == SpaceSharedDrive and req.role != RoleSharedOrganizer) TrashRefused({ refusal: refuse(AccessDenied) })
  else TrashAllowed
pure val reqValues = Set(
  { space: SpaceMyDrive, trashOp: OpEmptyTrash, role: RoleSharedViewer, ownerConfirmed: true },
  { space: SpaceMyDrive, trashOp: OpEmptyTrash, role: RoleSharedViewer, ownerConfirmed: false },
  { space: SpaceSharedDrive, trashOp: OpEmptyTrash, role: RoleSharedOrganizer, ownerConfirmed: true },
  { space: SpaceSharedDrive, trashOp: OpEmptyTrash, role: RoleSharedContentManager, ownerConfirmed: true },
  { space: SpaceSharedDrive, trashOp: OpDeleteFilePermanently, role: RoleSharedOrganizer, ownerConfirmed: true },
  { space: SpaceSharedDrive, trashOp: OpDeleteFilePermanently, role: RoleSharedContentManager, ownerConfirmed: true },
  { space: SpaceMyDrive, trashOp: OpDeleteFilePermanently, role: RoleSharedViewer, ownerConfirmed: true })
pure def lawSharedDriveTrashWipeRequiresOrganizer(req: TrashRequest): bool =
  (req.space == SpaceSharedDrive and req.role != RoleSharedOrganizer) implies trashRequestOutcome(req) != TrashAllowed
pure def lawPermanentWipeRequiresOwnerConfirmation(req: TrashRequest): bool =
  not(req.ownerConfirmed) implies trashRequestOutcome(req) != TrashAllowed
```

### Sharing validates permission targets by type and requires explicit owner confirmation for public or external shares

`permissions.create` and `permissions.update` enforce target-field alignment:
`user` and `group` require an `emailAddress`, `domain` requires a `domain`, and
`anyone` requires neither and is always marked public. `anyone` cannot take
the `organizer` or `fileOrganizer` role; such a request returns
`400 invalid_request`. Granting `anyone`
(public link) or sharing to an external recipient always requires explicit
owner confirmation. An otherwise valid public or external share without
confirmation is refused with `403 access_denied`.
Neither operation transfers ownership. A request for the `owner` role returns
`400 invalid_request` for every target, even with confirmation.

```quint
type PermissionType = PermUser | PermGroup | PermDomain | PermAnyone
type PermissionRole = PermReader | PermCommenter | PermWriter | PermFileOrganizer | PermOrganizer | PermOwner
type PermissionAsk = { permType: PermissionType, permRole: PermissionRole, hasEmail: bool, hasDomain: bool, externalRecipient: bool, ownerConfirmed: bool }
type PermissionOutcome = PermissionAllowed | PermissionRefused({ refusal: Refusal })
pure def permissionShapeValid(perm: PermissionAsk): bool = {
  val pt = perm.permType
  if (perm.permRole == PermOwner) false
  else match pt {
    | PermUser => perm.hasEmail and not(perm.hasDomain)
    | PermGroup => perm.hasEmail and not(perm.hasDomain)
    | PermDomain => perm.hasDomain and not(perm.hasEmail)
    | PermAnyone => not(perm.hasEmail) and not(perm.hasDomain) and perm.permRole != PermOrganizer and perm.permRole != PermFileOrganizer
  }
}
pure def isHighRiskShare(perm: PermissionAsk): bool =
  perm.permType == PermAnyone or perm.externalRecipient
pure def permissionOutcome(perm: PermissionAsk): PermissionOutcome =
  if (not(permissionShapeValid(perm))) PermissionRefused({ refusal: refuse(InvalidRequest) })
  else if (isHighRiskShare(perm) and not(perm.ownerConfirmed)) PermissionRefused({ refusal: refuse(AccessDenied) })
  else PermissionAllowed
pure val permValues = Set(
  { permType: PermUser, permRole: PermReader, hasEmail: true, hasDomain: false, externalRecipient: true, ownerConfirmed: true },
  { permType: PermUser, permRole: PermWriter, hasEmail: true, hasDomain: false, externalRecipient: true, ownerConfirmed: false },
  { permType: PermUser, permRole: PermReader, hasEmail: false, hasDomain: false, externalRecipient: false, ownerConfirmed: true },
  { permType: PermDomain, permRole: PermReader, hasEmail: false, hasDomain: true, externalRecipient: false, ownerConfirmed: true },
  { permType: PermAnyone, permRole: PermReader, hasEmail: false, hasDomain: false, externalRecipient: true, ownerConfirmed: true },
  { permType: PermAnyone, permRole: PermReader, hasEmail: false, hasDomain: false, externalRecipient: true, ownerConfirmed: false },
  { permType: PermUser, permRole: PermOwner, hasEmail: true, hasDomain: false, externalRecipient: false, ownerConfirmed: true },
  { permType: PermGroup, permRole: PermOwner, hasEmail: true, hasDomain: false, externalRecipient: false, ownerConfirmed: true },
  { permType: PermDomain, permRole: PermOwner, hasEmail: false, hasDomain: true, externalRecipient: false, ownerConfirmed: true },
  { permType: PermAnyone, permRole: PermOwner, hasEmail: false, hasDomain: false, externalRecipient: true, ownerConfirmed: true })
pure def lawSharingCannotTransferOwnership(perm: PermissionAsk): bool =
  perm.permRole == PermOwner implies permissionOutcome(perm) != PermissionAllowed
pure def lawPublicShareRequiresExplicitOwnerConfirmation(perm: PermissionAsk): bool =
  (perm.permType == PermAnyone and not(perm.ownerConfirmed)) implies permissionOutcome(perm) != PermissionAllowed
pure def lawExternalShareRequiresExplicitOwnerConfirmation(perm: PermissionAsk): bool =
  (perm.externalRecipient and not(perm.ownerConfirmed)) implies permissionOutcome(perm) != PermissionAllowed
pure def lawPermissionTargetMatchesType(perm: PermissionAsk): bool =
  permissionOutcome(perm) == PermissionAllowed implies permissionShapeValid(perm)
```

### HTTP 429 and transient 503 responses back off exponentially up to a bounded retry limit

Google Drive and Sheets APIs enforce per-user rate limits (including Sheets'
60 writes/min/user ceiling). Only HTTP 429 and 503 responses are eligible for
upstream backoff, and mutating calls are retried only when guarded by an
idempotency key or exact revision check. Backoff steps double from 1 second to
16 seconds across at most 5 retries (`1000`, `2000`, `4000`, `8000`, `16000` ms)
and then surface `429 rate_limited` (reason `provider_rate_limited`) or
`503 provider_unavailable` with a `Retry-After` time.

```quint
pure val driveBackoffSteps: List[Millis] = List(1000, 2000, 4000, 8000, 16000)
pure val driveBackoffMaxAttempts: int = 5
pure val driveBackoffMaxMs: Millis = 16000
pure def driveStatusRetryable(httpStatus: int): bool = httpStatus == 429 or httpStatus == 503
pure def driveRetryDelay(httpStatus: int, attempt: int, idempotentOrRead: bool): Millis =
  if (not(driveStatusRetryable(httpStatus)) or not(idempotentOrRead) or attempt < 0 or attempt >= driveBackoffMaxAttempts) 0
  else driveBackoffSteps.nthOr(attempt, driveBackoffMaxMs)
pure val httpStatusValues = Set(200, 400, 403, 404, 412, 429, 500, 503)
pure val attemptValues = Set(-1, 0, 1, 2, 3, 4, 5)
pure def lawBackoffIsBoundedAndOnlyForRetryableCalls(httpStatus: int, attempt: int, idempotentOrRead: bool): bool = {
  val delay = driveRetryDelay(httpStatus, attempt, idempotentOrRead)
  (delay > 0) iff (driveStatusRetryable(httpStatus) and idempotentOrRead and attempt >= 0 and attempt < driveBackoffMaxAttempts)
  and delay <= driveBackoffMaxMs
}
pure def lawUnguardedMutationNeverRetries(httpStatus: int, attempt: int): bool =
  driveRetryDelay(httpStatus, attempt, false) == 0
```

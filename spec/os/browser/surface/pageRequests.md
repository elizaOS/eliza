# Browser surface page requests

A website on a native surface can ask the person for something: a
JavaScript dialog, a file, a site permission (camera, microphone,
location), a download, another app for a link, or a full browser for a
sign-in page that refuses embedded WebViews. The person can also take the
page itself to a full browser. The surface holds each request
under an id, reports it to the app's renderer and waits for the answer.
[Surface lifecycle](./lifecycle.md) owns the surfaces; this spec wraps its
commands so that each also ends what it no longer lets a page ask. The
shell keeps the WebView's callbacks under the request ids.

## Story: Answer what a page asks, once, only while it is mine

> As the person, I want a website's question held only while its page is
> one I can answer, answered once by me, and never answered yes for me.

### A request is held only on a surface created to answer requests, and only while the page may ask it

Without `answersRequests` the platform default applies at once: nothing is
held. A dialog, a file request and a site permission need the page shown
and running; a download needs it shown; a tapped other-app link and a
refused sign-in page need neither. At most
`maxWaiting` dialogs and `maxWaiting` site permissions wait per page; more
are dismissed. A new window waits under its own option (the last story).
A file request, a download, a link and a sign-in page wait
one at a time per page: a newer one ends the older. Request ids come from
one counter, so a stale or repeated answer finds nothing. Only a held
request is reported (`dialogRequested`, `fileChooserRequested`,
`sitePermissionRequested`, `downloadRequested`, `externalLinkRequested`,
`identityProviderRequested`).

```quint
import lifecycle as L from "./lifecycle"
type RequestKind = Dialog | FileChoice | SitePermission | Download | OtherApp | BlockedSignIn | NewWindow
type PermissionAnswer = Granted | Denied | AndroidRefused | Ended
type RequestStatus = Waiting | PickerOpen | AskingAndroid | Saving | DialogAccepted | DialogCancelled | FilesGiven | NoFiles
  | PermissionAnswered({ answer: PermissionAnswer }) | Saved | SaveFailed | Dispatched | NoHandler | Claimed | Dismissed
type PageRequest = { id: int, surface: str, gen: int, kind: RequestKind, status: RequestStatus }
type Picker = PickerIdle | PickerFor({ request: int })
type OpenBrowser = { surface: str, gen: int }
type OtherBrowser = NoOtherBrowser | OpensAsItsOwnApp | OpensBesideTheApp
type PageRequests = { host: L::SurfaceHost, requests: List[PageRequest], issued: int, picker: Picker, browsers: List[OpenBrowser] }
type PageNotice = Asked({ surface: str, request: int, kind: RequestKind }) | PermissionWithdrawn({ surface: str, request: int })
  | Started({ surface: str, href: str }) | DownloadFinished({ surface: str, request: int, saved: bool })
  | BrowserOpened({ surface: str, href: str, reportsClosing: bool }) | BrowserClosed({ surface: str })
type PageChange = { state: PageRequests, out: List[PageNotice] }
pure val initial: PageRequests = { host: L::initial, requests: List(), issued: 0, picker: PickerIdle, browsers: List() }
pure val maxWaiting = 4
pure def active(st: RequestStatus): bool = st == Waiting or st == PickerOpen or st == AskingAndroid
pure def shownOnly(kind: RequestKind): bool = kind != OtherApp and kind != BlockedSignIn and kind != NewWindow
pure def pauseRefuses(kind: RequestKind): bool = kind == Dialog or kind == FileChoice or kind == SitePermission or kind == NewWindow
pure def oneAtATime(kind: RequestKind): bool = kind != Dialog and kind != SitePermission and kind != NewWindow
pure def ended(kind: RequestKind): RequestStatus =
  if (kind == Dialog) DialogCancelled else if (kind == FileChoice) NoFiles
  else if (kind == SitePermission) PermissionAnswered({ answer: Ended }) else Dismissed
pure def allowedOn(x: L::NativeSurface, kind: RequestKind): bool =
  (if (kind == NewWindow) x.policy.childWindows else x.policy.answersRequests) and (shownOnly(kind) implies x.presented) and (kind == Dialog implies not(x.paused))
pure def mayHold(host: L::SurfaceHost, r: PageRequest): bool = host.surfaces.some(x => x.id == r.surface and x.gen == r.gen and allowedOn(x, r.kind))
pure def canPageAsks(s: PageRequests, id: str, kind: RequestKind): bool = kind != NewWindow and L::hasSurface(s.host, id)
pure def pageAsks(s: PageRequests, id: str, kind: RequestKind): PageChange = {
  val gen = genOf(s.host, id)
  val waiting = s.requests.select(r => r.gen == gen and r.kind == kind and active(r.status)).length()
  val held = s.host.surfaces.some(x => x.id == id and x.gen == gen and allowedOn(x, kind) and not(pauseRefuses(kind) and x.paused)) and
    (oneAtATime(kind) or waiting < maxWaiting)
  val replaced = s.requests.listMap(r => if (held and oneAtATime(kind) and r.gen == gen and r.kind == kind and active(r.status)) { ...r, status: ended(r.kind) } else r)
  { state: { ...s, issued: s.issued + 1, requests: replaced.append({ id: s.issued + 1, surface: id, gen: gen, kind: kind, status: if (held) Waiting else ended(kind) }) },
    out: if (held) List(Asked({ surface: id, request: s.issued + 1, kind: kind })) else List() }
}
pure def alwaysHeldRequestsAreOnSurfacesThatMayHoldThem(s: PageRequests): bool = s.requests.every(r => active(r.status) implies mayHold(s.host, r))
pure def alwaysRequestIdsAreIssuedOnce(s: PageRequests): bool =
  s.issued >= 0 and s.requests.every(a => a.id >= 1 and a.id <= s.issued and s.requests.every(b => a.id == b.id implies a == b))
pure def alwaysOneAtATimeKindsWaitAlone(s: PageRequests): bool = s.requests.every(a => s.requests.every(b =>
  a.id == b.id or not(oneAtATime(a.kind) and a.kind == b.kind and a.gen == b.gen and active(a.status) and active(b.status))))
pure def stepOnlyAHeldRequestIsReported(before: PageRequests, via: str, after: PageRequests, out: List[PageNotice]): bool =
  out.every(n => match n {
    | Asked(a) => after.requests.some(r => r.id == a.request and r.status == Waiting) and not(before.requests.some(r => r.id == a.request))
    | _ => true
  })
pure val realmValues: Set[L::Realm] = Set(L::appRealm)
pure val idValues = Set("t1", "t2")
pure val policyValues: Set[L::SurfacePolicy] = Set(L::keyedPolicy).union(Set({ ...L::keyedPolicy, answersRequests: false }))
pure val isolatedRendererValues = Set(true)
pure val multiProfileValues = Set(true)
pure val requestValues = Set(1, 2, 3)
pure val weight_pageAsks = 4
pure def sometimesAskedOnASurfaceThatDoesNotAnswer(s: PageRequests): bool =
  s.requests.some(r => s.host.surfaces.some(x => x.gen == r.gen and not(x.policy.answersRequests)))
pure def sometimesNewerSignInReplacedOlder(s: PageRequests): bool =
  s.requests.some(a => a.kind == BlockedSignIn and a.status == Dismissed and s.requests.some(b => b.kind == BlockedSignIn and b.gen == a.gen and b.status == Waiting))
```

### Each request is answered once, by its id, while it is held, and every outcome is its own answer or an ending that gives the page nothing

An answer names the owner's live realm, the surface and a held request of
that kind; anything else is refused and changes nothing. An ending (page
start, hiding, pausing, closing, withdrawal, a newer request) cancels: no
dialog result, no file, no permission, nothing dispatched.

```quint
pure def waitingOn(s: PageRequests, realm: L::Realm, id: str, request: int, kind: RequestKind): bool =
  L::owns(s.host, realm, id) and s.requests.some(r => r.id == request and r.surface == id and r.kind == kind and r.status == Waiting)
pure def setStatus(request: int, s: PageRequests, st: RequestStatus): PageRequests =
  { ...s, requests: s.requests.listMap(r => if (r.id == request) { ...r, status: st } else r) }
pure def canAnswerDialog(s: PageRequests, realm: L::Realm, id: str, request: int, accept: bool): bool = waitingOn(s, realm, id, request, Dialog)
pure def answerDialog(s: PageRequests, realm: L::Realm, id: str, request: int, accept: bool): PageRequests =
  setStatus(request, s, if (accept) DialogAccepted else DialogCancelled)
pure def answerStep(via: str, kind: RequestKind, was: RequestStatus, now: RequestStatus): bool =
  (via == "answerDialog" and kind == Dialog and was == Waiting and (now == DialogAccepted or now == DialogCancelled)) or
  (via == "answerFileChooser" and kind == FileChoice and was == Waiting and (now == PickerOpen or now == NoFiles)) or
  (via == "pickerReturned" and kind == FileChoice and was == PickerOpen and (now == FilesGiven or now == NoFiles)) or
  (via == "answerSitePermission" and kind == SitePermission and was == Waiting and (now == AskingAndroid or now == PermissionAnswered({ answer: Denied }))) or
  (via == "androidAnswered" and kind == SitePermission and was == AskingAndroid and
    (now == PermissionAnswered({ answer: Granted }) or now == PermissionAnswered({ answer: AndroidRefused }) or now == PermissionAnswered({ answer: Ended }))) or
  (via == "saveDownload" and kind == Download and was == Waiting and now == Saving) or
  (via == "downloadFinished" and kind == Download and was == Saving and (now == Saved or now == SaveFailed)) or
  (via == "openExternalLink" and kind == OtherApp and was == Waiting and (now == Dispatched or now == NoHandler)) or
  (via == "openIdentityProvider" and kind == BlockedSignIn and was == Waiting and (now == Dispatched or now == NoHandler)) or
  (via == "claimWindow" and kind == NewWindow and was == Waiting and now == Claimed)
pure def stepEveryOutcomeIsItsAnswerOrAnEnding(before: PageRequests, via: str, after: PageRequests): bool =
  after.requests.every(r => before.requests.includes(r) or
    ((via == "pageAsks" or via == "pageOpensWindow") and r.id == after.issued and (r.status == Waiting or r.status == ended(r.kind))) or
    before.requests.some(b => b.id == r.id and b.surface == r.surface and b.gen == r.gen and b.kind == r.kind and
      (answerStep(via, r.kind, b.status, r.status) or ((active(b.status) or saveStops(after.host, b)) and r.status == ended(r.kind)))))
pure def stepRequestsAreNeverForgotten(before: PageRequests, after: PageRequests): bool =
  before.requests.every(b => after.requests.some(r => r.id == b.id))
pure def sometimesDialogAccepted(s: PageRequests): bool = s.requests.some(r => r.status == DialogAccepted)
```

### A page start ends everything its page asked and reports each withdrawn permission before the start

When the page starts a new document, every request it holds ends, the
other-app link and sign-in page included. Every site permission that ends
without an answer, by a page start, hiding, closing or the page itself
(`withdrawSitePermission`), is reported `sitePermissionWithdrawn`; a page
start reports them before `pageStarted`, so the renderer closes those
prompts before it hears of the new page.

```quint
pure def withdrawn(gone: List[PageRequest]): List[PageNotice] =
  gone.select(r => r.kind == SitePermission).listMap(r => PermissionWithdrawn({ surface: r.surface, request: r.id }))
pure def onPage(host: L::SurfaceHost, id: str, r: PageRequest): bool = active(r.status) and host.surfaces.some(x => x.id == id and x.gen == r.gen)
pure def canPageStarted(s: PageRequests, id: str, href: str): bool = L::canPageStarted(s.host, id, href)
pure def pageStarted(s: PageRequests, id: str, href: str): PageChange =
  { state: { ...s, host: L::pageStarted(s.host, id, href), requests: s.requests.listMap(r => if (onPage(s.host, id, r)) { ...r, status: ended(r.kind) } else r) },
    out: withdrawn(s.requests.select(r => onPage(s.host, id, r))).append(Started({ surface: id, href: href })) }
pure def canWithdrawSitePermission(s: PageRequests, request: int): bool =
  s.requests.some(r => r.id == request and r.kind == SitePermission and active(r.status))
pure def withdrawSitePermission(s: PageRequests, request: int): PageChange =
  { state: setStatus(request, s, PermissionAnswered({ answer: Ended })), out: withdrawn(s.requests.select(r => r.id == request)) }
pure def isStarted(n: PageNotice): bool = match n { | Started(x) => true | _ => false }
pure def isWithdrawal(n: PageNotice): bool = match n { | PermissionWithdrawn(x) => true | _ => false }
pure def stepEndedPermissionsAreWithdrawnBeforeTheStart(before: PageRequests, via: str, after: PageRequests, out: List[PageNotice]): bool = {
  val gone = after.requests.select(r => r.status == PermissionAnswered({ answer: Ended }) and before.requests.some(b => b.id == r.id and active(b.status)))
  val final = out.nthOr(out.length() - 1, Asked({ surface: "", request: 0, kind: Dialog }))
  out.select(n => isWithdrawal(n)) == (if (via == "androidAnswered") List() else withdrawn(gone)) and
    (via == "pageStarted" implies out.length() > 0 and isStarted(final))
}
pure def sometimesStartEndedAHandoff(s: PageRequests): bool =
  s.requests.some(r => r.kind == OtherApp and r.status == Dismissed and s.host.surfaces.some(x => x.gen == r.gen and x.policy.answersRequests) and
    not(s.requests.some(b => b.kind == OtherApp and b.gen == r.gen and b.id > r.id)))
```

### Hiding ends what only the shown page may ask, pausing ends its dialogs, and closing ends everything

Each wrapped lifecycle command applies, then ends every held request the
surface may no longer hold. Presenting one
surface hides its owner's others, and reconciling hides every surface of
the owner: their dialogs, file requests, site permissions and downloads
end, while a held other-app link or sign-in page stays until a page start,
a newer one or the answer. Pausing cancels dialogs only: a held file
request or permission stays, since the system picker or Android's own
permission dialog may be what covers the page. Destroying a surface ends
all it holds, and stops a download still saving from it.

```quint
pure def endsOn(host: L::SurfaceHost, r: PageRequest): bool = active(r.status) and not(mayHold(host, r))
pure def endUnheld(host: L::SurfaceHost, s: PageRequests): PageChange =
  { state: { ...s, host: host, requests: s.requests.listMap(r => if (endsOn(host, r) or saveStops(host, r)) { ...r, status: ended(r.kind) } else r) },
    out: withdrawn(s.requests.select(r => endsOn(host, r))) }
pure def canLearnSupport(s: PageRequests): bool = L::canLearnSupport(s.host)
pure def learnSupport(s: PageRequests, isolatedRenderer: bool, multiProfile: bool): PageChange = endUnheld(L::learnSupport(s.host, isolatedRenderer, multiProfile), s)
pure def canReconcileOwner(s: PageRequests, realm: L::Realm, desiredIds: Set[str]): bool = L::canReconcileOwner(s.host, realm, desiredIds)
pure def reconcileOwner(s: PageRequests, realm: L::Realm, desiredIds: Set[str]): PageChange = endUnheld(L::reconcileOwner(s.host, realm, desiredIds), s)
pure def canCreateSurface(s: PageRequests, realm: L::Realm, id: str, policy: L::SurfacePolicy, url: str): bool = L::canCreateSurface(s.host, realm, id, policy, url)
pure def createSurface(s: PageRequests, realm: L::Realm, id: str, policy: L::SurfacePolicy, url: str): PageChange = endUnheld(L::createSurface(s.host, realm, id, policy, url), s)
pure def canPresentSurface(s: PageRequests, realm: L::Realm, id: str): bool = L::canPresentSurface(s.host, realm, id)
pure def presentSurface(s: PageRequests, realm: L::Realm, id: str): PageChange = endUnheld(L::presentSurface(s.host, realm, id), s)
pure def canPauseSurface(s: PageRequests, realm: L::Realm, id: str): bool = L::canPauseSurface(s.host, realm, id)
pure def pauseSurface(s: PageRequests, realm: L::Realm, id: str): PageChange = endUnheld(L::pauseSurface(s.host, realm, id), s)
pure def canResumeSurface(s: PageRequests, realm: L::Realm, id: str): bool = L::canResumeSurface(s.host, realm, id)
pure def resumeSurface(s: PageRequests, realm: L::Realm, id: str): PageChange = endUnheld(L::resumeSurface(s.host, realm, id), s)
pure def canDestroySurface(s: PageRequests, realm: L::Realm, id: str): bool = L::canDestroySurface(s.host, realm, id)
pure def destroySurface(s: PageRequests, realm: L::Realm, id: str): PageChange = endUnheld(L::destroySurface(s.host, realm, id), s)
pure def sometimesSignInKeptWhileHidden(s: PageRequests): bool =
  s.requests.some(r => r.kind == BlockedSignIn and r.status == Waiting and s.host.surfaces.some(x => x.gen == r.gen and not(x.presented)))
pure def sometimesPermissionKeptWhilePaused(s: PageRequests): bool =
  s.requests.some(r => r.kind == SitePermission and active(r.status) and s.host.surfaces.some(x => x.gen == r.gen and x.paused))
```

## Story: Let a site have the device, my files or a download only as I choose

> As the person, I want a website to get a device permission, a file or a
> download only when I said yes, and Android too where it decides.

### A site permission is never remembered, and is granted only by my grant and then Android's

A deny answers `Denied` at once. A grant asks Android for any runtime
permission the app still lacks; `androidAnswered` then settles `Granted`
when Android allows every kind (or the app held them), `AndroidRefused`
when one is missing, `Ended` when Android could not ask. Only `Granted`
gives the page anything, and nothing is kept between requests. A page
start, hiding or closing while Android asks ends the request for good.

```quint
type AndroidReply = AndroidAllows | AndroidRefuses | AndroidCannotAsk
pure def canAnswerSitePermission(s: PageRequests, realm: L::Realm, id: str, request: int, grant: bool): bool = waitingOn(s, realm, id, request, SitePermission)
pure def answerSitePermission(s: PageRequests, realm: L::Realm, id: str, request: int, grant: bool): PageRequests =
  setStatus(request, s, if (grant) AskingAndroid else PermissionAnswered({ answer: Denied }))
pure def canAndroidAnswered(s: PageRequests, request: int): bool = s.requests.some(r => r.id == request and r.status == AskingAndroid)
pure def androidAnswered(s: PageRequests, request: int, reply: AndroidReply): PageRequests =
  setStatus(request, s, PermissionAnswered({ answer: if (reply == AndroidAllows) Granted else if (reply == AndroidRefuses) AndroidRefused else Ended }))
pure def fitsKind(kind: RequestKind, st: RequestStatus): bool = match st {
  | Waiting => true | DialogAccepted => kind == Dialog | DialogCancelled => kind == Dialog
  | PickerOpen => kind == FileChoice | FilesGiven => kind == FileChoice | NoFiles => kind == FileChoice
  | AskingAndroid => kind == SitePermission | PermissionAnswered(a) => kind == SitePermission
  | Saving => kind == Download | Saved => kind == Download | SaveFailed => kind == Download
  | Dispatched => kind == OtherApp or kind == BlockedSignIn | NoHandler => kind == OtherApp or kind == BlockedSignIn | Claimed => kind == NewWindow | Dismissed => kind == Download or not(shownOnly(kind))
}
pure def alwaysOutcomeFitsItsKind(s: PageRequests): bool = s.requests.every(r => fitsKind(r.kind, r.status))
pure def stepGrantFollowsMyGrantAndAndroid(before: PageRequests, via: str, after: PageRequests): bool =
  after.requests.every(r => r.status != PermissionAnswered({ answer: Granted }) or before.requests.includes(r) or
    (via == "androidAnswered" and before.requests.some(b => b.id == r.id and b.status == AskingAndroid)))
pure def sometimesSitePermissionGranted(s: PageRequests): bool = s.requests.some(r => r.status == PermissionAnswered({ answer: Granted }))
pure def sometimesAndroidRefused(s: PageRequests): bool = s.requests.some(r => r.status == PermissionAnswered({ answer: AndroidRefused }))
```

### A file request opens the system picker only when I choose, the page gets only files I pick, and a busy picker keeps the request

`answerFileChooser` with open shows Android's document picker; without
it the page gets no file. One picker serves the app: while it is open,
opening another is refused (`FILE_CHOOSER_BUSY`) and that request stays
held. The picked files reach the page only if its request is still held.

```quint
pure def pickerRequest(p: Picker): int = match p { | PickerFor(f) => f.request | PickerIdle => 0 }
pure def canAnswerFileChooser(s: PageRequests, realm: L::Realm, id: str, request: int, open: bool): bool =
  waitingOn(s, realm, id, request, FileChoice) and not(open and s.picker != PickerIdle)
pure def answerFileChooser(s: PageRequests, realm: L::Realm, id: str, request: int, open: bool): PageRequests =
  if (open) { ...setStatus(request, s, PickerOpen), picker: PickerFor({ request: request }) } else setStatus(request, s, NoFiles)
pure def canPickerReturned(s: PageRequests, picked: bool): bool = s.picker != PickerIdle
pure def pickerReturned(s: PageRequests, picked: bool): PageRequests =
  { ...s, picker: PickerIdle, requests: s.requests.listMap(r =>
    if (r.id == pickerRequest(s.picker) and r.status == PickerOpen) { ...r, status: if (picked) FilesGiven else NoFiles } else r) }
pure def alwaysAnOpenPickerServesItsRequest(s: PageRequests): bool =
  s.requests.every(r => r.status == PickerOpen implies s.picker == PickerFor({ request: r.id }))
pure def sometimesBusyPickerKeepsARequest(s: PageRequests): bool =
  s.picker != PickerIdle and s.requests.some(r => r.kind == FileChoice and r.status == Waiting)
pure def sometimesFilesGiven(s: PageRequests): bool = s.requests.some(r => r.status == FilesGiven)
```

### A download is saved only after I chose Save and the host published the file

Nothing is fetched when the page asks. `saveDownload` on a held download
starts the host's copy into Downloads with the surface's own cookie for
the page's origin; it is no longer held, so a page start or hiding does
not stop it. `downloadFinished` reports `saved` only after the file was
published, else `failed`, and only while the surface still exists.

```quint
pure def canSaveDownload(s: PageRequests, realm: L::Realm, id: str, request: int): bool = waitingOn(s, realm, id, request, Download)
pure def saveDownload(s: PageRequests, realm: L::Realm, id: str, request: int): PageRequests = setStatus(request, s, Saving)
pure def canDownloadFinished(s: PageRequests, request: int, published: bool): bool = s.requests.some(r => r.id == request and r.status == Saving)
pure def downloadFinished(s: PageRequests, request: int, published: bool): PageChange =
  { state: setStatus(request, s, if (published) Saved else SaveFailed),
    out: s.requests.select(r => r.id == request and s.host.surfaces.some(x => x.id == r.surface and x.gen == r.gen))
      .listMap(r => DownloadFinished({ surface: r.surface, request: r.id, saved: published })) }
pure def sometimesDownloadSaved(s: PageRequests): bool = s.requests.some(r => r.status == Saved)
```

### A save stops unpublished once its surface is closed, so its cookie is not sent again and no file lands unreported

Only an https address or an inline `data:` file is saved; `saveDownload`
refuses any other address (`DOWNLOAD_UNSUPPORTED`) before anything is
fetched. A save still running when its surface is destroyed, replaced or
closed by a purge of its profile's sign-ins stops before the file is
published: the site's cookie is not sent again, no file lands in
Downloads, and the request ends dismissed, so `downloadFinished` finds
nothing to report. A page start or hiding the surface does not stop it.

```quint
pure def saveStops(host: L::SurfaceHost, r: PageRequest): bool =
  r.status == Saving and not(host.surfaces.some(x => x.id == r.surface and x.gen == r.gen))
pure def alwaysASaveRunsOnlyWhileItsSurfaceIsOpen(s: PageRequests): bool =
  s.requests.every(r => r.status == Saving implies s.host.surfaces.some(x => x.id == r.surface and x.gen == r.gen))
```

## Story: Leave the page for another app or a full browser only when I choose

> As the person, I want a link I tapped to open its app, and a website
> whose sign-in refuses embedded browsers, or that will not work here, to
> open in my full browser, only when I say so.

### Another app opens only for the held link I tapped, and for a refused sign-in page the website that asked opens in a full browser only when I choose

`openExternalLink` opens the held link with a fresh intent that only
reviews (dial, compose or view; it never calls or sends by itself). The
request for a refused sign-in page, asked before anything is sent to the
provider, says whether the device has another browser
(`browserAvailable`), whether I tapped for it (`userGesture`), and which
page would open (`openUrl`). `openIdentityProvider` opens that page in the
person's other browser, with its own storage: the website that asked, never
the provider's own address, since a sign-in finished there would return to
a website that never started it. That website is the one the app asked for
while its load is still under way (at its secure address, when it was tried
there), and otherwise the page shown: a load that ended without a page, a
move within the page, a leave-page dialog I refused and a link I tapped all
leave it to the page shown. An address the app itself asked for is the
website when it is a sign-in page. `openUrl` is null when that page cannot
be opened; opening it is then refused (`PAGE_NOT_OPENABLE`) and the request
stays held. Either settles `Dispatched`, or
`NoHandler` when nothing can open it (`EXTERNAL_APP_UNAVAILABLE`,
`IDENTITY_BROWSER_UNAVAILABLE`); the page stays where it is.

```quint
pure def canOpenExternalLink(s: PageRequests, realm: L::Realm, id: str, request: int, found: bool): bool = waitingOn(s, realm, id, request, OtherApp)
pure def openExternalLink(s: PageRequests, realm: L::Realm, id: str, request: int, found: bool): PageRequests =
  setStatus(request, s, if (found) Dispatched else NoHandler)
pure def canOpenIdentityProvider(s: PageRequests, realm: L::Realm, id: str, request: int, browser: OtherBrowser): bool =
  waitingOn(s, realm, id, request, BlockedSignIn) and mayLeave(s.host, id)
pure def openIdentityProvider(s: PageRequests, realm: L::Realm, id: str, request: int, browser: OtherBrowser): PageChange =
  openInBrowser(id, setStatus(request, s, if (browser == NoOtherBrowser) NoHandler else Dispatched), browser)
pure def sometimesSignInOpened(s: PageRequests): bool = s.requests.some(r => r.kind == BlockedSignIn and r.status == Dispatched)
pure def sometimesNoAppForLink(s: PageRequests): bool = s.requests.some(r => r.kind == OtherApp and r.status == NoHandler)
```

### The page I see or the one that failed opens in one named other browser only when I choose, and its closing is reported

`openPageInBrowser` names only the surface. The shell opens its last shown
HTTPS page, the page that failed to load after it, or, when nothing was
shown, the address it was asked to open;
while a refused sign-in page waits, the page its request names and never
another; and a site without a secure version at its `http` address. The browser
keeps its own sign-ins and gets only the address: no cookie, form or page
content. A page under a security block, the host app's own page and an
address with a user name are refused (`PAGE_NOT_OPENABLE`). The browser is
named outright, never this app, a WebView test shell or a chooser: the
person's default, before one that can show the page beside the app, before
any other. It opens beside the app where there is room and over it where
there is not. Several may be open at once. When the person closes one that
opened beside or over the app, `browserClosed` is reported once to the
surface that opened it, if that is still open, so the app can load the page
again. A browser that opens as an app of its own is the next rule's.

```quint
pure def genOf(host: L::SurfaceHost, id: str): int = host.surfaces.foldl(0, (g, x) => if (x.id == id) x.gen else g)
pure def opensOutside(x: L::NativeSurface, id: str): bool = x.id == id and x.page.result != L::PageBlocked
pure def mayLeave(host: L::SurfaceHost, id: str): bool = host.surfaces.some(x => opensOutside(x, id))
pure def openInBrowser(id: str, s: PageRequests, browser: OtherBrowser): PageChange =
  if (browser == NoOtherBrowser) { state: s, out: List() }
  else { state: if (browser == OpensBesideTheApp) { ...s, browsers: s.browsers.append({ surface: id, gen: genOf(s.host, id) }) } else s,
    out: s.host.surfaces.select(x => opensOutside(x, id))
      .listMap(x => BrowserOpened({ surface: id, href: x.page.href, reportsClosing: browser == OpensBesideTheApp })) }
pure def canOpenPageInBrowser(s: PageRequests, realm: L::Realm, id: str, browser: OtherBrowser): bool = L::owns(s.host, realm, id) and mayLeave(s.host, id)
pure def openPageInBrowser(s: PageRequests, realm: L::Realm, id: str, browser: OtherBrowser): PageChange = openInBrowser(id, s, browser)
pure def openedFor(b: OpenBrowser, x: L::NativeSurface): bool = b.surface == x.id and b.gen == x.gen
pure def closingOf(host: L::SurfaceHost, b: OpenBrowser): List[PageNotice] =
  host.surfaces.select(x => openedFor(b, x)).listMap(x => BrowserClosed({ surface: x.id }))
pure def canBrowserClosed(s: PageRequests, position: int): bool = position >= 0 and position < s.browsers.length()
pure def browserClosed(s: PageRequests, position: int): PageChange =
  { state: { ...s, browsers: s.browsers.removeAt(position) }, out: closingOf(s.host, s.browsers.nthOr(position, { surface: "", gen: 0 })) }
pure def stepABrowserOpensOnlyForThePageIChose(before: PageRequests, via: str, after: PageRequests, out: List[PageNotice]): bool =
  (after.browsers == before.browsers or via == "openPageInBrowser" or via == "openIdentityProvider" or via == "browserClosed") and
  out.every(n => match n {
    | BrowserOpened(o) => (via == "openPageInBrowser" or via == "openIdentityProvider") and
        before.host.surfaces.some(x => opensOutside(x, o.surface) and x.page.href == o.href)
    | _ => true
  })
pure def stepAClosedBrowserIsReportedToAnOpenSurface(before: PageRequests, via: str, after: PageRequests, out: List[PageNotice]): bool =
  out.every(n => match n {
    | BrowserClosed(c) => via == "browserClosed" and
        after.host.surfaces.some(x => x.id == c.surface and before.browsers.some(b => openedFor(b, x)))
    | _ => true
  }) and (via == "browserClosed" implies after.browsers.length() + 1 == before.browsers.length() and
    before.browsers.some(b => out == closingOf(before.host, b)))
pure val positionValues = Set(0, 1)
pure def sometimesBrowserOpenForAPage(s: PageRequests): bool = s.host.surfaces.some(x => s.browsers.some(b => openedFor(b, x)))
pure def sometimesBrowserOutlivesItsPage(s: PageRequests): bool = s.browsers.some(b => not(s.host.surfaces.some(x => openedFor(b, x))))
pure def sometimesTwoBrowsersOpenForOnePage(s: PageRequests): bool =
  s.host.surfaces.some(x => s.browsers.select(b => openedFor(b, x)).length() >= 2)
```

### Each open says whether its closing will be reported, and only a browser that opens beside or over the app is waited for

Android tells the shell nothing about a browser that can only open as an app
of its own, so the shell keeps no record of it, reports no closing for it and
never takes a return to the app for one. Each open answers with
`reportsClosing`, true exactly when the browser opened beside or over the app,
so the app offers its own way to load the page again when it is false.

```quint
pure def stepOnlyABrowserThatReportsItsClosingIsWaitedFor(before: PageRequests, via: str, after: PageRequests, out: List[PageNotice]): bool =
  out.every(n => match n {
    | BrowserOpened(o) => after.browsers ==
        (if (o.reportsClosing) before.browsers.append({ surface: o.surface, gen: genOf(before.host, o.surface) }) else before.browsers)
    | _ => true
  }) and (after.browsers.length() > before.browsers.length() implies out.some(n => match n { | BrowserOpened(o) => o.reportsClosing | _ => false }))
```

## Story: Open a window the page asks for, and come back from it

> As the person, I want a window a website opens when I tap to stay connected
> to that website, so that signing in there finishes where I started.

### A window waits for its host only after my tap on the shown, running page, is claimed at most once, and ends with its opener's page

A surface created with `childWindows` holds a window its page opens by a tap
as a live page in its own profile, with its link to its opener, not shown
and not driven. Without a tap, on a hidden or paused page, with `maxWaiting`
windows waiting, or when the host does not listen, the page gets no window.
It is reported once on the opener as `windowRequested`, with a `windowId` and
its address as soon as the page names one, whether it loads at once or waits
for approval, or no address when the page names none within one second.
`createSurface` with that `windowId` claims it once
([Surface lifecycle](./lifecycle.md)); a claim that finds no window waiting is
refused (`WINDOW_UNAVAILABLE`). An unclaimed window is destroyed without a
word after ten seconds, and when its opener starts another page, closes,
crashes or loses its profile; hiding or pausing the opener, or reconciling
its owner with the opener listed, keeps it. On a surface that intercepts
navigation the waiting window loads nothing from another site: the claim
names the approved address, or the request follows as `navigationRequested`
on the new surface. An address in a claim is loaded only to approve one that
waits or to fill a window that asked for none; the page a window already
loads is never requested again, wherever it was redirected. Without
`childWindows` a tapped window's address opens in the page itself.

```quint
pure def windowWaits(surface: L::NativeSurface, tapped: bool): bool =
  tapped and surface.policy.childWindows and surface.presented and not(surface.paused)
pure def lawNoWindowWaitsWithoutMyTapOnTheShownPage(surface: L::NativeSurface, tapped: bool): bool =
  windowWaits(surface, tapped) implies (tapped and surface.presented and not(surface.paused) and allowedOn(surface, NewWindow))
pure def canPageOpensWindow(s: PageRequests, id: str, tapped: bool): bool = s.host.surfaces.some(x => x.id == id and windowWaits(x, tapped))
pure def pageOpensWindow(s: PageRequests, id: str, tapped: bool): PageChange = pageAsks(s, id, NewWindow)
pure def canClaimWindow(s: PageRequests, realm: L::Realm, opener: str, request: int, id: str, policy: L::SurfacePolicy): bool =
  waitingOn(s, realm, opener, request, NewWindow) and L::canOpenWindow(s.host, realm, opener, id, policy)
pure def claimWindow(s: PageRequests, realm: L::Realm, opener: str, request: int, id: str, policy: L::SurfacePolicy): PageRequests =
  { ...setStatus(request, s, Claimed), host: L::openWindow(s.host, realm, opener, id, policy) }
pure def canWindowExpired(s: PageRequests, request: int): bool = s.requests.some(r => r.id == request and r.kind == NewWindow and r.status == Waiting)
pure def windowExpired(s: PageRequests, request: int): PageRequests = setStatus(request, s, Dismissed)
pure val surfaceValues = L::surfaceValues
pure val openerValues = Set("t1", "t2")
pure def sometimesWindowClaimed(s: PageRequests): bool = s.requests.some(r => r.status == Claimed) and s.host.surfaces.some(x => x.fromWindow)
pure def sometimesWindowKeptWhileItsOpenerIsHidden(s: PageRequests): bool =
  s.requests.some(r => r.kind == NewWindow and r.status == Waiting and s.host.surfaces.some(x => x.gen == r.gen and not(x.presented)))
```

### A window's page that needs another app or a refused sign-in is handed back to its opener

A window opened from a page and led to a sign-in page that refuses embedded
WebViews cannot finish there. A waiting window, and a claimed one whose
opener is still open, reports `identityProviderRequested` on the opener with
the opener's own page as `openUrl`, and closes: a claimed one is reported as
`surfaceClosed` with reason `handed-back`. A waiting window whose address
belongs to another app reports `externalLinkRequested` on the opener the same
way, and one with an address that is neither is destroyed without a word. A
claimed window's own links to other apps, and a refused sign-in once its
opener is gone, are its own requests.

```quint
type WindowTarget = WebPage | RefusedSignIn | OtherAppLink | UnknownAddress
type WindowLoad = LoadHere | HandBack | RefuseWindow
pure def windowLoad(held: bool, openerLive: bool, target: WindowTarget): WindowLoad =
  if (target == RefusedSignIn) (if (held or openerLive) HandBack else LoadHere)
  else if (not(held) or target == WebPage) LoadHere
  else if (target == OtherAppLink) HandBack else RefuseWindow
pure def lawAWaitingWindowLoadsOnlyWebPages(held: bool, openerLive: bool, target: WindowTarget): bool =
  ((held and windowLoad(held, openerLive, target) == LoadHere) implies target == WebPage) and
  ((target == RefusedSignIn and openerLive) implies windowLoad(held, openerLive, target) == HandBack)
```

### A file a waiting window gets is asked for on its opener, or on the window once it is claimed

A link that opens a window may lead to a file instead of a page, and the
answer can come before or after the claim. When a waiting window gets a file
before it started any page, and its opener is shown, `downloadRequested` is
reported on the opener and the empty window ends, as if the page had asked
for the file itself. Otherwise the window keeps the file until it starts
another page or ends, and `downloadRequested` follows the claim on the new
surface. A claimed window's files are its own requests, also when it has
shown no page yet.

```quint
type WindowFile = AskHere | AskOpener | AskOnceClaimed
pure def windowFile(held: bool, openerShown: bool, started: bool): WindowFile =
  if (not(held)) AskHere else if (openerShown and not(started)) AskOpener else AskOnceClaimed
pure def lawAWaitingWindowsFileIsNeverAskedForWhereTheHostHasNoPage(held: bool, openerShown: bool, started: bool): bool =
  (windowFile(held, openerShown, started) == AskHere iff not(held)) and
  (windowFile(held, openerShown, started) == AskOpener implies (openerShown and not(started)))
```

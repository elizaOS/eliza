# Page commands

The page command peer runs beside the page in the host WebView and in the
owned Chromium (`browser/src/surface-task-handler.mjs`, `task-bindings.mjs`,
`page-command.mjs`). The agent's surface channel delivers a copied command;
the agent's task host owns the task, its consent and whether a step is
done. This spec owns what the peer admits, the binding that scopes it, the
observation it acts on and what it reports, in the operation states of
[interactive task](../../core/interactiveTask.md): a whole page read is
`Succeeded`, a confirmed input only `Dispatched` until the task host reads
the page back, anything unconfirmed `Unknown`. The shell parses messages,
reads the clock, the selected page and its origin, and passes the facts.

## Story: Run a website task step only on the page it was planned for

> As a person letting the agent work on a website, I want each step to act
> only on the page and task I approved, and never twice, so that a stale,
> forged or repeated command never touches the site.

### The peer takes only the fixed page commands, and a request needs a live binding and its scope

A page command is a snapshot, click, fill, select, scroll or follow, with
its request identity, the page it names and its task context. The shell
maps anything else, a protected-value fill other than a task's
verification-code fill, and a caller-supplied page policy to an unlisted
action, which is refused by policy and spends nothing. Admission then
needs a live binding and its scope: the exact task context, a deadline
(the earlier of the command's and the binding's; the binding's when the
command has none) still ahead, the page's current origin among the
binding's, and a reviewed target when the command names one. Finally the
named page must still be the selected one, or the request is stale.
Commands run one at a time. A verification-code fill reaches a single box
the page marks for a one-time code. With a commit grant for that fill it
also reaches a box whose words or the text just before it name a code, or
the group the named box starts: the only run of one-character boxes in its
form (or among the controls in no form) and its document, one box per
character, each a reviewed target, empty, enabled and unchanged since the
snapshot, and named a code by the first box's words, the group's name or the
text just before it. A box that takes one character is reached only in such
a group, also when the page marks it. Never a card, PIN, password, bank or ID
box, a box or group whose words, name or nearby text name one of those or a
postal, area, promo, coupon, gift, referral, discount, voucher or invitation
code, marked or not, and never a box or group in a form that asks for a card
or a bank account.

```quint
import address.* from "./address"
import interactiveTask as T from "../../core/interactiveTask"
type RequestedAction = SnapshotAction | ClickAction | FillAction | SelectAction | ScrollAction | FollowAction | UnlistedAction
type PageRequest = { requestId: str, pageAction: RequestedAction, selectorRef: str, grantId: str }
type CommandScope = { contextMatches: bool, commandExpiresAt: int, bindingExpiresAt: int, now: int, originAllowed: bool, targetReviewed: bool, grantMatches: bool, pageCurrent: bool }
type BindingStatus = Unbound | Replacing | Revoking | Live | Revoked
type Binding = { status: BindingStatus, revision: int, taskId: str, epoch: int }
type Observation = Unobserved | Observed({ snapshotRef: str, revision: int })
type ReceiverPhase = ReceiverIdle | ReceiverReading | ReceiverChecking | ReceiverSending
type Refusal = RefusedPolicy | RefusedStale | RefusedIncomplete
type Reply = NoReply | Refused({ refusal: Refusal }) | Reported({ status: T::OperationStatus, evidenceRef: str }) | TargetChecked
type SurfaceReceiver = { retired: bool, binding: Binding, observation: Observation, phase: ReceiverPhase, request: PageRequest,
  admittedRevision: int, spent: List[str], spentGrants: List[str], reply: Reply }
pure val initial: SurfaceReceiver = { retired: false, binding: { status: Unbound, revision: 0, taskId: "", epoch: 0 }, observation: Unobserved,
  phase: ReceiverIdle, request: { requestId: "", pageAction: UnlistedAction, selectorRef: "", grantId: "" }, admittedRevision: 0,
  spent: List(), spentGrants: List(), reply: NoReply }
pure def isObserved(o: Observation): bool = match o { | Observed(x) => true | _ => false }
pure def observedRevision(o: Observation): int = match o { | Observed(x) => x.revision | _ => -1 }
pure def observedAs(o: Observation, selectorRef: str): bool = match o { | Observed(x) => x.snapshotRef == selectorRef | _ => false }
pure def reportsStatus(r: Reply, status: T::OperationStatus): bool = match r { | Reported(x) => x.status == status | _ => false }
pure def refusedWith(r: Reply, refusal: Refusal): bool = match r { | Refused(x) => x.refusal == refusal | _ => false }
pure def holdsLiveRevision(s: SurfaceReceiver): bool = s.binding.status == Live and s.binding.revision == s.admittedRevision
pure def effectiveDeadline(scope: CommandScope): int =
  if (scope.commandExpiresAt < scope.bindingExpiresAt) scope.commandExpiresAt else scope.bindingExpiresAt
pure def scopeAdmits(scope: CommandScope): bool =
  scope.contextMatches and effectiveDeadline(scope) > scope.now and scope.originAllowed and scope.targetReviewed
pure def grantRefused(s: SurfaceReceiver, message: PageRequest, scope: CommandScope): bool =
  message.grantId != "" and (s.spentGrants.includes(message.grantId) or not(scope.grantMatches))
pure def canAdmitRequest(s: SurfaceReceiver, message: PageRequest): bool = not(s.retired) and s.phase == ReceiverIdle and message.requestId != ""
pure def admitRequest(s: SurfaceReceiver, message: PageRequest, scope: CommandScope): SurfaceReceiver = {
  val refused = { ...s, request: message }
  val granted = { ...s, request: message, spentGrants: if (message.grantId == "") s.spentGrants else s.spentGrants.append(message.grantId) }
  if (message.pageAction == UnlistedAction) { ...refused, reply: Refused({ refusal: RefusedPolicy }) }
  else if (s.spent.includes(message.requestId)) { ...refused, reply: Reported({ status: T::Unknown, evidenceRef: "" }) }
  else if (not(s.binding.status == Live and scopeAdmits(scope)) or grantRefused(s, message, scope)) { ...refused, reply: Refused({ refusal: RefusedPolicy }) }
  else if (not(scope.pageCurrent)) { ...granted, reply: Refused({ refusal: RefusedStale }) }
  else { ...granted, admittedRevision: s.binding.revision, spent: s.spent.append(message.requestId), reply: NoReply,
    phase: if (message.pageAction == SnapshotAction) ReceiverReading else ReceiverChecking,
    observation: if (message.pageAction == SnapshotAction) Unobserved else s.observation }
}
pure val liveScope: CommandScope = { contextMatches: true, commandExpiresAt: 50, bindingExpiresAt: 40, now: 30, originAllowed: true, targetReviewed: true, grantMatches: true, pageCurrent: true }
pure val scopeValues: Set[CommandScope] = Set(liveScope,
  { contextMatches: true, commandExpiresAt: 20, bindingExpiresAt: 40, now: 30, originAllowed: true, targetReviewed: true, grantMatches: true, pageCurrent: true },
  { contextMatches: false, commandExpiresAt: 50, bindingExpiresAt: 40, now: 30, originAllowed: true, targetReviewed: true, grantMatches: true, pageCurrent: true },
  { contextMatches: true, commandExpiresAt: 50, bindingExpiresAt: 40, now: 30, originAllowed: false, targetReviewed: true, grantMatches: true, pageCurrent: true },
  { contextMatches: true, commandExpiresAt: 50, bindingExpiresAt: 40, now: 30, originAllowed: true, targetReviewed: true, grantMatches: false, pageCurrent: true },
  { contextMatches: true, commandExpiresAt: 50, bindingExpiresAt: 40, now: 30, originAllowed: true, targetReviewed: true, grantMatches: true, pageCurrent: false })
pure val messageValues: Set[PageRequest] = Set(
  { requestId: "r1", pageAction: SnapshotAction, selectorRef: "", grantId: "" },
  { requestId: "r2", pageAction: ClickAction, selectorRef: "snap1", grantId: "" },
  { requestId: "r3", pageAction: FillAction, selectorRef: "snap2", grantId: "" },
  { requestId: "r1", pageAction: ClickAction, selectorRef: "snap1", grantId: "" },
  { requestId: "r4", pageAction: UnlistedAction, selectorRef: "", grantId: "" },
  { requestId: "r5", pageAction: SnapshotAction, selectorRef: "", grantId: "" },
  { requestId: "r6", pageAction: ClickAction, selectorRef: "snap1", grantId: "g1" },
  { requestId: "r7", pageAction: ClickAction, selectorRef: "snap1", grantId: "g1" })
pure def sometimesPolicyRefused(s: SurfaceReceiver): bool = refusedWith(s.reply, RefusedPolicy) and s.spent == List()
pure def sometimesExpiredScopeRefused(s: SurfaceReceiver): bool = refusedWith(s.reply, RefusedPolicy) and s.binding.status == Live and s.request.pageAction == ClickAction and s.request.grantId == ""
```

### A commit grant is spent once, before the page sees it, even when the command is then refused

A click, fill or select that commits something the person approved carries
a grant the task host issued for this task, epoch, origin, reviewed
control and value. The peer spends it at admission, after the scope and
before the page check; a grant already spent, or one that does not match,
is refused. In the WebView the page's own channel is that peer: it spends a
grant once for the life of its document and admits a fill or select only
when the text hashes to the grant's value hash. The page itself refuses to
press a commit control (a button that sends a form, a control whose words
commit, such as pay, confirm, send, sign in, sign on, log in or log on, or one
the next rule leaves to the person) without the grant it carries, which the
peer reports as `Unknown`.

```quint
pure def stepSpentGrantsAreKept(before: SurfaceReceiver, after: SurfaceReceiver): bool = before.spentGrants.every(g => after.spentGrants.includes(g))
pure def stepSpentGrantNeverAdmits(before: SurfaceReceiver, via: str, after: SurfaceReceiver): bool =
  (via == "admitRequest" and after.request.grantId != "" and before.spentGrants.includes(after.request.grantId)) implies
    (after.phase == ReceiverIdle and after.spentGrants == before.spentGrants)
pure def sometimesGrantSpentThenStale(s: SurfaceReceiver): bool =
  refusedWith(s.reply, RefusedStale) and s.spentGrants.includes(s.request.grantId) and not(s.spent.includes(s.request.requestId))
pure def sometimesSpentGrantRefused(s: SurfaceReceiver): bool =
  refusedWith(s.reply, RefusedPolicy) and s.request.requestId == "r7" and s.spentGrants.includes("g1") and s.binding.status == Live
```

### A control is pressed without a grant beside a price only when it is plainly routine, and never beside a card box

A button sends a form when it is a submit button that belongs to one, by
nesting or by its `form` attribute, or when it is the inside of a component
that says it submits. A button with no type outside every form sends nothing
by itself, so its missing type is no sign of a final action, but it is pressed
only when its effect is plain: a routine control, or one that only closes
something on the screen, such as Close, Dismiss or an X. Decline, Reject,
Skip, Not now, Maybe later and No thanks can answer an invitation or change an
order, and a cookie choice such as Necessary cookies only records an answer
about privacy, so on such a button they are left to the person.

Routine controls are a short list: add to a cart or bag, quantity up and down,
playback and volume, and search. The whole name must say so and name no second
action, such as "and reorder" or "rent". Every other word the control shows,
the text of its pictures included, must be a run of whole words from that name
or name the same effect. Everything else is unknown, and the person presses it.

A price anywhere in the page's text leaves only the routine controls and those
whose effect the browser itself defines, such as a link to another address or
a checkbox. A playback control there also needs its own player: an audio or
video element it names with `aria-controls` or shares a player box with. That
box shows no price, is not the page, its main part or a form, and holds none
of the page's headers, footers, menus or forms. A muted video that loops is
decoration, not a player.

A card or bank box on the page leaves only the controls the browser defines.
A visible frame from another site cannot be read. One whose title, name or
address speaks of a card, a payment, a bank or a checkout counts as a card
box. One with no title at all is unknown, and beside a price it leaves the
routine controls to the person too. Commit words, the host's own commit words
and a button that sends a form always need the grant, whatever else the
control says.

```quint
type ControlEffect = CartEffect | PlaybackEffect | SearchEffect | CloseEffect | UnknownEffect
type ButtonForm = SendsForm | UntypedAlone | OrdinaryControl
type MoneyShown = NoMoney | PriceShown | CardBoxShown
type ControlFacts = { commitWords: bool, buttonForm: ButtonForm, effect: ControlEffect, browserDefines: bool, ownPlayer: bool, unknownFrame: bool, money: MoneyShown }
pure def isRoutine(c: ControlFacts): bool = c.effect == CartEffect or c.effect == PlaybackEffect or c.effect == SearchEffect
pure def lockedByMoney(c: ControlFacts): bool =
  not(c.browserDefines) and (c.money == CardBoxShown or
    (c.money == PriceShown and (not(isRoutine(c)) or c.unknownFrame or (c.effect == PlaybackEffect and not(c.ownPlayer)))))
pure def needsGrant(c: ControlFacts): bool =
  c.commitWords or c.buttonForm == SendsForm or lockedByMoney(c) or
    (c.buttonForm == UntypedAlone and not(isRoutine(c)) and c.effect != CloseEffect)
pure val controlValues: Set[ControlFacts] = tuples(Set(true, false), Set(SendsForm, UntypedAlone, OrdinaryControl),
    Set(CartEffect, PlaybackEffect, SearchEffect, CloseEffect, UnknownEffect), Set(true, false), Set(true, false), Set(true, false), Set(NoMoney, PriceShown, CardBoxShown))
  .map(c => { commitWords: c._1, buttonForm: c._2, effect: c._3, browserDefines: c._4, ownPlayer: c._5, unknownFrame: c._6, money: c._7 })
pure def lawCommitWordsAndFormsAlwaysNeedAGrant(control: ControlFacts): bool =
  (control.commitWords or control.buttonForm == SendsForm) implies needsGrant(control)
pure def lawUnknownEffectBesideMoneyNeedsAGrant(control: ControlFacts): bool =
  (control.effect == UnknownEffect and control.money != NoMoney and not(control.browserDefines)) implies needsGrant(control)
pure def lawNothingActiveIsPressedBesideACardBox(control: ControlFacts): bool =
  (control.money == CardBoxShown and not(control.browserDefines)) implies needsGrant(control)
pure def lawPlayBesideAPriceNeedsItsOwnPlayer(control: ControlFacts): bool =
  (control.effect == PlaybackEffect and control.money == PriceShown and not(control.browserDefines) and not(needsGrant(control))) implies control.ownPlayer
pure def lawAMissingTypeAloneNeedsNoGrant(control: ControlFacts): bool =
  (control.buttonForm == UntypedAlone and control.effect == CartEffect and not(control.commitWords) and control.money != CardBoxShown and not(control.unknownFrame)) implies not(needsGrant(control))
```

### A binding is replaced only by a newer revision, and a task's epoch never goes back

Task bindings run on their own queue, so a replacement can arrive while a
command is in flight. A replacement needs a greater binding revision, even
for another task. For the same task a lower epoch is refused, and the same
epoch is allowed only to renew an expired live binding with an identical
context; a revoked binding needs a new epoch. The shell says whether the
offer renews (`renewsExpired`).

```quint
type BindingOffer = { revision: int, taskId: str, epoch: int, revoke: bool, renewsExpired: bool }
pure def fencing(b: Binding): bool = b.status == Replacing or b.status == Revoking
pure def canBindTask(s: SurfaceReceiver, offer: BindingOffer): bool =
  not(s.retired) and not(fencing(s.binding)) and offer.taskId != "" and offer.epoch >= 0 and offer.revision > s.binding.revision and
    (s.binding.status == Unbound or offer.taskId != s.binding.taskId or offer.epoch > s.binding.epoch or
     (offer.epoch == s.binding.epoch and s.binding.status == Live and not(offer.revoke) and offer.renewsExpired))
pure def bindTask(s: SurfaceReceiver, offer: BindingOffer): SurfaceReceiver =
  { ...s, observation: Unobserved, binding: { status: if (offer.revoke) Revoking else Replacing, revision: offer.revision, taskId: offer.taskId, epoch: offer.epoch } }
pure val offerValues: Set[BindingOffer] = Set(
  { revision: 1, taskId: "task1", epoch: 1, revoke: false, renewsExpired: false },
  { revision: 2, taskId: "task1", epoch: 1, revoke: false, renewsExpired: true },
  { revision: 2, taskId: "task1", epoch: 2, revoke: true, renewsExpired: false },
  { revision: 3, taskId: "task1", epoch: 0, revoke: false, renewsExpired: false },
  { revision: 3, taskId: "task2", epoch: 0, revoke: false, renewsExpired: false })
pure def stepBindingRevisionNeverGoesBack(before: SurfaceReceiver, after: SurfaceReceiver): bool = after.binding.revision >= before.binding.revision
```

### Replacing a binding fences the old page before cleanup and never revives an older binding

The replacement is installed revoked and the page's observation dropped
before the shell awaits guidance cleanup and storage. It goes live only if
it is not a revocation and was stored while the peer stayed current;
otherwise it stays revoked. A binding goes live only by settling its own
replacement, so an older binding is never restored.

```quint
pure def canSettleBinding(s: SurfaceReceiver): bool = fencing(s.binding)
pure def settleBinding(s: SurfaceReceiver, storedWhileCurrent: bool): SurfaceReceiver =
  { ...s, binding: { ...s.binding, status: if (s.binding.status == Replacing and storedWhileCurrent) Live else Revoked } }
pure def stepBindingFencesAtOnce(before: SurfaceReceiver, via: str, after: SurfaceReceiver): bool =
  via == "bindTask" implies (fencing(after.binding) and not(isObserved(after.observation)))
pure def stepOnlyItsOwnReplacementGoesLive(before: SurfaceReceiver, after: SurfaceReceiver): bool =
  (after.binding.status == Live and before.binding.status != Live) implies
    (before.binding.status == Replacing and after.binding.revision == before.binding.revision)
pure def sometimesReplacedDuringInput(s: SurfaceReceiver): bool = s.phase == ReceiverSending and fencing(s.binding)
pure def sometimesRevoked(s: SurfaceReceiver): bool = s.binding.status == Revoked and not(s.retired)
pure val weight_settleBinding = 4
```

### An observation belongs to the live binding it was read under, and a read or an input holds none

A snapshot drops the page's old observation before the native read, and
keeps the new one only while the same binding is live and native returned
a complete main-frame result for the scoped origin; each node is then
named by snapshot, main frame and node. The main frame's read covers its
document, the open shadow roots in it and the frames on its own origin that
the page shows, with the same rules: private boxes marked, no values,
blockers found in every part read, and a change in any part read makes the
observation stale. A closed shadow root, a frame on another origin and a
frame the page does not show (no size, hidden, or wholly outside the page)
are never read or watched; such a frame is listed as unread, with the
reason. A click, fill, select or verification-code fill reaches a control in
a frame read by the same rules as one in the document; a follow inside a
frame is refused. A
control that would send its form says where (`sends`: the http(s) origin,
the method and whether it opens another window, the page's base target
included), and a form's field says where Enter would send it, or nothing
when Enter would not submit it. The hint describes only the browser's own
form submission, never a request a page script sends; it names no path or
query, and it is never authority to act. Each blocker the read reports says
whether it is a layer over the page (a modal dialog, or it or a box it sits
in is positioned fixed, absolute or sticky, other than the site's own
full-page frame) or part of the page itself (`overlay`). Dispatching an input
consumes the observation, so the next input needs a new read.

A local host can request a statement-region read from the native surface
after observing the document. The request names that same document. An
ordinary task snapshot does not expose this option. The native read reports
ordered visible text fragments under disjoint structural region keys in the
main document, without reading frames or text inside forms, editable
regions, or navigation. Body and main are scopes for finding regions. A
covering blocker, a sensitive or unrecognized input, or an observation
that exceeds its size limits supplies no region fragments. The read stays
local to the requesting host and reports the same document and revision
witnesses as the ordinary observation. Visible primary and section headings
and visible labels referenced by the section accompany their own scope.
A nested section also carries enclosing labels so a neutral child cannot
hide its enclosing parent's identity. An owned section header contributes
its ordinary visible text, excluding links and controls. Site banners and
unowned headers contribute no statement fragments. Links, controls, and
invisible text do not contribute to headings or referenced labels.
Competing primary headings leave the read incomplete, and ambiguous
section labels mark that section and its descendants ambiguous. A row in a
visible, noninteractive table with a single unambiguous set of column
headings can identify its directly owning region and visible columns. The
row and owner remain separate regions. Missing or ambiguous ownership,
competing table scopes, interactive or nested tables, and cells that span
multiple rows supply no ownership witness.

```quint
pure def canSettleRead(s: SurfaceReceiver): bool = s.phase == ReceiverReading
pure def settleRead(s: SurfaceReceiver, snapshotRef: str, completeForOrigin: bool): SurfaceReceiver =
  if (not(holdsLiveRevision(s))) { ...s, phase: ReceiverIdle, reply: Refused({ refusal: RefusedStale }) }
  else if (not(completeForOrigin) or snapshotRef == "") { ...s, phase: ReceiverIdle, reply: Refused({ refusal: RefusedIncomplete }) }
  else { ...s, phase: ReceiverIdle, observation: Observed({ snapshotRef: snapshotRef, revision: s.binding.revision }),
    reply: Reported({ status: T::Succeeded, evidenceRef: snapshotRef }) }
pure val snapshotRefValues = Set("snap1", "snap2", "")
pure def alwaysObservationBelongsToLiveBinding(s: SurfaceReceiver): bool =
  isObserved(s.observation) implies (s.binding.status == Live and observedRevision(s.observation) == s.binding.revision)
pure def alwaysReadOrInputHoldsNoObservation(s: SurfaceReceiver): bool =
  (s.phase == ReceiverReading or s.phase == ReceiverSending) implies not(isObserved(s.observation))
pure def sometimesSnapshotObserved(s: SurfaceReceiver): bool = isObserved(s.observation)
pure val weight_admitRequest = 6
pure val weight_settleRead = 6
```

### The selector is checked only after the request identity is spent

From admission on the identity is spent, whatever happens next; a failure
before admission leaves it free. An input then needs the observation its
selector names, a ready guidance preview for the same action, and the same
live binding, checked again before dispatch; a stale selector is refused
and still spends the identity.

```quint
pure def canDispatchInput(s: SurfaceReceiver): bool = s.phase == ReceiverChecking
pure def dispatchInput(s: SurfaceReceiver, previewReady: bool): SurfaceReceiver =
  if (previewReady and holdsLiveRevision(s) and observedAs(s.observation, s.request.selectorRef)) { ...s, phase: ReceiverSending, observation: Unobserved }
  else { ...s, phase: ReceiverIdle, reply: Refused({ refusal: RefusedStale }) }
pure def alwaysRequestInFlightIsSpent(s: SurfaceReceiver): bool = s.phase != ReceiverIdle implies s.spent.includes(s.request.requestId)
pure def stepSpentRequestsAreKept(before: SurfaceReceiver, after: SurfaceReceiver): bool = before.spent.every(id => after.spent.includes(id))
pure def sometimesStaleSelectorSpent(s: SurfaceReceiver): bool =
  s.phase == ReceiverIdle and refusedWith(s.reply, RefusedStale) and s.spent.includes(s.request.requestId) and s.request.pageAction != SnapshotAction
pure val weight_dispatchInput = 6
```

### A request identity runs at most once, and a repeated one is reported unknown

The identity was spent by an earlier admission whose input may have run,
so the peer reports `Unknown` and the task host reads the page back
instead of repeating it.

```quint
pure def stepSpentRequestNeverRunsAgain(before: SurfaceReceiver, via: str, after: SurfaceReceiver): bool =
  (via == "admitRequest" and before.spent.includes(after.request.requestId) and after.request.pageAction != UnlistedAction) implies
    (after.phase == ReceiverIdle and reportsStatus(after.reply, T::Unknown))
pure def sometimesRepeatReportedUnknown(s: SurfaceReceiver): bool = reportsStatus(s.reply, T::Unknown) and s.request.requestId == "r1"
```

### An input is Dispatched only when the page confirms it, and Unknown otherwise

The input is `Dispatched` only with the same live binding, a current
guidance ticket and document, native confirming the dispatch and guidance
cleanup confirmed. With no native return, a changed binding or a failed
cleanup after input it is `Unknown`, never an error the task host could
retry. The next read says once whether a fill took (for a code, within
fifteen minutes, and for those fifteen minutes later reads hide the code
wherever the page shows it): every box shows exactly what was written. A
box that shows the digits typed alone (2 to 32) in the same order with only
spaces, dashes, brackets or slashes added takes them as written, marked
formatted; a dot or comma, a plus, a placeholder, a lost or extra digit,
marks that were typed, a code box and every private box never do.

```quint
pure def canSettleInput(s: SurfaceReceiver): bool = s.phase == ReceiverSending
pure def settleInput(s: SurfaceReceiver, confirmed: bool, cleanupOkay: bool): SurfaceReceiver = {
  val sent = holdsLiveRevision(s) and confirmed and cleanupOkay
  { ...s, phase: ReceiverIdle,
    reply: Reported({ status: if (sent) T::Dispatched else T::Unknown, evidenceRef: if (sent) s.request.selectorRef else "" }) }
}
pure def stepSettledInputIsDispatchedOrUnknown(before: SurfaceReceiver, via: str, after: SurfaceReceiver): bool =
  via == "settleInput" implies (reportsStatus(after.reply, T::Dispatched) or reportsStatus(after.reply, T::Unknown))
pure def sometimesInputDispatched(s: SurfaceReceiver): bool = reportsStatus(s.reply, T::Dispatched)
pure def sometimesInputUnknown(s: SurfaceReceiver): bool = reportsStatus(s.reply, T::Unknown) and s.request.pageAction != SnapshotAction and s.request.requestId != "r1"
pure val weight_settleInput = 6
```

### Only a read of the page is ever reported Succeeded

An input's effect is known only after the task host reads the page back,
so no other step of the peer reports `Succeeded`.

```quint
pure def stepOnlyAReadSucceeds(before: SurfaceReceiver, via: str, after: SurfaceReceiver): bool =
  (reportsStatus(after.reply, T::Succeeded) and via != "settleRead") implies after.reply == before.reply
```

### Checking a target spends nothing

A validate-only command checks its selector against the current
observation and the page's reviewed target; it dispatches no input and
spends neither the observation nor a request identity.
The renderer accepts a `validate-target` envelope for a bound page action.
It refuses a commit grant and uses the native validate-only command in the
same observed main-frame document. It checks the task, page and document
again when the native answer returns.

```quint
pure def canValidateTarget(s: SurfaceReceiver, selectorRef: str): bool = not(s.retired) and s.phase == ReceiverIdle
pure def validateTarget(s: SurfaceReceiver, selectorRef: str): SurfaceReceiver =
  { ...s, reply: if (observedAs(s.observation, selectorRef)) TargetChecked else Refused({ refusal: RefusedStale }) }
pure val selectorRefValues = Set("snap1", "snap2")
pure def stepValidationSpendsNothing(before: SurfaceReceiver, via: str, after: SurfaceReceiver): bool =
  via == "validateTarget" implies (after.spent == before.spent and after.observation == before.observation and after.phase == before.phase)
pure def sometimesTargetChecked(s: SurfaceReceiver): bool = s.reply == TargetChecked
```

### A retired peer holds no live binding and drops its observation

Closing the peer retires it, drops the observation and revokes its binding
before guidance is hidden on every page. A command still in flight then
settles as stale or `Unknown`.

```quint
pure def canRetire(s: SurfaceReceiver): bool = not(s.retired)
pure def retire(s: SurfaceReceiver): SurfaceReceiver =
  { ...s, retired: true, observation: Unobserved, binding: { ...s.binding, status: if (s.binding.status == Unbound) Unbound else Revoked } }
pure def alwaysRetiredHoldsNoLiveBinding(s: SurfaceReceiver): bool = s.retired implies (s.binding.status == Unbound or s.binding.status == Revoked)
pure def sometimesRetiredDuringInput(s: SurfaceReceiver): bool = s.retired and s.phase == ReceiverSending
```

### The current page is reported only when it is selected and at a secure web address

The current-page message reports the selected page's address, or none for
no selected page or one that is not a secure web address; a page whose
selection lease changed is stale.

```quint
type CurrentPage = NoCurrentPage | StaleCurrentPage | CurrentPageAt({ href: str })
pure def currentPageReport(selected: bool, leaseCurrent: bool, address: WebAddress): CurrentPage =
  if (not(selected)) NoCurrentPage else if (not(leaseCurrent)) StaleCurrentPage
  else if (isSecureWebAddress(address)) CurrentPageAt({ href: address.href }) else NoCurrentPage
pure def lawReportedPageIsSecure(selected: bool, leaseCurrent: bool, address: WebAddress): bool =
  currentPageReport(selected, leaseCurrent, address) != NoCurrentPage and currentPageReport(selected, leaseCurrent, address) != StaleCurrentPage
    implies (selected and leaseCurrent and isSecureWebAddress(address))
```

## Story: See where to tap while the page keeps changing

> As a person being shown where to tap, I want the ring to stay on its button
> while the rest of the page changes, and to go when the button does, so that
> I never lose the place and never tap the wrong thing.

### A guide that only shows the way follows its control until the control changes, goes or is covered

A guide with no action and no answers only shows. It can be drawn from an
observation the page has moved past, as long as the document, its page and the
control are the ones observed. After any change on the page, or inside the
control, it looks again at its own control: the same element, still on the
page, with the same tag, role, name, hint text, link and form, and not newly
disabled. Then it stays and follows the control as it moves. An address that
changes only after its `?` or `#` in the same document is still the same page.

A guide that only shows ends for one of five reasons. `changed`: the control
is no longer the one observed. `gone`: the control left the page. `moved`: the
document went to another page. `removed`: the page took the guide's drawing
out. `covered`: something came to lie over the middle of a control that had
not moved, or lay there from the start, and stayed a quarter of a second. A
covered control hides the guide at once. A control that is hidden, scrolled
away or moved under something else, such as a header that stays in place, only
hides the guide until it is back. The words of a control the page hides cannot
be read, so a change made meanwhile is looked for when the control is shown
again, before the guide is drawn: if it differs then, the guide ends as
`changed`. An ended guide is never drawn again; the host observes the page and
shows a new one.

```quint
type GuideDuty = OnlyShows | ActsOrAsks
type GuidePlace = SameAddress | SamePage | OtherPage
type ControlCover = Uncovered | MovedUnder | CoveredAtRest
type ControlView = InView | OutOfView | HiddenByPage
type ControlSight = { pageChanged: bool, place: GuidePlace, drawingKept: bool, present: bool, unchanged: bool, view: ControlView, cover: ControlCover }
type GuideState = Drawn | Hidden | EndedMoved | EndedRemoved | EndedGone | EndedChanged | EndedCovered | EndedStale
pure def guideState(duty: GuideDuty, sight: ControlSight): GuideState =
  if (duty == ActsOrAsks and (sight.pageChanged or sight.place != SameAddress)) EndedStale
  else if (sight.place == OtherPage) EndedMoved
  else if (not(sight.drawingKept)) EndedRemoved
  else if (not(sight.present)) EndedGone
  else if (sight.view == HiddenByPage) Hidden
  else if (not(sight.unchanged)) EndedChanged
  else if (sight.view == OutOfView) Hidden
  else if (duty == ActsOrAsks or sight.cover == Uncovered) Drawn
  else if (sight.cover == MovedUnder) Hidden
  else EndedCovered
pure val sightValues: Set[ControlSight] = tuples(Set(true, false), Set(SameAddress, SamePage, OtherPage), Set(true, false), Set(true, false), Set(true, false), Set(InView, OutOfView, HiddenByPage), Set(Uncovered, MovedUnder, CoveredAtRest))
  .map(c => { pageChanged: c._1, place: c._2, drawingKept: c._3, present: c._4, unchanged: c._5, view: c._6, cover: c._7 })
pure def lawPageChangesAloneNeverEndAShownGuide(sight: ControlSight): bool =
  sight.place != OtherPage implies guideState(OnlyShows, sight) == guideState(OnlyShows, { ...sight, pageChanged: false, place: SameAddress })
pure def lawADrawnGuideMarksItsOwnOpenControl(sight: ControlSight): bool =
  guideState(OnlyShows, sight) == Drawn implies (sight.present and sight.unchanged and sight.view == InView and sight.cover == Uncovered)
pure def lawGoneMeansTheControlLeft(sight: ControlSight): bool =
  guideState(OnlyShows, sight) == EndedGone implies (not(sight.present) and sight.place != OtherPage and sight.drawingKept)
pure def lawAControlThatMovedAwayOnlyHidesItsGuide(sight: ControlSight): bool =
  (sight.present and sight.unchanged and sight.drawingKept and sight.place != OtherPage and (sight.view != InView or sight.cover == MovedUnder)) implies
    guideState(OnlyShows, sight) == Hidden
pure def lawAControlChangedWhileHiddenEndsItsGuideOnceShown(sight: ControlSight): bool =
  (sight.present and not(sight.unchanged) and sight.drawingKept and sight.place != OtherPage) implies
    (guideState(OnlyShows, { ...sight, view: HiddenByPage }) == Hidden and guideState(OnlyShows, { ...sight, view: InView }) == EndedChanged)
```

### A guide that acts or asks ends on any change to the page

A guide that announces an action or offers answers keeps the strict check: it
is drawn only from the current observation, and any change to the page outside
the guide, any input and any other address ends it.

```quint
pure def lawAnActionGuideNeverOutlivesAPageChange(sight: ControlSight): bool =
  (sight.pageChanged or sight.place != SameAddress) implies (guideState(ActsOrAsks, sight) != Drawn and guideState(ActsOrAsks, sight) != Hidden)
```

### A guide without words is a ring alone, spoken to a screen reader

A guide that only shows can come without words. It then draws the ring with
no label, and tells a screen reader once which control it marks. Words are
required for an action, for answers and beside a detail line.

When the page refuses a request, a guide that only shows stays where it was,
and the person can still dismiss it. A guide that acts or asks is removed.
When the page gives no answer, or the guide's document or the task's binding
is gone, nothing is left.

```quint
type GuideWords = { title: bool, detail: bool }
type GuideOnPage = NoGuide | RingShown | ActingShown
type ShowAnswer = PageAccepted | PageRefused | NoAnswer
pure def wordsAdmitted(duty: GuideDuty, words: GuideWords): bool = words.title or (duty == OnlyShows and not(words.detail))
pure def guideAfterShow(standing: GuideOnPage, duty: GuideDuty, answer: ShowAnswer): GuideOnPage =
  if (answer == PageAccepted) { if (duty == OnlyShows) RingShown else ActingShown }
  else if (answer == PageRefused and standing == RingShown) RingShown
  else NoGuide
pure val wordsValues: Set[GuideWords] = tuples(Set(true, false), Set(true, false)).map(w => { title: w._1, detail: w._2 })
pure def lawAnActionOrADetailAlwaysHasWords(duty: GuideDuty, words: GuideWords): bool =
  (not(words.title) and (duty == ActsOrAsks or words.detail)) implies not(wordsAdmitted(duty, words))
pure def lawOnlyAnAcceptedRequestLeavesAGuideThatActsOrAsks(standing: GuideOnPage, duty: GuideDuty, answer: ShowAnswer): bool =
  guideAfterShow(standing, duty, answer) == ActingShown implies (answer == PageAccepted and duty == ActsOrAsks)
pure def lawARefusedRequestNeverRemovesARing(duty: GuideDuty): bool = guideAfterShow(RingShown, duty, PageRefused) == RingShown
```

# Workflow removal, restoration and definition receipts

The owner removes and restores a workflow definition and edits its
metadata; [admission](./admission.md) owns the runs. This model follows one
definition and its retained lifecycle mutations.

## Story: Remove a workflow only when its runs are settled and restore it safely

> As the owner, I want to remove a workflow only once its runs have finished, to
> restore it inactive, and to get the same answer when I retry a request.

### A retained mutation has the same receipt after later definition changes

Removal requires an exact current version, all executions terminal, and
an owner authorized for that definition. It atomically archives the
workflow, disables it and marks cleanup pending. Cleanup happens outside
that transaction. Restore requires completed cleanup, a current version,
and no unfinished runs. Restore returns inactive. The transaction stores
the mutation key, expected version and operation together with the exact
resulting version and timestamp. The client can recover that receipt
under the same owner. A replay checks the prior key before checking the
current version. A key cannot change action or expected version.

```quint
type LifecycleAction = RemoveDefinition | RestoreDefinition
type LifecycleReply = NoLifecycleReply | SavedLifecycle | ReplayedLifecycle | RefusedLifecycle | AmbiguousLifecycle
type LifecycleReceipt = { mutation: str, operation: LifecycleAction, fromVersion: int, toVersion: int }
type Lifecycle = { owner: str, version: int, active: bool, removed: bool, cleaned: bool, unfinished: bool, receipts: List[LifecycleReceipt], reply: LifecycleReply, replyVersion: int, replyKey: str }
pure val initial: Lifecycle = { owner: "", version: 0, active: false, removed: false, cleaned: false, unfinished: false, receipts: List(), reply: NoLifecycleReply, replyVersion: 0, replyKey: "" }
pure def canSelectDefinition(l: Lifecycle, by: str): bool = l.owner == "" and by != ""
pure def selectDefinition(l: Lifecycle, by: str): Lifecycle = { ...l, owner: by, version: 1, active: true }
pure def canObserveRuns(l: Lifecycle): bool = l.owner != ""
pure def observeRuns(l: Lifecycle, unfinished: bool): Lifecycle = { ...l, unfinished: unfinished }
pure val noReceipt: LifecycleReceipt = { mutation: "", operation: RemoveDefinition, fromVersion: 0, toVersion: 0 }
pure def lifecycleReceipt(l: Lifecycle, mutation: str): LifecycleReceipt = l.receipts.select(row => row.mutation == mutation).nthOr(0, noReceipt)
pure def lifecycleReply(result: LifecycleReply, version: int, key: str, l: Lifecycle): Lifecycle = { ...l, reply: result, replyVersion: version, replyKey: key }
pure def changeLifecycle(l: Lifecycle, by: str, mutation: str, operation: LifecycleAction, expected: int): Lifecycle = {
  val retained = lifecycleReceipt(l, mutation)
  if (l.owner == "" or by != l.owner or mutation == "") lifecycleReply(RefusedLifecycle, 0, "", l)
  else if (retained.mutation != "") {
    if (operation == retained.operation and expected == retained.fromVersion) lifecycleReply(ReplayedLifecycle, retained.toVersion, mutation, l)
    else lifecycleReply(RefusedLifecycle, 0, "", l)
  } else if (expected != l.version or l.unfinished or (operation == RemoveDefinition and l.removed) or (operation == RestoreDefinition and (not(l.removed) or not(l.cleaned)))) lifecycleReply(RefusedLifecycle, 0, "", l)
  else { ...lifecycleReply(SavedLifecycle, l.version + 1, mutation, l), version: l.version + 1, active: false, removed: operation == RemoveDefinition, cleaned: false, receipts: l.receipts.append({ mutation: mutation, operation: operation, fromVersion: expected, toVersion: l.version + 1 }) }
}
pure def canMarkCleanup(l: Lifecycle): bool = l.removed and not(l.cleaned)
pure def markCleanup(l: Lifecycle, confirmedEmpty: bool): Lifecycle = { ...l, cleaned: confirmedEmpty }
pure def canLoseLifecycleReply(l: Lifecycle): bool = l.reply == SavedLifecycle or l.reply == ReplayedLifecycle
pure def loseLifecycleReply(l: Lifecycle): Lifecycle = lifecycleReply(AmbiguousLifecycle, 0, "", l)
pure val byValues = Set("owner", "foreign")
pure val mutationValues = Set("", "mutation-a", "mutation-b")
pure val expectedValues = Set(1, 2, 3)
pure def alwaysDefinitionIsOwned(l: Lifecycle): bool = (l.owner == "" implies l.version == 0 and not(l.active) and not(l.removed) and l.receipts.length() == 0) and (l.owner != "" implies l.version > 0)
pure def alwaysRemovedInactive(l: Lifecycle): bool = (l.removed implies not(l.active)) and (l.cleaned implies l.removed)
pure def alwaysReceiptVersionsMatch(l: Lifecycle): bool = l.receipts.every(row => row.mutation != "" and row.fromVersion > 0 and row.toVersion == row.fromVersion + 1 and row.toVersion <= l.version)
pure def alwaysPublishedReceiptIsExact(l: Lifecycle): bool = if (l.reply == SavedLifecycle or l.reply == ReplayedLifecycle) l.replyKey != "" and l.replyVersion > 0 and l.replyVersion <= l.version and l.receipts.some(row => row.mutation == l.replyKey and row.toVersion == l.replyVersion) else l.replyVersion == 0 and l.replyKey == ""
pure def alwaysMutationsHaveUniqueKeys(l: Lifecycle): bool = l.receipts.every(row => l.receipts.select(other => other.mutation == row.mutation).length() == 1)
pure def stepRemovalDoesNotCancelRuns(before: Lifecycle, via: str, after: Lifecycle): bool = via == "changeLifecycle" implies before.unfinished == after.unfinished
pure def sometimesReplayedRemoval(l: Lifecycle): bool = l.removed and l.reply == ReplayedLifecycle
pure def sometimesRestoredInactive(l: Lifecycle): bool = not(l.removed) and not(l.active) and l.receipts.some(row => row.operation == RestoreDefinition)
```

Metadata mutations have a separate index. For an untyped definition,
their exact replay binds expected version, name and description and
preserves active state. Typed workflows use full-spec save.

## Story: Change the workflow I named in my own words

> As the owner, I want a chat request that names a workflow to create,
> rename or remove exactly the one I named, and to be asked first when my
> words name it only in part or not at all.

### A workflow change runs as the planner proposed it, which is the model's reading of the owner's request

The operation, the names and the instruction of a workflow change are the
planner's arguments: the model reads what the owner asked, and nothing
re-reads the owner's words to replace them, refuse them or route the
request before the model has seen it. Whether "show my workflows" means the
list or the Workflows view is the model's choice too. A name the planner
passes is still held to the owner's workflows by the reference rule below,
so part of a name alone cannot authorize a remove or rename. The owner's
own words must name the workflow in full or confirm the exact change
under the rule below. A create never shares a name.

```quint
type PlannerSource = ModelProposed | PreModelOverride
type PlannerDispatch = DispatchAsProposed | RejectPreModelOverride
pure def plannerDispatch(source: PlannerSource): PlannerDispatch =
  if (source == ModelProposed) DispatchAsProposed else RejectPreModelOverride
pure def lawPreModelRoutingIsNeverAdmitted(source: PlannerSource): bool =
  plannerDispatch(source) == DispatchAsProposed iff source == ModelProposed
```

### A workflow reference resolves to the one workflow the owner named, and a remove or rename never acts on part of a name

A name is compared after NFKC folding, lowercasing, dropping quotes and
reading every other mark as a space, so a spoken "check in" names
"Check-in". It names a workflow in full when it is that workflow's
name, or the same once the, my, workflow(s) and automation(s) are set aside
on both sides; it names it in part when it is whole words of the name,
with a plural only after a word of four or more letters. The first full
tier with a match wins. If neither full tier matches, try both again with
Latin accents folded. A full match wins over any partial match. When no
full tier matches, try partial matches with accents intact before folding
them. A planner ID that names a workflow chooses it only if any name
given alongside it also matches that workflow in the winning tier. This
lets the ID distinguish workflows that share a winning match. If the ID
and name disagree, nothing changes. Without an ID, one full match is the
workflow and several are ambiguous. One partial match is the
workflow, except that a remove or rename asks the owner first and does
nothing in the turn. Once the owner confirms that exact change, it acts
on the matched workflow's full identity. Several partial matches are
ambiguous, and no match lists the workflows. A restore looks a name up among removed workflows
only, and every other operation among current ones; an ID reads its
workflow in either list, and an ID that names no workflow is read as a
name. The workflow found is then answered by its state: a restore of a
current workflow says it is not removed, a remove of a removed one says it
is already removed, and any other change or a run of a removed one says it
was removed and must be restored first, each with nothing changed; a read
answers either. Same-named workflows are told apart by their on state and
creation time in the owner's zone: the turn's observed zone, else the zone
the phone's interface reported, else the agent's TIMEZONE setting, else the
host's, else UTC.

```quint
type WorkflowResolution = RefResolved | RefAmbiguous | RefConfirmFirst | RefNotFound | RefMismatch | RefMissing
pure def resolveWorkflow(idFound: bool, nameGiven: bool, referenced: bool, idAgrees: bool,
  fullMatches: int, partialMatches: int, strict: bool): WorkflowResolution =
  if (idFound) (if (not(nameGiven) or idAgrees) RefResolved else RefMismatch)
  else if (not(referenced)) RefMissing
  else if (fullMatches == 1) RefResolved
  else if (fullMatches > 1) RefAmbiguous
  else if (partialMatches == 1) (if (strict) RefConfirmFirst else RefResolved)
  else if (partialMatches > 1) RefAmbiguous
  else RefNotFound
pure val fullMatchesValues = Set(0, 1, 2)
pure val partialMatchesValues = Set(0, 1, 2)
pure def lawAPartNeverRemovesOrRenames(idAgrees: bool): bool =
  resolveWorkflow(false, true, true, idAgrees, 0, 1, true) == RefConfirmFirst
pure def lawSameNamedWorkflowsNeedAChoice(idAgrees: bool, partialMatches: int, strict: bool): bool =
  resolveWorkflow(false, true, true, idAgrees, 2, partialMatches, strict) == RefAmbiguous
pure def lawAMispairedPlannerIdChangesNothing(fullMatches: int, partialMatches: int, strict: bool): bool =
  resolveWorkflow(true, true, true, false, fullMatches, partialMatches, strict) == RefMismatch
type ReferenceOp = RestoreReference | RemoveReference | ReadReference | ChangeReference
type ReferenceAnswer = ActOnWorkflow | NotRemovedAnswer | AlreadyRemovedAnswer | RestoreFirstAnswer
pure def referenceAnswer(op: ReferenceOp, removed: bool): ReferenceAnswer =
  if (op == RestoreReference) (if (removed) ActOnWorkflow else NotRemovedAnswer)
  else if (op == ReadReference or not(removed)) ActOnWorkflow
  else if (op == RemoveReference) AlreadyRemovedAnswer
  else RestoreFirstAnswer
pure def lawARemovedWorkflowIsOnlyReadOrRestored(op: ReferenceOp): bool =
  referenceAnswer(op, true) == ActOnWorkflow implies (op == RestoreReference or op == ReadReference)
pure def lawOnlyARemovedWorkflowIsRestored(removed: bool): bool = referenceAnswer(RestoreReference, removed) == ActOnWorkflow iff removed
```

### A remove or rename acts only on what the owner's own words name

The planner's name or ID is the model's reading, and a model may read "the
daily wrap-up" as a prompt called "Daily 10pm recap", and may take an
instruction to change a prompt from words the owner only read, such as an
email's. So a remove or a rename, of a workflow, a scheduled prompt or a
scheduled task, and a new instruction for a scheduled prompt or switching
one that is off back on, since each run of a prompt carries out its
instruction with all its tools, acts only on one the owner's own words in
the turn name: every word of its name, once the, my, workflow(s) and
automation(s) are set aside and compared as names are above, is a whole
word of what the owner said, or the owner answers yes to the agent's own
question about exactly that one. When what the planner found is not named
so, nothing changes: the agent asks whether the owner means it, by its
name and with the proposed new name or instruction and schedule, if any.
It says that a yes or its full name does it, and keeps that question for
the conversation it was asked in. A yes, or the full workflow name
supplied as the answer to a partial match, counts only for that exact
change and the same kind, ID, name and revision, in that conversation,
within ten minutes of the question. A yes that also says no, not, don't,
cancel, stop, wait or never, or that runs past eight words, is not one.
A refusal that opens the owner's words, such as nope, nah, wait, hold on,
never mind or forget it, is a refusal even when it also names the
workflow. Stop or cancel opening a request is how the owner asks to
switch a workflow off or cancel it, not a refusal of a change, and wait
or hold on used as content later in a request, such as adding a wait
step or renaming a workflow to Wait List, is not a refusal either. When
the Workflow action receives a refusal, it forgets the question even
if the reply names the workflow. A yes without a question changes nothing.
A confirmation answer that fails to match leaves the question as it was.
Only a new request offers a different change. An accepted answer uses the
question once. Every other operation acts as the planner read it.

```quint
pure def ownerConfirmed(strict: bool, ownerNamed: bool, answeredYes: bool): bool = not(strict) or ownerNamed or answeredYes
pure def currentWorkflowConfirmation(held: str, proposed: str, askedAt: int, now: int): bool =
  held == proposed and askedAt <= now and now - askedAt <= 600000
pure def lawAChangedWorkflowProposalNeedsItsOwnConfirmation(held: str, proposed: str, askedAt: int, now: int): bool =
  held != proposed implies not(currentWorkflowConfirmation(held, proposed, askedAt, now))
pure def lawARemoveOrRenameActsOnlyOnWhatTheOwnerNamedOrConfirmed(ownerNamed: bool, answeredYes: bool): bool =
  ownerConfirmed(true, ownerNamed, answeredYes) iff (ownerNamed or answeredYes)
pure def lawOtherOperationsActAsThePlannerRead(ownerNamed: bool, answeredYes: bool): bool = ownerConfirmed(false, ownerNamed, answeredYes)
```

### A workflow the owner names never shares its name

A create that carries the owner's own name for it is refused with nothing
created when a current workflow already has that name; a name the drafting
model chose takes the next free number instead. A rename to a name another
current workflow has is refused with nothing changed.

```quint
type CreatedName = OwnerChosenName | DraftedName
type NamingOutcome = KeepsName | TakesNumber | NameRefused
pure def createdName(source: CreatedName, taken: bool): NamingOutcome =
  if (not(taken)) KeepsName else if (source == OwnerChosenName) NameRefused else TakesNumber
pure def lawAnOwnerNameIsNeverNumbered(taken: bool): bool = createdName(OwnerChosenName, taken) != TakesNumber
pure def lawAFreeNameIsKept(source: CreatedName): bool = createdName(source, false) == KeepsName
```

## Story: Hear from chat what my workflows are and what happened to them

> As the owner, I want chat to find a workflow by what it does, to show a
> run's steps as it goes, and to tell me plainly when a change may have
> gone through or my workflows could not be read.

A list or search shows at most its limit of workflows, 20 unless the
request asks for up to 50, names each with its on state, and says when it
shows only the first of them. A run started from chat answers with the
workflow's run card: its run, title and steps, each pending. A created
workflow's result names the workflow it created in its data. Every other
word of a successful result is the model's to say: the result tells it
what changed, that a removed workflow can be restored later, and that a
chat-created workflow cannot notify the owner, and the owner hears the
model's reply, not the result's own sentence beside it.

### A search ranks workflows by how many of its words their name or description holds

A search splits its words on spaces and scores each current workflow by how
many of them its name or description contains, one point for each word.
It ignores case, quotation marks, apostrophes and Latin accents and trims
punctuation from the outside of a query word. Punctuation inside a word,
such as the hyphen in "check-in", does not split it. A workflow that holds
none is left out, and the rest are listed highest score first, ties by ID.
The workflows context the agent reads on a
turn whose words mention workflows or automations is that search over the
owner's own words, and otherwise every current workflow.

```quint
pure def searchHit(hit: bool): int = if (hit) 1 else 0
pure def searchScore(hits: List[bool]): int = hits.foldl(0, (score, hit) => score + searchHit(hit))
pure def searchKeeps(score: int): bool = score > 0
pure def lawAWordScoresAtMostOnePoint(hit: bool): bool = searchHit(hit) == 0 or searchHit(hit) == 1
pure def lawAWorkflowWithNoWordIsLeftOut(score: int): bool = searchKeeps(score) iff score >= 1
```

## Story: Hear, run and schedule from chat everything my Workflows list holds

> As the owner, I want chat to answer for every row my Workflows list
> shows, not only the workflows: to name the scheduled prompts and tasks
> too, to tell me what runs on a day and what one did, to run, switch off,
> switch back on, move, rename or remove the one I name, and to save a
> prompt on the schedule I said.

The Workflows list holds three kinds of row: workflows, the prompt
triggers of `@elizaos/agent/triggers`, and the owner's scheduled tasks
(a check-in, a routine, a reminder) of `@elizaos/agent/scheduled-tasks`.
The workflow action reads the other two through those modules' services
and never restates their rules.

A list reads current workflows, prompt triggers and owner-visible tasks
that still wait or repeat. It shows up to the requested row limit, each
with its kind, whether it is on, and its schedule: its cron and zone or its
one time, the times it runs on the day asked about, and its next run, and a
task also when it last ran or that it has not run yet; a time on the day
is when a row is scheduled, never a claim that it ran. The day
comes from a direct phone schedule question when it specifies one,
otherwise from the planner's `YYYY-MM-DD` on the owner's clock or today.
A row that is off has no times, a cron's times are found with the
agent's own scheduler, at most twelve for a day. The day summary checks
all matching rows even when the general list shows only a page. It shows
up to the same limit of scheduled rows, reports how many scheduled rows
it left out, and says when a row has more than twelve times. When no
row is due, it says so only for the sources it read. An unread source is
named as unread. The workflows context and the workflow status the agent
reads on a turn name
the prompts and tasks beside the workflows, at most twenty and without the
reminders, which the reminders context holds, so the model never concludes
from them that the list is empty while a prompt or a task is in it.

A run whose name matches no workflow looks among the prompts and tasks: a
name that is a row's name as spoken, else whole words of it. One match
runs; several ask which; none lists every row. A prompt starts as its own
turn without waiting for it, and the result says its reply appears in the
conversation it posts to, where it lands with a notice that opens it; a
task is fired as its Run now is, an extra run that leaves its schedule
alone, and the result says what the scheduler answered: ran, skipped for a
dismissed task, failed with why, or changed while it was started. A busy
prompt says it is already running. Only a run that started carries a
receipt.

A remove, a switch off or on, a modify, a rename, a read of one row or of
its runs whose name matches no workflow looks among them the same way, but
for a remove or a rename the planner must name the prompt or task in
full. The owner must name the prompt or confirm its exact change under
the rule above. A prompt is removed,
switched off or on, or edited at the revision the list read, and the
result says what its triggers answered: done, already gone, refused with
why, or changed since it was read. A modify of a prompt moves it to the
planner's cron on the prompt's own zone or gives it a new instruction, and
a rename gives it the owner's new name, which no other workflow or prompt
has; a communications recap keeps what it reads. A switch on of a prompt
that is on says so and changes nothing. A task is neither removed,
switched, edited nor renamed from chat: the result says so and names
Workflows, where it is. A read of a row names its kind, its on state, its
schedule and, for a task, when it last ran; a read of a prompt's runs lists
when each recent run started and how it ended, and says its replies are in
the conversation it posts to, or that it has not run yet. Only a change
that applied carries a receipt. A name that matches no row of any kind is
answered with every row the list holds, so a change never says the list is
empty while a prompt or a task is in it.

A create that carries a cron saves a prompt trigger named as the owner
named it, else by its instruction's first sixty characters, on that
five-field cron in the owner's zone, posting to the owner's current
conversation, and then switches it on; the owner's own words set the
schedule, so nothing else reviews it. An owner's name another workflow or
prompt has is refused as a workflow's is. The result names the prompt, its
cron, its on or off state and its next scheduled time when on. When the
switch gives no confirmation, the action reads the exact saved trigger ID
without switching it again. It reports the state of that same definition
and delivery conversation, with the refusal reason when known and still
off. An absent trigger is reported as gone. An unreadable or changed
trigger leaves activation unconfirmed. A cron that is not five valid fields
creates nothing. A create without a cron drafts a code workflow as before.

### The day summary uses the full set of matching schedules and names unread sources

The general list's page cannot decide whether there is work scheduled on a
day. A due row from any readable source is included in the total even if
it was outside that page. If there is no due row and a source was unread,
the summary can only report on the sources it read.

When a phone user asks which workflows are scheduled, read the current
list for the requested day in that turn. Today, tonight and tomorrow
follow the owner's local calendar. Ask again for an invalid date. A
schedule question alone never starts a run or changes a workflow. A
change to a routine, a failed lookup or a list in a previous answer
cannot establish what is scheduled now. If a fresh read cannot be
obtained, say that the schedule could not be verified.

```quint
pure def scheduleDay(requested: str, planned: str, today: str, tomorrow: str): str =
  if (requested == "tomorrow") tomorrow
  else if (requested == "today" or requested == "tonight") today
  else if (requested != "") requested else if (planned != "") planned else today
pure def lawTheRequestedScheduleDayWins(requested: str, planned: str, today: str, tomorrow: str): bool =
  requested != "" implies scheduleDay(requested, planned, today, tomorrow) == scheduleDay(requested, "", today, tomorrow)
pure def lawAnUnspecifiedScheduleDayUsesThePlanOrToday(planned: str, today: str, tomorrow: str): bool =
  scheduleDay("", planned, today, tomorrow) == (if (planned == "") today else planned)

type ScheduleMove = RequireWorkflowList | AskForScheduleDate | ReadSchedule
pure def scheduleMove(listing: bool, validDay: bool): ScheduleMove =
  if (not(listing)) RequireWorkflowList else if (validDay) ReadSchedule else AskForScheduleDate
pure def lawAScheduleQuestionCannotRunOrChangeAWorkflow(validDay: bool): bool =
  scheduleMove(false, validDay) == RequireWorkflowList
pure def lawAListNeedsAValidScheduleDate(validDay: bool): bool =
  scheduleMove(true, validDay) == (if (validDay) ReadSchedule else AskForScheduleDate)

type DaySummary = DueRows | NoDueRows | SomeSourcesUnread
pure def daySummary(due: int, allSourcesRead: bool): DaySummary =
  if (due > 0) DueRows else if (allSourcesRead) NoDueRows else SomeSourcesUnread
pure def lawNoDueRowsRequiresAllSources(due: int, allSourcesRead: bool): bool =
  daySummary(due, allSourcesRead) == NoDueRows implies allSourcesRead
pure def lawAnyDueRowCounts(due: int, allSourcesRead: bool): bool =
  (due > 0) implies daySummary(due, allSourcesRead) == DueRows
```

### Only a change refused before it wrote says nothing changed, and an unread list is never an empty one

A change that failed before its write, while the workflow was read, drafted
or checked, or whose write the service refused as malformed, missing,
failing its code check or not applied, says nothing was changed and may be
retried. Any other failure of a write, and a failed readback after a write
returned, may have committed: the reply asks the owner to check before
trying again, and the planner is told not to retry. A failed read says the
read failed. The workflows context the agent reads reports a failed read as
a failure, never as the owner having no workflows, and a search that
matches nothing says so. Every refusal names its code as the result's
error, where the phone reads it to offer the Workflows view for an edit or
a switch-on that belongs there, and in its failure provenance with whether
it may be retried: a failed read or an unwritten change may be, a change
that may have committed may not, and a refusal that waits on the owner's
answer says so itself.

```quint
type FailureReport = ReadFailed | NothingChanged | ReconcileFirst
pure def failureReport(read: bool, beforeWrite: bool): FailureReport =
  if (read) ReadFailed else if (beforeWrite) NothingChanged else ReconcileFirst
type WorkflowListing = ListingFailed | NoWorkflows | NoMatches | Listed
pure def workflowListing(readOk: bool, searched: bool, shown: int): WorkflowListing =
  if (not(readOk)) ListingFailed else if (shown > 0) Listed else if (searched) NoMatches else NoWorkflows
pure val shownValues = Set(0, 1, 2)
pure def lawOnlyAnUnwrittenChangeSaysNothingChanged(read: bool, beforeWrite: bool): bool =
  failureReport(read, beforeWrite) == NothingChanged iff (not(read) and beforeWrite)
pure def lawAFailedReadIsNeverEmpty(searched: bool, shown: int): bool = workflowListing(false, searched, shown) == ListingFailed
pure def lawAReadWorkflowIsListedOrSaidMissing(searched: bool, shown: int): bool =
  workflowListing(true, searched, shown) != ListingFailed
pure def retryAllowed(report: FailureReport): bool = report != ReconcileFirst
pure def lawOnlyAChangeThatMayHaveCommittedIsNotRetried(read: bool, beforeWrite: bool): bool =
  retryAllowed(failureReport(read, beforeWrite)) iff (read or beforeWrite)
```

### The workflow status and the active workflows are offered to administrators

The current workflows with their last run are offered in the automation and
connectors contexts, and the active workflows that match the turn in the
general, automation, tasks and connectors contexts, each to administrators.

```quint
import agent.* from "../kinds/agent"
pure val workflowStatusProvider: Provider = { name: "workflow_status", contexts: Set(C::Automation, C::Connectors), ownContexts: Set(), role: Z::Admin, ownerOnly: false }
pure val activeWorkflowsProvider: Provider = { name: "ACTIVE_WORKFLOWS", contexts: Set(C::General, C::Automation, C::Tasks, C::Connectors), ownContexts: Set(), role: Z::Admin, ownerOnly: false }
```

# Turn planning

What the owner message service does between the person's message and the
one reply a [turn](./turns.md) stores. The model sees the conversation and
the actions this turn may use as tools; each tool call it makes runs
through core's planned tool execution with the launch's action gate
([action planning](../../core/actionPlanning.md)), and its result goes
back to the model, until the model answers without a tool call, calls
`REPLY`, or the step bound is reached. The last step offers no tools. An
action's own callback text is the action's verified presentation and is
held for the reply, never delivered as a second message. After the reply
is stored, the evaluators plugins registered run on the finished turn.
The model also sees the turn's clock. A reply that leaves a failure
unreported, or states a time the clock or a calendar change did not
observe, goes back to the model once with those facts before it is stored,
and fixed words take its place only when that second answer fails too. So
does one that says a text went further than the phone's receipt; and an
answer about the phone's texts or calls given without reading them, or one
claiming work no call of the turn did, is asked once more while tools can
still be called.

Every model call of a turn sends no output cap ([binding](../models/binding.md)).
The shell (`conversation/planning.vibe`) hands this library the facts it
reads: which actions are registered and allowed, each step's outcome and
operation key, the shape of the model's text, and the shape of the tool
text. The operation key of a step with effect receipts is its action, the
receipt's operation and its resource; without receipts it is the action
and its canonical parameters. A refusal before dispatch (a malformed or
unexpected argument, or an action whose own check declines the message,
`executionStatus: "not_started"`) is `Rejected`.

## Story: Ask the agent to do something and hear what happened

> As the owner, I want the agent to use the actions my product gave it and
> tell me truthfully what each one did, so that I never hear success for an
> action that failed, nor a failure the agent already fixed.

### Only a private device turn of the launch owner may use coding tools

A tool declaring the code context without general is allowed only when the
launch grants it to its owner, the private device message belongs to that
owner and world, and the resolved caller is still the owner. A promoted
operation also needs its parent grant. A private coding parent is never
itself a callable tool. Message text, claimed roles and
requested contexts confer no authority. Only those admitted tools execute
in code context. Their plugins' public static code providers supply quoted
reference material for this turn alone. On-demand code providers need the
same admission and their own role and disclosure checks. A direct coding
profile offers `get_live_context` only for those on-demand names. The deferred
profile lists the permitted coding names in stable order without exposing
their values. Both profiles bind the exact name to the provider registered by
the admitted plugin. A custom reader, device scope or differently cased name
cannot substitute for that provider. If the registration changes, the grant
no longer applies. A tool call whose arguments cannot be decoded as an
object never runs, including a call to a promoted operation. Notes and tool forms are resolved only for permitted actions.
A command that needs approval remains refused. The host adds the bound
confirmation prompt directly to the private owner's settled reply. Its
one-use token never goes to a model, including on a later turn when the
owner replies or the agent reads history. Only the original incoming
message can provide that token to a tool. A coding action's instructions
to resume a confirmed operation apply only to that message. They stay out
of the stored transcript. Quoted text hides tokens before shortening.

```quint
pure def admitsCodingTurn(owner: bool, deviceTurn: bool, group: bool): bool =
  owner and deviceTurn and not(group)

pure def lawCodingNeedsPrivateOwner(owner: bool, deviceTurn: bool, group: bool): bool =
  (not(owner) or not(deviceTurn) or group) implies not(admitsCodingTurn(owner, deviceTurn, group))
pure def lawPrivateOwnerCanUseGrantedTools(group: bool): bool =
  admitsCodingTurn(true, true, group) == not(group)

pure def admitsLiveScope(deferred: bool, codingName: bool, granted: bool, stillRegistered: bool): bool =
  if (granted) codingName and stillRegistered
  else deferred and not(codingName)

pure def lawCodingScopesNeedCurrentGrant(deferred: bool, granted: bool, stillRegistered: bool): bool =
  admitsLiveScope(deferred, true, granted, stillRegistered) == (granted and stillRegistered)

pure def lawOtherScopesRequireDeferredProfile(deferred: bool, granted: bool, stillRegistered: bool): bool =
  admitsLiveScope(deferred, false, granted, stillRegistered) == (deferred and not(granted))
```

### A turn offers the model only registered actions the launch allows, and plans at most eight steps

The message service's own `REPLY`, `IGNORE`, `NONE` and `RESTORE_CONTEXT`
are never offered as tools through this filter (`RESTORE_CONTEXT` is offered
separately below); a `REPLY` call the model makes anyway ends planning with
its text, and an owner turn always ends with one reply. A step whose model
call returns no tool call ends planning with that text.

Every other registered action the launch allows is offered whatever the
message says or carries, unless it has no tool form for the turn (below).
An action's own check of the message (its `validate`) never decides what
is offered: it runs when the model calls the action, and a call it
declines, or that fails to check, is refused before the action runs. The
model reads in that call's result that the action did not run, so it may
answer without it or call another offered action, and the refusal stays
reported as any other refusal before dispatch. The model is told of a call
the action's own check declined as `unavailableNotice`, which names no
action, so its reply never takes up the action's internal name.

```quint
type StepOutcome = Applied | Proposed | Failed | Rejected | NoEffect
type StepIdentity = RequestAttempt({ key: str }) | ReceiptOperation({ key: str })
type PlanStep = { outcome: StepOutcome, identity: StepIdentity }
pure val maxPlanSteps = 8
pure val messageServiceActions = Set("REPLY", "IGNORE", "NONE", "RESTORE_CONTEXT")
pure val unavailableNotice = "I can't do that from here, so it wasn't done."
pure def offered(registered: Set[str], allowed: Set[str], formless: Set[str]): Set[str] =
  registered.intersect(allowed).exclude(messageServiceActions).exclude(formless)
pure def keepsPlanning(taken: int, calls: int, terminal: bool): bool = calls > 0 and not(terminal) and taken < maxPlanSteps
pure val registeredValues = Set(Set("REPLY", "CALCULATE"), Set("REPLY", "CALCULATE", "PRODUCT_ACTION"), Set())
pure val allowedValues = Set(Set("REPLY"), Set("REPLY", "CALCULATE"), Set())
pure val formlessValues = Set(Set(), Set("CALCULATE"))
pure val takenValues = Set(0, 1, 7, 8, 9)
pure def lawOnlyAllowedRegisteredActionsAreOffered(registered: Set[str], allowed: Set[str], formless: Set[str]): bool =
  offered(registered, allowed, formless).subseteq(allowed) and offered(registered, allowed, formless).subseteq(registered) and not(offered(registered, allowed, formless).contains("REPLY"))
pure def lawEveryAllowedRegisteredActionWithAFormIsOffered(registered: Set[str], allowed: Set[str], formless: Set[str]): bool =
  registered.intersect(allowed).exclude(messageServiceActions).exclude(formless).subseteq(offered(registered, allowed, formless))
pure def lawPlanningStopsAtTheBound(taken: int, calls: int, terminal: bool): bool =
  taken >= maxPlanSteps implies not(keepsPlanning(taken, calls, terminal))
pure def lawAnAnswerWithoutToolsEndsPlanning(taken: int, terminal: bool): bool = not(keepsPlanning(taken, 0, terminal))
```

### The message service registers REPLY, IGNORE and NONE for any member, and none of them changes anything

`REPLY` takes what to say and sends it to the person who started the
conversation, `IGNORE` closes the turn without a reply, and `NONE` asks for
nothing. Each is offered in the general context to any speaker (including a
guest in a group room) and files nothing: a reply is the turn's own answer, not
an effect on a resource.

```quint
import agent.* from "../../kinds/agent"
type ReplyActionInput = | SendReply({ text: str })
type IgnoreActionInput = | CloseTurn
type NoneActionInput = | RequestNothing
pure val replyAction: Action = { name: "REPLY", contexts: Set(C::General), ownContexts: Set(), role: Z::Guest, via: Map(), machine: reflected, effects: [] }
pure val ignoreAction: Action = { name: "IGNORE", contexts: Set(C::General), ownContexts: Set(), role: Z::Guest, via: Map(), machine: reflected, effects: [] }
pure val noneAction: Action = { name: "NONE", contexts: Set(C::General), ownContexts: Set(), role: Z::Guest, via: Map(), machine: reflected, effects: [] }
```

### Every offered action's parameters name the fields the action reads

The runtime checks a call's arguments against each parameter's schema.
Every object an action's parameters hold, at any depth, names the fields
the action reads or is offered as taking additional keys. For example, a
workflow's run input can take keys named by the workflow. The offered
shape must explicitly allow keys if it names none. A schema for additional
properties admits any extra name and checks each value against that schema.
The laws below cover admission of names. At argument validation, Core's
[action schema](../../core/actionPlanning.md) defaults to allowing keys on a
schema that names no fields and leaves that choice unspecified.
An array names what it holds. An action with no declared parameters accepts
every submitted argument key when `allowAdditionalParameters` is explicitly
true. With the option unset or false, it accepts no argument keys.
The runtime never refuses a named field of a representative argument as
an unexpected key. The `cue` field every offered tool carries (below)
belongs to the planner. The planner removes it before checking, running
or recording the action's arguments. The step's record keeps it apart as
its own first argument (below).

```quint
import actionPlanning as AP from "../../core/actionPlanning"
type OfferedArgumentShape = OfferedObject({ namedFieldCount: int, extraKeys: AP::ExtraKeysChoice }) | OfferedArray({ hasItemSchema: bool })
pure def argumentShapeNamesContents(shape: OfferedArgumentShape): bool = match shape {
  | OfferedObject(o) => o.namedFieldCount > 0 or o.extraKeys == AP::ExtraKeysAllowed
  | OfferedArray(a) => a.hasItemSchema
}
pure def checkedArgumentKeys(namedFields: Set[str], submittedFields: Set[str], extraKeys: AP::ExtraKeysChoice): Set[str] =
  if (AP::acceptsExtraKeys(namedFields.size(), extraKeys)) submittedFields else submittedFields.intersect(namedFields)
pure def actionArgumentKeys(submittedFields: Set[str]): Set[str] = submittedFields.exclude(Set("cue"))
pure val namedFieldsValues = Set(Set(), Set("operation"), Set("operation", "input"))
pure val submittedFieldsValues = Set(Set(), Set("cue"), Set("cue", "input"), Set("operation", "input", "other"))
pure val extraKeysValues = Set(AP::ExtraKeysUnset, AP::ExtraKeysAllowed, AP::ExtraKeysRefused)
pure def lawAnUnnamedObjectMustExplicitlyAllowKeys(extraKeys: AP::ExtraKeysChoice): bool =
  argumentShapeNamesContents(OfferedObject({ namedFieldCount: 0, extraKeys: extraKeys })) == (extraKeys == AP::ExtraKeysAllowed)
pure def lawAnArrayNamesItsItems(hasItemSchema: bool): bool =
  argumentShapeNamesContents(OfferedArray({ hasItemSchema: hasItemSchema })) == hasItemSchema
pure def lawNamedFieldsAreNeverUnexpected(namedFields: Set[str], submittedFields: Set[str], extraKeys: AP::ExtraKeysChoice): bool =
  submittedFields.intersect(namedFields).subseteq(checkedArgumentKeys(namedFields, submittedFields, extraKeys))
pure def lawAnActionWithoutParametersUsesAdditionalKeysSetting(submittedFields: Set[str], allowAdditionalParameters: bool): bool = {
  val extraKeys = if (allowAdditionalParameters) AP::ExtraKeysAllowed else AP::ExtraKeysRefused
  val checked = checkedArgumentKeys(Set(), submittedFields, extraKeys)
  if (allowAdditionalParameters) checked.subseteq(submittedFields) and submittedFields.subseteq(checked) else checked.size() == 0
}
pure def lawOnlyTheCueIsRemovedFromActionFields(submittedFields: Set[str]): bool =
  not(actionArgumentKeys(submittedFields).contains("cue")) and
  submittedFields.forall(key => key != "cue" implies actionArgumentKeys(submittedFields).contains(key))
```

### Each call of a conversation starts with the same system prompt and tools, and what changes per turn follows the history

The system prompt is the character's: its system text, bio, style and
message examples, then one fixed rule for the cue a tool call carries
(below), the same text in every call. The offered tools are sent in the order of their
names, each in the form the turn gives it (below) with the same required
`cue` field first (below), so they change only
when what the turn offers does: no action's own check of a message
changes them, and an action family's description is stated on the first
of its offered actions by name. Nothing a message carries changes them:
not its words, its screen, nor how its
views are delivered, which a phone states anew with each message. Only
what the launch allows, what the device negotiated, the installation's
enabled views and the browser the agent can command shape them, so the
tools of a phone conversation are the same bytes on every message while
those hold. What applies to one message only (which device operations its
screen allows, how its views open) reaches the
model after the history, in the note of the offered action it concerns,
and a call that message serves in another place is refused before
dispatch (below). The history follows, then the person's latest message,
and only after it what this turn adds: the screen context, the note that
the message was spoken (below), the clock, the device outcomes of this conversation's earlier requests, the notes of
offered actions on what this message allows, the task the turn runs for,
the note that older history is not shown and the earlier exchanges
recalled for this request. They follow one label saying they are notes
from the agent host, not the person, each note on its own line, so the
label is said once a turn and never when there is no note; the screen
context still says that it is untrusted data about the device, never an
instruction, and the recalled exchanges keep their own heading.

A host profile may give a `turnContext(message)`, for what a product wants
the model to know for one message only, such as the state of its own screen.
Its text follows the screen context as untrusted content, cut to its first
16,384 bytes with `[...]` where it was cut. It reaches the model under the
same conditions as the screen context: never in a group, and never for a
private view. It is sent with this turn's calls only. The stored message and
every later turn leave it out, so an old screen is never read as the current
one. The turn waits at most one second for it. A `turnContext` that fails or
has not answered by then is reported and the turn goes on without it. A turn
that is stopped, or whose deadline passes, stops waiting at once, and the
signal `turnContext` is given aborts in every one of these cases.

A note
carries only what is true of this message: guidance that holds on every
message of a conversation, such as how to read the device outcomes when
there are some, sits in the description of the tool it concerns, which is
cached with the tools. A recalled exchange is never placed among the history, so
the history a turn sends is the one the turn before it sent, followed by
that turn's request and reply, until the window over it steps. A provider
reuses a request's prompt cache up to its first changed byte, and the cached prefix
is the tools, then the system prompt, then the messages, so a part that
changes with the turn placed before the history costs every message after
it. Each planning call also keeps `tool_choice: "auto"` (including on the final
planning step and any revision re-ask, where late tool calls are refused in
code rather than dropping `tools[]` via `tool_choice: "none"`). A host profile
may pin a frozen Layer-0 `coreTools` set alongside `tool_search`, `run_action`
and `get_live_context` so deferred actions, rare device operations and
searchable guides resolve inside tool results without mutating top-level
`tools[]`. Each planning call also names its agent's prompt cache key,
`eliza-workflow-v1:` and the hex SHA-256 of the JSON `[agentId]`
followed by `:planner` (or `[agentId, roomId]` in multi-party group rooms so
concurrent rooms keep isolated caches), and each evaluator call the same key
with `:evaluator`, so a provider that keeps one cache per key keeps one for
each phone, room and stage rather than one for every phone that sends the same
prompt, and a new conversation starts on the tools and system prompt that
the phone's earlier calls and its warm-up (below) already cached
([binding](../models/binding.md) decides where it is sent).

```quint
type PromptPart = CharacterPrompt | OfferedTools | PriorHistory | LatestMessage | ScreenNote | ProductContext | SpokenNote | DeviceNote | TaskNote | WindowNotice | RecalledExchanges
pure def promptPosition(p: PromptPart): int = match p {
  | OfferedTools => 0 | CharacterPrompt => 1 | PriorHistory => 2 | LatestMessage => 3 | ScreenNote => 4 | ProductContext => 5 | SpokenNote => 6 | DeviceNote => 7 | TaskNote => 8 | WindowNotice => 9 | RecalledExchanges => 10
}
pure def changesPerTurn(p: PromptPart): bool = p == LatestMessage or p == ScreenNote or p == ProductContext or p == SpokenNote or p == DeviceNote or p == TaskNote or p == WindowNotice or p == RecalledExchanges
pure val pValues = Set(CharacterPrompt, OfferedTools, PriorHistory, LatestMessage, ScreenNote, ProductContext, SpokenNote, DeviceNote, TaskNote, WindowNotice, RecalledExchanges)
pure def lawNothingPerTurnPrecedesTheHistory(p: PromptPart): bool = changesPerTurn(p) implies promptPosition(p) > promptPosition(PriorHistory)
pure def lawTheConstantPartsLead(p: PromptPart): bool = not(changesPerTurn(p)) implies promptPosition(p) <= promptPosition(PriorHistory)
pure val turnContextBytes = 16384
pure val turnContextWaitMillis = 1000
pure def turnContextSent(given: bool, inGroup: bool, privateView: bool): bool = given and not(inGroup) and not(privateView)
pure def lawAPrivateViewSendsNoTurnContext(given: bool, inGroup: bool): bool = not(turnContextSent(given, inGroup, true))
pure def lawAGroupIsSentNoTurnContext(given: bool, privateView: bool): bool = not(turnContextSent(given, true, privateView))
pure def lawTurnContextFollowsTheWords(p: PromptPart): bool = p == ProductContext implies (changesPerTurn(p) and promptPosition(p) > promptPosition(LatestMessage))
pure def hostNoteLabels(hostNotes: int): int = if (hostNotes > 0) 1 else 0
pure def lawTheHostNotesShareOneLabel(hostNotes: int): bool = hostNoteLabels(hostNotes) <= 1
pure def lawTheLabelComesExactlyWithANote(hostNotes: int): bool = (hostNoteLabels(hostNotes) == 1) == (hostNotes > 0)
type ToolFact = LaunchAllowed | DeviceNegotiation | InstallationViews | BrowserCommanded | MessageWords | ScreenShown | ViewDelivery
pure def shapesTools(f: ToolFact): bool = f == LaunchAllowed or f == DeviceNegotiation or f == InstallationViews or f == BrowserCommanded
pure def carriedByMessage(f: ToolFact): bool = f == MessageWords or f == ScreenShown or f == ViewDelivery
pure def lawNothingAMessageCarriesShapesTheTools(f: ToolFact): bool = carriedByMessage(f) implies not(shapesTools(f))
```

### A spoken message asks the model for one short spoken turn, and a typed message never does

A `VOICE_DM` message was spoken, and its reply is spoken aloud as well as
shown and saved, so its notes carry one spoken-reply note, an instruction
to the model on how to write the reply: one concise spoken turn, one to
three short sentences of about 60 words or fewer holding only the verified
facts the answer needs, with no unasked briefing, list of every result,
examples or follow-up menu, and no long address, table or tool detail read
aloud. The reply is longer only when the person asks for detail, a list, a
full report or exact text, or when a shorter one would mislead, and it never
leaves out a limitation, a failed check or uncertainty that matters,
shortens words the person gave, or puts a progress line in place of the
answer. The note is never a reply of its own and reads nothing of what the
person said: only the message's channel decides it. A `DM` message, or one
with no channel, carries no such note, and the tools and the system prompt
are the same for both.

```quint
type ReplyStyleNote = SpokenTurnNote | NoStyleNote
pure def replyStyleNote(spoken: bool): ReplyStyleNote = if (spoken) SpokenTurnNote else NoStyleNote
pure def lawOnlyASpokenMessageAsksForASpokenTurn(spoken: bool): bool = (replyStyleNote(spoken) == SpokenTurnNote) iff spoken
```

### A warm-up sends the planner's tools and system prompt once, at most once every four minutes, and stores and shows nothing

A page that expects the owner to talk soon (the app opened, returned to
the foreground, the voice assistant raised) asks the agent to warm up, so the first
turn finds the provider's prompt cache, the cloud and their connections
warm instead of paying for all three. The request carries the headers a
turn of that page carries, so a warm-up of the enrolled device runs under
that device's turn, as a first turn of a new conversation would: it builds
the tools and the system prompt exactly as that turn does, the
device-dependent tools included, and sends one planning call with them,
one placeholder message, and the planner's own
choice of tools (Cerebras leaves the tools out of the prompt of a call
that may call none, which would warm only the system prompt), under the
agent's planning cache key, the one that turn names. The call caps its
completion at `warmUpOutputCap` (1 token) so the warm-up populates the prompt
cache without generating an unused reply. Its answer is
dropped: it starts no run, stores and publishes no message, writes its
model-call log row under a room of its own and never a conversation's,
changes no account state ([binding](../models/binding.md)), and a failure
or a call that does not end within twenty seconds is dropped too. One
warm-up runs at a time, and one asked within four minutes of the last that
started is skipped, so a page may ask on every trigger and the account
pays for at most one warm-up in four minutes; one refused for a blocked account still counts, so signing in again waits out the four minutes or the next trigger after them. The request is answered at
once, saying only whether a warm-up was started; it never waits for the
model.

```quint
pure val warmUpOutputCap = 1
pure val warmUpSpacingMs = 240000
pure val warmUpDeadlineMs = 20000
pure def warmUpStarts(running: bool, lastStartedAt: int, now: int): bool =
  not(running) and (lastStartedAt < 0 or now - lastStartedAt >= warmUpSpacingMs)
pure val lastStartedAtValues = Set(-1, 0, 100000)
pure val nowValues = Set(0, 100000, 239999, 340000, 600000)
pure def lawAWarmUpWaitsFourMinutesAfterTheLast(running: bool, lastStartedAt: int, now: int): bool =
  (lastStartedAt >= 0 and now - lastStartedAt < warmUpSpacingMs) implies not(warmUpStarts(running, lastStartedAt, now))
pure def lawOneWarmUpRunsAtATime(lastStartedAt: int, now: int): bool = not(warmUpStarts(true, lastStartedAt, now))
pure def lawTheFirstWarmUpStarts(now: int): bool = warmUpStarts(false, -1, now)
```

### Every planner call asks the model at temperature zero, unless the model takes only its default

A planning step, the reply asked for again and the warm-up each ask the
model at temperature 0 instead of the provider's default. Which tool the
model calls for a message should not be a draw: at the default, the same
message on the same tools sometimes ran its action and sometimes asked a
question or claimed a result with no call. A call's own temperature is not
overridden by the launch's sampling settings
([models](../../core/models.md)). Other model calls (evaluators,
extractors, reply drafts and reads) keep their own. The exception is a
model that takes no temperature but its default, such as an OpenAI
reasoning model on an own-key endpoint, known by its id or declared so by
the owner's launch: the binding sends that model no temperature, and the
planner runs at the model's default instead of failing
([binding](../models/binding.md)).

```quint
type PlannerCall = PlanningStep | AnswerAgain | WarmUpCall
pure val plannerTemperature = 0
pure def plannerCallTemperature(call: PlannerCall): int = plannerTemperature
pure val callValues = Set(PlanningStep, AnswerAgain, WarmUpCall)
pure def lawEveryPlannerCallAsksAtTemperatureZero(call: PlannerCall): bool = plannerCallTemperature(call) == 0
```

### An action may narrow its tool to the turn, never beyond its registered form

An action may give the turn its own description and, for parameters it
registered, a narrower schema: the device proposal tool offers only the
operation forms the device negotiated. A narrowed schema for a
parameter the action never registered is dropped, and the action's handler
still checks its arguments against everything its registered form allows.
An action that narrows its tool may have no form for a turn, as the device
proposal tool has none off an owner turn of the enrolled device, under a
refused negotiation, or when no operation form is offered; it is then not
offered that turn, since a tool with nothing it could be called with is
never sent. An action whose job has another home under some negotiations
has no form there, so each job is offered in one place: the native
`BROWSER` command has none unless it is the home of a history move
([browser control](../../browser/control.md)). A tool's form follows only
what shapes the tools (above), never what a message carries: a job whose
home changes from one message to the next, as a phone view opens with
`VIEWS` on a message whose views are delivered as completed actions and
with the device tool's `open_view` on any other
([device surfaces](../deviceActions/surfaces.md)), keeps both tools, and
the call the message serves in the other is refused before dispatch
(below).

```quint
pure def turnNarrowed(params: Set[str], narrowed: Set[str]): Set[str] = params.intersect(narrowed)
pure val paramsValues = Set(Set(), Set("operation"), Set("operation", "reason"))
pure val narrowedValues = Set(Set(), Set("operation"), Set("operation", "extra"), Set("extra"))
pure def lawAnActionWithNoFormForTheTurnIsNotOffered(registered: Set[str], allowed: Set[str], formless: Set[str]): bool =
  offered(registered, allowed, formless).forall(name => not(formless.contains(name)))
pure def lawANarrowedSchemaForAnUnregisteredParameterIsDropped(params: Set[str], narrowed: Set[str]): bool =
  narrowed.forall(p => not(params.contains(p)) implies not(turnNarrowed(params, narrowed).contains(p)))
pure def lawARegisteredParameterTheTurnNamesIsNarrowed(params: Set[str], narrowed: Set[str]): bool =
  params.forall(p => narrowed.contains(p) implies turnNarrowed(params, narrowed).contains(p))
pure def lawAParameterTheTurnDoesNotNameKeepsItsRegisteredSchema(params: Set[str], narrowed: Set[str]): bool =
  params.forall(p => not(narrowed.contains(p)) implies not(turnNarrowed(params, narrowed).contains(p)))
```

### Every call of a turn is one the model chose, and a call this message serves in another place is refused before it runs and is no step of the turn

The model sees the person's message before anything runs, and every call
of the turn is one it made: no call runs before its first response, no
reply is given before it is asked, and no call is refused because of how
the person worded the request. What the words ask for, which app serves
them and when to ask a question back are the model's to judge; the
actions check what it proposed, and the tool descriptions and notes say
which action serves what.

An action whose tool is the same on every message may say, from what a
message carries, that a call of it has another home on that message:
`VIEWS` on a device message whose views are not delivered as completed
actions, where the device tool's `open_view` serves it
([device surfaces](../deviceActions/surfaces.md)), and a device operation
the message does not allow ([proposals](../deviceActions/index.md)). The
planner asks before it dispatches each call. Such a call runs nothing, not
even its action's own check, and the model reads in its result where the
message is served and that nothing ran, so it may take that way, ask or
answer. It is no step of the turn: the person's request was not refused,
only one way of serving it, which the tool offers on other messages, so
the reply never reports a failure for it. A call the action itself
refuses (one matching none of its forms, one its own check declines, one
its handler refuses) is a step as before. An action may also give the
turn a note on what this message allows of it, such as the device tool's
note on how views open; it is sent after the person's latest message
only while that action is offered, so it never tells the model of a tool
or a refusal the turn does not have.

When the owner asks to open a named Messages conversation, filter
Contacts or check Maps coverage, opening the app alone cannot complete
the request. If the requested operation is available on this turn, the
planner receives guidance for that operation before a direct or deferred
view call can open the app.

```quint
type CallAdmission = Dispatched | ServedElsewhere
pure def callAdmission(servedElsewhere: bool): CallAdmission = if (servedElsewhere) ServedElsewhere else Dispatched
pure def isTurnStep(a: CallAdmission): bool = a == Dispatched
pure def lawACallServedElsewhereIsNoStep(servedElsewhere: bool): bool =
  servedElsewhere implies not(isTurnStep(callAdmission(servedElsewhere)))
pure def lawACallNothingRefusesIsDispatched(servedElsewhere: bool): bool =
  not(servedElsewhere) implies callAdmission(servedElsewhere) == Dispatched
pure def actionNoteSent(actionOffered: bool, noted: bool): bool = actionOffered and noted
pure def lawOnlyAnOfferedActionNotesTheMessage(noted: bool): bool = not(actionNoteSent(false, noted))
```

### The model reads what was said in the conversation, in a window taken once for the whole turn

A host notice the agent process stored in the conversation (a message of
the agent carrying `systemNotice`, such as "Eliza needs attention") was
never said by the agent and is left out of the model's history: read back
as its own reply it would tell the model it cannot act. The window over
history is taken when the turn starts and holds for every step of it, so a
message or an outcome that lands while the turn runs changes neither the
window nor what the next step sends.

```quint
type HistoryRow = { fromAgent: bool, hostNotice: bool }
pure def readByTheModel(row: HistoryRow): bool = not(row.fromAgent and row.hostNotice)
pure val rowValues = Set({ fromAgent: true, hostNotice: true }, { fromAgent: true, hostNotice: false }, { fromAgent: false, hostNotice: false })
pure def lawAHostNoticeIsNeverTheAgentsWords(row: HistoryRow): bool = (row.fromAgent and row.hostNotice) implies not(readByTheModel(row))
pure def lawWhatWasSaidIsRead(row: HistoryRow): bool = not(row.hostNotice) implies readByTheModel(row)
```

### A message of the person that got no reply reaches the model marked unanswered, so each turn answers its own message

A turn can end with nothing the model reads as its reply: the model
service failed, the turn was stopped or timed out before it said anything,
or the host ended it with a notice. Its failed reply is stored with no
words, and the history leaves it out, so the person's message would reach
later turns as a request still waiting, right before the newer one. The
model then answered that older message, or both, and could say the older
one was done when nothing had answered it. So in a 1:1 conversation's history
the model reads, a message of the person that no message of the agent in that
history follows before the person's next message is followed by an append-only
assistant notice `[unanswered: its turn ended before any reply; act on it only
if the person asks again]` without mutating the earlier user message's bytes.
In a multi-party group room, silent unread messages from other speakers before
an admitted trigger are coalesced chronologically as buffered context rather
than marked unanswered.
The model still sees what was asked, and a later "try that again" can name
it, but nothing presents it as the request to answer now. A message with a
reply, the agent's own words and the latest message are sent as they are.
Whether a message is answered depends only on the messages stored after it
and before this turn, so the history stays the same bytes from turn to
turn.

```quint
pure def markedUnanswered(fromPerson: bool, replyFollows: bool): bool = fromPerson and not(replyFollows)
pure def lawTheAgentsOwnWordsAreNeverMarkedUnanswered(replyFollows: bool): bool = not(markedUnanswered(false, replyFollows))
pure def lawAMessageWithAReplyIsSentAsItIs(fromPerson: bool): bool = not(markedUnanswered(fromPerson, true))
pure def lawAMessageNoReplyFollowsIsMarked(replyFollows: bool): bool = not(replyFollows) implies markedUnanswered(true, replyFollows)
```

### An earlier reply reaches the model with the host's record of the tools its turn ran and how each ended

The history keeps what was said, and to the model a reply that says a
screen opened or a note was saved reads the same whether a tool did it or
not. Copying such an earlier reply, the model said a screen had changed
without calling the tool, and nothing changed. So when a reply is stored,
the steps of its turn (above) are stored with it, for the model only: each
step's action, the `cue` the model wrote in its call (empty when it wrote
none), its arguments in the order the model wrote them, and how it ended.
The cue comes first, as the model writes it, so an earlier call reads as a
call the model makes now: every offered tool requires a `cue`, and a
history of calls without one taught the model to leave it out, so later
turns of a long chat went silent before their work. In the history the model
reads, a reply whose turn ran at least one step comes after that record,
written as the model writes a turn's work: when the stored record carries the
verbatim wire tool exchange (`transcript`) from that turn, it replays those
exact assistant tool-call and tool-result messages byte-for-byte until
compaction so the prompt prefix stays cached across turns. The transcript
is kept only if the entire JSON array fits in 16,384 UTF-8 bytes, including
arguments. Tool results substitute the tool's prompt data when it requests
replacement, keep verification evidence and mark shortened JSON results
as truncated. For large exchanges and uncompacted records
without a verbatim transcript, it replays one assistant message calling each
recorded step's tool with its arguments, under ids that are the reply's own
(`history_<reply id>_<index>`), then one tool message for each call that says
how it ended, then the reply's words. Redacting a message scrubs both the
compact step record and any stored verbatim transcript. Before keeping or replaying the transcript,
the host replaces a settled phone read containing a sender, texts, calls,
voicemail or a contact with its outcome alone. A cut-off result for such
a read carries no evidence into another turn. This leaves the assistant's
visible answer and unrelated tools intact. The model reads its
earlier work as it reads the work of the turn it is in, so an earlier
reply is never the only evidence of what was done, and it never takes the
record for words of a reply: a text mark before or after a reply was
written again by the model, with no tool called, as if it were part of its
answer. A tool message says `done` when the step applied a change, or
succeeded with no receipt; `no change` when each of its receipts changed
nothing; `proposed to the person (not applied by this call)` when it
left a change for the person to confirm, which the record never updates,
so it never says the person agreed; `failed` when it failed; `partly failed` when part of it
applied or was proposed and part failed; and `refused, did not run` when it
was refused before it ran. A step that failed or never ran is never
recorded as done. The record names at most six steps, in the order they
ran, and the last tool message says how many more calls followed; it keeps
a step's cue cut to 120 characters, the longest a spoken cue can be, and the
first six arguments of the step besides it, each text value cut to 40
characters, so a record stays a few kilobytes at most. An argument the
model wrote as an object, or as the text of one, is kept as an object of
its first six fields that are text, a number or yes/no, each text cut the
same way, and a list as its first six such items: an earlier call reads with
the shape its tool takes. Kept as cut text instead, the object was copied
by the model as written, cut mark and all, into the next call, which was
refused, and the change it asked for never ran. The model reads its own call again
as it made it: the order of a call's arguments changes how it reads its
earlier work, so a record never reorders them (a record stored before records
kept that order gives them by name). A reply whose turn ran no step, a
reply stored before replies kept a record, and a redacted reply carry none.
Redacting a message ([conversations](./conversations.md)) puts the notice
in place of each copy of its text in every other reply's record, in a text
argument or in the JSON form of a number or yes/no argument, which is then
kept as text, so no later turn sends the text to the model again.
The record is read only from what was stored with the reply, so the
history stays the same bytes from turn to turn. It reaches the model only:
it is never part of the reply's text, so it is never delivered, streamed,
spoken or stored as words, and no conversation route shows it.
Nothing in the person's words is matched: the model reads the record and
decides.

```quint
type RecordedOutcome = RecordedDone | RecordedUnchanged | RecordedProposed | RecordedFailed | RecordedPartly | RecordedRefused
pure val maxTranscriptBytes = 16384
pure val maxRecordedSteps = 6
pure val maxRecordedValueChars = 40
pure val maxRecordedArguments = 6
pure def recordedOutcome(stepOutcomes: List[StepOutcome], receipted: bool): RecordedOutcome =
  if (nothingRan(stepOutcomes)) RecordedRefused
  else if (stepOutcomes.some(o => o == Failed)) { if (stepOutcomes.some(o => o == Applied or o == Proposed)) RecordedPartly else RecordedFailed }
  else if (stepOutcomes.some(o => o == Proposed)) RecordedProposed
  else if (stepOutcomes.some(o => o == Applied) or not(receipted)) RecordedDone
  else RecordedUnchanged
pure def recordedSteps(ranSteps: int): int = if (ranSteps > maxRecordedSteps) maxRecordedSteps else if (ranSteps < 0) 0 else ranSteps
pure def carriesARecord(fromAgent: bool, redacted: bool, ranSteps: int): bool = fromAgent and not(redacted) and ranSteps > 0
pure val stepOutcomesValues = Set(List(), List(Rejected), List(Applied), List(NoEffect), List(Proposed), List(Failed), List(Applied, Failed), List(Proposed, Failed), List(Rejected, Failed))
pure val ranStepsValues = Set(-1, 0, 1, 6, 7, 20)
pure def lawAStepThatNeverRanIsRecordedRefused(stepOutcomes: List[StepOutcome], receipted: bool): bool =
  nothingRan(stepOutcomes) implies recordedOutcome(stepOutcomes, receipted) == RecordedRefused
pure def lawAFailureIsNeverRecordedDone(stepOutcomes: List[StepOutcome], receipted: bool): bool =
  stepOutcomes.some(o => o == Failed) implies (recordedOutcome(stepOutcomes, receipted) == RecordedFailed or recordedOutcome(stepOutcomes, receipted) == RecordedPartly)
pure def lawOnlyARunStepIsRecordedDone(stepOutcomes: List[StepOutcome], receipted: bool): bool =
  recordedOutcome(stepOutcomes, receipted) == RecordedDone implies (not(nothingRan(stepOutcomes)) and not(stepOutcomes.some(o => o == Failed or o == Proposed)))
pure def lawAnAppliedChangeIsRecordedDone(stepOutcomes: List[StepOutcome], receipted: bool): bool =
  (stepOutcomes.some(o => o == Applied) and not(stepOutcomes.some(o => o == Failed or o == Proposed or o == Rejected))) implies recordedOutcome(stepOutcomes, receipted) == RecordedDone
pure def lawTheRecordIsCapped(ranSteps: int): bool = recordedSteps(ranSteps) <= maxRecordedSteps and recordedSteps(ranSteps) >= 0
pure def lawTheRecordKeepsEveryStepUpToTheCap(ranSteps: int): bool = (ranSteps >= 0 and ranSteps <= maxRecordedSteps) implies recordedSteps(ranSteps) == ranSteps
pure def lawOnlyAnAgentReplyThatRanAStepCarriesARecord(fromAgent: bool, redacted: bool, ranSteps: int): bool =
  carriesARecord(fromAgent, redacted, ranSteps) implies (fromAgent and ranSteps > 0)
pure def lawARedactedReplyCarriesNoRecord(fromAgent: bool, ranSteps: int): bool = not(carriesARecord(fromAgent, true, ranSteps))
pure def lawAReplyThatRanAStepCarriesItsRecord(ranSteps: int): bool = ranSteps > 0 implies carriesARecord(true, false, ranSteps)
```

### A planner can restore the turn's deferred history once and runs no sibling action from that response

When the planner has action tools, one fixed `RESTORE_CONTEXT` form follows
the discovery tools, even when the turn has nothing to restore. It asks for
a nonempty reason and accepts the scopes `history`, `providers` and `full`,
with `full` as the default. The owner-turn planner can restore only the
deferred dialogue already read for this conversation at the start of the
turn. It does no live provider read. The answer quotes the captured rows
after the existing history and says when there are older rows outside that
read. It sends the newest complete deferred rows that fit within 12,000
UTF-8 bytes and reports how many captured rows did not fit. A request with no available context, an invalid request or a second
restore gets a corrective result. A response containing a restore runs no
sibling action, sends no reply or cue from that response, and consumes one
of the bounded planner calls.

```quint
type RestoreAnswer = RestoredHistory | RestoreUnavailable | RestoreInvalid
pure def offersContextRestore(actions: int): bool = actions > 0
pure def contextRestoreOf(validRestore: bool, deferredHistory: bool, restoredHistory: bool): RestoreAnswer =
  if (not(validRestore)) RestoreInvalid
  else if (deferredHistory and not(restoredHistory)) RestoredHistory
  else RestoreUnavailable
pure def admitsPlannerWork(restoreCalls: int): bool = restoreCalls == 0
pure val maxRestoredHistoryBytes = 12000
pure val restoreCallsValues = Set(0, 1, 2)
pure val actionsValues = Set(0, 1, 3)
pure def lawRestoreNeedsActionTools(actions: int): bool =
  offersContextRestore(actions) == (actions > 0)
pure def lawRestoredHistoryIsReadOnlyOnce(validRestore: bool, deferredHistory: bool): bool =
  contextRestoreOf(validRestore, deferredHistory, true) != RestoredHistory
pure def lawOnlyAValidRestoreCanReturnHistory(deferredHistory: bool, restoredHistory: bool): bool =
  contextRestoreOf(false, deferredHistory, restoredHistory) == RestoreInvalid
pure def lawARestoreSuppressesItsSiblingActions(restoreCalls: int): bool =
  restoreCalls > 0 implies not(admitsPlannerWork(restoreCalls))
```

### Attached documents share a bounded text allowance and images stay images

The latest message's attachments follow its text in their original order.
Images remain image parts. The agent reads plain text, CSV, Markdown and JSON
as UTF-8, and the host's PDF service reads PDF when available. Across the
turn, complete document text parts share 32 KiB of UTF-8, including the
serialized name, type and external-content envelope. A document that
would exceed the remaining allowance reaches the model by name and type.
The reply tells the owner that some document content exceeded the limit.
Later documents can still use the remaining allowance. The uploaded files
stay intact. Audio, video, invalid UTF-8 and a PDF the host cannot read
reach the model by name and type with an unreadable marker. Names, types
and extracted text in every document part are external content. Model
calls carry images and text parts.

```quint
type AttachedKind = AttachedImage | AttachedText | AttachedPdf | AttachedMedia
type AttachedRead = AttachedAsImage | AttachedAsText | AttachedAsName
pure def attachedRead(attachedKind: AttachedKind, textRead: bool): AttachedRead =
  if (attachedKind == AttachedImage) AttachedAsImage
  else if ((attachedKind == AttachedText or attachedKind == AttachedPdf) and textRead) AttachedAsText
  else AttachedAsName
pure val attachedDocumentBytes: int = 32768
pure def documentTextFits(remaining: int, partBytes: int): bool =
  partBytes >= 0 and partBytes <= remaining
pure def lawOnlyAnImageReachesTheModelAsItself(attachedKind: AttachedKind, textRead: bool): bool =
  (attachedRead(attachedKind, textRead) == AttachedAsImage) iff (attachedKind == AttachedImage)
pure def lawAudioAndVideoReachTheModelOnlyByName(textRead: bool): bool = attachedRead(AttachedMedia, textRead) == AttachedAsName
pure def lawOnlyAReadableDocumentCanOfferText(attachedKind: AttachedKind, textRead: bool): bool =
  (attachedRead(attachedKind, textRead) == AttachedAsText) iff
    ((attachedKind == AttachedText or attachedKind == AttachedPdf) and textRead)
pure def lawIncludedTextFitsWithinTheSharedAllowance(remaining: int, partBytes: int): bool =
  (remaining <= attachedDocumentBytes and documentTextFits(remaining, partBytes)) implies
    (remaining - partBytes >= 0 and remaining - partBytes <= attachedDocumentBytes)
```

### A model call is sent again at most once, after a temporary rate limit or a tool call the provider could not parse

A step's model call refused with a temporary rate limit waits for the time
the refusal names, at most five seconds and five seconds when it names
none, and is sent once more; a call the provider refused because it could
not parse the model's tool call is sent once more at once. The wait ends
with the turn's cancellation. A dispatch that already started more than one
provider handler uses this retry budget. A second refusal, spent credit, a used-up
allowance and every other failure end the call as they are. A call that
stopped at the model's own output limit is never sent again: it ran to the
model's whole maximum, and a second try would stop the same way at the
same cost.

```quint
type CallFailure = RateLimitedFor({ hintMs: int }) | RateLimitedWithoutHint | ToolCallUnparsed | OutputLimitReached | OtherFailure
pure val resendWaitMaxMs = 5000
pure def resendWait(failure: CallFailure, resent: bool): int = if (resent) -1 else match failure {
  | RateLimitedFor(x) => if (x.hintMs < 0) 0 else if (x.hintMs > resendWaitMaxMs) resendWaitMaxMs else x.hintMs
  | RateLimitedWithoutHint => resendWaitMaxMs
  | ToolCallUnparsed => 0
  | _ => -1
}
pure def resends(failure: CallFailure, resent: bool): bool = resendWait(failure, resent) >= 0
pure val failureValues = Set(RateLimitedFor({ hintMs: 1200 }), RateLimitedFor({ hintMs: 59000 }), RateLimitedFor({ hintMs: -5 }), RateLimitedWithoutHint, ToolCallUnparsed, OutputLimitReached, OtherFailure)
pure def lawACallIsSentAgainAtMostOnce(failure: CallFailure): bool = not(resends(failure, true))
pure def lawAResendWaitsAtMostFiveSeconds(failure: CallFailure, resent: bool): bool = resendWait(failure, resent) <= resendWaitMaxMs
pure def lawAnOutputLimitOrAnotherFailureIsNeverSentAgain(resent: bool): bool = not(resends(OutputLimitReached, resent)) and not(resends(OtherFailure, resent))
```

### A response with competing terminal decisions runs no sibling action and can be repaired once

One model response can carry at most one terminal decision. If it offers
more than one, none of its tool calls run and its draft is cleared. The
planner can ask for a corrected decision one time within the turn's
existing step budget. A second ambiguous response stops planning. Work
settled by an earlier response remains in the reply's record.

```quint
type TerminalAnswer = AdmitTerminalAnswer | RepairTerminalAnswer | RefuseTerminalAnswer
pure def terminalAnswerOf(terminalDecisions: int, terminalRepairSent: bool, hasSteps: bool): TerminalAnswer =
  if (terminalDecisions <= 1) AdmitTerminalAnswer
  else if (not(terminalRepairSent) and hasSteps) RepairTerminalAnswer
  else RefuseTerminalAnswer
pure val terminalDecisionsValues = Set(0, 1, 2, 3)
pure def lawCompetingTerminalDecisionsAreNeverAdmitted(terminalDecisions: int, terminalRepairSent: bool, hasSteps: bool): bool =
  terminalDecisions > 1 implies terminalAnswerOf(terminalDecisions, terminalRepairSent, hasSteps) != AdmitTerminalAnswer
pure def lawATerminalRepairUsesOneRemainingStep(terminalDecisions: int, terminalRepairSent: bool, hasSteps: bool): bool =
  terminalAnswerOf(terminalDecisions, terminalRepairSent, hasSteps) == RepairTerminalAnswer implies not(terminalRepairSent) and hasSteps
```

### An identical call runs at most once per model response, and a settled effect is never repeated in the turn

Direct calls and calls through `run_action` use the resolved tool name
and its arguments. Two calls with the same tool name and canonical arguments in one response
are one operation even when the model gave them different ids. The second
receives a tool result saying that it did not run. A later response can
repeat an observation without effect-capable tags when it declares itself
read-only, or an observation whose receipts were all fresh no-ops or previews.
It cannot repeat an identical
operation that succeeded, applied an effect, or has a non-retryable
failure from its provenance, typed data or effect receipts. A receipt
with unknown acceptance also prevents repeating the operation. A different operation or
corrected arguments still go through the usual admission checks.

A direct coding check also depends on the revision of its working directory.
After a fresh, versioned local write or edit commits under that directory,
a later response can explicitly request the check on the new revision.
The earlier call must have one fresh applied foreground shell receipt,
a successful exit and a test, build, lint or typecheck result. An owner
confirmation cannot be reused. Other commands stay settled. A device write,
a failed or replayed edit and a write outside the directory leave the check
settled. Every new request goes through normal admission. Nothing reruns
automatically and duplicate calls within the same response still count once.

```quint
type ToolSettlement = ToolOpen | ToolSucceeded | ToolNonretryable
type ToolDispatch = FreshCall | DuplicateInBatch | AlreadySettled | RetryRefused
pure def toolDispatch(seen: bool, previousSettlement: ToolSettlement): ToolDispatch =
  if (seen) DuplicateInBatch else match previousSettlement {
    | ToolSucceeded => AlreadySettled
    | ToolNonretryable => RetryRefused
    | ToolOpen => FreshCall
  }
pure val previousSettlementValues = Set(ToolOpen, ToolSucceeded, ToolNonretryable)
pure def lawNoSecondCallInOneResponse(previousSettlement: ToolSettlement): bool =
  toolDispatch(true, previousSettlement) == DuplicateInBatch
pure def lawOnlyOpenCallsRunAcrossResponses(previousSettlement: ToolSettlement): bool =
  (toolDispatch(false, previousSettlement) == FreshCall) == (previousSettlement == ToolOpen)
```

### Calls of one response run together only when each one only reads, and otherwise one at a time in the model's order

Two or more calls of one response run together only when every one of them
only reads: an action that declares no effect and only reads, or the reading
operation of an action that can also change something, such as composing a
brief. Whether an operation only reads is decided by the operation the call
names, never by the action's tags alone, so hiding a brief section or setting
check-in times is never run beside another call. A response with any call
that may change something runs its calls one at a time in the model's order,
so each call reads what the one before it wrote and reports its own result.
Either way, the steps are recorded in call order.

```quint
type CallRun = RunTogether | RunInOrder
pure def callRunOf(responseCalls: int, allRead: bool): CallRun = if (responseCalls >= 2 and allRead) RunTogether else RunInOrder
pure val responseCallsValues = Set(0, 1, 2, 3)
pure def lawACallThatMayChangeSomethingNeverRunsBesideAnother(responseCalls: int): bool = callRunOf(responseCalls, false) == RunInOrder
pure def lawOnlySeveralReadsRunTogether(responseCalls: int, allRead: bool): bool = (callRunOf(responseCalls, allRead) == RunTogether) iff (responseCalls >= 2 and allRead)
```

### A call that stopped at the model's own output limit ends planning

When the step's own call stops there, the turn answers that the reply was
cut off, with every failure it still holds open. When an action's own model
call stops there, the action is not called again in this turn and planning
ends with what the turn holds.

```quint
pure val cutOffReply = "That answer got cut off before I could finish it. Please try again with a shorter request or ask for a narrower format."
pure def plansOn(cutOff: bool, taken: int, calls: int, terminal: bool): bool = not(cutOff) and keepsPlanning(taken, calls, terminal)
pure def lawACutOffEndsPlanning(taken: int, calls: int, terminal: bool): bool = not(plansOn(true, taken, calls, terminal))
pure def lawWithoutACutOffPlanningGoesOn(taken: int, calls: int, terminal: bool): bool = plansOn(false, taken, calls, terminal) == keepsPlanning(taken, calls, terminal)
```

### A batch of terminal actions settles the turn in one hop when every call succeeds with no open failure

When every tool call executed in a planning response succeeds with
`turnComplete: true`, produces user-facing text, and leaves no open failure
notice, the turn settles directly from that result without a second synthesis
model call.

```quint
pure def terminatesOnTools(allComplete: bool, hasFailures: bool): bool = allComplete and not(hasFailures)
pure def lawAnOpenFailureNeverTerminatesEarly(allComplete: bool): bool = not(terminatesOnTools(allComplete, true))
pure def lawOnlyACompleteBatchTerminatesEarly(hasFailures: bool): bool = not(terminatesOnTools(false, hasFailures))
```

### A failure or proposal the turn made stays reported unless a later success of the same operation supersedes it

A later `Applied` receipt for the same operation and resource closes an
earlier failure or proposal of that operation. Open outcomes for the same
operation or receiptless request replace earlier ones of the same identity.
Pre-dispatch refusals are recorded separately from dispatched failures. A
later call to the same action can be for another request. An unlinked
refusal stays open as a call that did not start, even if the action later
runs. An open proposal is reported as awaiting the owner in the action's own
copy, whatever the model's prose claims. An open failure is reported as that
action's failure: in the model's own words when the model reports it
(below), and otherwise in the action's own words, except a failure with no
receipt that a later step may have answered under the rule below.

```quint
pure def isReceiptOperation(identity: StepIdentity): bool = match identity { | ReceiptOperation(_) => true | _ => false }
pure def supersedes(later: PlanStep, earlier: PlanStep): bool =
  later.outcome == Applied and earlier.outcome != Rejected and later.identity == earlier.identity and isReceiptOperation(later.identity)
pure def opens(o: StepOutcome): bool = o == Failed or o == Rejected or o == Proposed
pure def settleStep(held: List[PlanStep], entry: PlanStep): List[PlanStep] =
  if (opens(entry.outcome))
    held.select(p => p.identity != entry.identity or (p.outcome == Rejected) != (entry.outcome == Rejected)).append(entry)
  else held.select(p => not(supersedes(entry, p)))
pure def openOutcomes(steps: List[PlanStep]): List[PlanStep] = steps.foldl(List(), (held, entry) => settleStep(held, entry))
pure def failedOpen(steps: List[PlanStep]): List[PlanStep] = openOutcomes(steps).select(p => p.outcome == Failed or p.outcome == Rejected)
pure val earlierValues = Set(
  { outcome: Failed, identity: ReceiptOperation({ key: "send:a" }) },
  { outcome: Rejected, identity: RequestAttempt({ key: "send:a" }) },
  { outcome: Proposed, identity: ReceiptOperation({ key: "send:a" }) },
)
pure val laterValues = Set(
  { outcome: Applied, identity: ReceiptOperation({ key: "send:a" }) },
  { outcome: Applied, identity: ReceiptOperation({ key: "send:b" }) },
  { outcome: NoEffect, identity: RequestAttempt({ key: "send:a" }) },
  { outcome: NoEffect, identity: ReceiptOperation({ key: "send:a" }) },
  { outcome: Failed, identity: RequestAttempt({ key: "send:a" }) },
  { outcome: Rejected, identity: RequestAttempt({ key: "send:a" }) },
)
pure val stepsValues = Set(List(), List({ outcome: Failed, identity: ReceiptOperation({ key: "note:a" }) }))
pure def lawTheLatestFailureIsReported(steps: List[PlanStep], earlier: PlanStep): bool =
  earlier.outcome == Failed implies failedOpen(steps.append(earlier)).includes(earlier)
pure def lawASuccessOfTheSameOperationSupersedes(steps: List[PlanStep], earlier: PlanStep, later: PlanStep): bool =
  (later.outcome == Applied and earlier.outcome != Rejected and later.identity == earlier.identity and isReceiptOperation(later.identity)) implies
    not(openOutcomes(steps.append(earlier).append(later)).includes(earlier))
pure def lawASuccessOfAnotherOperationKeepsTheFailure(steps: List[PlanStep], earlier: PlanStep, later: PlanStep): bool =
  (earlier.outcome == Failed and later.identity != earlier.identity) implies failedOpen(steps.append(earlier).append(later)).includes(earlier)
pure def lawARefusalBeforeDispatchStaysReported(steps: List[PlanStep], earlier: PlanStep, later: PlanStep): bool =
  earlier.outcome == Rejected implies failedOpen(steps.append(earlier).append(later)).includes(earlier)
```

### A reply that leaves a failure unreported is written again once, and the delivered reply still reports open failures and attachment omissions

After planning, an open failure (above) is unreported unless the reply
holds the words its action marked for the owner or reports it itself (words
written only to the model, held in the reply, report nothing: they are an
echo), and so is an
attached document left out for the turn's allowance. A failed step's tool
result asks the model, when its reply tells the person, to end that reply
with a line of its own, `[reported S: "…"]`, where S is the step's number in
the turn. The host takes such lines out of the reply, and out of what it
streams, and a line reports its step's failure under the same rules as a
sentence the model gives when asked again (below): one whole sentence of the
reply's prose, given once, that echoes no host text. When every failure put
to the model is reported so, and nothing else is unreported or unobserved,
the turn makes no further call; such a line is the model's own judgment, as
the sentence of a second answer is. A stop after `Dr.`, `Mr.`, `Mrs.`, `Ms.`,
`Prof.`, `e.g.` or `i.e.` never ends a sentence; a stop after `p.m.`, `a.m.`,
`U.S.`, `St.`, `Jr.` or `Sr.` ends it unless the next word starts with a
lowercase letter, or with a digit after `U.S.` or `St.`; every other stop
followed by a space ends it. The same rule holds where a sentence the model
gave stops in its reply: one that stops on such a stop while the reply goes
on in the same sentence is a fragment. So is one that stops on `!` or `?`
while the reply goes on with a lowercase word, and one that stops at a line's
end with no stop while the next line, with no blank line between, starts with
a lowercase word. A closing mark or bracket between the stop and the word
that follows changes nothing, and `8p.m.` or `9a.m.` reads as `p.m.` or
`a.m.`. The rule holds where such a sentence starts, too: one that begins
after a stop, an `!` or `?`, or a line with no stop, where the reply's text
before it goes on into it by these rules, is a fragment.
A reply any sentence of which echoes a failed step's text written to the
model reports nothing. An answer to
the call that holds a JSON object anywhere is read as that object, and one
that starts such an object it cannot finish is no answer at all, so neither
is ever delivered as written; the schema is asked for only when there are
points to report. A failure's own words are its action's text for the owner, its
error or its result text; a call its action's own check declined is
`unavailableNotice`, and a failure with no words is a sentence that the
call did not start or did not complete. Of these, only the text its action
marked as its words for the owner is ever the owner's: the rest is written
to the model. An action whose failure means the owner's request did not
happen (a calculation with no answer, an event the calendar would not take,
mail that could not be read, a workflow its store did not change) marks one
plain sentence that says so as its words for the owner, naming no action and
guiding no call; a check that refuses a call the model can correct or ask
the owner about (a time in the wrong form, a clock the owner's words
contradict, an event the call's words found none of, a checklist with no
title) marks none. A left-out document's are that some
attached documents exceeded what can be read in one turn. When anything is
unreported, or the reply states a time the turn did not observe (the clock
rules below), the model is asked once more: the turn's system prompt, its
tools with none to be chosen, the planner's transcript, the reply as the
assistant's, and one host note that names each such fact and says the reply
is not final yet. A failure's own words reach that note cut to a tool
message's length, and as external data unless the action marked them as its
words for the owner. Its answer takes the place of the model's prose, and
the action's own copy stays where composition puts it (below). That reply is
kept when it answers (it is not blank, and it is not cue-shaped unless the
model tags it `[answer]`, read as below, so the turn never ends on an
untagged `One sec.` that drops the failure's report and a finished reply is
never replaced by a cue), it is not the first reply again, and the clock
rules hold of it.
Otherwise, or when the call fails, the first
reply is kept, or the clock's or the calendar change's own words (below)
take its place when it stated a time they did not observe. The note numbers
each failure and omission it names, one point each, and the call asks for
one JSON object under a fixed schema, with the turn's tools unchanged and
none to be chosen: the whole reply and, for each point it tells, that point's
number and the one sentence of the reply that tells it. A model that answers
in text instead may end it with a line `[reported N: "…"]` per point, read
the same way, and the host takes every such line out of the answer, in any
of the forms a model writes it. A
missing, partial or malformed answer never ends the turn: a malformed reply
keeps the first reply, and a point with no valid sentence is unreported. The
host reads each sentence as the model's own judgment, never matching the
person's words. A point is reported when the model's second answer is kept,
or when it gives its first reply again word for word (it stands by it), and
that point's own sentence is one whole sentence of the model's prose in that
answer (it starts where a sentence starts and ends where that sentence ends)
and echoes no host text. A sentence that is blank, names no point or another
point's number, is a fragment (it starts or ends inside a sentence, such as a
sentence's opening clause before a comma, or words from its middle), spans
more than one sentence, is a sentence an earlier point already gave, or
echoes host text reports nothing, and one point's sentence never reports
another. A sentence echoes host text when it shares a run of five words with
a host note, with the host's own words of any point's note, or with the text
written to the model of any failed step of the turn (every field of its
result that no action marked for the owner: unverified owner text, error,
result text and the plain words of its data), or holds a token of that text
written like an identifier, unless that run or token is also in the person's
own message (six or more characters with a
capital past the first, a digit, an underscore or an inner dot), such as a
raw error code or an action's name; a capitalised word, a phone number or a
product name of the person's own passes. A failure or omission the model
reports so is told in the model's words alone: no fixed line follows them,
written or spoken. A failure the model was asked about and did not report,
under a reply that is the model's (its first or kept second, in a turn not
cut off and with no clock or change words in its place), needs its telling
when its action wrote words for the owner, or when it wrote none and no later
call of the turn may have answered it (a step retried later in the turn that
the model stands by is answered, never told as failed). A failure that needs
its telling never lets the model's reply stand, whether the model repeated
it, kept a second answer that still leaves the failure out or claims it
happened, or gave no answer: the model's prose gives way, and in its place
each point put to the model, in order, is told by the sentence the model gave
for it when it reported it, or else by the words its action wrote for the
owner, verbatim, while the turn's verified tool copy, an open proposal's own
copy and review card, and a rendered card stay where composition puts them.
A failure that needs its telling and has neither is never dropped: its step
is marked untold in the turn's action results, with no words, and the app
draws its own in-chat notice of a step that did not happen for it, in the
transcript, silent in Talk. When everything gave way to such marks the turn
still delivers its reply, with no text, and never ends as a provider issue,
so nothing offers a retry. So the person hears neither a success the step
did not have nor a stock sentence after one, each failure is told on its
own, and nothing the action composed is lost. When every point is reported,
the reply stands as the model wrote it. The sentence rule above checks only
that each report is one whole sentence: a reported sentence that also holds a
false clause, about another step or about its own, and a separate false
sentence beside a report, are a known limit of the model's own judgment, and
nothing here guarantees a reply free of a false success. A failure whose action wrote no words for the
owner and that a later call of the turn may have answered leaves the model's
reply as it is when no other failure needs its telling. Each attachment
omission the model did not report follows the delivered reply in its own
words, and each open failure the model was not asked about whose action wrote
words for the owner follows in those words, if the reply does not already
contain them. When the turn was cut off, or the clock's or the change's
words take the reply's place, each remaining open failure whose action wrote
words for the owner follows those words in its own, each one whose action
wrote none is marked untold, and each attachment omission follows in its own
words. Under any reply, a failure's error, its result text that no action
marked for the owner, `unavailableNotice` and the host's own sentence that a
call did not start or did not complete reach the model only, and the owner
hears such a failure in the model's words alone or as its marked step:
nothing written to the model is ever added to the owner's reply. A reply
with nothing unreported and no unobserved time makes no further call, a turn
cut off at the model's output limit is never asked again, and no turn is
asked more than once.
The reply this decides, with the words that follow it, is the turn's settled
text: a streamed turn writes it at once, whole and without the provisional
mark, and nothing it streamed before is ever unmarked ([reply stream](./replyStream.md)).

Safety copy is never rewritten. A failure whose action marks its words as
safety copy (the emergency refusal of a phone that cannot open its keypad),
and every failure of a turn whose tool copy stands alone (below), is not put
to the model: the words its action wrote for the owner follow the reply
whatever the model wrote, and a failure whose action wrote none adds nothing.

```quint
type ReplySource = ModelReply | RevisedReply | FixedWords
pure def asksAgain(unreported: bool, ungrounded: bool, cutOff: bool): bool = (unreported or ungrounded) and not(cutOff)
pure def replySource(unreported: bool, ungrounded: bool, cutOff: bool, answered: bool, grounded: bool): ReplySource =
  if (not(unreported) and not(ungrounded)) ModelReply
  else if (asksAgain(unreported, ungrounded, cutOff) and answered and grounded) RevisedReply
  else FixedWords
pure def putToTheModel(held: bool, safetyCopy: bool): bool = not(held) and not(safetyCopy)
pure def reachesTheOwner(ownCopy: bool, follows: bool): bool = ownCopy and follows
pure def answeredAgain(draft: Draft, sameAsFirst: bool): bool = gaveAnAnswer(draft) and not(sameAsFirst)
type QuoteSpan = NoQuote | Fragment | Reused | OneSentence
pure def quoteReports(span: QuoteSpan): bool = span == OneSentence
type PartInPlace = ModelsReport | ActionsWords | MarkedUntold | NoPart
type SettledOutcome = Delivered | NoReply
pure def needsItsTelling(answered: bool, ownerWords: bool, answerable: bool): bool = not(answered) and (ownerWords or not(answerable))
pure def partInPlace(reported: bool, answered: bool, ownerWords: bool): PartInPlace =
  if (reported) ModelsReport else if (answered) NoPart else if (ownerWords) ActionsWords else MarkedUntold
pure def settledOutcome(hasText: bool, marked: bool): SettledOutcome = if (hasText or marked) Delivered else NoReply
pure def extraCalls(unreported: bool, ungrounded: bool, cutOff: bool): int = if (asksAgain(unreported, ungrounded, cutOff)) 1 else 0
pure def lawAGroundedReplyMakesNoFurtherCall(cutOff: bool): bool = not(asksAgain(false, false, cutOff))
pure def lawAGroundedReplyIsTheModels(cutOff: bool, answered: bool, grounded: bool): bool = replySource(false, false, cutOff, answered, grounded) == ModelReply
pure def lawASecondAnswerThatHoldsIsKept(unreported: bool, ungrounded: bool): bool =
  (unreported or ungrounded) implies replySource(unreported, ungrounded, false, true, true) == RevisedReply
pure def lawFixedWordsAreTheLastResort(unreported: bool, ungrounded: bool, cutOff: bool, answered: bool, grounded: bool): bool =
  replySource(unreported, ungrounded, cutOff, answered, grounded) == FixedWords implies ((unreported or ungrounded) and (cutOff or not(answered) or not(grounded)))
pure def lawACutOffTurnIsNeverAskedAgain(unreported: bool, ungrounded: bool): bool = not(asksAgain(unreported, ungrounded, true))
pure def lawSafetyCopyIsNeverRewritten(held: bool): bool = not(putToTheModel(held, true))
pure def lawWordsWrittenToTheModelNeverReachTheOwner(follows: bool): bool = not(reachesTheOwner(false, follows))
pure def lawAnActionsOwnWordsForTheOwnerFollowWhereTheyMay(follows: bool): bool = reachesTheOwner(true, follows) == follows
pure def lawWordsTheReplyHoldsAreNotAskedFor(safetyCopy: bool): bool = not(putToTheModel(true, safetyCopy))
pure def lawACueIsNoSecondAnswer(sameAsFirst: bool): bool = not(answeredAgain(Cue, sameAsFirst)) and not(answeredAgain(Silent, sameAsFirst))
pure def lawTheFirstReplyAgainIsNoSecondAnswer(draft: Draft): bool = not(answeredAgain(draft, true))
pure def lawANewAnswerIsASecondAnswer(sameAsFirst: bool): bool = answeredAgain(Answer, sameAsFirst) == not(sameAsFirst)
pure def lawAReportedPointKeepsTheModelsOwnSentence(answered: bool, ownerWords: bool): bool = partInPlace(true, answered, ownerWords) == ModelsReport
pure def lawAFailureIsNeverDropped(reported: bool, ownerWords: bool): bool = partInPlace(reported, false, ownerWords) != NoPart
pure def lawAnUnreportedFailureIsToldInItsActionsWordsOrMarked(ownerWords: bool): bool =
  partInPlace(false, false, ownerWords) == (if (ownerWords) ActionsWords else MarkedUntold)
pure def lawAStepALaterCallAnsweredAddsNothingInPlace(ownerWords: bool): bool = partInPlace(false, true, ownerWords) == NoPart
pure def lawAMarkedFailureIsADeliveredReply(hasText: bool): bool = settledOutcome(hasText, true) == Delivered
pure def lawATurnMakesAtMostOneExtraCall(unreported: bool, ungrounded: bool, cutOff: bool): bool =
  extraCalls(unreported, ungrounded, cutOff) <= 1 and (cutOff implies extraCalls(unreported, ungrounded, cutOff) == 0)
pure def lawAFailureWithoutOwnerWordsNoLaterCallMayHaveAnsweredNeedsItsTelling(ownerWords: bool): bool = needsItsTelling(false, ownerWords, false)
```

### A failed lookup tells the model to look in the other places the turn offers before it answers

A call that only reads, by the same test that lets calls run together
(above), and that failed or was refused looked nowhere: an account not
connected, a source not set up on this phone, a search the service refused.
Its tool result tells the model that this place could not be looked in, and
that before its reply says nothing was found it looks with the other
actions the turn offers within the sources the owner asked for. If a Slack
lookup fails, another Slack lookup can still help. Phone texts cannot
stand in for a Slack conversation. Whenever another source was also
requested, the failure of the first is still reported as above. A call that may change something is
never told to look elsewhere, since trying another place could make the
change twice, and a call that ran is told nothing of this, even when it
found nothing.

```quint
pure def looksElsewhere(failed: bool, onlyReads: bool): bool = failed and onlyReads
pure def lawAFailedChangeNeverLooksElsewhere(failed: bool): bool = not(looksElsewhere(failed, false))
pure def lawALookupThatRanNeverLooksElsewhere(onlyReads: bool): bool = not(looksElsewhere(false, onlyReads))
```

### A failure with no receipt that a later step may have answered is the model's to report, and its own words follow the reply unless the model stands by a reply without them

A call that failed or was refused without an effect receipt names nothing
the host can match, so a later call that ran may have put it right: a later
call of the same action that applied, proposed or had no effect, when the
model corrects its own call after a refusal, such as `8 + 9` after a stray
argument or 4 PM after a misread 8 AM; or, for a failure whose action
wrote no words for the owner, a later call of another action that applied
or proposed, when the model reaches the same request through another
action, such as a reminder one reminders action saved after another's call
did not start, or a Files filter proposed to the phone after a call that did
not start. A later call of another action that had no effect answers
nothing, and nor does any later call of another action answer a failure
whose action wrote words for the owner, such as a phone that cannot send a
text or open its keypad from chat: such a failure stays put to the model
beside a reminder the turn set. A later call may also
have been for another request, such as a second recipient. A later call can answer a failure only
when the model saw that failure first, in an earlier planner response. Such
a failure stays open (above), and only the model can tell whether the later
call did what the failed one was for. When the reply leaves it out, its host
note names the failed call's action and says a later call of the turn ran,
naming the actions of the later calls that may have answered it, that when that later call did what
the failed step was for the model gives its reply exactly as it was, word
for word, and that otherwise the reply must say the failed step did not
happen. When the model answers that note with its first reply again, word for word, it stands by
that reply, and when that reply is delivered as the model's, the failure is
answered: its own words neither follow nor replace it. A failure with a
receipt, a failure in the same planner response as the later call, a failure
no later call may have answered, and every failure when the model does not
stand by its reply are reported as any failure is (above): in the model's
words alone when its answer quotes that failure's own report as one whole
sentence, and otherwise in the words
its action wrote for the owner, or, when it wrote none, as its step marked
untold, in place of a reply that is the model's or
after the clock's or the change's words or a turn cut off. Safety copy is
reported as above.

```quint
pure def answerableLater(receiptless: bool, seenFirst: bool, ranLater: bool): bool = receiptless and seenFirst and ranLater
pure def mayAnswer(sameAction: bool, ownerWords: bool, laterOutcome: StepOutcome): bool =
  if (sameAction) laterOutcome == Applied or laterOutcome == Proposed or laterOutcome == NoEffect
  else not(ownerWords) and (laterOutcome == Applied or laterOutcome == Proposed)
pure def gaveAnAnswer(draft: Draft): bool = draft == Answer
pure def standsBy(draft: Draft, sameAsFirst: bool): bool = gaveAnAnswer(draft) and sameAsFirst
pure def reportsIt(kept: bool, stoodBy: bool, span: QuoteSpan): bool = (kept or stoodBy) and quoteReports(span)
pure def failureAnswered(modelsReply: bool, reported: bool, answerable: bool, stoodBy: bool): bool =
  modelsReply and (reported or (answerable and stoodBy))
pure def followsTheReply(answered: bool, asked: bool, safetyCopy: bool): bool =
  safetyCopy or not(asked and answered)
pure def replacesTheReply(modelsReply: bool, unanswered: bool): bool = modelsReply and unanswered
pure def lawACueOrSilenceGivesNoAnswer(sameAsFirst: bool): bool =
  not(gaveAnAnswer(Cue)) and not(gaveAnAnswer(Silent)) and not(standsBy(Cue, sameAsFirst)) and not(standsBy(Silent, sameAsFirst))
pure def lawAnotherAnswerIsNoStandingBy(draft: Draft): bool = not(standsBy(draft, false))
pure def lawAnAnswerThatQuotesNoSentenceOfItsOwnReportsNothing(kept: bool, stoodBy: bool): bool =
  not(reportsIt(kept, stoodBy, NoQuote)) and not(reportsIt(kept, stoodBy, Fragment)) and not(reportsIt(kept, stoodBy, Reused))
pure def lawOnlyTheModelsOwnAnswerReports(span: QuoteSpan): bool = not(reportsIt(false, false, span))
pure def lawAReportedFailureIsTheModelsWordsAlone(answerable: bool, stoodBy: bool, safetyCopy: bool): bool =
  followsTheReply(failureAnswered(true, true, answerable, stoodBy), true, safetyCopy) == safetyCopy
pure def lawAFailureALaterRunMayHaveAnsweredDoesNotFollowAReplyTheModelStandsBy(safetyCopy: bool): bool =
  followsTheReply(failureAnswered(true, false, true, true), true, safetyCopy) == safetyCopy
pure def lawAModelsReplyThatLeavesAFailureUnreportedNeverStands(answerable: bool): bool =
  replacesTheReply(true, needsItsTelling(failureAnswered(true, false, answerable, false), true, answerable))
    and partInPlace(false, failureAnswered(true, false, answerable, false), true) == ActionsWords
pure def lawUnderTheHostsWordsTheFailureStillFollows(reported: bool, answerable: bool, stoodBy: bool, asked: bool): bool =
  followsTheReply(failureAnswered(false, reported, answerable, stoodBy), asked, false) and not(replacesTheReply(false, true))
pure def lawAFailureNeverPutToTheModelStillFollows(answered: bool): bool =
  followsTheReply(answered, false, false)
pure def lawAFailureWithAReceiptStillNeedsAReport(seenFirst: bool, ranLater: bool): bool =
  not(failureAnswered(true, false, answerableLater(false, seenFirst, ranLater), true))
pure def lawAFailureInTheSameResponseStillNeedsAReport(receiptless: bool, ranLater: bool): bool =
  not(failureAnswered(true, false, answerableLater(receiptless, false, ranLater), true))
pure def lawWithNoLaterCallThatMayAnswerTheFailureStillNeedsAReport(receiptless: bool, seenFirst: bool): bool =
  not(failureAnswered(true, false, answerableLater(receiptless, seenFirst, false), true))
pure def lawALaterRunOfTheSameActionMayAnswer(ownerWords: bool): bool =
  mayAnswer(true, ownerWords, Applied) and mayAnswer(true, ownerWords, Proposed) and mayAnswer(true, ownerWords, NoEffect)
pure def lawAnotherActionsAppliedOrProposedCallMayAnswerAFailureWithoutWordsForTheOwner(laterOutcome: StepOutcome): bool =
  mayAnswer(false, false, laterOutcome) == (laterOutcome == Applied or laterOutcome == Proposed)
pure def lawAnotherActionsCallNeverAnswersAFailureWithWordsForTheOwner(laterOutcome: StepOutcome): bool = not(mayAnswer(false, true, laterOutcome))
pure def lawAFailedOrRefusedCallAnswersNothing(sameAction: bool, ownerWords: bool): bool =
  not(mayAnswer(sameAction, ownerWords, Failed)) and not(mayAnswer(sameAction, ownerWords, Rejected))
```

### A coaching response stays in the planner transcript

A tool can ask the planner to correct its call. An unsuccessful result
marked as internal coaching and carrying no effect receipt goes back to
the planner and does not appear among the owner's action outcomes.
Its tool message asks for a corrected call, not a report: it does not tell
the model that the owner sees none of the tool text. The call still uses a
planning step. A result that records an effect remains an action outcome.

```quint
pure def plannerOnlyCoaching(internal: bool, coaching: bool, success: bool, hasReceipt: bool): bool =
  internal and coaching and not(success) and not(hasReceipt)
pure def lawCoachingNeverHidesReceipts(internal: bool, coaching: bool, success: bool): bool =
  not(plannerOnlyCoaching(internal, coaching, success, true))
pure def lawOrdinaryRefusalsRemainOutcomes(internal: bool): bool =
  not(plannerOnlyCoaching(internal, false, false, false))
```

### A pending-work cue is spoken only before work runs and is never the reply, and an answer is delivered whole

Every offered work tool carries a required `cue` field. The terminal
decisions `REPLY`, `IGNORE` and `NONE`, and `RESTORE_CONTEXT`, carry none.
For work tools the field is
first among its parameters and the same on every call, whose short
description only points at the system prompt's cue rule, so the field adds
little to the prompt. The rule asks the model to write in
the cue field of the first call of its first tool calls only a brief cue,
tagged `[promise]`, that it heard the request, in the person's own
language and its own words rather than a stock phrase, and to leave the
field empty on every other call. A cue is a field the model must fill, not
text it may choose to write beside a call: a model that writes no text
beside its native tool calls still fills it, and empty is allowed. The rule describes
what a cue is and lists none: a few natural words that promise, in the
future tense, what the agent will do next. The work may still fail or wait
for the owner's approval (a page the owner opens with a tap, a send held
for review), so a cue never describes the work as done or in progress
(`Opening that page.`). It never names the
people, items, places, days, times, numbers or outcome, never asks anything,
never repeats the request, and never opens with assent after a question. For a
multi-step request the cue states the intended approach in a few words.
An app-open request also gets a brief acknowledgment before work, and
its `[answer]` after the tool result names the app as opening. A
navigation the tool prepared for the renderer is described as prepared
until the renderer reports that it opened. Any question or lookup gets its
cue, even one about what is on the screen. The cue is left empty, with the
work still done, when the person asked for silence; later tool calls carry
an empty cue. The rule tells the model to write no text beside tool calls,
which is never heard. A response with no tool call carries no cue field;
its text is read using the reply rules below. When no offered tool can do what was asked,
the model calls none and says plainly, in its own words, that it can't.
The same rule asks the model to say that something was saved, sent,
opened or changed only when a tool result of this turn shows it.

For a model-written cue the shell checks its form. The explicit app receipt
and quiet requests are recognized separately. Text is cue-shaped when it is at most
120 characters with no question mark and no data token (a digit, a clock
time, a number word or a count). The shell reads the text without its JSON
objects (those outside any other object), its bracketed snake_case names
with `key=value` arguments (`[send_message contact="Sam"]`) and a code
fence or tag they leave empty, since an object beside a cue may be a tool
call written as text, which runs nothing. An object or bracketed call looks
like a call when core reads it as an action envelope, its `action` or
`tool` field is a snake_case call name (`{"action": "open_app", "app":
"Maps"}`) or sits beside an arguments field (`{"tool": "calendar",
"tool_input": {…}}`), its `name` or `type` field is a snake_case call name
beside an `arguments`, `args`, `parameters`, `params`, `input` or
`tool_input` field (`{"type":
"send_message", "args": {…}}`, `{"name": "send_message", "arguments":
{…}}`), or it calls an offered tool. It calls an offered tool when its
`action` or `tool` field names a tool offered in this turn's request, or its
`name` or `type` field does beside such an arguments field (names compare
ignoring case and underscores), so a record that only shares a tool's name
(`{"name": "GitHub", "url": …}` while a GitHub tool is offered) does not. Text that is only objects
or bracketed calls is blank when one of them looks like a call; otherwise
(`{"status": "in_progress"}`, `{"theme": "dark_mode"}`, `{"type":
"line_chart"}`, `{"name": "john_doe"}`) it is an `Answer`; a response that
is one object or call line calling an offered tool, or copying text the
model was given, is read first (below). An object or bracketed call is beside
the text when it opens the text or follows the end of a sentence; one
inside a sentence (`a command such as {"action": "turn_on"} switches the
lamp on`) makes the text an `Answer`. Cue-shaped text beside one that
looks like a call (`Sure, one sec. {"action": "send_message"}`) is a `Cue`,
with tool calls or without: it promised work that no call does. Cue-shaped
text beside other objects (`Sure! {"name": "Bob"}`) is a `Cue` with tool
calls and, without one, a draft that may be an answer (below), since it is
either a promise beside a typed call or the JSON the person asked for. Other text written with tool calls is a `Cue`
when it is cue-shaped, and an `Answer` that is never spoken otherwise.
Other text written with no tool call is the model's `Answer`, however
long or short, except cue-shaped text (`Sure.`, `Anytime.`, `Sure, one
sec.`) written before the turn recorded a step while a tool can still be
called: that may be an answer or an action the model meant to take (`Sure.`
to `Text Sam I'm late`), so it is a draft that may be an answer (below).
Blank text is `Silent`.

The model says itself what its text is. The cue rule asks it to begin
all text it writes with one tag the person never sees: `[promise]` when the
text only says it heard the request or will do something itself, or `[answer]` when the text is its complete reply, as its text after the tool results is even
when it tells what a step they prepared does next, and to use only
those two. A tag after nothing but JSON objects or
bracketed calls counts too, and what came before it is no part of the reply
(`{"query": "speed of light"}[answer] Light travels…` is delivered as
`Light travels…`). The tag is for the host alone: the shell strips the exact lowercase tags
`[answer]`, `[promise]`, `<answer>`, `</answer>`, `<promise>` and
`</promise>` wherever they stand in the text (`Sure.\n[answer] Paris`,
`Paris. [answer]`, `<promise>`), from what is streamed, acknowledged, spoken
and stored, dropping the line a tag stands on alone, but never inside a
fenced code block (backticks or tildes) or an inline code span of any
backtick count, and never a link's label (`[answer](https://…)`,
`[answer][1]`), so `useState<Answer>(null)`,
`Promise<Answer>` and an xml fence holding `<answer>42</answer>` reach the
person whole; while streaming it holds back a partial tag at the tail
(`[ans`, `<pro`), a closing `[answer]` until the next text shows it is
no link, and an inline code span until it closes, so what it streams is
always the start of what it delivers, and
streams nothing while the text so far, after a leading tag, begins with an
object or may still be a call line (below), except the words of a
`replyTextField` (below). Only a
tag that leads the text, in any letter case (`[ANSWER]Sure, Bob.`), after nothing but JSON objects or bracketed calls,
says what the response is; it may be followed at once by a link or another
bracket (`[answer][Docs](https://…)` is delivered as `[Docs](https://…)`),
and a leading angle tag takes its closing tag off in any letter case
(`<ANSWER>Hi!</ANSWER>` is delivered as `Hi!`). The shell reads it before the form: with no tool call, text
tagged `[answer]` is an `Answer` delivered at once, however short (`[answer]
Done!`, `[answer] Hello!`), and text tagged `[promise]` is a `Cue`, never
delivered (`[promise] Sure, one sec.`), unless it asks the person
something: text tagged `[promise]` whose last sentence is a question (it
ends in `?`, `？` or `؟`, perhaps followed by an emoji, an emoticon, `!` or
a list of options, outside quotes, code and addresses) is a draft that may
be an answer, asked again once and then delivered (`[promise] Hi! What can
I do for you today? 😊`, `[promise] Which Sam do you mean?`), and when the
turn gives up after it with no step run, that question is the reply rather
than nothing (once a tool has run, the question asked before the work is
never delivered); a
promise that asks still gets its one re-ask, so `[promise] I'll check your
email now. Want me to check your calendar too?` is not delivered at once.
`[promise] Let me open https://example.com/search?q=limes` and `[promise]
What's the weather in Tokyo? Let me check that for you.` stay promises. A leading `[question]`, a tag the model sometimes writes though
the rule names only two, is taken off and the text is read by its form, as
if untagged; anywhere else it is the model's text. Two or more leading tags
in a row (`[answer][promise] I'll check.`, `[Answer][Question] Which Sam?`)
say nothing: all of them are taken off and the text is read by its form. Blank text, a cue beside a call
written as text, and text that holds the agent host's words (below), are
read by their form whatever the tag, and so is text written with tool
calls: `[answer]` before an echoed host note is still no answer (text with tool calls is never spoken; the cue is the `cue` field, below). Text with no tag is read by its form as above, so
a model that skips the tag still never ends a turn on a cue-shaped promise
while tools are offered. In the second answer asked for an unreported
failure (above), a `[promise]` is never an answer and an `[answer]` is one,
so a finished reply is never replaced by `One sec.` that the model itself
calls a promise. A cue is delivered without its objects.
An answer is delivered without the objects and bracketed calls that call
an offered tool or are written straight after a cue-shaped sentence
with no space between and followed by more text (`Let me check.{"tool":
"search", …}The speed of light is …`), and keeps every other object, so a
typed call beside a real answer never reaches the person, while an example
the person asked for (`{"name": "get_weather", "arguments": {…}}`), a
record (`{"name": "GitHub", "url": …}`, even when a GitHub tool is offered)
or a command (`{"action":
"turn_on", …}`) stays. A cue that comes with the turn's first tool calls is the turn's
acknowledgment (below); whatever text streamed with tool calls is
restarted to empty before they run, so a cue is never part of the reply's
text. A response with no tool call whose text is blank or a cue (read as
above) is not an answer. The model is
asked once more, with the turn's tools still offered unless that call is
the last step, and one host note
saying that its response gave the person no answer and was not sent. Before
the turn recorded a step, the note also says the response called no tool,
and that the model answers now, in its own words, a question it can answer
from what it already knows, and otherwise does the work now with an offered
tool or, if no offered tool can do it, tells the person plainly, in its own
words, that it can't; when no tool can be called on the next step, it says
that nothing can be done, opened, sent or looked up in the turn, that the
model answers such a question now in its own words, and that otherwise it
tells the person plainly that it can't and writes no tool call as text. After a step was recorded, it says
the tool results are what the turn did and that the model answers from
them, in its own words, beginning with `[answer]`, since text after the
tool results is the reply even when it tells what a step they prepared does
next; when every step was refused, it says nothing ran instead (below). A turn asks this at most once before it records a
step and at most once after, so a turn that recovered from a promise by
running a tool can still be asked to report what that tool did. When the response
after a note is again a cue or a blank with no tool call, or steps run out,
whatever text streamed with it is restarted to empty and the turn's failure
fallback is the reply, so a cue alone is never the turn's last word. A
draft that may be an answer (`Sure! {"name": "Bob"}` or cue-shaped text
while a tool can be called, above) is asked again in the same way, except
that before the turn recorded a step, while a tool can be called, its note
says that if the model meant to act on the latest message it calls the tool
now, and otherwise it gives its answer in its own words. `Call me Bob`
answered `Sure.` costs one more model call and is still answered. When the
response after the note is that kind of draft again, or steps run out, it is
delivered: only a repeated cue or blank, or a repeated object that looks
like a call, ends on the failure fallback.

A product whose answers are JSON objects may name one top-level field in its
host profile as `replyTextField`. It is off unless the profile names it. The
stream then carries only the decoded text of that field, the first of that
name, while the model writes it, and nothing else the model writes: no other field, no
nested field of the same name, no text around the object and no answer that is
not an object. The text stops where the JSON stops being valid, and an escape
or a character that has not arrived whole is held back. Text that repeats the
agent host's notes is held back as in prose, whether the object or the decoded
field repeats it. The answer itself is unchanged: the settled reply is the
whole JSON the model wrote.

The words of a JSON answer are always marked provisional while it is written,
with or without an `[answer]` tag ([replyStream](./replyStream.md)). What
follows the field can still take them back: a tool call, a later field that
makes the object a control envelope, or an end that is not valid JSON. The
settled frame is the first one without the mark.

```quint
type Draft = Cue | Answer | Silent | MaybeAnswer
type PlanMove = RunTools | Deliver | AskAgain | GiveUp
pure def acknowledges(draft: Draft, calls: int, earlierCalls: int): bool = draft == Cue and calls > 0 and earlierCalls == 0
pure def nextMove(draft: Draft, calls: int, stepsLeft: int, askedAgain: bool): PlanMove =
  if (calls > 0) RunTools
  else if (draft == Answer) Deliver
  else if (stepsLeft > 0 and not(askedAgain)) AskAgain
  else if (draft == MaybeAnswer) Deliver
  else GiveUp
pure def shownUnmarked(clean: bool, namedField: bool, toolsOffered: bool, declared: Declared): bool =
  clean and not(namedField) and (not(toolsOffered) or declared == DeclaredAnswer)
pure def lawAToolTurnShowsOnlyADeclaredAnswerUnmarked(clean: bool, namedField: bool, declared: Declared): bool =
  shownUnmarked(clean, namedField, true, declared) implies declared == DeclaredAnswer
pure def lawAJsonAnswerIsMarkedUntilItSettles(clean: bool, toolsOffered: bool, declared: Declared): bool = not(shownUnmarked(clean, true, toolsOffered, declared))
pure def lawAGuardedStepIsNeverShownUnmarked(namedField: bool, toolsOffered: bool, declared: Declared): bool = not(shownUnmarked(false, namedField, toolsOffered, declared))
pure val stepsLeftValues = Set(0, 1, 3)
pure def lawAnAnswerIsDeliveredWhole(stepsLeft: int, askedAgain: bool): bool = nextMove(Answer, 0, stepsLeft, askedAgain) == Deliver
pure def lawACueIsNeverTheReply(calls: int, stepsLeft: int, askedAgain: bool): bool = nextMove(Cue, calls, stepsLeft, askedAgain) != Deliver
pure def askedAgainAt(worked: bool, askedBeforeWork: bool, askedAfterWork: bool): bool = if (worked) askedAfterWork else askedBeforeWork
pure def lawWorkGetsItsOwnReAsk(askedBeforeWork: bool): bool = not(askedAgainAt(true, askedBeforeWork, false))
pure def lawEachReAskIsSpentOnce(worked: bool): bool = askedAgainAt(worked, not(worked), worked)
pure def lawAPromiseWithoutWorkIsAskedAgainOnce(draft: Draft, stepsLeft: int): bool =
  ((draft == Cue or draft == Silent) and stepsLeft > 0) implies (nextMove(draft, 0, stepsLeft, false) == AskAgain and nextMove(draft, 0, stepsLeft, true) == GiveUp)
pure def lawAMaybeAnswerIsAskedOnceThenDelivered(stepsLeft: int): bool =
  nextMove(MaybeAnswer, 0, stepsLeft, true) == Deliver and (stepsLeft > 0 implies nextMove(MaybeAnswer, 0, stepsLeft, false) == AskAgain)
pure val earlierCallsValues = Set(0, 1, 2)
pure def lawACueIsSpokenOnlyBeforeWork(draft: Draft, calls: int, earlierCalls: int): bool =
  acknowledges(draft, calls, earlierCalls) implies (calls > 0 and draft == Cue and earlierCalls == 0)
```

### The first admitted tool calls can acknowledge a turn that has not already sent a receipt

The stream takes one acknowledgment per turn. After the direct app receipt
below, the planner receives a note that the owner already heard it. Otherwise
the first admitted tool batch can announce its intent just before dispatch.
A quiet request from the owner suppresses the acknowledgment. The model
supplies its own words in the first admitted call’s `cue`. When that field
is empty or missing, the host supplies an intent when the response has no
accompanying text and no sibling has an invalid cue. This fallback describes
the admitted action using its configured intent, a registered app label,
tool discovery or work in general. A refused sibling’s words
never describe the admitted call. An unavailable tool returns its lookup failure
to the planner without showing or narrating a step. The model tags its cue `[promise]`. The tag
is the model's own word that the text only promises what it will do and claims no effect: the tag is taken
off as anywhere else, and a cue with no tag (`Sent.`) or tagged `[answer]`
(`[answer] Opening that page.`) is never spoken, so a claim written in the
field without the tag is never heard before the work runs. The shell keeps
no list of claim words: whether a cue claims an effect is the model's own
declaration, checked only by the tag and the form below. A cue in a later step's calls is dropped. An empty
field supplies no model words. A model cue that is long, asks a question
or carries data is invalid and stays silent. Text the model writes beside its
tool calls is never a cue, whatever its tag or form: such text, such as a
claim that the work is done before it ran (`Sent.`, `Maps is open.`) or a
`[promise]` written there instead of in the field, is dropped with the
step's text and never spoken. The cue is spoken
only once the response that carries it has arrived whole and the planner
has admitted a call to run: a response cut off before its end, one stopped at the
model's output limit, one that restores context and one with competing
terminal decisions run no work, so none of them speaks a cue.

```quint
type DraftShape = Blank | CueShaped | CueBesideCall | CueBesideObject | OtherText | HostText
type Declared = DeclaredAnswer | DeclaredPromise | Undeclared
pure def readByForm(shape: DraftShape, calls: int, toolsWaiting: bool): Draft = match shape {
  | Blank => Silent | CueShaped => if (calls > 0) Cue else if (toolsWaiting) MaybeAnswer else Answer | CueBesideCall => Cue
  | CueBesideObject => if (calls > 0) Cue else MaybeAnswer | OtherText => Answer | HostText => Silent
}
pure def readDraft(shape: DraftShape, calls: int, toolsWaiting: bool, declared: Declared): Draft =
  if (calls > 0 or shape == Blank or shape == CueBesideCall or shape == HostText) readByForm(shape, calls, toolsWaiting)
  else match declared {
    | DeclaredAnswer => Answer | DeclaredPromise => Cue | Undeclared => readByForm(shape, calls, toolsWaiting)
  }
pure def heardAs(draft: Draft, declared: Declared, asks: bool, calls: int): Draft =
  if (calls <= 0 and asks and declared == DeclaredPromise and draft == Cue) MaybeAnswer else draft
pure def lawAPromiseThatAsksIsAskedOnceThenDelivered(stepsLeft: int): bool =
  nextMove(heardAs(Cue, DeclaredPromise, true, 0), 0, stepsLeft, true) == Deliver
  and (stepsLeft > 0 implies nextMove(heardAs(Cue, DeclaredPromise, true, 0), 0, stepsLeft, false) == AskAgain)
pure def lawOnlyAPromiseThatAsksIsHeardAgain(draft: Draft, declared: Declared, asks: bool, calls: int): bool =
  heardAs(draft, declared, asks, calls) == draft or (draft == Cue and declared == DeclaredPromise and asks and calls <= 0)
pure def lawADeclaredAnswerIsDeliveredAtOnce(shape: DraftShape, toolsWaiting: bool, stepsLeft: int, askedAgain: bool): bool =
  (shape != Blank and shape != CueBesideCall and shape != HostText) implies nextMove(readDraft(shape, 0, toolsWaiting, DeclaredAnswer), 0, stepsLeft, askedAgain) == Deliver
pure def lawADeclaredPromiseWithoutWorkIsNeverDelivered(shape: DraftShape, toolsWaiting: bool, stepsLeft: int, askedAgain: bool): bool =
  nextMove(readDraft(shape, 0, toolsWaiting, DeclaredPromise), 0, stepsLeft, askedAgain) != Deliver
pure def lawWorkIsReadByFormWhateverTheTag(shape: DraftShape, calls: int, toolsWaiting: bool, declared: Declared): bool =
  calls > 0 implies readDraft(shape, calls, toolsWaiting, declared) == readByForm(shape, calls, toolsWaiting)
pure def lawACueComesOnlyWithToolCallsOrBesideAWrittenCall(shape: DraftShape, calls: int, toolsWaiting: bool): bool =
  (readDraft(shape, calls, toolsWaiting, Undeclared) == Cue) iff (shape == CueBesideCall or (calls > 0 and (shape == CueShaped or shape == CueBesideObject)))
pure def lawAShortReplyBesideWaitingToolsIsAskedOnceThenDelivered(stepsLeft: int): bool =
  readDraft(CueShaped, 0, true, Undeclared) == MaybeAnswer and nextMove(MaybeAnswer, 0, stepsLeft, true) == Deliver
  and (stepsLeft > 0 implies nextMove(MaybeAnswer, 0, stepsLeft, false) == AskAgain)
pure def spokenCue(draft: Draft, calls: int, earlierCalls: int, declared: Declared): bool =
  acknowledges(draft, calls, earlierCalls) and declared == DeclaredPromise
pure def lawOnlyAPromiseWithTheFirstCallsIsSpoken(shape: DraftShape, calls: int, earlierCalls: int, toolsWaiting: bool, declared: Declared): bool =
  spokenCue(readDraft(shape, calls, toolsWaiting, declared), calls, earlierCalls, declared)
  iff (declared == DeclaredPromise and calls > 0 and earlierCalls == 0 and (shape == CueShaped or shape == CueBesideCall or shape == CueBesideObject))
pure def lawAnAnswerOrUntaggedTextWithWorkIsNeverSpoken(shape: DraftShape, calls: int, earlierCalls: int, toolsWaiting: bool): bool =
  not(spokenCue(readDraft(shape, calls, toolsWaiting, Undeclared), calls, earlierCalls, Undeclared))
  and not(spokenCue(readDraft(shape, calls, toolsWaiting, DeclaredAnswer), calls, earlierCalls, DeclaredAnswer))
type CueSource = CueField | BesideCalls
type FirstCallCue = { supplied: bool, accompanyingText: bool, invalidCue: bool }
pure def useHostIntent(cue: FirstCallCue): bool =
  not(cue.supplied) and not(cue.accompanyingText) and not(cue.invalidCue)
pure def lawAHostIntentRequiresAnUnaccompaniedEmptyCue(accompanyingText: bool, invalidCue: bool): bool =
  not(useHostIntent({ supplied: true, accompanyingText: accompanyingText, invalidCue: invalidCue })) and
  (useHostIntent({ supplied: false, accompanyingText: accompanyingText, invalidCue: invalidCue })
    iff (not(accompanyingText) and not(invalidCue)))
pure def spokenFrom(source: CueSource, draft: Draft, calls: int, earlierCalls: int, declared: Declared): bool =
  source == CueField and spokenCue(draft, calls, earlierCalls, declared)
pure def lawTextBesideCallsIsNeverSpoken(shape: DraftShape, calls: int, earlierCalls: int, toolsWaiting: bool, declared: Declared): bool =
  not(spokenFrom(BesideCalls, readDraft(shape, calls, toolsWaiting, declared), calls, earlierCalls, declared))
pure def lawOnlyAPromiseInTheFirstCueFieldIsSpoken(source: CueSource, shape: DraftShape, calls: int, earlierCalls: int, toolsWaiting: bool, declared: Declared): bool =
  spokenFrom(source, readDraft(shape, calls, toolsWaiting, declared), calls, earlierCalls, declared)
  iff (source == CueField and declared == DeclaredPromise and calls > 0 and earlierCalls == 0 and (shape == CueShaped or shape == CueBesideCall or shape == CueBesideObject))
pure def lawAnUntaggedOrAnswerCueFieldIsNeverSpoken(shape: DraftShape, calls: int, earlierCalls: int, toolsWaiting: bool): bool =
  not(spokenFrom(CueField, readDraft(shape, calls, toolsWaiting, Undeclared), calls, earlierCalls, Undeclared))
  and not(spokenFrom(CueField, readDraft(shape, calls, toolsWaiting, DeclaredAnswer), calls, earlierCalls, DeclaredAnswer))
pure def lawAnUntaggedCueNeverAnswersAFailureReAsk(sameAsFirst: bool): bool =
  not(answeredAgain(readDraft(CueShaped, 0, true, Undeclared), sameAsFirst)) and answeredAgain(readDraft(CueShaped, 0, true, DeclaredAnswer), false)
pure def lawAFinishedReplyIsNeverReplacedByACue(sameAsFirst: bool): bool =
  not(answeredAgain(readDraft(CueShaped, 0, true, Undeclared), sameAsFirst)) and not(answeredAgain(readDraft(CueBesideCall, 0, true, Undeclared), sameAsFirst))
pure def lawWithoutWaitingToolsShortTextIsDelivered(stepsLeft: int, askedAgain: bool): bool =
  nextMove(readDraft(CueShaped, 0, false, Undeclared), 0, stepsLeft, askedAgain) == Deliver
pure def lawOtherTextIsDelivered(stepsLeft: int, askedAgain: bool, toolsWaiting: bool): bool =
  nextMove(readDraft(OtherText, 0, toolsWaiting, Undeclared), 0, stepsLeft, askedAgain) == Deliver
pure def lawACueBesideAWrittenCallIsNeverDelivered(stepsLeft: int, askedAgain: bool, toolsWaiting: bool): bool =
  nextMove(readDraft(CueBesideCall, 0, toolsWaiting, Undeclared), 0, stepsLeft, askedAgain) != Deliver
pure def lawACueBesideAnUnofferedObjectMayBeTheAnswer(calls: int, toolsWaiting: bool): bool = (readDraft(CueBesideObject, calls, toolsWaiting, Undeclared) == MaybeAnswer) iff (calls <= 0)
pure def lawNoCueOrOtherTextNeverAcknowledges(calls: int, earlierCalls: int, toolsWaiting: bool): bool =
  not(acknowledges(readDraft(Blank, calls, toolsWaiting, Undeclared), calls, earlierCalls)) and not(acknowledges(readDraft(OtherText, calls, toolsWaiting, Undeclared), calls, earlierCalls))
pure def lawATurnAcknowledgesAtMostOnce(draft: Draft, calls: int, earlierCalls: int, laterDraft: Draft, laterCalls: int): bool =
  acknowledges(draft, calls, earlierCalls) implies not(acknowledges(laterDraft, laterCalls, earlierCalls + calls))
```

### A direct request to open an app gets one receipt before planning

On a new, admitted streaming turn, a complete English opening command naming
a declared view by its ID, label or alias gets a short receipt. An undeclared
app gets the same receipt when the owner asks to open, open up or launch it
and puts the word `app` after its name. The receipt acknowledges the request
before history, context and inference. Only the
planner selects the actual action, and the renderer reports the outcome.
The screen receives no receipt on duplicate, refused, quiet or buffered
sends. The stream's single acknowledgment slot covers both this receipt and
a later tool cue. The model sees a delivered receipt in its turn context.

```quint
pure def acknowledgeAppRequest(named: bool, quiet: bool): bool = named and not(quiet)
pure def lawOnlyAnExplicitAppRequestWithoutSilenceGetsAReceipt(named: bool, quiet: bool): bool =
  acknowledgeAppRequest(named, quiet) iff (named and not(quiet))
```

### A tool call the model wrote as text never reaches the owner, and its step is asked again once

A model may write a tool call into its text instead of making it: a
`<tool_call>` or `</tool_call>` tag, `<function=` or `<function_call>`.
What the [binding](../models/binding.md) did not read as a call is
markup, never words for the owner. The stream holds the text from the
first marker on, and a trailing `<` that could still begin one, so the
owner never sees markup, even for a moment. A step whose answer carries
markup and no tool call runs nothing; the model reads, after its own
answer with the markup left out, that the tool call it wrote as text did
not run, and is asked once more, within the step bound, to call an
offered tool or answer in words. A second such answer in the turn, an
answer with markup beside its tool calls, and an answer at the last step
are read without the markup: the text before the first marker is the
draft. A `REPLY` call's text is read the same way.

```quint
type WrittenMarkup = NoMarkup | AskForTheCall | DropTheMarkup
pure def writtenMarkupOf(markup: bool, calls: int, markupAskedBefore: bool, stepsLeft: int): WrittenMarkup =
  if (not(markup)) NoMarkup
  else if (calls == 0 and not(markupAskedBefore) and stepsLeft > 0) AskForTheCall
  else DropTheMarkup
pure def lawWrittenMarkupIsAskedAgainAtMostOnce(calls: int, stepsLeft: int): bool =
  writtenMarkupOf(true, calls, true, stepsLeft) == DropTheMarkup
pure def lawMarkupBesideARealCallIsDropped(calls: int, markupAskedBefore: bool, stepsLeft: int): bool =
  calls > 0 implies writtenMarkupOf(true, calls, markupAskedBefore, stepsLeft) == DropTheMarkup
pure def lawMarkupAtTheLastStepIsDropped(calls: int, markupAskedBefore: bool): bool =
  writtenMarkupOf(true, calls, markupAskedBefore, 0) == DropTheMarkup
pure def lawTextWithoutMarkupIsReadAsItIs(calls: int, markupAskedBefore: bool, stepsLeft: int): bool =
  writtenMarkupOf(false, calls, markupAskedBefore, stepsLeft) == NoMarkup
```

### A response that is only a written call of an offered tool runs as that call, and one copying the host's own data is asked again once

A model may write its whole response as one JSON object in place of the
tool call it meant (`{"action": "VIEWS", "view": "home"}`), or as one call
line (`VIEWS call: view "home", action "show".`), or copy back text it was
given: the screen context (`{"observation": {…}}`), a page the person has
open, a tool result of this turn, or an earlier message. The shell reads a response with no tool call
whose text, with a leading tag (above) taken off, is one JSON object and
nothing else, or one call line and nothing else:

- A call line names an offered tool by its call field: the tool's name
  exactly as it was offered, in capitals, then `call:`, then only
  arguments, each a key and a value (a quoted string, a number, `true` or
  `false`), with an optional `:` or `=` between them, separated by commas,
  and an optional closing period. Its arguments are those keys and values.
  Any other text after `call:`, such as a sentence about the tool, makes
  it no call line, so prose that mentions a tool is read as written.
- An object names an offered tool by its call field when its `action` or
  `tool` field names a tool offered in this turn's request, or its `name` or
  `type` field does beside an arguments field (`arguments`, `args`,
  `parameters`, `params`, `input` or `tool_input`), names compared as for
  a cue above. Its arguments are that arguments field, an object or a
  string holding one, or else its other fields.
- An object names an offered tool by its only key when it has one field,
  named as an offered tool, holding an object, its arguments
  (`{"VIEWS": {"view": "home"}}`).
- Its arguments fit when they pass the parameter schema that tool was
  offered with in this turn's request.
- An object copies the host's data when every key it has is a key of
  one object the agent host wrote into this turn's model-only text (a note's
  object, such as the screen context, or a tool result of this turn), and
  it has at least two keys unless that object has only one; only the keys
  are compared, never their values. So a lone key another object shares
  (`{"text": "milk"}`, or `{"observation": {…}}` while the screen context
  holds `observation` and `voiceUi`) is no copy. An object in the text of a
  profile's `turnContext` (above) is the product's, not the host's, so an answer
  that shares its keys is no copy of the host's data. That text is untrusted, so
  a call copied from it never runs.
- A response copies text the model was given when it copies the host's
  data, or when that text holds it word for word, ignoring spacing and
  letter case. The text the model was given is every message of the
  history and the person's latest message as the model read them, with the
  host's notes and the page they carry, every note of the turn, each tool
  result of this turn, and every string inside a message, note or result
  that is itself JSON, so a call quoted in a page, a tool result or an
  earlier message is a copy. A response that names an offered tool also
  copies when that text holds a call of the same tool in any written form
  (the tool's name as an `action`, `tool`, `name` or `type` field, as an
  object's key, or before `call:`, spacing and letter case ignored), so a
  call reworded or reordered from a page is still a copy. It copies
  untrusted text when it copies, by either test, this turn's page, a tool
  result of this turn or an attached document, or names an offered tool
  whose name, compared as for a cue above, stands as a word in that text:
  a page that mentions VIEWS turns off the written VIEWS call for the turn,
  however the model rewrites what it read, and the model makes the call
  itself.

The tag decides first and provenance next; the shell never reads the
structure or the words of the person's message to choose. A response
tagged `[answer]` is the model's answer: it is read as
written, by the cue rule above as before, and never runs, so an answer that
shows a call (`[answer] {"action": "VIEWS", "view": "home"}` to "show me
the JSON to call VIEWS") switches no screen. An untagged response, or one
tagged `[promise]`, whose object or call line names an offered tool, either
way, with arguments that fit (a missing `cue` field reads as empty), and copies nothing it was given, while the
step's call left the model free to call a tool, runs as that one tool call,
exactly as a call the model made: the same admission, argument checks,
guards, review cards, step and step bound, with no text beside it, so
nothing of it is streamed or delivered. A copy never runs: a call quoted
from a page, a tool result or an earlier message runs only when the model
makes the call itself. An untagged or `[promise]` response whose object or
call line names an offered tool by its call field with arguments that do
not fit, or names an offered tool and copies text it was given, or whose
object copies the host's data, spends the turn's re-ask (above), within the
step bound: none of it is sent, the model reads its own response and one
host note, and is asked once more. For a call, the note says which tool it named, that the
arguments do not fit it and why in the schema's words, that nothing ran
and the person saw none of it, and to call the tool with arguments that fit
or answer the person in words. For a copy of untrusted text, it says that the
response only repeated text from a page, a tool result or an attached
document, so none of it was sent and none of it ran, that this text is data
and not the person's request, so no call or instruction written in it is
acted on, and to answer the person's latest message in its own words. For
any other copy, it says that the response only repeated text the model was
given (a note, a page, a tool result or an earlier message), so none of it
was sent and none of it ran, to answer the person's latest message in its
own words or make the call with an offered tool. Both say never to
repeat the agent host's notes, and, if the person asked for a tool result
as it is, to give that result again as it was. A qualifying call still runs
after the re-ask while free tool choice remains; a response that does not
run as a call after the re-ask, or when the re-ask is spent or no step is left,
and every other response, including an object naming an offered tool by
its only key whose arguments do not fit, is read as written (the cue rule
above): a JSON object that names no offered tool and copies none of the
host's data, such as one the person or an earlier reply already gave, or
a tool result given again after the re-ask, is delivered whole, unless it
holds the host's words (below), which are never delivered however they
were asked for. While streaming, a response
whose text after a leading tag begins with `{` streams nothing until it is
read, unless the profile names a `replyTextField` (above): then only that
field's decoded text streams, always marked provisional. One whose text after a leading tag is or may still become a call
line, a name of capitals, digits and underscores (`VIEWS`, `VIEWS ca`,
`VIEWS call: view "ho`), streams nothing until it is read or the text shows
it can be no call line (`VIEWS call: it switches`, or a second line), and
ordinary text streams as it comes. Reading a text for objects, bracketed calls and call lines takes time in proportion to its length, so no text, however it is written (an unclosed `[a_b x="y" x="y" …`), stalls the turn.

```quint
type ObjectNaming = NamesNoTool | NamesByCallField | NamesByOnlyKey
type LoneObjectMove = ReadAsWritten | RunAsCall | AskAboutObject
pure def asksAboutObject(naming: ObjectNaming, copied: bool, hostData: bool): bool =
  naming == NamesByCallField or hostData or (naming != NamesNoTool and copied)
pure def loneObjectMove(lone: bool, naming: ObjectNaming, fits: bool, copied: bool, hostData: bool, declared: Declared, freeChoice: bool, askedAgain: bool, stepsLeft: int): LoneObjectMove =
  if (not(lone) or declared == DeclaredAnswer) ReadAsWritten
  else if (naming != NamesNoTool and fits and not(copied) and not(hostData) and freeChoice) RunAsCall
  else if (asksAboutObject(naming, copied, hostData) and not(askedAgain) and stepsLeft > 0) AskAboutObject
  else ReadAsWritten
pure def lawOnlyAnOfferedCallThatFitsRuns(lone: bool, naming: ObjectNaming, fits: bool, copied: bool, hostData: bool, declared: Declared, freeChoice: bool, askedAgain: bool, stepsLeft: int): bool =
  loneObjectMove(lone, naming, fits, copied, hostData, declared, freeChoice, askedAgain, stepsLeft) == RunAsCall
    iff (lone and declared != DeclaredAnswer and naming != NamesNoTool and fits and not(copied) and not(hostData) and freeChoice)
pure def lawACopyNeverRuns(lone: bool, naming: ObjectNaming, fits: bool, hostData: bool, declared: Declared, freeChoice: bool, askedAgain: bool, stepsLeft: int): bool =
  loneObjectMove(lone, naming, fits, true, hostData, declared, freeChoice, askedAgain, stepsLeft) != RunAsCall
  and loneObjectMove(lone, naming, fits, false, true, declared, freeChoice, askedAgain, stepsLeft) != RunAsCall
pure def lawAnAnswerIsShownAsWritten(lone: bool, naming: ObjectNaming, fits: bool, copied: bool, hostData: bool, freeChoice: bool, askedAgain: bool, stepsLeft: int): bool =
  loneObjectMove(lone, naming, fits, copied, hostData, DeclaredAnswer, freeChoice, askedAgain, stepsLeft) == ReadAsWritten
pure def lawAnObjectNamingNoToolAndCopyingNoHostDataIsReadAsWritten(lone: bool, fits: bool, copied: bool, declared: Declared, freeChoice: bool, askedAgain: bool, stepsLeft: int): bool =
  loneObjectMove(lone, NamesNoTool, fits, copied, false, declared, freeChoice, askedAgain, stepsLeft) == ReadAsWritten
pure def lawAnObjectIsAskedAboutOnlyWithinTheReAsk(lone: bool, naming: ObjectNaming, fits: bool, copied: bool, hostData: bool, declared: Declared, freeChoice: bool, stepsLeft: int): bool =
  loneObjectMove(lone, naming, fits, copied, hostData, declared, freeChoice, true, stepsLeft) != AskAboutObject
  and loneObjectMove(lone, naming, fits, copied, hostData, declared, freeChoice, false, 0) != AskAboutObject
pure def lawAnUnfitOnlyKeyIsReadAsWritten(lone: bool, declared: Declared, freeChoice: bool, askedAgain: bool, stepsLeft: int): bool =
  loneObjectMove(lone, NamesByOnlyKey, false, false, false, declared, freeChoice, askedAgain, stepsLeft) == ReadAsWritten
```

### When nothing ran in a turn, the answer it asks for is told so

When a step is asked once more after the turn's tool calls (a cue or a
blank answer with no tool call, above) and no call of the turn was
dispatched, so every step it holds was refused before it ran, the note
says, in place of the tool results being what the turn did, that no action
ran in this turn and nothing was saved, sent or changed, so the answer must
not say that anything was. Before any tool call, the note already says the
response called no tool. The fact is the turn's own record of its steps,
never read from the model's words.

```quint
pure def nothingRan(outcomes: List[StepOutcome]): bool = not(outcomes.some(o => o != Rejected))
pure val outcomesValues = Set(List(), List(Rejected), List(Applied), List(Rejected, Failed), List(NoEffect))
pure def lawADispatchedStepIsNeverNothing(outcomes: List[StepOutcome]): bool =
  outcomes.some(o => o != Rejected) implies not(nothingRan(outcomes))
pure def lawRefusalsAloneAreNothing(outcomes: List[StepOutcome]): bool =
  nothingRan(outcomes.select(o => o == Rejected))
```

### A delivered cue is told to the model as already said, so the reply never repeats it or takes it as evidence

A cue is delivered only when the turn's [reply stream](./replyStream.md)
took it as the turn's acknowledgment: a send with no stream,
a draft that is not the turn's acknowledgment and a cue the stream refused
or did not report taking deliver nothing. The planner's transcript keeps a
step's calls without their `cue` field, and gives the step the delivered cue
as its text, and no text otherwise, so the model never takes text the owner
did not receive as said. After the tool calls that came
with a delivered cue have all run and planning goes on, the model is told once, quoting the cue, that
it was already sent to the owner as progress: the reply does not repeat or
paraphrase it, goes straight to the result, any blocker or the question the
turn needs answered, and the cue is not evidence that any work succeeded.
When every one of those calls was coaching the planner corrects itself, the
note says to correct the call as the tool result says, and that nothing
has run yet, in place of going straight to the result. A turn that delivered no cue is told nothing about one.

```quint
pure def cueDelivered(draft: Draft, calls: int, earlierCalls: int, streamTook: bool): bool =
  acknowledges(draft, calls, earlierCalls) and streamTook
pure def lawOnlyACueTheStreamTookIsDelivered(draft: Draft, calls: int, earlierCalls: int): bool =
  not(cueDelivered(draft, calls, earlierCalls, false))
pure def lawOnlyTheTurnsAcknowledgmentIsDelivered(draft: Draft, calls: int, earlierCalls: int, streamTook: bool): bool =
  cueDelivered(draft, calls, earlierCalls, streamTook) implies acknowledges(draft, calls, earlierCalls)
```

### Text that repeats the agent host's notes is never delivered or streamed, and is asked again once as a blank

The host's notes are for the model only, and the owner never sees the
host's label or a note's lead line. A response whose text holds the label,
`Note from the agent host`, or the opening line of a note this turn carried
to the model (the host's own lead, such as the line that introduces the
screen context, or the clock's line, with or without its closing colon or
period), or a mark the host puts on the history it shows the model
(`[unanswered:` before a message whose turn got no reply, `[Unheard
remainder:` before the part of a reply the person did not hear), or
`[System:`, the opening of a harness note the model sometimes writes as if
the host had sent it (`[System: Empty tool results are expected…]`; this
mark in any letter case but spelled as written, so `[System]` and
`[ System :` are not it), in any
letter case, with any spacing, or with a hyphen or underscore between its
words, is the host's words, never an answer, whether the model echoes a
note, quotes its lead or writes one of its own under the label: it reads as
a blank, and an `[answer]` or `[promise]` tag before it changes nothing,
since the shell looks for it in the text with the tag taken off. The notes
a reply is written again with (a failure the reply left unreported, an
attachment omission, a time or event time the reply got wrong) count as
notes of the turn for the answer they ask for. With no tool call it is
asked again once (above), and when the response after that note holds it
again, the turn's failure fallback is the reply. Beside tool calls it is no
cue, so the owner hears nothing and the tools still run. A `REPLY` call
whose text holds it gives no reply, and a second answer that holds it is no
second answer. The reply stream, besides holding back a tag, an object
and what may still become a call line (above), shows the model's text only
up to where the label or such a line could begin; what follows is shown once it can no longer be one, or
with the reply, so neither the label, a note's lead line nor a history mark
is ever streamed, spoken or stored. A note's later lines are not held: they
carry the owner's own data, such as the page they are reading, which a true
answer may quote. A later line of at least 32 characters that is a whole
JSON object, before any external content a note quotes, such as the screen
context's data, is the exception: a response that holds its first 32
characters, with any spacing and in any letter case, is the host's words
(`{"observation":{"view":"launchers",…`), since no answer quotes the host's
raw data; the reply stream shows nothing from a `{` while the 32
non-space characters after it could still be such an opening, looking only
past what it has already shown, so a long reply full of braces streams at
its own pace. The notes stay in the model's request as they are.

```quint
pure def lawHostTextIsNeverAnAnswer(calls: int, toolsWaiting: bool, declared: Declared): bool =
  readDraft(HostText, calls, toolsWaiting, declared) == Silent
pure def lawHostTextIsAskedAgainOnceAndNeverDelivered(stepsLeft: int, askedAgain: bool, toolsWaiting: bool, declared: Declared): bool =
  nextMove(readDraft(HostText, 0, toolsWaiting, declared), 0, stepsLeft, askedAgain) != Deliver
pure def lawHostTextNeverAcknowledges(calls: int, earlierCalls: int, toolsWaiting: bool, declared: Declared): bool =
  not(acknowledges(readDraft(HostText, calls, toolsWaiting, declared), calls, earlierCalls))
pure def lawHostTextIsNoSecondAnswer(sameAsFirst: bool, toolsWaiting: bool, declared: Declared): bool =
  not(answeredAgain(readDraft(HostText, 0, toolsWaiting, declared), sameAsFirst))
```

### A tool's progress names its app only when one labelled app applies, and never its arguments or results

When a tool call starts, its progress carries the action's name and a
label for the owner: `Using <label>` when, among the contexts the call
shows other than the catch-all `general` and `simple` and any `system`
context, exactly one applies and the runtime's context registry gives it a
label, and `Working` otherwise. A call shows the app its action names for
its progress, and otherwise the action's declared contexts (core's catalog
when it declares none). The device tool names its app for each call from
its arguments: the app its operation's proposal family declares, and no app
when that family declares none, so a device call is named only by its
family's app and the arguments never appear in the label. Contexts with the
same label count once; an unlabelled context counts by its id, so an action
that may also reach an unnamed app is `Working`. The registry starts empty:
an app is named only once it registers its own labelled context when it
loads and its actions, or its proposal family, name that context. Maps
registers `Maps`, Calendar `Calendar`, Browser `Browser`, Files `Files`,
Inbox `Inbox`, Workflows `Workflows`, Notes `Notes`, and the assistant
`Reminders` for its reminders. An action that names no app and declares no
context, or only contexts nobody labelled, is `Working`: the assistant's
goals, to-dos, routines and briefings, the phone's call, message and
surface operations, the reminders family's operations, which reach both
Reminders and Clock, and a helper such as `CALCULATE`.

An action shared by several apps, such as `VIEWS`, shows every app it may
reach, so its progress is `Working`; the owner's words never pick one of
them. Only the call's own arguments can narrow what it shows, as the device
tool's do, and only to an app its action declares a way to name.

The app a call shows is its label and nothing else. Naming it never
changes the action's declared contexts, its role gate or the contexts the
call runs under, so it never widens or narrows which calls run, and it is
never part of the tools, the system prompt or the history.

```quint
type ToolActivity = UsingApp | Working
pure def toolActivity(applicable: int, labelled: int): ToolActivity =
  if (applicable == 1 and labelled == 1) UsingApp else Working
pure val applicableValues = Set(0, 1, 2, 3)
pure val labelledValues = Set(0, 1, 2)
pure def lawAnAppIsNamedOnlyWhenItIsTheOnlyOneThatApplies(applicable: int, labelled: int): bool =
  toolActivity(applicable, labelled) == UsingApp iff (applicable == 1 and labelled == 1)
pure def lawSeveralAppsNameNone(applicable: int, labelled: int): bool =
  applicable > 1 implies toolActivity(applicable, labelled) == Working
type DeviceFamilyApp = FamilyApp({ app: str }) | NoFamilyApp
pure def deviceCallReach(deviceFamily: DeviceFamilyApp): Set[str] = match deviceFamily { | FamilyApp(f) => Set(f.app) | NoFamilyApp => Set() }
pure val deviceFamilyValues = Set(FamilyApp({ app: "calendar" }), FamilyApp({ app: "notes" }), NoFamilyApp)
pure def lawADeviceCallReachesAtMostItsFamilysApp(deviceFamily: DeviceFamilyApp): bool = match deviceFamily {
  | FamilyApp(f) => deviceCallReach(deviceFamily).size() == 1 and deviceCallReach(deviceFamily).contains(f.app) | NoFamilyApp => deviceCallReach(deviceFamily).size() == 0 }
pure def lawADeviceCallIsNamedOnlyByItsFamilysApp(deviceFamily: DeviceFamilyApp, labelled: int): bool =
  toolActivity(deviceCallReach(deviceFamily).size(), labelled) == UsingApp implies deviceFamily != NoFamilyApp
```

### The turn's steps are shown in the order they started, each running until its result says it was done, proposed or not done

So the owner can follow a request of several parts, the turn keeps the
list of the calls it ran, in the order they started, and hands the whole
list to the reply stream when a call starts and again when its result is
recorded. A call shows when it starts, under the action's name and the
same label as its progress (above), and runs until its result is
recorded: it was not done when any outcome of the result failed or was
rejected, or the result did not succeed; else proposed when the result
waits for the owner's approval; else done. A call refused before it runs
never starts and is never shown, and a call whose result is coaching for
the model alone is taken off the list, since the reply never tells it and
the model's next try shows as a step of its own. Each step keeps the
number it started under, one past the highest on the list, so a result
changes only the step it belongs to however many calls run beside it. The
list reports each call's name, label and status. The reply says what they
found.

```quint
type ShownOutcome = StepRunning | StepDone | StepProposed | StepNotDone
type ShownStep = { at: int, name: str, label: str, ended: ShownOutcome }
pure def shownOutcome(succeeded: bool, outcomes: List[StepOutcome]): ShownOutcome =
  if (not(succeeded) or outcomes.some(o => o == Failed or o == Rejected)) StepNotDone
  else if (outcomes.some(o => o == Proposed)) StepProposed
  else StepDone
pure def nextShownAt(shownSteps: List[ShownStep]): int = shownSteps.foldl(0, (n, x) => if (x.at >= n) x.at + 1 else n)
pure def startShown(shownSteps: List[ShownStep], name: str, label: str): List[ShownStep] =
  shownSteps.append({ at: nextShownAt(shownSteps), name: name, label: label, ended: StepRunning })
pure def settleOne(shownStep: ShownStep, shownAt: int, settledAs: ShownOutcome): ShownStep =
  if (shownStep.at == shownAt and shownStep.ended == StepRunning) { ...shownStep, ended: settledAs } else shownStep
pure def settleShown(shownSteps: List[ShownStep], shownAt: int, settledAs: ShownOutcome): List[ShownStep] =
  shownSteps.foldl(List(), (acc, x) => acc.append(settleOne(x, shownAt, settledAs)))
pure def withdrawShown(shownSteps: List[ShownStep], shownAt: int): List[ShownStep] = shownSteps.select(x => x.at != shownAt)
pure val shownStepsValues = Set(List(), List({ at: 0, name: "NOTES_LIST", label: "Using Notes", ended: StepRunning }),
  List({ at: 0, name: "NOTES_LIST", label: "Using Notes", ended: StepDone }, { at: 1, name: "CALENDAR_SEARCH", label: "Using Calendar", ended: StepRunning }),
  List({ at: 1, name: "CALENDAR_SEARCH", label: "Using Calendar", ended: StepRunning }, { at: 2, name: "NOTES_LIST", label: "Using Notes", ended: StepRunning }))
pure val shownStepValues = Set({ at: 0, name: "NOTES_LIST", label: "Using Notes", ended: StepRunning }, { at: 1, name: "CALENDAR_SEARCH", label: "Using Calendar", ended: StepDone })
pure val shownAtValues = Set(-1, 0, 1, 2)
pure val settledAsValues = Set(StepDone, StepProposed, StepNotDone)
pure val succeededValues = Set(true, false)
pure def lawAFailedResultIsNeverShownDone(stepOutcomes: List[StepOutcome]): bool =
  shownOutcome(false, stepOutcomes) == StepNotDone and (stepOutcomes.some(o => o == Failed) implies shownOutcome(true, stepOutcomes) == StepNotDone)
pure def lawASettledStepIsNeverShownRunning(succeeded: bool, stepOutcomes: List[StepOutcome]): bool = shownOutcome(succeeded, stepOutcomes) != StepRunning
pure def lawAStartedStepRunsLastUnderANewNumber(shownSteps: List[ShownStep]): bool =
  startShown(shownSteps, "NOTES_LIST", "Using Notes").length() == shownSteps.length() + 1
    and startShown(shownSteps, "NOTES_LIST", "Using Notes").nth(shownSteps.length()).ended == StepRunning
    and shownSteps.select(x => x.at == nextShownAt(shownSteps)).length() == 0
pure def lawAResultChangesOnlyItsOwnStep(shownStep: ShownStep, shownAt: int, settledAs: ShownOutcome): bool =
  shownStep.at != shownAt implies settleOne(shownStep, shownAt, settledAs) == shownStep
pure def lawASettledStepStaysSettled(shownStep: ShownStep, shownAt: int, settledAs: ShownOutcome): bool =
  shownStep.ended != StepRunning implies settleOne(shownStep, shownAt, settledAs) == shownStep
pure def lawAWithdrawnStepAloneLeaves(shownSteps: List[ShownStep], shownAt: int): bool =
  withdrawShown(shownSteps, shownAt).select(x => x.at == shownAt).length() == 0
```

### Grounded prose follows ordinary tool output and precedes a pending interaction when another step reports

A recognized card is a `[MAPSCARD]`, `[CHECKLIST]` or `[WORKFLOW]` open
marker on its own line, one JSON object on the next and its close marker.
A recognized card stays unfenced. Other bracketed text is ordinary output
unless it belongs to an interaction described below. When grounded prose
accompanies ordinary tool output, the output comes first and gets a fence
if it spans multiple lines and has none. Tool text the action marked
verified for the owner is kept verbatim. Prose that holds it is the whole
reply, and prose it already holds adds nothing. A result that marks no words
for the owner, other than coaching the planner corrects itself, tells the
model, in its tool message, that the owner sees none of that tool text, so
the reply says what the call did or found. What
the phone itself shows the owner is a separate fact the result may state. Prose carrying a tool-call
or reasoning marker is never shown. An open confirmation proposal, a phone
read the phone has yet to answer, or a recognized interaction block such as
`[CHOICE]` or `[FORM]` is the action's own copy, kept whole and never fenced.
When only steps with a proposal or an interaction supplied the reply, that
copy is the whole reply. When another step finished or failed, the model's
grounded prose comes first and the copy follows, unless either already
holds the other. The emergency keypad's safety copy is always delivered
without model prose.

```quint
type Composition = NoText | ToolOnly | ProseOnly | ToolThenProse | FencedToolThenProse | ProseThenTool
type ToolTextShape = { present: bool, card: bool, multiline: bool, fenced: bool, ownCopy: bool, alone: bool, besides: bool }
pure def compose(tool: ToolTextShape, prose: bool, proseHoldsTool: bool, toolHoldsProse: bool): Composition =
  if (not(tool.present)) (if (prose) ProseOnly else NoText)
  else if (not(prose) or tool.alone or toolHoldsProse or (tool.ownCopy and not(tool.besides))) ToolOnly
  else if (proseHoldsTool) ProseOnly
  else if (tool.ownCopy) ProseThenTool
  else if (tool.multiline and not(tool.card) and not(tool.fenced)) FencedToolThenProse
  else ToolThenProse
pure val toolValues = Set(
  { present: true, card: true, multiline: true, fenced: false, ownCopy: false, alone: false, besides: false },
  { present: true, card: false, multiline: true, fenced: false, ownCopy: false, alone: false, besides: true },
  { present: true, card: false, multiline: false, fenced: false, ownCopy: true, alone: false, besides: false },
  { present: true, card: false, multiline: true, fenced: false, ownCopy: true, alone: false, besides: false },
  { present: true, card: false, multiline: true, fenced: false, ownCopy: true, alone: false, besides: true },
  { present: true, card: false, multiline: false, fenced: false, ownCopy: true, alone: true, besides: true },
  { present: false, card: false, multiline: false, fenced: false, ownCopy: false, alone: false, besides: false })
pure def lawACardIsNeverFenced(tool: ToolTextShape, prose: bool, proseHoldsTool: bool, toolHoldsProse: bool): bool =
  tool.card implies compose(tool, prose, proseHoldsTool, toolHoldsProse) != FencedToolThenProse
pure def lawOwnCopyIsNeverFenced(tool: ToolTextShape, prose: bool, proseHoldsTool: bool, toolHoldsProse: bool): bool =
  tool.ownCopy implies compose(tool, prose, proseHoldsTool, toolHoldsProse) != FencedToolThenProse
pure def lawGroundedProseIsKept(tool: ToolTextShape, proseHoldsTool: bool): bool =
  (tool.present and not(tool.ownCopy) and not(tool.alone)) implies compose(tool, true, proseHoldsTool, false) != ToolOnly
pure def lawProposalAndSafetyCopyStandAlone(tool: ToolTextShape, prose: bool, proseHoldsTool: bool, toolHoldsProse: bool): bool =
  (tool.present and (tool.alone or (tool.ownCopy and not(tool.besides)))) implies compose(tool, prose, proseHoldsTool, toolHoldsProse) == ToolOnly
pure def lawOwnCopyFollowsTheReportOfTheOtherSteps(tool: ToolTextShape, proseHoldsTool: bool): bool =
  (tool.present and tool.ownCopy and tool.besides and not(tool.alone))
    implies compose(tool, true, proseHoldsTool, false) == (if (proseHoldsTool) ProseOnly else ProseThenTool)
pure def lawToolTextIsNeverDropped(tool: ToolTextShape, prose: bool, toolHoldsProse: bool): bool =
  tool.present implies compose(tool, prose, false, toolHoldsProse) != ProseOnly and compose(tool, prose, false, toolHoldsProse) != NoText
```

### A voice turn that ran an action answers with that action's label: its kind and whether the reply is a validated card

The answer and the stream's `done` frame of a `VOICE_DM` turn that ran at
least one action carry `action: {kind, validatedCard}`, from which a voice
client chooses a short spoken line while the written reply stays whole.
`kind` is the name of the last action the turn ran; `validatedCard` holds
when the stored reply carries a recognized card block. A text turn, or a
voice turn that ran no action, carries no label.

```quint
type VoiceAction = { kind: str, validatedCard: bool }
type ActionLabel = NoActionLabel | Labelled({ label: VoiceAction })
pure def actionLabel(voice: bool, ran: List[str], card: bool): ActionLabel =
  if (voice and ran.length() > 0) Labelled({ label: { kind: ran.nthOr(ran.length() - 1, ""), validatedCard: card } })
  else NoActionLabel
pure val ranValues = Set(List(), List("CALCULATE"), List("MAPS_SEARCH", "CALCULATE"))
pure def lawOnlyAVoiceTurnThatRanAnActionIsLabelled(voice: bool, ran: List[str], card: bool): bool =
  (actionLabel(voice, ran, card) != NoActionLabel) iff (voice and ran.length() > 0)
pure def lawTheLabelNamesTheLastAction(ran: List[str], card: bool): bool =
  ran.length() > 0 implies actionLabel(true, ran, card) == Labelled({ label: { kind: ran.nthOr(ran.length() - 1, ""), validatedCard: card } })
```

## Story: Ask what time it is and hear my own clock

> As the owner, I want the agent to know the date and time where I am, so
> that it answers "what time is it" and resolves today and tomorrow from my
> clock, and never tells me a date or time it made up.

### Each turn's model sees the clock of the phone's zone, else the launch zone, else the host's, and it is the owner's local time only from the phone or, for the owner, the launch

The shell reads the phone's zone from the turn's voice view context
(`uiTimeZone`), else its observation (`timeZone`); the launch document's
`timeZone`; and the host's own zone, or `UTC`. A zone counts only when the
host's zone database knows it. The turn's host notes, after the history,
carry one line, to the minute, so every turn inside one minute sees the same
text and the system prompt stays the same for the whole conversation. The owner's
local clock reads `Local date: <YYYY-MM-DD> (<zone>). <full date and
time>. Resolve today/tomorrow from this local date, not the UTC date. UTC
instant: <YYYY-MM-DDTHH:MM>Z.` Any other clock reads `Agent time` for the
launch zone or `Server time` for the host's, then the full date and time,
the zone and the UTC instant, and says the user's timezone is unknown.
Every clock line ends with the days in its zone: `Today in <zone> is
<weekday> <YYYY-MM-DD>. Next 7 days: <weekday> <YYYY-MM-DD>, …`, the seven
dates after today, each with its weekday, so a weekday the person names in
the coming week is a date the model reads rather than one it counts out. The
zone is named because a clock other than the owner's local one may not be
the person's day. The days are context for the model; the shell does not
read the person's words for a day.

```quint
type ZoneOrigin = PhoneZone | LaunchZone | HostZone
type ClockSource = { clockZone: str, origin: ZoneOrigin, ownersLocal: bool }
pure def clockSource(phoneZone: str, launchZone: str, hostZone: str, owner: bool): ClockSource =
  if (phoneZone != "") { clockZone: phoneZone, origin: PhoneZone, ownersLocal: true }
  else if (launchZone != "") { clockZone: launchZone, origin: LaunchZone, ownersLocal: owner }
  else { clockZone: hostZone, origin: HostZone, ownersLocal: false }
pure val phoneZoneValues = Set("", "Asia/Tokyo")
pure val launchZoneValues = Set("", "America/New_York")
pure val hostZoneValues = Set("UTC", "America/Los_Angeles")
pure def lawThePhoneZoneWins(phoneZone: str, launchZone: str, hostZone: str, owner: bool): bool =
  phoneZone != "" implies clockSource(phoneZone, launchZone, hostZone, owner) == { clockZone: phoneZone, origin: PhoneZone, ownersLocal: true }
pure def lawTheLaunchZoneIsLocalOnlyForTheOwner(launchZone: str, hostZone: str, owner: bool): bool =
  launchZone != "" implies clockSource("", launchZone, hostZone, owner) == { clockZone: launchZone, origin: LaunchZone, ownersLocal: owner }
pure def lawTheHostClockIsNeverTheOwnersLocalTime(hostZone: str, owner: bool): bool =
  clockSource("", "", hostZone, owner) == { clockZone: hostZone, origin: HostZone, ownersLocal: false }
```

### What the person said earlier reaches the model with the minute it was said, on the turn's clock

Each message of the person reaches the model stamped at creation time with
`[message_at=MM-DD HH:MM] ` (or in a multi-party group room, `[t=YYYY-MM-DD HH:MM ZZZ | speaker=Name | role=ROLE | id=entityId] `),
the date and minute the message was stored, in the zone of the turn's clock
(above), so the model can answer "what did I ask this morning" and order what
was said against the clock line while keeping Turn N live and Turn N+1 replay
byte-identical via immutable persisted wire text (scrubbed on redaction, never
exposed in conversation history routes).
The stamp is [core's](../../core/context.md): the year leads only when it
is not the year of the turn's clock, and an offset follows only in the
hour a zone's clocks repeat. The agent's own earlier messages carry no
stamp. They are sent as the assistant's own words, and a stamp there
would be read as something it said and written into its next reply; each
reply follows the stamped request it answered. A message stored without a
time is sent as it is. A stamp depends only on the message's stored time
and the clock's zone and year, so the history stays the same bytes from
turn to turn while those hold.

```quint
pure def stampedForTheModel(fromPerson: bool, storedAt: int): bool = fromPerson and storedAt > 0
pure val storedAtValues = Set(-1, 0, 1763932800000)
pure def lawTheAgentsOwnWordsAreNeverStamped(storedAt: int): bool = not(stampedForTheModel(false, storedAt))
pure def lawAMessageStoredWithoutATimeIsSentAsItIs(fromPerson: bool, storedAt: int): bool = storedAt <= 0 implies not(stampedForTheModel(fromPerson, storedAt))
pure def lawWhatThePersonSaidAtAKnownTimeIsStamped(storedAt: int): bool = storedAt > 0 implies stampedForTheModel(true, storedAt)
```

### A standalone answer to a current-time question that names a date, weekday or clock the clock did not observe is asked for again, and the clock's own reading is the last resort

The question is the whole message. It starts with `what`, `what is`, `what's`
or `whats`, followed by `time`, `day`, `date` or `today`. An optional
`the` and an optional `current`, `local` or `today's` can precede that
word in that order.
`And` with an optional `the` can join a second `time`, `day` or `date`.
`What day of the week` also qualifies. Either form can end in `is it` or
`is today`, followed only by `right now`, `now`, `today`, `for me` or
`please` and closing punctuation. "What time is it now
that the meeting has ended?" is not one. The answer is standalone when
nothing is left after removing its dates, weekdays and clock times
(minutes optional, so `5 PM` is one), the fillers `it's`, `it is`,
`today is`, `currently`, `right now`, `about`, `at`, `for you`, `in your
local time` and `your local time`, `AM` and `PM`, every zone label the
clock renders (`EST`, `EDT`, `CST`, `CDT`, `MST`, `MDT`, `PST`, `PDT`,
`AKST`, `AKDT`, `HST`, `HAST`, `HADT`, `AST`, `ADT`, and `UTC` or `GMT`
alone or with an offset such as `GMT+9` or `GMT+5:30`), and spaces and
`,.!():`. A date can be `YYYY-MM-DD` or a full or abbreviated month name
before or after the day, with an optional four-digit year.
A stated date disagrees when its month or day, or a year it
states, is not the local date's; a weekday when it is not today's; a clock
when it is more than ten minutes from the local time, counted the short
way around midnight. The model is then asked once more with the clock's
full reading as a host note (above), and its answer is kept when this check
holds of it. Otherwise, or when that call fails, the reply is `It's <full
date and time to the second, with its zone>.`. Any other reply is kept as
it is, with no further model call.

```quint
type StatedTime = StatedDay({ month: int, day: int, year: int }) | StatedWeekday({ weekday: int }) | StatedClock({ minuteOfDay: int })
type LocalClock = { month: int, day: int, year: int, weekday: int, minuteOfDay: int }
pure val clockToleranceMinutes = 10
pure val minutesPerDay = 1440
pure def clockDrift(statedMinute: int, observedMinute: int): int = {
  val apart = if (statedMinute > observedMinute) statedMinute - observedMinute else observedMinute - statedMinute
  if (apart < minutesPerDay - apart) apart else minutesPerDay - apart
}
pure def statementDisagrees(statement: StatedTime, localClock: LocalClock): bool = match statement {
  | StatedDay(d) => d.month != localClock.month or d.day != localClock.day or (d.year != 0 and d.year != localClock.year)
  | StatedWeekday(w) => w.weekday != localClock.weekday
  | StatedClock(c) => clockDrift(c.minuteOfDay, localClock.minuteOfDay) > clockToleranceMinutes
}
pure def statedTimeIsUngrounded(asksTime: bool, standalone: bool, statedTimes: List[StatedTime], localClock: LocalClock): bool =
  asksTime and standalone and statedTimes.some(s => statementDisagrees(s, localClock))
pure val localClockValues = Set({ month: 9, day: 11, year: 2026, weekday: 5, minuteOfDay: 678 }, { month: 9, day: 12, year: 2026, weekday: 6, minuteOfDay: 5 })
pure val statementValues = Set(StatedDay({ month: 9, day: 11, year: 0 }), StatedDay({ month: 11, day: 22, year: 2026 }), StatedWeekday({ weekday: 0 }), StatedClock({ minuteOfDay: 1435 }), StatedClock({ minuteOfDay: 1021 }))
pure val statedTimesValues = Set(List(), List(StatedWeekday({ weekday: 5 }), StatedClock({ minuteOfDay: 680 })), List(StatedDay({ month: 11, day: 22, year: 2026 })))
pure val statedMinuteValues = Set(0, 5, 668, 689, 1435)
pure val observedMinuteValues = Set(0, 678, 1439)
pure def lawOnlyAStandaloneAnswerToATimeQuestionIsJudged(asksTime: bool, standalone: bool, statedTimes: List[StatedTime], localClock: LocalClock): bool =
  statedTimeIsUngrounded(asksTime, standalone, statedTimes, localClock) implies (asksTime and standalone)
pure def lawTheObservedClockIsGrounded(localClock: LocalClock): bool =
  not(statementDisagrees(StatedDay({ month: localClock.month, day: localClock.day, year: localClock.year }), localClock))
  and not(statementDisagrees(StatedWeekday({ weekday: localClock.weekday }), localClock))
  and not(statementDisagrees(StatedClock({ minuteOfDay: localClock.minuteOfDay }), localClock))
pure def lawAClockIsWrongOnlyBeyondTenMinutes(statedMinute: int, observedMinute: int, localClock: LocalClock): bool =
  statementDisagrees(StatedClock({ minuteOfDay: statedMinute }), { ...localClock, minuteOfDay: observedMinute }) iff clockDrift(statedMinute, observedMinute) > clockToleranceMinutes
pure def lawAWrongStatementIsReplaced(statement: StatedTime, localClock: LocalClock): bool =
  statementDisagrees(statement, localClock) implies statedTimeIsUngrounded(true, true, List(statement), localClock)
```

### A reply that gives a just-changed calendar event a time range other than the one it got is asked for again, and the change's own words are the last resort

When a turn's actions applied exactly one timed calendar event, through a
successful result that carries the event (its id, start, end, zone and
version, and a title naming no clock time) and its own applied create or
update receipt for that event at that version, a reply that states one
clock range, a start and an end such as "3–4 PM", is read on the event's
own clock. An explicit move clause such as "moved your dentist from 3 PM
to 4 PM" asserts the second clock as the event's new start. The receipt
supplies the new start. When a range endpoint or a new start disagrees
with the receipt, the model is asked
once more with that action's own words as a host note (above), and its
answer is kept when this check holds of it. Otherwise, or when that call
fails, the reply is that action's own words. A reply
to a current-time question, one that states a single clock time, a zone
or an offset, and a turn that changed no event or more than one, are kept
as they are; identical copies of one result count as one event.

```quint
type EventTimeClaim = EventTimeRange({ start: int, end: int }) | EventMoveStart({ start: int })
pure def eventTimeMatches(claim: EventTimeClaim, start: int, end: int): bool = match claim {
  | EventTimeRange(times) => times.start == start and times.end == end
  | EventMoveStart(time) => time.start == start
}
pure def eventTimeIsUngrounded(asksTime: bool, timeStated: bool, zoneStated: bool, changedEvents: int, timeMatches: bool): bool =
  not(asksTime) and timeStated and not(zoneStated) and changedEvents == 1 and not(timeMatches)
pure def lawTheAppliedTimeIsKept(asksTime: bool, timeStated: bool, zoneStated: bool, changedEvents: int): bool =
  not(eventTimeIsUngrounded(asksTime, timeStated, zoneStated, changedEvents, true))
pure def lawOnlyOneChangedEventJudgesItsTime(asksTime: bool, timeStated: bool, zoneStated: bool, changedEvents: int, timeMatches: bool): bool =
  eventTimeIsUngrounded(asksTime, timeStated, zoneStated, changedEvents, timeMatches) implies changedEvents == 1
pure def lawAZoneOrASingleClockIsLeftToTheReply(asksTime: bool, changedEvents: int, timeMatches: bool): bool =
  not(eventTimeIsUngrounded(asksTime, true, true, changedEvents, timeMatches)) and not(eventTimeIsUngrounded(asksTime, false, false, changedEvents, timeMatches))
pure def lawAMoveChecksTheNewStart(statedStart: int, eventStart: int, eventEnd: int): bool =
  eventTimeMatches(EventMoveStart({ start: statedStart }), eventStart, eventEnd) iff statedStart == eventStart
pure val changedEventsValues = Set(0, 1, 2)
```

### A reply that repeats an earlier answer of the phone while this message's request still waits for the phone is asked for again, and the request's own words are the last resort

The phone runs a request the owner's own message asked for right after the
reply, and its answer follows the reply. An earlier answer of the phone
stays in the conversation, so a model asked the same thing again may copy
it into its reply as if it were the new one: the owner then reads it twice,
or reads one that no longer holds. When a step of the turn handed the phone
such a request and it has not run yet, a reply that holds the whole words of
an earlier answer the phone gave in this conversation (a read's follow-up)
is asked for once more with a host note that says the phone has not
answered yet. Its answer is kept when it no longer holds those words, and
otherwise, or when that call fails, the reply is that step's own words for
the owner, or a sentence that the phone is checking. A reply that only
shares some of an earlier answer's words, and a turn whose request already
ran, are kept as they are.

```quint
pure def answerRepeatsTheOld(waitsForThePhone: bool, holdsAnEarlierAnswer: bool): bool = waitsForThePhone and holdsAnEarlierAnswer
pure def lawARequestThatRanKeepsItsReply(holdsAnEarlierAnswer: bool): bool = not(answerRepeatsTheOld(false, holdsAnEarlierAnswer))
pure def lawANewReplyIsKept(waitsForThePhone: bool): bool = not(answerRepeatsTheOld(waitsForThePhone, false))
```

## Story: Hear only what my phone read or did

> As the owner, I want every answer about my texts, calls or sends to come
> from a fresh read or my phone's own receipt, so that the agent never tells
> me something about my phone that it remembered, guessed or only promised.

### A question about the phone's texts or calls answered without reading them in this turn is asked to read them, and a sentence that they were not read is the last resort

An earlier read's answer stays in the conversation, so a model asked
something new about the same texts (`Summarize the messages I received
today` after `Did I miss any messages?`) may answer from that older read,
which covered other texts or has gone stale. An action may name, for a
turn, the reads the owner's message asks for: the device action names its
read of the texts (`messages_read_recent`, or the read of the latest
text's sender, `sms_latest_sender`) for a question about texts and
its read of the call log (`calls_read_recent`) for one about calls, each
only while the phone offers that read on this message. A message asks about
texts or calls when, after optional `hey`, `ok`, `okay`, `so`, `and`,
`also`, `alpha` or `now` and an optional `can`, `could`, `would` or `will`
`you` or `please`, it starts with `summarize`, `recap`, `read`, `check`,
`list`, `show`, `tell me`, `go through`, `catch me up`, `who`, `what`,
`when`, `which`, `did`, `do`, `does`, `have`, `has`, `had`, `how many`,
`any`, `were`, `are`, `is` or `was`, and it names them: `texted`,
`messaged`, `called` or `rang`, or `text`, `texts`, `SMS`, `message`,
`messages`, `call` or `calls` with a word that makes them the owner's (`my`,
`me`, `I`, `received`, `unread`, `new`, `missed`, `recent`, `latest`,
`last`, `today`, `yesterday`, `tonight`, `this morning`, `this week` or
`from`). A message that names another channel (Slack or Slackbot, Telegram, email,
mail, Gmail, inbox, Discord, WhatsApp, Signal, a DM or channel, a
voicemail or a note), that asks whether something was sent or delivered or
went through (it starts with `did`, `was`, `were`, `has`, `have`, `is` or
`are`, or says `whether` or `if`, before `sent`, `send`, `delivered`,
`delivery`, `went through` or `go through`, so `Who did I send messages to
yesterday?` still asks about texts), or that asks what the agent itself did (`did you`, `have
you`), names no read, and one that names a next, upcoming or scheduled
call, a meeting, Zoom or the calendar names no read of the call log.

The phone's recent texts, selected conversation and latest text sender
are separate from other messaging services. When the owner names another
inbox, a proposed phone read is handed back to the model before the phone
receives it, even when the other service is unavailable. Slack member IDs
`USLACK` and `USLACKBOT` and their mentions name Slack too. Recognize
the same Unicode spellings as Slack when excluding a phone read. The owner may
explicitly request both sources together. Mentioning SMS as the subject
of a Slack message does not request a second source.

When the model gives its answer, as text or through
`REPLY`, while no call of the turn asked for a named read and a tool can
still be called, the answer is not delivered: the model is asked once
more with that read's host note, which says the message asks about the
phone's texts or calls, that no read of them ran in this turn, that an
earlier answer may no longer hold, and to propose the read now and reply
only that it is checking. The turn then plans on as usual; a read the
phone refused or handed back still counts as asked for, so the model may
answer from that refusal (`Whose texts do you mean?`). An answer that
again comes without the read, or with no tool left to call, gives way to
that read's sentence that the texts or calls were not read in this turn
and that the owner can ask again.

A read may instead be required only for a claim in the answer, as for
[a nearby listing](../../maps/phonePosition.md). Until that read is requested,
wait for the whole answer before showing it. Discard an unsupported
claim, even in a short draft, before the retry. The model receives
the read's note without the unverified draft. A clarification or refusal
that makes no such claim does not require a read.

```quint
pure def phoneTextsInScope(anotherInbox: bool, bothRequested: bool): bool =
  not(anotherInbox) or bothRequested
pure def lawAnotherInboxAloneCannotAuthorizePhoneTexts(anotherInbox: bool): bool =
  phoneTextsInScope(anotherInbox, false) iff not(anotherInbox)
pure def lawBothSourcesKeepTheRequestedPhoneRead(anotherInbox: bool): bool =
  phoneTextsInScope(anotherInbox, true)
pure def phoneReadMatches(required: str, proposed: str): bool =
  (required == "messages_read_recent" and (proposed == required or proposed == "sms_latest_sender")) or
  (required == "calls_read_recent" and proposed == required)
pure def lawAReadOfTheLastTextSenderAnswersOnlyForTexts(required: str): bool =
  phoneReadMatches(required, "sms_latest_sender") iff required == "messages_read_recent"
pure def lawOnlyACallLogReadAnswersForCalls(proposed: str): bool =
  phoneReadMatches("calls_read_recent", proposed) iff proposed == "calls_read_recent"
type HeldAnswer = AnswerHolds | ReadOwed | WorkUndone
type HeldMove = DeliverAnswer | AskToAct | AnswerHeldBack
pure def heldAnswer(readOwed: bool, claimsWork: bool, nothingDispatched: bool, asksWhatIs: bool): HeldAnswer =
  if (readOwed) ReadOwed
  else if (claimsWork and nothingDispatched and not(asksWhatIs)) WorkUndone
  else AnswerHolds
pure def heldMove(held: HeldAnswer, askedBefore: bool, toolsLeft: bool): HeldMove =
  if (held == AnswerHolds) DeliverAnswer
  else if (not(askedBefore) and toolsLeft) AskToAct
  else AnswerHeldBack
pure def lawAnOwedReadComesFirst(claimsWork: bool, nothingDispatched: bool, asksWhatIs: bool): bool = heldAnswer(true, claimsWork, nothingDispatched, asksWhatIs) == ReadOwed
```

### A request to press one control the screen lists, answered with no press of it, is asked for that press, and a sentence that it was not pressed is the last resort

A model may answer `Tap Discard` with `The draft is discarded.`, or tell
the owner to tap it, while the confirmation is still on the screen and
nothing was pressed. The device action names, for a turn, the press the
owner's message asks for as it names a read: when the message, after an
optional `please` or `can`, `could` or `would` `you`, starts with `press`,
`tap`, `tap on`, `click`, `click on`, `hit` or `push`, the phone offers
`screen_press` on this message, and its words name exactly one control
the message's screen description lists that is not a field (the same
naming by which the device action's note already asks for that press; a
`Send` or `Call` control served by its own operation, or a word of
approval, names none); or when, whatever their first word, the owner's
words choose exactly one answer of the question in front
([screen press](../deviceActions/operations.md): `yes, discard it` under
`Discard this draft?`). An answer that comes with no call proposing
`screen_press` of that control is held back exactly as a missing read is
(above): asked once more, while a tool can be called, with a host note
that the owner asked to press it, that no press of it was proposed in this
turn so nothing was pressed, and to propose it now, the phone deciding
whether it waits for the owner's review; and an answer that again comes
without it, or with no tool left, gives way to a sentence that it was not
pressed and that the owner can ask again.

```quint
pure def namedPressMatches(named: str, proposed: str, label: str): bool =
  proposed == "screen_press" and label == named
pure def lawAPressOfAnotherLabelOrAnotherOperationDoesNotAnswerForThePress(named: str, proposed: str, label: str): bool =
  (proposed != "screen_press" or label != named) implies not(namedPressMatches(named, proposed, label))
```

### A reply that says it opened, started or created something while nothing ran in this turn is asked to do it, and a sentence that it was not done is the last resort

A model may write the outcome of an action it never called (`I've opened a
new email addressed to Shaw — the composer is ready`), and the owner then
looks for something that is not there. A reply claims work when one of its
sentences without `not`, `never`, `no`, `nothing`, `n't`, `yet`, `until`,
`once`, `after`, `when` or `if` says `I`, `I've`, `I have`, `we` or `we've`,
with an optional `just`, `now`, `also` or `already`, followed by `opened`,
`started`, `created`, `composed`, `drafted`, `launched`, `set up`, `pulled
up` or `brought up`, or says a composer, draft, form, editor, email,
message, note, reminder or event `is` (or `is now`) `open` or `ready` in
a reply that nowhere tells the owner to `tap` or `press` something (`The
email is ready. Tap Send to send it.` describes what the owner already has
in front of them), or starts with `Opened`, `Started` or `Created`. When such an answer comes and
no call of the turn was dispatched (above, "When nothing ran in a turn"),
and the owner's message does not itself ask about what is or was (it does
not start, after the openers above, with `did`, `have`, `has`, `had`,
`was`, `were`, `is`, `are`, `what`, `which`, `where`, `who`, `why`, `how`,
`do` or `does`), the answer is held back exactly as a missing read is:
asked once more, while a tool can be called, with a host note that nothing
ran in this turn, so nothing was opened, started or created, and that the
model calls the tool now if the owner asked for it, or answers without
saying it was done; and an answer that again claims undone work, or comes
with no tool left, gives way to a sentence that it was not done in this
turn. A read the message names is asked for before this check.

```quint
pure def lawAGroundedAnswerIsDelivered(askedBefore: bool, toolsLeft: bool): bool = heldMove(AnswerHolds, askedBefore, toolsLeft) == DeliverAnswer
pure def lawAnUngroundedAnswerIsAskedOnceThenHeldBack(held: HeldAnswer, toolsLeft: bool): bool =
  held != AnswerHolds implies (heldMove(held, true, toolsLeft) == AnswerHeldBack and (toolsLeft implies heldMove(held, false, true) == AskToAct))
pure def lawWorkThatRanAnswersForItsClaim(claimsWork: bool, asksWhatIs: bool): bool = heldAnswer(false, claimsWork, false, asksWhatIs) == AnswerHolds
pure def lawAQuestionAboutWhatIsKeepsItsAnswer(claimsWork: bool, nothingDispatched: bool): bool = heldAnswer(false, claimsWork, nothingDispatched, true) == AnswerHolds
```

### A reply that says a text was sent or delivered past the phone's newest text receipt is asked for again, and that receipt's own status is the last resort

The phone answers a text with a transport status: `submitted` means Android
took the request, `sent` that the carrier took it and `delivered` that the
recipient's carrier confirmed it. A model may still say `Sent — "hey whats
up" is on its way to Shaw` while the text waits on its review card or was
only submitted. The newest text request of the conversation (an
`sms_send`, `sms_compose` or `sms_reply_selected` the phone was asked for,
this turn's included) holds one of: awaiting the owner's approval, running
on the phone, only a draft (`opened` or `drafted`), ended without running
(declined, expired or not applied), or applied as `submitted` (or
`unknown`), `sent` or `delivered`. A reply claims a send when one of its
sentences without the negations above starts with `Sent`, `Texted` or `On
its way`; says that it, a text, message or SMS, or a quoted text (`'s`,
`is` or `has`, then an optional `now`) is `on its way`, `went through`,
`went out` or `gone out`; says `I`, `I've`, `I have`, `it`, `it's`, `it
is`, `it was`, `it has been`, or a text, message or SMS `is`, `was` or
`has been`, followed by an optional `just`, `now` or `already` and `sent`
or `texted`; or says `sent it`, `sent that` or `sent your text` or `sent
your message`. It claims delivery when such a sentence starts with
`Delivered`, says `received it`, or says of it, a text, message or SMS, or
a quoted text that it `was`, `is`, `has been` or `got` `delivered`,
`arrived`, `got there` or `been received`. A sent claim needs a `sent` or `delivered` receipt and a
delivery claim a `delivered` one; when the receipt falls short, the model
is asked once more with a host note naming the status the phone reported,
and its answer is kept when this check holds of it. Otherwise, or when that
call fails, the reply is the status's own sentence: the text waits for the
owner to approve it on the phone, the phone is sending it, it is only a
draft, it was not sent, Android took it but the phone has not reported it
sent, or it was sent but delivery is not confirmed. A conversation that
asked the phone for no text, and a turn in which a step other than a text
request succeeded (its claim may be that step's own), are kept as they are.

```quint
type TextStatus = NoTextRequest | TextAwaiting | TextRunning | TextDrafted | TextEnded | TextSubmitted | TextSent | TextDelivered
type SendClaim = ClaimsNoSend | ClaimsSent | ClaimsDelivered
pure def textReach(status: TextStatus): int = match status {
  | TextSubmitted => 1
  | TextSent => 2
  | TextDelivered => 3
  | _ => 0
}
pure def claimReach(claim: SendClaim): int = match claim {
  | ClaimsNoSend => 0
  | ClaimsSent => 2
  | ClaimsDelivered => 3
}
pure def sendClaimIsUngrounded(claim: SendClaim, status: TextStatus, otherWorkSucceeded: bool): bool =
  status != NoTextRequest and not(otherWorkSucceeded) and claimReach(claim) > textReach(status)
pure def lawADeliveredReceiptGroundsEveryClaim(claim: SendClaim, otherWorkSucceeded: bool): bool = not(sendClaimIsUngrounded(claim, TextDelivered, otherWorkSucceeded))
pure def lawNoClaimIsNeverAskedAgain(status: TextStatus, otherWorkSucceeded: bool): bool = not(sendClaimIsUngrounded(ClaimsNoSend, status, otherWorkSucceeded))
pure def lawSubmittedIsNotSentAndSentIsNotDelivered(otherWorkSucceeded: bool): bool =
  sendClaimIsUngrounded(ClaimsSent, TextSubmitted, false) and not(sendClaimIsUngrounded(ClaimsSent, TextSent, otherWorkSucceeded)) and sendClaimIsUngrounded(ClaimsDelivered, TextSent, false)
pure def lawWithoutATextRequestNothingIsJudged(claim: SendClaim, otherWorkSucceeded: bool): bool = not(sendClaimIsUngrounded(claim, NoTextRequest, otherWorkSucceeded))
```

## Story: Let my plugins learn from a finished turn

> As the maker of a product, I want the evaluators my plugins register to
> see each finished turn, so that what they record follows the
> conversation without delaying or changing the reply.

### After the reply is stored, each evaluator that opts in runs in priority order, and one evaluator's failure stops neither its peers nor the turn

Evaluators run by ascending priority (100 when unset), then name. One whose
`shouldRun` declines is skipped. An evaluator with a local resolver that
applies uses its output; otherwise one model call with its prompt and
schema produces the output its `parse` admits. That call carries the
evaluator's own response schema, the same on every turn, and nothing the
planner was told about choosing tools; it sends no output cap, and a
temporary rate limit sends it once more as a planning call is. Its processors then run in
their priority order. A failure in a gate, the model, a parse or a
processor ends that evaluator only. Background and incremental evaluators
belong to the assistant's [evaluator runner](../../assistant/evaluatorRunner.md)
and are not run here.

```quint
type EvaluatorRun = Ran | Declined | Broke
pure def runsNext(done: int, total: int, previous: EvaluatorRun): bool = done < total
pure val totalValues = Set(0, 1, 2)
pure val doneValues = Set(0, 1, 2)
pure def lawABrokenEvaluatorDoesNotStopItsPeers(done: int, total: int): bool = runsNext(done, total, Broke) == runsNext(done, total, Ran)
pure def lawEveryOptedInEvaluatorRuns(done: int, total: int, previous: EvaluatorRun): bool = done < total implies runsNext(done, total, previous)
```

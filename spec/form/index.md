# Conversational forms

## Story: Complete a form across several turns

> As a participant, I can save validated answers, confirm suggestions, and submit the current form when every active required field is ready.

### Each captured answer belongs to one field in the participant's current form

The shell resolves the form definition, normalizes composite controls to stable paths, checks the dependency graph, and decodes external control callbacks. An unstarted form carries no answers yet. A change to an earlier answer recomputes the visible fields and removes answers that became hidden. Suggestions and externally observed values need confirmation when the control requires it.

```quint
type AnswerState = SuggestedAnswer | ConfirmedAnswer
type FormAnswer = { question: str, answerText: str, certainty: AnswerState }
type FormPhase = UnstartedForm | WorkingForm | StashedForm | SubmittedForm | CancelledForm | ExpiredForm
type FormSession = { formPhase: FormPhase, ownerId: str, formId: str, revision: int, expiresAt: int, visibleFields: Set[str], requiredFields: Set[str], answers: List[FormAnswer] }
pure val initial: FormSession = { formPhase: UnstartedForm, ownerId: "", formId: "", revision: 0, expiresAt: 0, visibleFields: Set(), requiredFields: Set(), answers: List() }
pure val ownerIdValues = Set("person")
pure val formIdValues = Set("intake")
pure val questionValues = Set("name", "email")
pure val visibleValues = Set(Set("name", "email"), Set("name"))
pure val requiredValues = Set(Set("name"), Set("name", "email"))
pure val deadlineValues = Set(20, 30)
pure val atValues = Set(10, 20, 30)
pure val versionValues = Set(1, 2, 3, 4)
pure val answerTextValues = Set("Ada", "ada@example.com", "")
pure def canStartForm(s: FormSession, ownerId: str, formId: str, visible: Set[str], required: Set[str], deadline: int): bool =
  s.formPhase == UnstartedForm and ownerId != "" and formId != "" and deadline > 0 and required.subseteq(visible)
pure def startForm(s: FormSession, ownerId: str, formId: str, visible: Set[str], required: Set[str], deadline: int): FormSession =
  { ...s, formPhase: WorkingForm, ownerId: ownerId, formId: formId, revision: 1, expiresAt: deadline, visibleFields: visible, requiredFields: required }
pure def currentEditor(s: FormSession, ownerId: str, version: int, at: int): bool =
  s.ownerId == ownerId and s.revision == version and at >= 0 and at < s.expiresAt
pure def canRecordAnswer(s: FormSession, ownerId: str, version: int, at: int, question: str, answerText: str, visible: Set[str], required: Set[str]): bool =
  currentEditor(s, ownerId, version, at) and s.formPhase == WorkingForm and answerText != "" and
  s.visibleFields.contains(question) and visible.contains(question) and required.subseteq(visible)
pure def recordAnswer(s: FormSession, ownerId: str, version: int, at: int, question: str, answerText: str, confirmed: bool, visible: Set[str], required: Set[str]): FormSession =
  { ...s, revision: s.revision + 1, visibleFields: visible, requiredFields: required,
    answers: s.answers.select(a => a.question != question and visible.contains(a.question)).append(
      { question: question, answerText: answerText, certainty: if (confirmed) ConfirmedAnswer else SuggestedAnswer }) }
pure def canConfirmAnswer(s: FormSession, ownerId: str, version: int, at: int, question: str): bool =
  currentEditor(s, ownerId, version, at) and s.formPhase == WorkingForm and s.answers.some(a => a.question == question and a.certainty == SuggestedAnswer)
pure def confirmAnswer(s: FormSession, ownerId: str, version: int, at: int, question: str): FormSession =
  { ...s, revision: s.revision + 1, answers: s.answers.foldl(List(), (entries, a) =>
    entries.append(if (a.question == question) { ...a, certainty: ConfirmedAnswer } else a)) }
pure def alwaysAnswersVisible(s: FormSession): bool =
  (s.formPhase == UnstartedForm implies s.answers.length() == 0) and s.requiredFields.subseteq(s.visibleFields) and s.answers.every(a => s.visibleFields.contains(a.question) and a.answerText != "")
pure def alwaysOneAnswerPerField(s: FormSession): bool =
  s.answers.every(a => s.answers.select(b => a.question == b.question).length() == 1)
```

### Only a complete, current form can be submitted, and its result is frozen

```quint
pure def requiredAnswersConfirmed(s: FormSession): bool =
  s.requiredFields.forall(q => s.answers.some(a => a.question == q and a.certainty == ConfirmedAnswer))
pure def canSubmitForm(s: FormSession, ownerId: str, version: int, at: int): bool =
  currentEditor(s, ownerId, version, at) and s.formPhase == WorkingForm and requiredAnswersConfirmed(s)
pure def submitForm(s: FormSession, ownerId: str, version: int, at: int): FormSession =
  { ...s, formPhase: SubmittedForm, revision: s.revision + 1 }
pure def alwaysSubmittedFormHasRequiredAnswers(s: FormSession): bool = s.formPhase == SubmittedForm implies requiredAnswersConfirmed(s)
pure def stepSubmittedAnswersDoNotChange(before: FormSession, after: FormSession): bool = before.formPhase == SubmittedForm implies (after.formPhase == SubmittedForm and before.revision == after.revision and before.answers == after.answers)
pure def sometimesFormSubmitted(s: FormSession): bool = s.formPhase == SubmittedForm and s.answers.length() > 0
pure val eval_witness_sometimesFormSubmitted = (("startForm", "person", "intake", Set("name"), Set("name"), 20), ("recordAnswer", "person", 1, 10, "name", "Ada", false, Set("name"), Set("name")), ("confirmAnswer", "person", 2, 10, "name"), ("submitForm", "person", 3, 10))
```

### The participant can shelve and resume an unexpired form, cancel it, or let it expire

```quint
pure def canStashForm(s: FormSession, ownerId: str, version: int, at: int): bool =
  currentEditor(s, ownerId, version, at) and s.formPhase == WorkingForm
pure def stashForm(s: FormSession, ownerId: str, version: int, at: int): FormSession =
  { ...s, formPhase: StashedForm, revision: s.revision + 1 }
pure def canResumeForm(s: FormSession, ownerId: str, version: int, at: int): bool =
  currentEditor(s, ownerId, version, at) and s.formPhase == StashedForm
pure def resumeForm(s: FormSession, ownerId: str, version: int, at: int): FormSession =
  { ...s, formPhase: WorkingForm, revision: s.revision + 1 }
pure def canCancelForm(s: FormSession, ownerId: str, version: int, at: int): bool =
  currentEditor(s, ownerId, version, at) and (s.formPhase == WorkingForm or s.formPhase == StashedForm)
pure def cancelForm(s: FormSession, ownerId: str, version: int, at: int): FormSession =
  { ...s, formPhase: CancelledForm, revision: s.revision + 1 }
pure def canExpireForm(s: FormSession, at: int): bool =
  (s.formPhase == WorkingForm or s.formPhase == StashedForm) and at >= s.expiresAt
pure def expireForm(s: FormSession, at: int): FormSession = { ...s, formPhase: ExpiredForm, revision: s.revision + 1 }
pure def stepStashAndResumeKeepAnswers(before: FormSession, via: str, after: FormSession): bool =
  (via == "stashForm" or via == "resumeForm") implies before.answers == after.answers
```

### Composite controls normalize nested field paths and require an acyclic dependency graph

Each composite control expands nested child fields into stable dot-separated paths whose segments are non-empty. A form definition's field dependency graph must be acyclic, witnessed by a strict topological rank ordering in which every dependency ranks strictly before its dependent field. A field is visible only when its parent is active and all of its dependencies have been answered; active required fields are the subset of required fields that are currently visible.

```quint
type DependencyEdge = { fieldPath: str, dependsOn: str }
pure def validCompositeSegments(segments: List[str]): bool =
  segments.length() > 0 and segments.every(seg => seg != "")
pure def isAcyclicEdge(edge: DependencyEdge, ranks: str -> int): bool =
  edge.fieldPath != "" and edge.dependsOn != "" and edge.fieldPath != edge.dependsOn and
  ranks.keys().contains(edge.fieldPath) and ranks.keys().contains(edge.dependsOn) and
  ranks.getOr(edge.dependsOn, 0) < ranks.getOr(edge.fieldPath, 0)
pure def dependencyGraphAcyclic(edges: List[DependencyEdge], ranks: str -> int): bool =
  edges.every(edge => isAcyclicEdge(edge, ranks))
pure def dependenciesSatisfied(answered: Set[str], deps: Set[str]): bool =
  deps.subseteq(answered)
pure def fieldVisible(fieldPath: str, answered: Set[str], deps: Set[str], activeParent: bool): bool =
  fieldPath != "" and activeParent and dependenciesSatisfied(answered, deps)
pure def activeRequiredFields(visible: Set[str], required: Set[str]): Set[str] =
  required.intersect(visible)
pure val edgeValues = Set({ fieldPath: "email", dependsOn: "name" }, { fieldPath: "name", dependsOn: "name" })
pure val edgesValues = Set(List(), List({ fieldPath: "email", dependsOn: "name" }), List({ fieldPath: "name", dependsOn: "name" }))
pure val ranksValues = Set(Map("name" -> 0, "email" -> 1), Map("name" -> 1, "email" -> 0))
pure val segmentsValues = Set(List("billing", "address", "zip"), List("name"), List(""))
pure val answeredValues = Set(Set(), Set("name"), Set("name", "email"))
pure val depsValues = Set(Set(), Set("name"))
pure def lawAcyclicEdgeForbidsSelfLoop(edge: DependencyEdge, ranks: str -> int): bool =
  isAcyclicEdge(edge, ranks) implies edge.fieldPath != edge.dependsOn
pure def lawAcyclicGraphForbidsTwoCycle(a: str, b: str, ranks: str -> int): bool =
  not(isAcyclicEdge({ fieldPath: a, dependsOn: b }, ranks) and isAcyclicEdge({ fieldPath: b, dependsOn: a }, ranks))
pure def lawActiveRequiredAreVisible(visible: Set[str], required: Set[str]): bool =
  activeRequiredFields(visible, required).subseteq(visible)
```

### External submission callbacks fire only for active registrations matching a submitted form

External consumers may register callbacks for a specific `formId`. A callback is eligible to be dispatched only when its identifier is non-empty, its registration is active, its target `formId` matches the session's `formId`, and the session has reached `SubmittedForm`. Callbacks run after the submitted session is stored and outside the form service's serial lock, so a handler may read the submitted session or start another form without deadlocking the submit.

```quint
type SubmissionCallback = { callbackId: str, formId: str, active: bool }
pure val cbValues = Set(
  { callbackId: "cb-1", formId: "intake", active: true },
  { callbackId: "cb-1", formId: "other", active: true },
  { callbackId: "cb-2", formId: "intake", active: false }
)
pure val callbacksValues = Set(
  List(),
  List(
    { callbackId: "cb-1", formId: "intake", active: true },
    { callbackId: "cb-2", formId: "intake", active: false }
  )
)
pure val sessionValues = Set(
  initial,
  { ...initial, formPhase: SubmittedForm, ownerId: "person", formId: "intake", revision: 2 }
)
pure def callbackEligible(cb: SubmissionCallback, session: FormSession): bool =
  cb.callbackId != "" and cb.active and cb.formId == session.formId and session.formPhase == SubmittedForm
pure def eligibleCallbacks(callbacks: List[SubmissionCallback], session: FormSession): List[SubmissionCallback] =
  callbacks.select(cb => callbackEligible(cb, session))
pure def lawCallbacksFireOnlyForSubmittedMatchingForm(callbacks: List[SubmissionCallback], session: FormSession): bool =
  eligibleCallbacks(callbacks, session).every(cb => cb.active and cb.formId == session.formId and session.formPhase == SubmittedForm)
```

## Story: Guide a conversational form through agent actions, context, evaluation, and service

> As an agent runtime and participant, I want a form service, conversational context provider, turn evaluator, and lifecycle actions so active forms progress safely across turns.

### Form sessions are managed by one form service, exposed in turn context, updated by the evaluator, and controlled by form actions

`FormService` owns the `"form"` service key and exposes the session transitions and read/registration helpers. `FORM_CONTEXT` supplies active and stashed form state to the turn. `FORM_EVALUATOR` records or confirms answers extracted from a participant's turn. `FORM_SUBMIT`, `FORM_STASH`, `FORM_RESTORE`, and `FORM_CANCEL` drive the matching session transitions and file durable receipts for each accepted step.

```quint
import agent.* from "../kinds/agent"
import service.* from "../kinds/service"
import actionInput as O from "../core/actionInput"
pure val formSessionService: Service = {
  key: "form",
  allowsMultiple: false,
  drives: Map(
    "startSession" -> "startForm",
    "recordAnswer" -> "recordAnswer",
    "confirmAnswer" -> "confirmAnswer",
    "submitSession" -> "submitForm",
    "stashSession" -> "stashForm",
    "resumeSession" -> "resumeForm",
    "cancelSession" -> "cancelForm",
    "expireSession" -> "expireForm"
  ),
  reads: Set(
    "readSession",
    "listSessions",
    "getActiveSession",
    "registerDefinition",
    "getDefinition",
    "registerSubmissionCallback",
    "unregisterSubmissionCallback",
    "listSubmissionCallbacks"
  ),
  machine: reflected
}
type FormSubmitActionInput = SubmitForm({ sessionId: O::MaybeText })
type FormStashActionInput = StashForm({ sessionId: O::MaybeText })
type FormRestoreActionInput = RestoreForm({ sessionId: O::MaybeText })
type FormCancelActionInput = CancelForm({ sessionId: O::MaybeText })
pure val formSubmitAction: Action = {
  name: "FORM_SUBMIT",
  contexts: Set(C::General),
  ownContexts: Set("form"),
  role: Z::User,
  via: Map(),
  machine: reflected,
  effects: [
    { name: "form.submit", on: "SubmitForm", resource: "form.session", binding: Step("submitForm"), commit: Durable }
  ]
}
pure val formStashAction: Action = {
  name: "FORM_STASH",
  contexts: Set(C::General),
  ownContexts: Set("form"),
  role: Z::User,
  via: Map(),
  machine: reflected,
  effects: [
    { name: "form.stash", on: "StashForm", resource: "form.session", binding: Step("stashForm"), commit: Durable }
  ]
}
pure val formRestoreAction: Action = {
  name: "FORM_RESTORE",
  contexts: Set(C::General),
  ownContexts: Set("form"),
  role: Z::User,
  via: Map(),
  machine: reflected,
  effects: [
    { name: "form.restore", on: "RestoreForm", resource: "form.session", binding: Step("resumeForm"), commit: Durable }
  ]
}
pure val formCancelAction: Action = {
  name: "FORM_CANCEL",
  contexts: Set(C::General),
  ownContexts: Set("form"),
  role: Z::User,
  via: Map(),
  machine: reflected,
  effects: [
    { name: "form.cancel", on: "CancelForm", resource: "form.session", binding: Step("cancelForm"), commit: Durable }
  ]
}
pure val formContextProvider: Provider = {
  name: "FORM_CONTEXT",
  contexts: Set(C::General),
  ownContexts: Set("form"),
  role: Z::Guest,
  ownerOnly: false
}
type FormEvaluatorInput =
  CaptureAnswer({ sessionId: O::MaybeText, question: str, answerText: str, confirmed: bool })
  | ConfirmAnswer({ sessionId: O::MaybeText, question: str })
  | NoFormUpdate
pure val formEvaluator: Evaluator = {
  name: "FORM_EVALUATOR",
  machine: reflected,
  effects: [
    { name: "form.record_answer", on: "CaptureAnswer", resource: "form.session", binding: Step("recordAnswer"), commit: Durable },
    { name: "form.confirm_answer", on: "ConfirmAnswer", resource: "form.session", binding: Step("confirmAnswer"), commit: Durable }
  ]
}
```

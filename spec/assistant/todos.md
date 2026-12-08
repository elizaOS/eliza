# To-dos

The owner's to-do list: items that are pending, in progress, completed or
cancelled. The agent changes it on the owner's behalf through mutations,
each carrying an idempotency key, so a retried request never applies
twice. A displayed reference names one item by ID. A mutation that names
an item by its text applies only when exactly one item matches. This
machine follows one owner's list.

## Story: Keep my to-do list as I asked, once

> As an owner, I want my to-dos changed exactly as I asked, renamed when
> I say so, never twice for a retried request, never on a guess between
> two items, and never cleared without my confirmation.

### A mutation is applied once per idempotency key

A key seen before with the same request confirms it was recorded and
changes nothing. A key seen before with a different request is refused.

```quint
type TodoStatus = TodoPending | TodoInProgress | TodoCompleted | TodoCancelled
type Todo = { todoId: int, content: str, todoStatus: TodoStatus, completedAt: int }
type TodoOp = CreateOp | StatusOp | RenameOp | DeleteOp | PreviewClearOp | ConfirmClearOp | StatusReferenceOp | RenameReferenceOp | DeleteReferenceOp
type TodoRequest = { op: TodoOp, requestContent: str, requestStatus: TodoStatus, affirmed: bool, requestRenamed: str }
type MutationRecord = { key: str, request: TodoRequest }
type TodoOutcome = NoOutcome | Applied | Missed | Duplicate | AlreadySet
type Todos = { todos: List[Todo], nextId: int, mutations: List[MutationRecord], clearPreviewed: bool, previewIds: Set[int], lastOutcome: TodoOutcome }
pure val initial: Todos = { todos: List(), nextId: 1, mutations: List(), clearPreviewed: false, previewIds: Set(), lastOutcome: NoOutcome }
pure val keyValues = Set("k1", "k2", "k3", "k4", "k5")
pure val contentValues = Set("milk", "call mom")
pure def keyAdmits(s: Todos, key: str, request: TodoRequest): bool = s.mutations.every(m => m.key != key or m.request == request)
pure def replayed(s: Todos, key: str): bool = s.mutations.some(m => m.key == key)
pure def recordMutation(key: str, request: TodoRequest, s: Todos, verdict: TodoOutcome): Todos =
  { ...s, mutations: s.mutations.append({ key: key, request: request }), lastOutcome: verdict }
pure def alwaysKeysAreUnique(s: Todos): bool = s.mutations.every(m => s.mutations.select(o => o.key == m.key).length() == 1)
```

### An item is added unless an open item already says the same, unless the owner confirms the duplicate

Each new item takes the next id, counting up from one, so no two items
share an id. The shell ignores case, collapses spacing between words and
treats punctuation as word separators. It keeps symbols such as `+` and
keeps `#` immediately after a letter or number when the next character,
if any, is neither. So "Learn C", "Learn C++" and "Learn C#" are distinct.
When an open item matches, the shell asks about the new item using that
open item's text, so "buy milk." is a duplicate of "Buy milk".
The owner confirms the duplicate with a reply that the confirmation reader
of [Confirmation replies](../core/confirmation.md) takes for a yes: a
refusal anywhere in the reply wins over an opening yes, a question or a
bare thanks is not a yes, and yes and no are read in English, Spanish,
French, German, Korean, Chinese and Japanese. So "yes, actually no" and
"ok?" add nothing, and "sí" adds the copy.

```quint
pure def createRequest(content: str, affirmed: bool): TodoRequest = { op: CreateOp, requestContent: content, requestStatus: TodoPending, affirmed: affirmed, requestRenamed: "" }
pure def openWith(s: Todos, content: str): bool = s.todos.some(t => t.content == content and (t.todoStatus == TodoPending or t.todoStatus == TodoInProgress))
pure def canCreateTodo(s: Todos, key: str, content: str, affirmed: bool): bool = keyAdmits(s, key, createRequest(content, affirmed))
pure def createTodo(s: Todos, key: str, content: str, affirmed: bool): Todos =
  if (replayed(s, key)) s
  else if (openWith(s, content) and not(affirmed)) recordMutation(key, createRequest(content, affirmed), s, Duplicate)
  else recordMutation(key, createRequest(content, affirmed), { ...s, todos: s.todos.append({ todoId: s.nextId, content: content, todoStatus: TodoPending, completedAt: 0 }), nextId: s.nextId + 1 }, Applied)
pure def alwaysTodoIdsAreUnique(s: Todos): bool = s.todos.every(t => t.todoId > 0 and t.todoId < s.nextId and s.todos.select(o => o.todoId == t.todoId).length() == 1)
pure def alwaysNextIdIsPositive(s: Todos): bool = s.nextId > 0
```

### A change by text applies only when exactly one item matches

The owner's words name an item using the same text comparison as for
duplicates, so "complete buy milk" names "Buy milk." The change then
carries that item's exact text, and words
that match several different texts change nothing and ask which one was
meant. An item matches only when its text is the text of the change, so a
change never lands on a near miss: "Read the new" never names "Read the
news", and "Pay water bill" never names "Pay electricity bill". When no
item or several items match, nothing changes and the result names the
miss, with the candidates when there are several. If the one
matching item already has the requested status, or a rename already has
the new text, the request is recorded and the item stays as it was. A
rename gives the one matching item its new, nonblank text and keeps its
status.

```quint
pure val todoIdValues = Set(0, 1, 2)
pure def namesTodo(todo: Todo, content: str, todoId: int): bool = if (todoId == 0) todo.content == content else todo.todoId == todoId
pure def matching(s: Todos, content: str, todoId: int): List[Todo] = s.todos.select(t => namesTodo(t, content, todoId))
pure def statusRequest(content: str, todoId: int, status: TodoStatus): TodoRequest = { op: if (todoId == 0) StatusOp else StatusReferenceOp, requestContent: content, requestStatus: status, affirmed: false, requestRenamed: "" }
pure def canSetTodoStatus(s: Todos, key: str, content: str, todoId: int, status: TodoStatus, at: int): bool = keyAdmits(s, key, statusRequest(content, todoId, status)) and at > 0
pure def setTodoStatus(s: Todos, key: str, content: str, todoId: int, status: TodoStatus, at: int): Todos =
  if (replayed(s, key)) s
  else if (matching(s, content, todoId).length() != 1) recordMutation(key, statusRequest(content, todoId, status), s, Missed)
  else if (matching(s, content, todoId).some(t => t.todoStatus == status)) recordMutation(key, statusRequest(content, todoId, status), s, AlreadySet)
  else recordMutation(key, statusRequest(content, todoId, status),
    { ...s, todos: s.todos.listMap(t => if (namesTodo(t, content, todoId)) { ...t, todoStatus: status, completedAt: if (status == TodoCompleted) at else 0 } else t) }, Applied)
pure val renamedValues = Set("oat milk", "milk")
pure def renameRequest(content: str, todoId: int, renamed: str): TodoRequest = { op: if (todoId == 0) RenameOp else RenameReferenceOp, requestContent: content, requestStatus: TodoPending, affirmed: false, requestRenamed: renamed }
pure def canRenameTodo(s: Todos, key: str, content: str, todoId: int, renamed: str): bool = keyAdmits(s, key, renameRequest(content, todoId, renamed)) and renamed != ""
pure def renameTodo(s: Todos, key: str, content: str, todoId: int, renamed: str): Todos =
  if (replayed(s, key)) s
  else if (matching(s, content, todoId).length() != 1) recordMutation(key, renameRequest(content, todoId, renamed), s, Missed)
  else if (matching(s, content, todoId).some(t => t.content == renamed)) recordMutation(key, renameRequest(content, todoId, renamed), s, AlreadySet)
  else recordMutation(key, renameRequest(content, todoId, renamed), { ...s, todos: s.todos.listMap(t => if (namesTodo(t, content, todoId)) { ...t, content: renamed } else t) }, Applied)
pure def deleteRequest(content: str, todoId: int): TodoRequest = { op: if (todoId == 0) DeleteOp else DeleteReferenceOp, requestContent: content, requestStatus: TodoPending, affirmed: false, requestRenamed: "" }
pure def canDeleteTodo(s: Todos, key: str, content: str, todoId: int): bool = keyAdmits(s, key, deleteRequest(content, todoId))
pure def deleteTodo(s: Todos, key: str, content: str, todoId: int): Todos =
  if (replayed(s, key)) s
  else if (matching(s, content, todoId).length() != 1) recordMutation(key, deleteRequest(content, todoId), s, Missed)
  else recordMutation(key, deleteRequest(content, todoId), { ...s, todos: s.todos.select(t => not(namesTodo(t, content, todoId))) }, Applied)
pure def stepNoChangeKeepsItems(before: Todos, after: Todos): bool =
  ((after.lastOutcome == Missed or after.lastOutcome == AlreadySet) and after.mutations.length() > before.mutations.length()) implies after.todos == before.todos
pure def sometimesStatusAlreadySet(s: Todos): bool = s.lastOutcome == AlreadySet
```

### A displayed t-N reference changes only that item, even when text is shared

The shell passes the parsed numeric ID together with the reference text
derived from that same ID. A recorded reference keeps the same identity
after a rename or deletion, so replay never applies a second change. A
missing reference changes nothing. A text request passes zero for its ID.
Earlier versions stored only the resolved item text, so an outstanding
retry of such a request has no recorded reference to recover after its
item was renamed or deleted.

```quint
pure val todoValues: Set[Todo] = Set(
  { todoId: 1, content: "milk", todoStatus: TodoPending, completedAt: 0 },
  { todoId: 2, content: "milk", todoStatus: TodoPending, completedAt: 0 })
pure def lawADisplayedReferenceSelectsOnlyItsTodo(todo: Todo, content: str, todoId: int): bool =
  todoId > 0 implies (namesTodo(todo, content, todoId) iff todo.todoId == todoId)
```

### A miss offers the items that share most of its words, and changes nothing

When the words of a change name no item, the reply still helps the owner
find the one they meant: it offers every item that shares most of its
words with the request, each with its t-N reference, as "Pay water bill"
offers "Pay electricity bill". Words use the same text comparison as
duplicates, and an item is offered when the words the two share are at
least three fifths of the words they hold on average. The offer changes
nothing; the owner answers with the reference or the exact text.

```quint
pure def nearMiss(sharedWords: int, askedWords: int, keptWords: int): bool = sharedWords > 0 and 10 * sharedWords >= 3 * (askedWords + keptWords)
pure def lawNoSharedWordIsNeverOffered(askedWords: int, keptWords: int): bool = not(nearMiss(0, askedWords, keptWords))
pure def lawTheSameWordsAreOffered(askedWords: int): bool = askedWords > 0 implies nearMiss(askedWords, askedWords, askedWords)
pure def lawFewSharedWordsAreNotOffered(sharedWords: int, askedWords: int, keptWords: int): bool =
  10 * sharedWords < 3 * (askedWords + keptWords) implies not(nearMiss(sharedWords, askedWords, keptWords))
```

### An item's completion time is set exactly while it is completed

The completion time is the instant the owner's change completed it, so an
evening brief can tell what was finished today; reopening or cancelling
the item clears it.

```quint
pure def alwaysCompletionTimeMatchesStatus(s: Todos): bool = s.todos.every(t => t.completedAt >= 0 and ((t.completedAt > 0) == (t.todoStatus == TodoCompleted)))
```

### Clearing the list removes only the previewed items, and only after the owner confirms

A clear asked for by the agent first records a preview of the items it
would remove. Only a reply to that preview that the same reader takes
for a yes removes them; any other reply, a refusal after an opening yes
included, cancels the clear. Items added after the preview stay. A
clear of an empty list previews nothing and awaits no reply, so a
later clear previews the items then on the list. A stored preview of
an empty list from an earlier version also awaits no reply. A preview
that captured items still awaits confirmation if those items later leave
the list.

```quint
pure val previewRequest: TodoRequest = { op: PreviewClearOp, requestContent: "", requestStatus: TodoPending, affirmed: false, requestRenamed: "" }
pure def confirmRequest(affirmed: bool): TodoRequest = { op: ConfirmClearOp, requestContent: "", requestStatus: TodoPending, affirmed: affirmed, requestRenamed: "" }
pure def canPreviewClear(s: Todos, key: str): bool = keyAdmits(s, key, previewRequest)
pure def previewClear(s: Todos, key: str): Todos =
  if (replayed(s, key)) s
  else recordMutation(key, previewRequest, { ...s, clearPreviewed: s.todos.length() > 0, previewIds: s.todos.foldl(Set(), (ids, t) => ids.union(Set(t.todoId))) }, Applied)
pure def awaitsClearConfirmation(s: Todos): bool = s.clearPreviewed and s.previewIds.size() > 0
pure def canConfirmClear(s: Todos, key: str, affirmed: bool): bool = awaitsClearConfirmation(s) and keyAdmits(s, key, confirmRequest(affirmed))
pure def confirmClear(s: Todos, key: str, affirmed: bool): Todos =
  if (replayed(s, key)) s
  else recordMutation(key, confirmRequest(affirmed),
    { ...s, clearPreviewed: false, previewIds: Set(), todos: if (affirmed) s.todos.select(t => not(s.previewIds.contains(t.todoId))) else s.todos }, Applied)
pure def stepItemsLeaveOnlyByDeleteOrConfirmedClear(before: Todos, via: str, after: Todos): bool =
  after.todos.length() < before.todos.length() implies
    ((via == "deleteTodo" and after.todos.length() == before.todos.length() - 1) or (via == "confirmClear" and awaitsClearConfirmation(before)))
pure def stepClearKeepsUnpreviewedItems(before: Todos, via: str, after: Todos): bool =
  via == "confirmClear" implies before.todos.every(t => before.previewIds.contains(t.todoId) or after.todos.includes(t))
```

### A list can hold a confirmed duplicate, refuse an ambiguous change, and be cleared after confirmation

```quint
pure def sometimesConfirmedDuplicate(s: Todos): bool = s.todos.some(t => s.todos.select(o => o.content == t.content).length() == 2)
pure def sometimesAmbiguousChangeMissed(s: Todos): bool = s.lastOutcome == Missed and s.todos.length() >= 2
pure def sometimesClearedAfterConfirmation(s: Todos): bool = s.mutations.some(m => m.request.op == ConfirmClearOp and m.request.affirmed) and s.todos.length() == 0 and s.nextId > 2
pure def sometimesCompleted(s: Todos): bool = s.todos.some(t => t.todoStatus == TodoCompleted)
pure def sometimesRenamed(s: Todos): bool = s.todos.some(t => t.content == "oat milk") and s.mutations.some(m => m.request.op == RenameOp)
```

### The owner's open to-dos are offered to a turn that asks for them

The owner's open to-dos, with their t-N references, are offered in the general context. The provider names no role, so it is
offered to guests, and a turn reads it only when it asks for it by name.

```quint
import agent.* from "../kinds/agent"
import actionInput as AI from "../core/actionInput"
pure val currentTodosProvider: Provider = { name: "CURRENT_TODOS", contexts: Set(C::General), ownContexts: Set(), role: Z::Guest, ownerOnly: false }
```

### OWNER_TODOS manages the owner's to-do list for the owner alone

The owner's agent offers `OWNER_TODOS` to the owner alone, in the tasks and general contexts, to create, start, complete, cancel, reopen, rename, delete, list or clear to-dos.

```quint
type OwnerTodosActionInput =
  | Create({ content: AI::MaybeText })
  | Start({ target: AI::MaybeText })
  | Complete({ target: AI::MaybeText })
  | Cancel({ target: AI::MaybeText })
  | Reopen({ target: AI::MaybeText })
  | Rename({ target: AI::MaybeText, content: AI::MaybeText })
  | Delete({ target: AI::MaybeText })
  | ListTodos
  | Clear
pure val ownerTodosAction: Action = {
  name: "OWNER_TODOS",
  contexts: Set(C::Tasks, C::General),
  ownContexts: Set(),
  role: Z::Owner,
  via: Map(),
  machine: reflected,
  effects: [],
}
```

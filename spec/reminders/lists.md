# Reminder lists on the agent

The owner's Reminders app keeps its lists and reminders on the agent, so the
phone's screen, the agent's chat and the owner's other devices read and
change the same ones. A list has a name, a color and an icon; a reminder has
a title, notes, an optional due day and minute in the owner's time zone, an
alert, a repeat ([recurrence](./recurrence.md)), a priority, a flag and
subtasks. A due time the owner's clocks skip when they spring forward moves
forward by the length of the gap. A dated, open reminder fires through the
agent's scheduler: the reminder is what the owner sees and changes, and its
scheduled task is only how it comes due.

## Story: Keep my reminder lists on the agent

> As the owner, I keep my reminders in lists I name, read them by smart view,
> and change them from my phone or in chat, and both see the same lists.

### The default list always exists and is never deleted, and deleting another list moves its reminders to the default list or deletes them with it

The owner picks, when deleting a custom list, whether its reminders move to
the default list or go with it. Either way no remaining reminder names a
list that is gone.

Creating a list or reminder with a used identifier leaves the saved item
and its scheduled work as they are. A reminder retry with `createOnly`
returns that reminder. A change to an existing reminder uses its edit route.

```quint
type ListRemoval = ReassignItems | CascadeItems

pure val defaultListId: str = "default"

pure def mayDeleteList(listId: str, listExists: bool): bool =
  listExists and listId != defaultListId

pure def itemKept(itemList: str, deleted: str, removal: ListRemoval): bool =
  itemList != deleted or removal == ReassignItems

pure def listAfterDelete(itemList: str, deleted: str): str =
  if (itemList == deleted) defaultListId else itemList

pure def lawNoKeptReminderNamesTheDeletedList(itemList: str, deleted: str, removal: ListRemoval): bool =
  (mayDeleteList(deleted, true) and itemKept(itemList, deleted, removal)) implies listAfterDelete(itemList, deleted) != deleted

pure def lawTheDefaultListIsNeverDeleted(listExists: bool): bool =
  not(mayDeleteList(defaultListId, listExists))

pure val itemListValues = Set("default", "work", "home")
pure val deletedValues = Set("default", "work")
```

### A smart view holds the open reminders it names, and Completed holds only the completed ones

Today holds what is due today or overdue; Scheduled what has a due day;
Flagged what is flagged; All every open reminder; Overdue what is past due.
A reminder is overdue when its due day has passed, or it is due today at a
minute that has passed; a reminder due today with no minute is not overdue
until the day ends.

```quint
type SmartView = TodayView | ScheduledView | FlaggedView | AllView | CompletedView | OverdueView
type Due = { dated: bool, day: int, timed: bool, at: int }
type ShownFacts = { completed: bool, dated: bool, dueToday: bool, overdue: bool, flagged: bool }

pure def isOverdue(due: Due, completed: bool, today: int, now: int): bool =
  not(completed) and due.dated and (due.day < today or (due.day == today and due.timed and due.at < now))

pure def inView(view: SmartView, shown: ShownFacts): bool =
  match view {
    | CompletedView => shown.completed
    | AllView => not(shown.completed)
    | TodayView => not(shown.completed) and (shown.dueToday or shown.overdue)
    | ScheduledView => not(shown.completed) and shown.dated
    | FlaggedView => not(shown.completed) and shown.flagged
    | OverdueView => not(shown.completed) and shown.overdue
  }

pure def lawOnlyCompletedShowsCompletedReminders(view: SmartView, shown: ShownFacts): bool =
  inView(view, shown) implies (shown.completed == (view == CompletedView))

pure def lawAnOpenReminderIsInAll(shown: ShownFacts): bool =
  not(shown.completed) implies inView(AllView, shown)

pure def lawAnUndatedReminderIsNeverOverdue(due: Due, completed: bool, today: int, now: int): bool =
  not(due.dated) implies not(isOverdue(due, completed, today, now))

pure def lawDueLaterTodayIsNotYetOverdue(due: Due, today: int, now: int): bool =
  (due.dated and due.day == today and (not(due.timed) or due.at >= now)) implies not(isOverdue(due, false, today, now))

pure val dueValues = Set(
  { dated: false, day: 0, timed: false, at: 0 },
  { dated: true, day: 20261130, timed: false, at: 0 },
  { dated: true, day: 20261130, timed: true, at: 100 },
  { dated: true, day: 20261129, timed: true, at: 50 },
  { dated: true, day: 20261201, timed: true, at: 300 },
)
pure val shownValues = Set(
  { completed: false, dated: false, dueToday: false, overdue: false, flagged: false },
  { completed: false, dated: true, dueToday: true, overdue: false, flagged: true },
  { completed: false, dated: true, dueToday: false, overdue: true, flagged: false },
  { completed: true, dated: true, dueToday: true, overdue: false, flagged: true },
  { completed: true, dated: false, dueToday: false, overdue: false, flagged: false },
)
pure val todayValues = Set(20261130)
pure val nowValues = Set(0, 100, 200)
```

### Completing a repeating reminder moves it to its next occurrence whose alert has not passed, and completing a one-off marks it completed

A repeating reminder whose next occurrence cannot be found is not completed,
so it never silently stops repeating. Completing a reminder that is already
completed changes nothing.

```quint
type Completion = MarkCompleted | AdvanceToNext | CompletionRefused | AlreadyCompleted

pure def completion(completed: bool, repeats: bool, nextFound: bool): Completion =
  if (completed) AlreadyCompleted
  else if (not(repeats)) MarkCompleted
  else if (nextFound) AdvanceToNext
  else CompletionRefused

pure def lawARepeatNeverEndsOnCompletion(nextFound: bool): bool =
  completion(false, true, nextFound) != MarkCompleted
```

### A reminder with a due time keeps one scheduled task, and the task follows what the owner does to the reminder

A dated, open reminder keeps one owner-visible task in the agent's scheduler,
of the kind the assistant delivers, which presents the reminder's title, and
a one-time reminder the owner asks for in chat is that task. A reminder the
assistant repeats on its own schedule stays the assistant's and is not shown
in a list. Whatever the owner does to the reminder, in the Reminders app or
in chat, its task follows: deleting it, or taking its due time away,
dismisses the task, so it never comes back; completing it completes the
task, and completing a repeating one moves the task to its next due time, or,
when the owner completed the task in chat, gives the next occurrence a new
task; undoing a change returns the task with the reminder; reopening it
reopens the task at the reminder's due time, since completing a one-off
reminder leaves its task no next occurrence; a new due time moves the task,
so it fires only at the new time; and a new title renames it. A reviewed
reopen with no alert keeps the due time and dismisses its prior task without
starting another. Other dated, open reminders with an alert still to come and
no task get one, and a reminder whose task the owner dismisses in chat is
deleted. A task that cannot follow, such as one completed too long ago to
reopen, is dismissed and the reminder gets a new one. A change whose task
stays where it was is reported as not done, so neither the owner nor the
model is told it worked, and a reminder whose task stays is not deleted. A
snooze ends strictly later than now and moves the task with it, and one the
task cannot follow is not done. What the model reads of a reminder
gives its due day and time in the owner's time zone, named, and whether it
is pending, overdue or completed.

```quint
type TaskStep = MakeTask | DismissTask | CompleteTask | ReopenTask | MoveTask

pure def taskSteps(kept: bool, dated: bool, completed: bool, wasCompleted: bool, retimed: bool, hasTask: bool): List[TaskStep] =
  if (not(hasTask)) (if (kept and dated and not(completed)) List(MakeTask) else List())
  else if (not(kept) or not(dated)) List(DismissTask)
  else if (completed) (if (wasCompleted) List() else List(CompleteTask))
  else if (wasCompleted) List(ReopenTask, MoveTask)
  else if (retimed) List(MoveTask)
  else List()

pure def lawADeletedReminderLeavesNoTask(dated: bool, completed: bool, wasCompleted: bool, retimed: bool): bool =
  taskSteps(false, dated, completed, wasCompleted, retimed, true) == List(DismissTask)

pure def lawAMovedOpenReminderFiresOnlyAtItsNewTime(wasCompleted: bool): bool =
  taskSteps(true, true, false, wasCompleted, true, true).includes(MoveTask)
    and not(taskSteps(true, true, false, wasCompleted, true, true).includes(MakeTask))

pure def lawCompletingCompletesTheTask(retimed: bool): bool =
  taskSteps(true, true, true, false, retimed, true) == List(CompleteTask)

pure def lawAnUndatedReminderMakesNoTask(kept: bool, completed: bool, wasCompleted: bool, retimed: bool): bool =
  not(taskSteps(kept, false, completed, wasCompleted, retimed, false).includes(MakeTask))
```

### A change the agent makes carries an applied receipt for the reminder or list it changed, and a list or a search carries none

A later save answers an earlier call that did not start, so each change
names what it changed; a read changes nothing and so carries nothing.

```quint
type ManageOp = ListOp | QueryOp | CreateOp | UpdateOp | CompleteOp | ReopenOp | SnoozeOp | FlagOp | MoveOp | DeleteOp
  | AddSubtaskOp | ToggleSubtaskOp | CreateListOp | RenameListOp | DeleteListOp

pure def readsOnly(op: ManageOp): bool =
  op == ListOp or op == QueryOp

pure def carriesReceipt(op: ManageOp, succeeded: bool): bool =
  succeeded and not(readsOnly(op))

pure def lawAReadNeverCarriesAReceipt(op: ManageOp, succeeded: bool): bool =
  readsOnly(op) implies not(carriesReceipt(op, succeeded))
```

### REMINDERS_MANAGE lists, finds, makes, changes and deletes my reminders and lists for me

The owner's agent offers `REMINDERS_MANAGE` to the owner alone, in the general
context and the plugin's own `reminders` context. Listing and searching read
the reminders of a smart view, a list or a search text and change nothing.
Making a reminder needs its title, and may be told its notes, due day, due
time, repeat, priority, flag and list. Every other change to a reminder names
it by its id or its title, and says what changes: an update its new title,
notes, due day and time, repeat, priority, flag or list, a flag whether it is
flagged, a move its list, a snooze how many minutes, a subtask its title.
Making, renaming and deleting a list name it. Each change files a receipt
for the reminder or list it changed. A reminder receipt carries its revision
as the version. The reminder store keeps each change, so the action files
the receipt as an unmodeled effect.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
import recurrence as R from "./recurrence"
type ReminderView = All | Today | Scheduled | Flagged | Overdue | Completed
type MaybeReminderView = NoView | SomeView({ given: ReminderView })
type ReminderPriority = None | Low | Medium | High
type MaybeReminderPriority = NoPriority | SomePriority({ given: ReminderPriority })
type MaybeRepeat = NoRepeatGiven | SomeRepeat({ given: R::Repeat })
type RemindersManageInput = ListReminders({ view: MaybeReminderView, query: O::MaybeText, listName: O::MaybeText })
  | Query({ view: MaybeReminderView, query: O::MaybeText, listName: O::MaybeText })
  | Create({ title: str, notes: O::MaybeText, dueDate: O::MaybeText, dueTime: O::MaybeText, dueMinute: O::MaybeInt, recurrence: MaybeRepeat, priority: MaybeReminderPriority, flagged: O::MaybeFlag, listName: O::MaybeText })
  | Update({ id: O::MaybeText, title: O::MaybeText, newTitle: O::MaybeText, notes: O::MaybeText, dueDate: O::MaybeText, dueTime: O::MaybeText, dueMinute: O::MaybeInt, recurrence: MaybeRepeat, priority: MaybeReminderPriority, flagged: O::MaybeFlag, listName: O::MaybeText })
  | Complete({ id: O::MaybeText, title: O::MaybeText })
  | Reopen({ id: O::MaybeText, title: O::MaybeText })
  | Snooze({ id: O::MaybeText, title: O::MaybeText, minutes: O::MaybeInt })
  | Flag({ id: O::MaybeText, title: O::MaybeText, flagged: O::MaybeFlag })
  | Move({ id: O::MaybeText, title: O::MaybeText, listName: O::MaybeText })
  | Delete({ id: O::MaybeText, title: O::MaybeText })
  | AddSubtask({ id: O::MaybeText, title: O::MaybeText, subtaskTitle: O::MaybeText })
  | ToggleSubtask({ id: O::MaybeText, title: O::MaybeText, subtaskTitle: O::MaybeText })
  | CreateList({ name: O::MaybeText, listName: O::MaybeText })
  | RenameList({ listName: O::MaybeText, name: O::MaybeText })
  | DeleteList({ listName: O::MaybeText })
pure val storeKeepsNoProof = "the reminder store keeps the change, and no machine of this spec steps it"
pure val remindersManage: Action = { name: "REMINDERS_MANAGE", contexts: Set(C::General), ownContexts: Set("reminders"), role: Z::Owner, via: Map(), machine: reflected, effects: [
  { name: "reminders.create", on: "Create", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.update", on: "Update", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.complete", on: "Complete", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.reopen", on: "Reopen", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.snooze", on: "Snooze", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.flag", on: "Flag", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.move", on: "Move", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.delete", on: "Delete", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.add_subtask", on: "AddSubtask", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.toggle_subtask", on: "ToggleSubtask", resource: "reminders.reminder", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.create_list", on: "CreateList", resource: "reminders.list", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.rename_list", on: "RenameList", resource: "reminders.list", binding: Unmodeled(storeKeepsNoProof), commit: Durable },
  { name: "reminders.delete_list", on: "DeleteList", resource: "reminders.list", binding: Unmodeled(storeKeepsNoProof), commit: Durable } ] }
```

## Story: Import saved reminder lists into the agent

> As the owner, when the agent first keeps my Reminders app's lists itself,
> I want every list and reminder from my saved document imported once,
> exactly.

### The saved document is imported once, exactly, and never over the current lists

A host names a saved reminders document to import. When the agent has no
lists of its own yet, a readable document becomes them as it was
saved, and no document starts the default list alone. A saved
document that cannot be read is not dropped: nothing starts empty over it,
and Reminders answers that it needs review. Once the agent keeps lists, the
source document is never read again.

```quint
type ImportDocument = ImportAbsent | ImportUnreadable | ImportReadable
type ImportDecision = KeepCurrent | StartEmpty | ImportSaved | ImportNeedsReview

pure def importDecision(saved: bool, source: ImportDocument): ImportDecision =
  if (saved) KeepCurrent
  else match source {
    | ImportAbsent => StartEmpty
    | ImportUnreadable => ImportNeedsReview
    | ImportReadable => ImportSaved
  }

pure def lawCurrentListsAreNeverReplaced(source: ImportDocument): bool =
  importDecision(true, source) == KeepCurrent

pure def lawAnUnreadableImportDocumentNeverStartsEmpty(saved: bool): bool =
  importDecision(saved, ImportUnreadable) != StartEmpty
```

### The owner's reminders are offered to the owner in the general and Reminders contexts

What is overdue or due today, what is flagged, the lists and the reminder
selected on the owner's screen are offered to the owner, in the general
context and the `reminders` context the Reminders plugin registers.

```quint
pure val remindersSummaryProvider: Provider = { name: "REMINDERS_SUMMARY", contexts: Set(C::General), ownContexts: Set("reminders"), role: Z::Owner, ownerOnly: false }
```

# Reminder delivery records

[Reminders](../assistant/reminders.md) and [reminder escalation](../assistant/reminderEscalation.md) own reminder creation, quiet hours and escalation outcomes. This plugin owns legacy import idempotency and reminder delivery metadata.

## Story: Preserve a reminder and its escalation policy

> As an owner, I can keep an assistant reminder's schedule and escalation data across upgrades and deliveries.

### A legacy reminder is imported only into the matching owner without replacing a current row

Reminder creation and scheduling belong to the existing assistant and task runner. This plugin owns the import policy and reminder delivery metadata. A transaction reads the legacy and current rows and inserts the eligible record at its existing identifier.

```quint
import reminderEscalation as Escalation from "../assistant/reminderEscalation"
type ReminderStatus = ReminderPending | ReminderDelivered | ReminderSnoozed | ReminderDismissed
type ReminderDelivery = { ownerId: str, reminderId: str, scheduledAt: int, escalationAt: int, deliveryStatus: ReminderStatus, attempt: int }
pure def validReminderDelivery(row: ReminderDelivery): bool =
  row.ownerId != "" and row.reminderId != "" and row.scheduledAt >= 0 and row.escalationAt >= row.scheduledAt and row.attempt >= 0
pure def mayImportReminder(row: ReminderDelivery, ownerId: str, existingIds: Set[str]): bool =
  validReminderDelivery(row) and row.ownerId == ownerId and not(existingIds.contains(row.reminderId))
pure def lawExistingReminderIsNeverReplaced(row: ReminderDelivery, ownerId: str, existingIds: Set[str]): bool =
  existingIds.contains(row.reminderId) implies not(mayImportReminder(row, ownerId, existingIds))
pure def lawReminderImportStaysWithOwner(row: ReminderDelivery, ownerId: str, existingIds: Set[str]): bool =
  mayImportReminder(row, ownerId, existingIds) implies row.ownerId == ownerId
```

### A pending reminder escalates when its escalation deadline has arrived

The scheduler supplies an observed clock value, channel, minute of day and quiet hours, and drives delivery. Answering a firing by acknowledging, completing, snoozing or dismissing closes escalation for that firing, and phone escalations inside quiet hours are held per [reminder escalation](../assistant/reminderEscalation.md).

```quint
pure def escalationDue(row: ReminderDelivery, at: int, channel: Escalation::ReminderChannel, quiet: Escalation::QuietHours, minuteOfDay: int): bool =
  validReminderDelivery(row) and at >= row.escalationAt and
    Escalation::escalationOutcome(channel, quiet, minuteOfDay, row.deliveryStatus == ReminderPending) == Escalation::NudgeSent
pure def lawDismissedReminderCannotEscalate(row: ReminderDelivery, at: int, channel: Escalation::ReminderChannel, quiet: Escalation::QuietHours, minuteOfDay: int): bool =
  row.deliveryStatus == ReminderDismissed implies not(escalationDue(row, at, channel, quiet, minuteOfDay))
pure def lawSnoozedReminderCannotEscalate(row: ReminderDelivery, at: int, channel: Escalation::ReminderChannel, quiet: Escalation::QuietHours, minuteOfDay: int): bool =
  row.deliveryStatus == ReminderSnoozed implies not(escalationDue(row, at, channel, quiet, minuteOfDay))
pure def lawReminderDoesNotEscalateEarly(row: ReminderDelivery, at: int, channel: Escalation::ReminderChannel, quiet: Escalation::QuietHours, minuteOfDay: int): bool =
  at < row.escalationAt implies not(escalationDue(row, at, channel, quiet, minuteOfDay))
pure def lawQuietHoursHoldPushEscalation(row: ReminderDelivery, at: int, quiet: Escalation::QuietHours, minuteOfDay: int): bool =
  Escalation::inQuietHours(quiet, minuteOfDay) implies not(escalationDue(row, at, Escalation::Push, quiet, minuteOfDay))
pure val rowValues = Set({ ownerId: "owner", reminderId: "follow-up", scheduledAt: 10, escalationAt: 20, deliveryStatus: ReminderPending, attempt: 0 }, { ownerId: "other", reminderId: "follow-up", scheduledAt: 10, escalationAt: 20, deliveryStatus: ReminderSnoozed, attempt: 1 }, { ownerId: "other", reminderId: "follow-up", scheduledAt: 10, escalationAt: 20, deliveryStatus: ReminderDismissed, attempt: 1 })
```

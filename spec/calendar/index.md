# Calendar

The calendar package reads, links and changes the owner's calendars. A
consumer's agent reads only what the owner reviewed, writes only the
exact event or series scope the owner chose, and keeps a resident
calendar in step with a linked provider calendar without overwriting an
independent edit. Provider access for managed accounts is the Cloud's
[managed Google](../cloud/index.md#story-connect-google-mail-and-calendar) connection.

| Area | Specifications |
| --- | --- |
| Reading | [Reviewed reads](./reviewedReads.md), [availability](./availability.md), [read clock](./readClock.md), [occurrence grouping](./aggregateMerge.md) |
| Agent | [Calendar actions](./actions.md) |
| Changing | [Event and series scope](./seriesScope.md), [mutation ledger](./mutationLedger.md), [resident store](./residentStore.md) |
| Linked sync | [Sync control](./linkedSync.md), [reconciliation](./linkedReconcile.md), [sync settlement](./syncSettlement.md), [managed feed](./managedFeed.md) |
| On a device | [The Calendar screen](./screen/index.md), [its editor](./screen/editor.md), [deletions](./screen/deletions.md), [the agent's changes](./screen/agent.md), [the agent's actions on the phone](./screen/actions.md), [sharing](./screen/sharing.md), [the Google link](./screen/link.md), [writing](./screen/writing.md), [presentation](./screen/presentation.md), [reopening a reminder](./screen/reminderReopen.md) |
| Shared components | [read](../core/read.md), [attempt](../core/attempt.md), [undo](../core/undo.md), [draft](../core/draft.md), [review](../core/review.md), [permission](../core/permission.md) |

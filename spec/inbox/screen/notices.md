# Mail notices on the screen

New mail noticed while Inbox is closed is told by the device's
[background notices](../backgroundNotices.md), which own the durable
checkpoint, the notification permission, the background checks and the
exact tap. On a device whose Inbox screen can show one message, a tap
opens that message there, under the account it came for, and an Ask tap
checks that the opened email still matches the notice before spending
the tap.

## Story: Open my message from a notice

> As the owner, I want tapping a notice to open that message in Inbox,
> under the account it came for, and asking the agent from it to check
> that the opened email still matches the notice before spending the tap.

### Asking the agent from a notice checks the same email again before spending the tap

The tap opens its message only while Inbox shows the same account under
the notice's grant, credential and user, and the message read afresh is
the notice's message in its thread. An ordinary tap is spent before the
message opens. An Ask tap opens the message and offers to add its full
plain text to the conversation. Confirming checks the pending tap, the
account, that the reader still shows the loaded message, and that its
body is the revision shown, then spends that tap once. Cancel releases
the pending Ask, returns to the opened email, and leaves the notification
available. The owner sends the resulting question from the usual
composer.

```quint
type NoticeRecheck = { tap: bool, account: bool, reader: bool, revision: bool }

pure def reviewStillNamesTheNotice(recheck: NoticeRecheck): bool =
  recheck.tap and recheck.account and recheck.reader and recheck.revision
```

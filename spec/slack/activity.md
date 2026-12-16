# Slack activity

What the owner's Slack account has waiting: which messages are unread and
which mention the owner, which sections list a conversation, and which new
messages raise a notice. A user token gets no unread counts from Slack's
conversation lists, so the agent counts them itself.

The agent reads the owner's place in a conversation, `last_read`, with
`conversations.info`, and the newest messages after it with one bounded
`conversations.history` call (`oldest` set to `last_read`, at most 100
messages). A conversation the owner never read has a `last_read` of zero,
which Slack refuses as `oldest`, so its count asks for the newest messages
with no `oldest`. A count that the page did not hold whole, including a page
Slack shortened under its rate limits, is shown as "at least" that many.
A conversation Slack refuses to count stays uncounted and is tried again
only when the agent sees activity there or once the refusal is five minutes
old, never in every round; one Slack refuses to read is asked again in a
later round.
Neither keeps the others from being counted or read.
A conversation is counted again when the agent sees activity there, and
otherwise once its count is five minutes old, a bounded number of
conversations at a time: those never counted or with new activity first,
most recently active first, then the oldest counts. Counting runs beside
the owner's requests and waits out a rate limit for as long as Slack asks;
a list waits a few seconds for it at most and shows what is counted.
Message times are Slack's `ts`, counted in millionths of a second.

New messages reach the agent from the host's events mailbox when it has
one. Without one, or while the mailbox does not answer, the agent reads
the newest messages of a bounded number of conversations at a time: the
most recently active, and in turn the rest, so every conversation is read
within a bounded number of rounds. The conversation the owner has open is
the one the device named in the last two minutes, by reading its history
or asking for activity while it is shown.

## Story: See what is unread and what needs me in each workspace

> As the owner, I want each workspace's conversations to show what I have
> not read and where I was mentioned, sorted by the latest activity, in the
> sections Slack users know.

### A message is unread when it is newer than the owner's last read, and not the owner's own

A message the owner wrote, and a system notice such as a member joining,
is never unread. Every unread message in a direct message counts as a
mention; elsewhere an unread message counts as a mention when it names the
owner.

```quint
type SlackChannelKind = SlackPublicChannel | SlackPrivateChannel | SlackDirectChannel | SlackGroupChannel
type SlackSeen = { ts: int, fromOwner: bool, mentionsOwner: bool, system: bool }
pure val seenValues = Set({ ts: 5, fromOwner: false, mentionsOwner: false, system: false }, { ts: 5, fromOwner: true, mentionsOwner: true, system: false }, { ts: 2, fromOwner: false, mentionsOwner: true, system: false }, { ts: 5, fromOwner: false, mentionsOwner: true, system: true })
pure val lastReadValues = Set(0, 3, 5)
pure val kindValues = Set(SlackPublicChannel, SlackPrivateChannel, SlackDirectChannel, SlackGroupChannel)
pure def slackCountsUnread(seen: SlackSeen, lastRead: int): bool = seen.ts > lastRead and not(seen.fromOwner) and not(seen.system)
pure def slackCountsMention(kind: SlackChannelKind, seen: SlackSeen, lastRead: int): bool = slackCountsUnread(seen, lastRead) and (kind == SlackDirectChannel or seen.mentionsOwner)
pure def slackUnreadOf(lastRead: int, history: List[SlackSeen]): int = history.select(seen => slackCountsUnread(seen, lastRead)).length()
pure def slackMentionsOf(kind: SlackChannelKind, lastRead: int, history: List[SlackSeen]): int = history.select(seen => slackCountsMention(kind, seen, lastRead)).length()
pure def lawSlackOwnMessagesAreNeverUnread(seen: SlackSeen, lastRead: int): bool = seen.fromOwner implies not(slackCountsUnread(seen, lastRead))
pure def lawSlackReadMessagesAreNeverUnread(seen: SlackSeen, lastRead: int): bool = seen.ts <= lastRead implies not(slackCountsUnread(seen, lastRead))
pure def lawSlackMentionsAreUnread(kind: SlackChannelKind, seen: SlackSeen, lastRead: int): bool = slackCountsMention(kind, seen, lastRead) implies slackCountsUnread(seen, lastRead)
```

### Each section lists the conversations it names

All lists every conversation the owner is a member of. Unread lists those
with an unread message. Mentions & threads lists those with a mention, or
with a new reply in a thread the owner took part in. Channels lists public
and private channels, and DMs lists direct and group messages, so every
conversation is in exactly one of those two.

```quint
type SlackSection = SlackAllSection | SlackUnreadSection | SlackMentionsSection | SlackChannelsSection | SlackDirectSection
type SlackListing = { kind: SlackChannelKind, unread: int, mentions: int, threadReplies: int }
pure val listingValues = Set({ kind: SlackPublicChannel, unread: 0, mentions: 0, threadReplies: 0 }, { kind: SlackDirectChannel, unread: 2, mentions: 2, threadReplies: 0 }, { kind: SlackPrivateChannel, unread: 1, mentions: 0, threadReplies: 1 }, { kind: SlackGroupChannel, unread: 0, mentions: 0, threadReplies: 0 })
pure def slackIsDirect(kind: SlackChannelKind): bool = kind == SlackDirectChannel or kind == SlackGroupChannel
pure def slackInSection(listing: SlackListing, section: SlackSection): bool = match section {
  | SlackAllSection => true
  | SlackUnreadSection => listing.unread > 0
  | SlackMentionsSection => listing.mentions > 0 or listing.threadReplies > 0
  | SlackChannelsSection => not(slackIsDirect(listing.kind))
  | SlackDirectSection => slackIsDirect(listing.kind)
}
pure def lawSlackChannelsAndDirectSplitEveryConversation(listing: SlackListing): bool = slackInSection(listing, SlackChannelsSection) iff not(slackInSection(listing, SlackDirectSection))
```

## Story: Be told when someone needs me on Slack

> As the owner, I want a notice when someone writes to me directly,
> mentions me, or replies in a thread I took part in, but not for what I
> wrote, what I muted or what I am already looking at, and a notice
> that names the people a message mentions rather than showing their
> member IDs.

### A new message raises a notice for a direct message, a mention or a reply in the owner's thread

A message raises at most one notice, chosen in that order: a direct or
group message, then a mention of the owner, then a reply in a thread the
owner wrote in. No notice is raised for the owner's own message, a system
notice, a muted conversation, the conversation the owner has open, or a
message not newer than the last one seen in that conversation, so each
message is told once.

```quint
type SlackNoticeKind = SlackNoNotice | SlackDirectNotice | SlackMentionNotice | SlackThreadNotice
type SlackArrival = { kind: SlackChannelKind, ts: int, seenThrough: int, fromOwner: bool, mentionsOwner: bool, ownerInThread: bool, system: bool, muted: bool, onScreen: bool }
pure val arrivalValues = Set(
  { kind: SlackDirectChannel, ts: 5, seenThrough: 3, fromOwner: false, mentionsOwner: false, ownerInThread: false, system: false, muted: false, onScreen: false },
  { kind: SlackPublicChannel, ts: 5, seenThrough: 3, fromOwner: false, mentionsOwner: true, ownerInThread: false, system: false, muted: false, onScreen: false },
  { kind: SlackPublicChannel, ts: 5, seenThrough: 3, fromOwner: false, mentionsOwner: false, ownerInThread: true, system: false, muted: true, onScreen: false },
  { kind: SlackPrivateChannel, ts: 3, seenThrough: 3, fromOwner: false, mentionsOwner: true, ownerInThread: false, system: false, muted: false, onScreen: false },
  { kind: SlackDirectChannel, ts: 5, seenThrough: 3, fromOwner: true, mentionsOwner: false, ownerInThread: false, system: false, muted: false, onScreen: true },
)
pure def slackNoticeOf(arrival: SlackArrival): SlackNoticeKind =
  if (arrival.fromOwner or arrival.system or arrival.muted or arrival.onScreen or arrival.ts <= arrival.seenThrough) SlackNoNotice
  else if (slackIsDirect(arrival.kind)) SlackDirectNotice
  else if (arrival.mentionsOwner) SlackMentionNotice
  else if (arrival.ownerInThread) SlackThreadNotice
  else SlackNoNotice
pure def lawSlackNeverNoticesTheOwnerOrWhatIsMutedOrOpen(arrival: SlackArrival): bool = (arrival.fromOwner or arrival.muted or arrival.onScreen or arrival.system) implies slackNoticeOf(arrival) == SlackNoNotice
pure def lawSlackNoticesEachMessageOnce(arrival: SlackArrival): bool = arrival.ts <= arrival.seenThrough implies slackNoticeOf(arrival) == SlackNoNotice
pure def lawSlackNoticesOnlyDirectMentionsAndOwnThreads(arrival: SlackArrival): bool = slackNoticeOf(arrival) != SlackNoNotice implies (slackIsDirect(arrival.kind) or arrival.mentionsOwner or arrival.ownerInThread)
```

### A conversation keeps one notice, which its next notice replaces and reading it, opening it or signing out withdraws

A conversation has at most one notice up, and it opens that conversation, or
the thread for a reply in one. It shows the message with each member it
mentions written as @ and that member's name in Slack, or, when Slack does not
know the member, as @ and the label the mention carries, or else as @member,
never as a member ID, and then cut to its first 200 characters, so the cut
counts the names as written. A newer message that raises a notice replaces it;
one that raises none leaves it. The owner reading the conversation, on the
device or in another Slack client, the device opening the conversation or one
of its threads, or the owner signing out of the workspace or Slack ending that
sign-in, withdraws its notice.

```quint
type SlackConversationEvent = SlackMessageArrived({ notice: SlackNoticeKind }) | SlackConversationRead | SlackConversationOpened | SlackWorkspaceSignedOut
type SlackShade = SlackShadeKeeps | SlackShadeShows | SlackShadeWithdraws
pure val happenedValues = Set(
  SlackMessageArrived({ notice: SlackNoNotice }), SlackMessageArrived({ notice: SlackDirectNotice }), SlackMessageArrived({ notice: SlackThreadNotice }),
  SlackConversationRead, SlackConversationOpened, SlackWorkspaceSignedOut)
pure def slackConversationShade(happened: SlackConversationEvent): SlackShade = match happened {
  | SlackMessageArrived(arrived) => if (arrived.notice == SlackNoNotice) SlackShadeKeeps else SlackShadeShows
  | SlackConversationRead => SlackShadeWithdraws
  | SlackConversationOpened => SlackShadeWithdraws
  | SlackWorkspaceSignedOut => SlackShadeWithdraws
}
pure def lawSlackOnlyANoticeShows(happened: SlackConversationEvent): bool =
  slackConversationShade(happened) == SlackShadeShows iff (match happened { | SlackMessageArrived(arrived) => arrived.notice != SlackNoNotice | _ => false })
pure def lawSlackReadingWithdraws(happened: SlackConversationEvent): bool =
  (happened == SlackConversationRead or happened == SlackConversationOpened or happened == SlackWorkspaceSignedOut) implies slackConversationShade(happened) == SlackShadeWithdraws
```

### A workspace's draft notice opens its newest draft waiting for the owner's review, and leaves once none waits

A draft, whether the agent or a connector wrote it, waits for the owner's
review. The workspace has one draft notice, and it opens the newest draft
of that workspace still waiting, with the first 200 characters of its text:
a new draft replaces it, and deciding the draft it opens while an older
one waits points it at that one. Once none of the workspace's drafts
waits, because each was sent, refused or declined, the notice is
withdrawn, and signing out of the workspace withdraws it too. Drafts do
not outlive the agent, so the agent withdraws every workspace's draft
notice when it starts.

```quint
pure def slackDraftShade(draftWaits: bool, noticeShown: bool, showsNewest: bool): SlackShade =
  if (not(draftWaits)) (if (noticeShown) SlackShadeWithdraws else SlackShadeKeeps)
  else if (noticeShown and showsNewest) SlackShadeKeeps
  else SlackShadeShows
pure def lawSlackNoDraftNoNotice(noticeShown: bool, showsNewest: bool): bool = slackDraftShade(false, noticeShown, showsNewest) != SlackShadeShows
pure def lawSlackTheLastDecidedDraftWithdraws(showsNewest: bool): bool = slackDraftShade(false, true, showsNewest) == SlackShadeWithdraws
pure def lawSlackTheNoticeOpensTheNewestWaitingDraft(noticeShown: bool, showsNewest: bool): bool =
  slackDraftShade(true, noticeShown, showsNewest) == SlackShadeShows iff not(noticeShown and showsNewest)
```

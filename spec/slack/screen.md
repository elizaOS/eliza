# Slack screen

The owner's Slack screen on the device: the connected workspaces, the
conversations of one of them in a section or a search, an open
conversation with its thread drawer, and the owner's own messages sent
from it. Everything it shows is read from the agent, which holds the
account; each read carries a ticket, and only the answer to the newest
read of its kind is taken, so a slow answer never replaces a newer one.
The model counts workspaces, conversations, threads and sends as numbers.

## Story: Browse my Slack workspaces from the device

> As the owner, I want to switch between my workspaces, choose a section
> or search, open a conversation and its threads, and always see the
> answer to what I asked for last.

### The screen shows only a connected workspace, and a thread only inside an open conversation

Discovered by the proof: every workspace the screen knows is a real one, numbered from one, or choosing a workspace could leave the screen listing while showing none.

```quint
import activity.* from "./activity"
type SlackScreen = { workspaces: Set[int], workspace: int, section: SlackSection, query: str, tickets: int, listTicket: int, listing: bool, channel: int, historyTicket: int, historyLoading: bool, thread: int, repliesTicket: int, repliesLoading: bool, sending: int, sends: int }
type SlackScreenEffect =
  | ListSlackConversations({ ticket: int, workspace: int, section: SlackSection, query: str })
  | ReadSlackHistory({ ticket: int, workspace: int, channel: int })
  | ReadSlackReplies({ ticket: int, workspace: int, channel: int, thread: int })
  | MarkSlackRead({ workspace: int, channel: int })
  | SendSlackMessage({ attempt: int, workspace: int, channel: int, thread: int })
type SlackScreenStep = { state: SlackScreen, out: List[SlackScreenEffect] }
pure val initial: SlackScreen = { workspaces: Set(), workspace: 0, section: SlackAllSection, query: "", tickets: 0, listTicket: 0, listing: false, channel: 0, historyTicket: 0, historyLoading: false, thread: 0, repliesTicket: 0, repliesLoading: false, sending: 0, sends: 0 }
pure val workspaceValues = Set(1, 2)
pure val channelValues = Set(1, 2)
pure val threadValues = Set(1, 2)
pure val ticketValues = Set(1, 2, 3, 4)
pure val attemptValues = Set(1, 2)
pure val queryValues = Set("", "design")
pure val weight_workspaceShown = 3
pure val weight_openConversation = 3
pure def slackClosedIn(workspace: int, s: SlackScreen): SlackScreen = { ...s, workspace: workspace, channel: 0, historyLoading: false, thread: 0, repliesLoading: false }
pure def slackListingIn(section: SlackSection, query: str, s: SlackScreen): SlackScreenStep = { state: { ...s, section: section, query: query, tickets: s.tickets + 1, listTicket: s.tickets + 1, listing: true }, out: List(ListSlackConversations({ ticket: s.tickets + 1, workspace: s.workspace, section: section, query: query })) }
pure def alwaysSlackScreenShowsAConnectedWorkspace(s: SlackScreen): bool = s.workspaces.forall(w => w > 0) and (s.workspace == 0 or s.workspaces.contains(s.workspace)) and (s.workspace == 0 implies (s.channel == 0 and not(s.listing))) and (s.channel == 0 implies (s.thread == 0 and not(s.historyLoading))) and (s.thread == 0 implies not(s.repliesLoading)) and s.listTicket <= s.tickets and s.historyTicket <= s.tickets and s.repliesTicket <= s.tickets and s.sending <= s.sends and s.sending >= 0
pure def sometimesSlackThreadShown(s: SlackScreen): bool = s.thread > 0 and s.repliesTicket > 0 and not(s.repliesLoading)
```

### A shown workspace can be chosen, and choosing one lists its conversations from the start

When the agent reports a newly connected workspace and none is chosen, the
screen chooses it. Choosing a workspace shows all of its conversations,
with no search, and closes what was open. A workspace whose account ended
leaves the screen, and if it was the one shown nothing is shown until the
owner chooses another.

```quint
pure def canWorkspaceShown(s: SlackScreen, workspace: int): bool = workspace > 0 and not(s.workspaces.contains(workspace))
pure def workspaceShown(s: SlackScreen, workspace: int): SlackScreenStep =
  val added = { ...s, workspaces: s.workspaces.union(Set(workspace)) }
  if (s.workspace == 0) slackListingIn(SlackAllSection, "", slackClosedIn(workspace, added)) else { state: added, out: List() }
pure def canWorkspaceGone(s: SlackScreen, workspace: int): bool = s.workspaces.contains(workspace)
pure def workspaceGone(s: SlackScreen, workspace: int): SlackScreen =
  val left = { ...s, workspaces: s.workspaces.exclude(Set(workspace)) }
  if (s.workspace == workspace) { ...slackClosedIn(0, left), listing: false, query: "" } else left
pure def canChooseWorkspace(s: SlackScreen, workspace: int): bool = s.workspaces.contains(workspace) and workspace != s.workspace
pure def chooseWorkspace(s: SlackScreen, workspace: int): SlackScreenStep = slackListingIn(SlackAllSection, "", slackClosedIn(workspace, s))
pure def sometimesSlackSecondWorkspaceChosen(s: SlackScreen): bool = s.workspaces.size() == 2 and s.workspace > 0
pure val eval_witness_sometimesSlackSecondWorkspaceChosen = (("workspaceShown", 1), ("workspaceShown", 2), ("chooseWorkspace", 2))
```

### A section, a search or a refresh reads the list again, and only the newest list read is answered

```quint
pure def canChooseSection(s: SlackScreen, section: SlackSection): bool = s.workspace != 0 and (section != s.section or s.query != "")
pure def chooseSection(s: SlackScreen, section: SlackSection): SlackScreenStep = slackListingIn(section, "", s)
pure def canSearch(s: SlackScreen, query: str): bool = s.workspace != 0 and query != s.query
pure def search(s: SlackScreen, query: str): SlackScreenStep = slackListingIn(s.section, query, s)
pure def canRefresh(s: SlackScreen): bool = s.workspace != 0 and not(s.listing)
pure def refresh(s: SlackScreen): SlackScreenStep = slackListingIn(s.section, s.query, s)
pure def canListAnswered(s: SlackScreen, ticket: int): bool = s.listing and ticket == s.listTicket
pure def listAnswered(s: SlackScreen, ticket: int): SlackScreen = { ...s, listing: false }
pure def stepSlackScreenReadsCarryANewTicket(before: SlackScreen, after: SlackScreen, out: List[SlackScreenEffect]): bool = out.every(e => match e {
  | ListSlackConversations(l) => l.ticket == after.tickets and l.ticket > before.tickets and l.workspace == after.workspace and l.section == after.section and l.query == after.query
  | ReadSlackHistory(h) => h.ticket == after.tickets and h.ticket > before.tickets and h.workspace == after.workspace and h.channel == after.channel
  | ReadSlackReplies(r) => r.ticket == after.tickets and r.ticket > before.tickets and r.channel == after.channel and r.thread == after.thread
  | MarkSlackRead(m) => m.workspace == after.workspace and m.channel == after.channel
  | SendSlackMessage(x) => x.attempt == after.sending and x.attempt > before.sends and x.channel == after.channel and x.thread == after.thread
})
```

### Opening a conversation reads its history and marks it read once shown, and opening a thread reads its replies

Only the newest history read and the newest replies read are answered.
Once the newest history answer is shown, the screen machine emits
`MarkSlackRead`. When the conversation contains a message, the carrier tells
Slack the owner read through the newest message shown.

```quint
pure def canOpenConversation(s: SlackScreen, channel: int): bool = s.workspace != 0 and channel > 0 and channel != s.channel
pure def openConversation(s: SlackScreen, channel: int): SlackScreenStep = { state: { ...slackClosedIn(s.workspace, s), channel: channel, tickets: s.tickets + 1, historyTicket: s.tickets + 1, historyLoading: true }, out: List(ReadSlackHistory({ ticket: s.tickets + 1, workspace: s.workspace, channel: channel })) }
pure def canHistoryAnswered(s: SlackScreen, ticket: int): bool = s.historyLoading and ticket == s.historyTicket
pure def historyAnswered(s: SlackScreen, ticket: int): SlackScreenStep = { state: { ...s, historyLoading: false }, out: List(MarkSlackRead({ workspace: s.workspace, channel: s.channel })) }
pure def canCloseConversation(s: SlackScreen): bool = s.channel != 0
pure def closeConversation(s: SlackScreen): SlackScreen = slackClosedIn(s.workspace, s)
pure def canOpenThread(s: SlackScreen, thread: int): bool = s.channel != 0 and thread > 0 and thread != s.thread
pure def openThread(s: SlackScreen, thread: int): SlackScreenStep = { state: { ...s, thread: thread, tickets: s.tickets + 1, repliesTicket: s.tickets + 1, repliesLoading: true }, out: List(ReadSlackReplies({ ticket: s.tickets + 1, workspace: s.workspace, channel: s.channel, thread: thread })) }
pure def canRepliesAnswered(s: SlackScreen, ticket: int): bool = s.repliesLoading and ticket == s.repliesTicket
pure def repliesAnswered(s: SlackScreen, ticket: int): SlackScreen = { ...s, repliesLoading: false }
pure def canCloseThread(s: SlackScreen): bool = s.thread != 0
pure def closeThread(s: SlackScreen): SlackScreen = { ...s, thread: 0, repliesLoading: false }
pure val eval_witness_sometimesSlackThreadShown = (("workspaceShown", 1), ("openConversation", 1), ("openThread", 1), ("repliesAnswered", 3))
```

### The owner sends one message at a time from the open conversation or thread

A message the owner writes on the screen is the owner's own and needs no
review. It goes to the open thread, or else the open conversation, and
the next can be sent once Slack's answer for this one arrived.

```quint
pure def canSend(s: SlackScreen): bool = s.channel != 0 and s.sending == 0
pure def send(s: SlackScreen): SlackScreenStep = { state: { ...s, sends: s.sends + 1, sending: s.sends + 1 }, out: List(SendSlackMessage({ attempt: s.sends + 1, workspace: s.workspace, channel: s.channel, thread: s.thread })) }
pure def canSendSettled(s: SlackScreen, attempt: int): bool = s.sending > 0 and attempt == s.sending
pure def sendSettled(s: SlackScreen, attempt: int): SlackScreen = { ...s, sending: 0 }
pure def sometimesSlackSentFromScreen(s: SlackScreen): bool = s.sends > 0 and s.sending == 0
pure val eval_witness_sometimesSlackSentFromScreen = (("workspaceShown", 1), ("openConversation", 1), "send", ("sendSettled", 1))
```

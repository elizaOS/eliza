# Slack accounts

The owner's own Slack accounts, held by the agent: one account in each
workspace the owner signs in to, beside the bot installation of
[Slack](./index.md). The agent asks Slack for user scopes only, through
OAuth 2 with PKCE, keeps the user token and its refresh token where only it
can read them, and never writes either to a log. A workspace is named by
its team, so the account in a workspace is found by the team and never by a
fixed name.

The device takes part in one step: it opens Slack's consent page at the
address the agent built, and hands the code and state Slack returned to the
agent. The model counts nonces, teams, users and credentials as numbers;
a credential is the revision of the token pair kept for a workspace.

## Story: Connect my Slack account in each of my workspaces

> As the owner, I want to sign in to Slack once per workspace, from my
> device, so that the agent can read and write as me in each workspace I
> chose, and nowhere else.

### A sign-in waits ten minutes for its code, and only a pending sign-in's code is exchanged, once

The agent starts a sign-in with a new nonce, sent to Slack as the state
of the consent page. When the device returns a code, its state must name
a sign-in that is still pending and less than ten minutes old; the agent
then exchanges the code once and the sign-in stops being pending, so the
same state returned again is refused. A sign-in older than ten minutes is
dropped when the next one starts. At most eight sign-ins wait at once.
The host configures a default callback to offer sign-in. The device may
use that default or name another callback configured by the host. An
unknown callback name starts no sign-in.
Each pending sign-in keeps the callback URI it gave Slack and sends that
same URI in the exchange, even when sign-ins finish out of order.

```quint
type SlackTokenKind = SlackUserToken | SlackBotToken | SlackAppToken
type SlackPendingStart = { at: int, callback: str }
type SlackAccounts = { waiting: Set[int], startOf: int -> SlackPendingStart, exchanging: Set[int], spent: Set[int], teams: Set[int], userOf: int -> int, credentialOf: int -> int, credentials: int }
type SlackAccountsEffect = ExchangeSlackCode({ nonce: int, callback: str }) | RevokeSlackToken({ team: int, credential: int })
type SlackAccountsStep = { state: SlackAccounts, out: List[SlackAccountsEffect] }
pure val slackSignInSeconds = 600
pure val slackSignInsWaiting = 8
pure val initial: SlackAccounts = { waiting: Set(), startOf: Map(), exchanging: Set(), spent: Set(), teams: Set(), userOf: Map(), credentialOf: Map(), credentials: 0 }
pure val callbackValues = Set("", "default", "compact")
pure val nonceValues = Set(1, 2)
pure val atValues = Set(0, 1, 700)
pure val teamValues = Set(1, 2)
pure val userValues = Set(1, 2)
pure val credentialValues = Set(1, 2, 3)
pure val weight_codeReturned = 3
pure val weight_granted = 3
pure def slackSignInLive(s: SlackAccounts, nonce: int, at: int): bool = s.waiting.contains(nonce) and s.startOf.keys().contains(nonce) and s.startOf.get(nonce).at <= at and at < s.startOf.get(nonce).at + slackSignInSeconds
pure def slackLiveSignIns(s: SlackAccounts, at: int): Set[int] = s.waiting.filter(n => s.startOf.keys().contains(n) and at < s.startOf.get(n).at + slackSignInSeconds)
pure def canBeginSignIn(s: SlackAccounts, nonce: int, at: int, callback: str): bool = nonce > 0 and at >= 0 and callback != "" and not(s.spent.contains(nonce)) and not(s.exchanging.contains(nonce)) and not(s.waiting.contains(nonce)) and slackLiveSignIns(s, at).size() < slackSignInsWaiting
pure def beginSignIn(s: SlackAccounts, nonce: int, at: int, callback: str): SlackAccounts =
  { ...s, waiting: slackLiveSignIns(s, at).union(Set(nonce)), startOf: s.startOf.put(nonce, { at: at, callback: callback }) }
pure def canCodeReturned(s: SlackAccounts, nonce: int, at: int): bool = slackSignInLive(s, nonce, at)
pure def codeReturned(s: SlackAccounts, nonce: int, at: int): SlackAccountsStep = {
  val callback = s.startOf.getOr(nonce, { at: 0, callback: "" }).callback
  { state: { ...s, waiting: s.waiting.exclude(Set(nonce)), exchanging: s.exchanging.union(Set(nonce)), spent: s.spent.union(Set(nonce)) },
    out: List(ExchangeSlackCode({ nonce: nonce, callback: callback })) }
}
pure def canExchangeFailed(s: SlackAccounts, nonce: int): bool = s.exchanging.contains(nonce)
pure def exchangeFailed(s: SlackAccounts, nonce: int): SlackAccounts = { ...s, exchanging: s.exchanging.exclude(Set(nonce)) }
pure def stepSlackExchangesOnlyAPendingSignInOnce(before: SlackAccounts, after: SlackAccounts, out: List[SlackAccountsEffect]): bool = out.every(e => match e { | ExchangeSlackCode(x) => before.waiting.contains(x.nonce) and before.startOf.keys().contains(x.nonce) and before.startOf.get(x.nonce).callback == x.callback and not(before.spent.contains(x.nonce)) and after.spent.contains(x.nonce) and not(after.waiting.contains(x.nonce)) | RevokeSlackToken(r) => before.teams.contains(r.team) and before.credentialOf.getOr(r.team, 0) == r.credential and not(after.teams.contains(r.team)) })
pure def alwaysSlackSpentSignInsStaySpent(s: SlackAccounts): bool = s.exchanging.subseteq(s.spent) and s.waiting.forall(n => not(s.spent.contains(n)))
pure def sometimesSlackCodeExchanging(s: SlackAccounts): bool = s.exchanging.size() > 0
pure val eval_witness_sometimesSlackCodeExchanging = (("beginSignIn", 1, 0, "default"), ("codeReturned", 1, 0))
```

### Only a user token connects a workspace, as one account per team

The exchange answers with the team, the user and the token Slack issued.
A user token (`xoxp-` or `xoxe.xoxp-`) connects that team's account: a new
team adds an account, and the team already connected gets the new token in
place of the old one, so a workspace never holds two accounts. A bot or
app token connects nothing, and its sign-in ends as refused. Every
connected workspace has a user and a credential, and a credential is
never reused: credentials are counted up from zero.

```quint
pure def canGranted(s: SlackAccounts, nonce: int, team: int, user: int, kind: SlackTokenKind): bool = s.exchanging.contains(nonce) and team > 0 and user > 0 and kind == SlackUserToken
pure def granted(s: SlackAccounts, nonce: int, team: int, user: int, kind: SlackTokenKind): SlackAccounts = { ...s, exchanging: s.exchanging.exclude(Set(nonce)), teams: s.teams.union(Set(team)), userOf: s.userOf.put(team, user), credentialOf: s.credentialOf.put(team, s.credentials + 1), credentials: s.credentials + 1 }
pure def canGrantRefused(s: SlackAccounts, nonce: int, kind: SlackTokenKind): bool = s.exchanging.contains(nonce) and kind != SlackUserToken
pure def grantRefused(s: SlackAccounts, nonce: int, kind: SlackTokenKind): SlackAccounts = { ...s, exchanging: s.exchanging.exclude(Set(nonce)) }
pure def slackHolds(s: SlackAccounts, team: int): bool = s.teams.contains(team) and s.userOf.keys().contains(team) and s.credentialOf.keys().contains(team) and s.userOf.get(team) > 0 and s.credentialOf.get(team) > 0 and s.credentialOf.get(team) <= s.credentials
pure def alwaysSlackConnectedWorkspacesHoldACredential(s: SlackAccounts): bool = s.credentials >= 0 and s.teams.forall(team => slackHolds(s, team))
pure def stepSlackConnectsOnlyByAUserGrant(before: SlackAccounts, via: str, after: SlackAccounts): bool = after.teams.subseteq(before.teams) or via == "granted"
pure def stepSlackCredentialsOnlyGrow(before: SlackAccounts, after: SlackAccounts): bool = after.credentials >= before.credentials
pure def sometimesSlackTwoWorkspaces(s: SlackAccounts): bool = s.teams.size() >= 2
pure val eval_witness_sometimesSlackTwoWorkspaces = (("beginSignIn", 1, 0, "default"), ("beginSignIn", 2, 1, "compact"), ("codeReturned", 2, 1), ("granted", 2, 2, 1, SlackUserToken), ("codeReturned", 1, 1), ("granted", 1, 1, 1, SlackUserToken))
```

### A rotated token replaces the credential it was refreshed from, and nothing else

Slack's user tokens expire and are refreshed with the refresh token kept
beside them, which Slack rotates. A refreshed pair replaces the
workspace's credential only when the refresh started from the credential
still held, so a refresh that raced a newer sign-in changes nothing.
The connection has the credential number assigned when it was granted.
A refresh keeps that connection number. Reconnecting assigns a new
number, even when the workspace and Slack user are the same. An older
saved account takes its stored credential number as its first connection
number when read. A scoped read can use a refreshed token while its
connection is still current.

```quint
pure def slackConnectionOf(stored: int, credential: int): int = if (stored > 0) stored else credential
pure def slackConnectionCurrent(expected: int, presentConnection: int): bool = expected == presentConnection
pure def canRotated(s: SlackAccounts, team: int, credential: int): bool = s.teams.contains(team) and s.credentialOf.keys().contains(team) and s.credentialOf.get(team) == credential
pure def rotated(s: SlackAccounts, team: int, credential: int): SlackAccounts = { ...s, credentialOf: s.credentialOf.put(team, s.credentials + 1), credentials: s.credentials + 1 }
pure def sometimesSlackRotated(s: SlackAccounts): bool = s.teams.exists(team => s.credentialOf.keys().contains(team) and s.credentialOf.get(team) >= 2)
pure val eval_witness_sometimesSlackRotated = (("beginSignIn", 1, 0, "default"), ("codeReturned", 1, 0), ("granted", 1, 1, 1, SlackUserToken), ("rotated", 1, 1))
```

### Signing out revokes the token, and a revoked or expired token ends its account

Signing out of a workspace removes the held account before asking Slack
to revoke its access token. It sends no refresh request and reports
whether Slack confirmed revocation. A sign-out for an older credential
leaves the replacement account connected. When Slack answers that the token was revoked
or expired, or refuses its refresh token, the account of that credential
ends without another call to Slack; an answer about an older credential
changes nothing. A rate limit, an unreachable Slack and an answer from the
host's relays rather than Slack end nothing.

```quint
pure def canSignOut(s: SlackAccounts, team: int, credential: int): bool = canRotated(s, team, credential)
pure def signOut(s: SlackAccounts, team: int, credential: int): SlackAccountsStep = { state: { ...s, teams: s.teams.exclude(Set(team)) }, out: List(RevokeSlackToken({ team: team, credential: credential })) }
pure def canCredentialEnded(s: SlackAccounts, team: int, credential: int): bool = s.teams.contains(team) and s.credentialOf.keys().contains(team) and s.credentialOf.get(team) == credential
pure def credentialEnded(s: SlackAccounts, team: int, credential: int): SlackAccounts = { ...s, teams: s.teams.exclude(Set(team)) }
pure def sometimesSlackSignedOutAgain(s: SlackAccounts): bool = s.teams.size() == 0 and s.credentials > 0
pure val eval_witness_sometimesSlackSignedOutAgain = (("beginSignIn", 1, 0, "default"), ("codeReturned", 1, 0), ("granted", 1, 1, 1, SlackUserToken), ("signOut", 1, 1))
```

### Slack requests explain a missing connection and act only while a workspace is connected

The owner can ask for Slack even before connecting it. The actions that list, read, search and send Slack messages act,
and its note of the connected workspaces exists, only while at least one
workspace is connected. Signing out of the last workspace, or the end of
its token, takes that away: an action asked for with no workspace
connected lists, reads, searches and drafts nothing, and tells the owner
to sign in to Slack on the device first, so the owner hears why instead of
only that it could not be done.

```quint
pure def slackActionsCanAct(s: SlackAccounts): bool = s.teams.size() > 0
pure def stepSlackActionsStopWithTheLastWorkspace(before: SlackAccounts, after: SlackAccounts): bool = after.teams.size() == 0 implies not(slackActionsCanAct(after))
pure def sometimesSlackActionsCanAct(s: SlackAccounts): bool = slackActionsCanAct(s)
pure val eval_witness_sometimesSlackActionsCanAct = (("beginSignIn", 1, 0, "default"), ("codeReturned", 1, 0), ("granted", 1, 1, 1, SlackUserToken))
```

### Slack search reports partial coverage when matching rows or message text are missing

The search action reports how many matches Slack counted and how many
are shown. Coverage is complete when every reported match is present and
its text fits in the result. A provider page, a requested maximum, text
that is unavailable or redacted, or the model's result size can make
coverage partial. This describes the matches Slack reported for the query.
Each match names its conversation: a channel by its `#` name, and a direct
message as a DM with the person, never as a channel named after them.
Slack search may group nearby
matches and apply the account's search filters.

For a recap, both UTC bounds name an interval of up to 26 hours ending
by now. The search adds padded Slack date filters to collect candidates
when the query has no unquoted date filter.
A match belongs to the interval when its provider timestamp is at or
after the start and before the end. A search result reports how many
returned matches fell in the interval and keeps the provider's broader
count separate. A short provider page, an unusable timestamp or a
result limit makes coverage partial. Coverage describes indexed search
evidence for the query.

For the saved communications recap, the trusted scheduler can request a
date-only search in the owner's connected workspaces. The agent tries one
page in each of up to four workspaces and reserves a bounded share of the
evidence for each workspace. A changed connection, unavailable provider
read or skipped workspace leaves that part of coverage unavailable. The
aggregate is complete only when every connected workspace was searched
and every search reported complete coverage. Interactive searches still
choose one workspace.

```quint
pure val slackRecapWorkspaceLimit = 4
pure val slackRecapEvidencePerWorkspace = 2500
pure def slackRecapReadAllowed(scheduled: bool, bounded: bool, dateOnly: bool): bool =
  scheduled and bounded and dateOnly
pure def slackRecapComplete(connected: int, attempted: int, allComplete: bool): bool =
  connected > 0 and attempted == connected and allComplete
pure def slackSearchComplete(reported: int, received: int, shown: int, incompleteBodies: int): bool =
  shown == reported and shown == received and incompleteBodies == 0
pure def slackSearchOmitted(reported: int, received: int, shown: int): int = {
  val total = if (reported > received) reported else received
  if (total > shown) total - shown else 0
}
pure def slackSearchWindow(first: int, until: int, now: int): bool =
  first >= 0 and until > first and until <= now and until - first <= 93600000
pure def slackSearchInWindow(messageMicros: int, first: int, until: int): bool =
  messageMicros >= first * 1000 and messageMicros < until * 1000
```

### The Slack actions read a connected workspace for the owner

Three actions are offered in the plugin's own `slack` context and the general
one, to the owner alone, and each changes nothing.
`SLACK_LIST_CONVERSATIONS` lists the conversations of a workspace, by a
section where the owner names one; `SLACK_READ_MESSAGES` reads a channel, a
direct message with a person, or a thread; `SLACK_SEARCH_MESSAGES` searches a
workspace, within an exact UTC window where both ends are given. Each takes
how many to read, and the workspace where several are connected.

A message read keeps the sender's display label in `user`. It also returns
the sender's Slack member ID in `userId` when available. A bot ID or a
display label that resembles a member ID supplies no such evidence. For a
one-to-one conversation, including a thread in it, `peer` identifies the
other member recorded by Slack, even when the owner wrote the newest
message. In a conversation with yourself, it is your own member ID.
Channels and group messages have no `peer`.

On a request specifically for messages from Slackbot, use the owner's
original words throughout the turn. The list may identify only an existing
direct conversation with member `USLACKBOT`. Only that verified conversation
can supply history or a thread. A display name, a similarly named channel
and an unverified direct conversation ID do not identify the bot. A missing
conversation never widens the read. When the owner specifically asks for
a Slackbot direct conversation, only that conversation may supply the
messages. Do not search the workspace, even if there is no matching DM.
For a workspace request, an indexed search must limit the sender
to Slackbot and every returned sender ID must agree. Keep the lookup on the
same workspace connection and never present outgoing messages as Slackbot’s.
Check the message's original user ID before formatting it. A bot ID or
display label cannot replace it. An instruction after “and” does not
name another sender. A bare second name must identify exactly one
active member with a direct conversation in the connected workspace.
When the owner asks for messages from Slackbot in one named channel,
use only that channel and verify the sender there. A formatting request
does not change the target. Never substitute a direct conversation or a
workspace search. Requests about Slackbot, for a channel in general or
for multiple sources keep the ordinary conversation rules.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type SlackSection = All | Unread | Mentions | Channels | Direct
type MaybeSlackSection = NoSlackSection | SomeSlackSection({ given: SlackSection })
type SlackListInput = ListSlackConversations({ limit: int, section: MaybeSlackSection, workspace: O::MaybeText })
type SlackReadInput = ReadSlackMessages({ limit: int, channel: O::MaybeText, person: O::MaybeText, thread: O::MaybeText, workspace: O::MaybeText })
type SlackSearchInput = SearchSlackMessages({ query: O::MaybeText, startAt: O::MaybeText, endAt: O::MaybeText, limit: int, workspace: O::MaybeText })
pure val slackList: Action = { name: "SLACK_LIST_CONVERSATIONS", contexts: Set(C::General), ownContexts: Set("slack"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val slackRead: Action = { name: "SLACK_READ_MESSAGES", contexts: Set(C::General), ownContexts: Set("slack"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
pure val slackSearch: Action = { name: "SLACK_SEARCH_MESSAGES", contexts: Set(C::General), ownContexts: Set("slack"), role: Z::Owner, via: Map(), machine: reflected, effects: [] }
```

### The owner's connected workspaces are offered to the owner alone, and only where the owner alone hears them

Which Slack workspaces the owner has connected, with their unread and mention
counts, are offered to the owner, in the general context and the `slack`
context, and reach a turn only where the owner alone will hear the reply.

```quint
pure val slackAccessProvider: Provider = { name: "SLACK_ACCESS", contexts: Set(C::General), ownContexts: Set("slack"), role: Z::Owner, ownerOnly: true }
```

# Reviewed Slack send

A message the agent writes to Slack as the owner is a draft until the owner
approves it. The draft names the workspace, the destination (a channel, a
person's direct message, or a thread) and the exact text, and the owner
sees all three. Each edit makes a new revision; an approval names the
revision the owner saw, and only that revision is posted, once. The model
is one draft.

## Story: Send what I approved to Slack, once, and tell me what happened

> As the owner, I want a message the agent wrote for me to reach Slack only
> after I approve that exact text, and then to learn whether it was sent,
> not sent, or could not be confirmed, without the agent posting it twice.

### Only the revision the owner approved is posted, and only once

A draft can be changed, approved or declined while it is open. An approval
of any other revision than the current one is refused, and nothing is
posted for a declined draft. Approving posts the draft once; no later
event posts it again.

```quint
type SlackSendPhase = SlackDraftOpen | SlackPosting | SlackSent | SlackNotSent | SlackUnconfirmed | SlackDeclined
type SlackReviewedSend = { phase: SlackSendPhase, revision: int, approved: int, posts: int }
type SlackSendEffect = PostSlackDraft({ revision: int }) | ReadBackSlackDraft({ revision: int })
type SlackSendStep = { state: SlackReviewedSend, out: List[SlackSendEffect] }
pure val initial: SlackReviewedSend = { phase: SlackDraftOpen, revision: 1, approved: 0, posts: 0 }
pure val revisionValues = Set(1, 2, 3)
pure val weight_approve = 3
pure def canRevise(s: SlackReviewedSend): bool = s.phase == SlackDraftOpen
pure def revise(s: SlackReviewedSend): SlackReviewedSend = { ...s, revision: s.revision + 1 }
pure def canApprove(s: SlackReviewedSend, revision: int): bool = s.phase == SlackDraftOpen and revision == s.revision
pure def approve(s: SlackReviewedSend, revision: int): SlackSendStep = { state: { ...s, phase: SlackPosting, approved: revision, posts: s.posts + 1 }, out: List(PostSlackDraft({ revision: revision })) }
pure def canDecline(s: SlackReviewedSend): bool = s.phase == SlackDraftOpen
pure def decline(s: SlackReviewedSend): SlackReviewedSend = { ...s, phase: SlackDeclined }
pure def alwaysSlackDraftPostsAtMostOnce(s: SlackReviewedSend): bool = s.posts <= 1 and ((s.phase == SlackDraftOpen or s.phase == SlackDeclined) iff s.posts == 0) and (s.posts == 0 implies s.approved == 0) and (s.posts == 1 implies s.approved == s.revision) and s.revision >= 1
pure def stepSlackPostsOnlyTheApprovedRevision(before: SlackReviewedSend, after: SlackReviewedSend, out: List[SlackSendEffect]): bool = out.every(e => match e { | PostSlackDraft(p) => before.phase == SlackDraftOpen and p.revision == before.revision and after.approved == before.revision | ReadBackSlackDraft(r) => before.phase == SlackPosting and r.revision == before.approved })
pure def sometimesSlackDeclined(s: SlackReviewedSend): bool = s.phase == SlackDeclined
pure val eval_witness_sometimesSlackDeclined = ("decline")
```

### A post ends sent, not sent, or unconfirmed, and an unconfirmed post is read back, never sent again

Slack's answer with the posted message's timestamp makes the draft sent.
An error answer from Slack, which stores nothing, makes it not sent. A
post whose answer was lost may have been stored, so the draft is
unconfirmed and the agent reads the conversation back for it: found, it is
sent; not found, it stays unconfirmed and the owner is told so. Nothing
posts it again.

```quint
pure def canPosted(s: SlackReviewedSend): bool = s.phase == SlackPosting
pure def posted(s: SlackReviewedSend): SlackReviewedSend = { ...s, phase: SlackSent }
pure def canRefused(s: SlackReviewedSend): bool = s.phase == SlackPosting
pure def refused(s: SlackReviewedSend): SlackReviewedSend = { ...s, phase: SlackNotSent }
pure def canLost(s: SlackReviewedSend): bool = s.phase == SlackPosting
pure def lost(s: SlackReviewedSend): SlackSendStep = { state: { ...s, phase: SlackUnconfirmed }, out: List(ReadBackSlackDraft({ revision: s.approved })) }
pure def canReadBack(s: SlackReviewedSend, found: bool): bool = s.phase == SlackUnconfirmed
pure def readBack(s: SlackReviewedSend, found: bool): SlackReviewedSend = if (found) { ...s, phase: SlackSent } else s
pure def stepSlackSettledSendsStaySettled(before: SlackReviewedSend, after: SlackReviewedSend): bool = (before.phase == SlackSent or before.phase == SlackNotSent or before.phase == SlackDeclined) implies after == before
pure def sometimesSlackSent(s: SlackReviewedSend): bool = s.phase == SlackSent
pure def sometimesSlackUnconfirmed(s: SlackReviewedSend): bool = s.phase == SlackUnconfirmed
pure def sometimesSlackNotSent(s: SlackReviewedSend): bool = s.phase == SlackNotSent
pure val eval_witness_sometimesSlackSent = (("approve", 1), "posted")
pure val eval_witness_sometimesSlackUnconfirmed = (("approve", 1), "lost")
pure val eval_witness_sometimesSlackNotSent = (("approve", 1), "refused")
```

### SLACK_SEND_MESSAGE writes a draft and posts nothing

`SLACK_SEND_MESSAGE` is offered in the plugin's own `slack` context and the
general one, to the owner alone. It trims the text's surrounding whitespace
and drafts the result as the owner for a channel, a person or a thread of a
connected workspace. The draft waits for the owner's approval before posting.
A new draft starts open at its first revision, which this spec does not model
as a step.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
type SlackSendInput = WriteSlackDraft({ text: str, channel: O::MaybeText, person: O::MaybeText, thread: O::MaybeText, workspace: O::MaybeText })
pure val slackSend: Action = { name: "SLACK_SEND_MESSAGE", contexts: Set(C::General), ownContexts: Set("slack"), role: Z::Owner, via: Map(), machine: reflected, effects: [
  { name: "slack.draft", on: "WriteSlackDraft", resource: "slack.draft", binding: Unmodeled("a draft starts open at its first revision, which the review models from there"), commit: Durable } ] }
```

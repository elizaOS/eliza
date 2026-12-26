# X Engagement and Pagination

Pagination cycle guards, engage-once write barriers, bounded context windows, and compact action model routing for X.

## Story: Guard timeline and mention pagination against repeated cursors and engage each tweet at most once

> As an X account owner, I want pagination to fail fast if X repeats a cursor and each tweet to be engaged at most once even if a later action fails, until a confirmed unlike or unrepost clears an accepted engagement.

### Pagination tracks seen cursors and refuses cycles while engagement barriers prevent duplicate writes

Each page cursor is recorded in `seenCursors`. Encountering a cursor already in `seenCursors` stalls pagination immediately instead of looping. Recording an accepted or indeterminate engagement on a tweet blocks any further engagement on that tweet. A confirmed unlike or unrepost clears only an accepted engagement, so the tweet may be engaged again; an indeterminate engagement is never cleared, because the original write may still have landed.

```quint
type XEngagementState = {
  seenCursors: Set[int],
  paginationStalled: bool,
  engagedTweets: Set[int],
  indeterminateTweets: Set[int],
  recentPostCount: int,
  maxRecentPosts: int
}
pure val X_MAX_RECENT_POSTS = 10
pure val initial: XEngagementState = {
  seenCursors: Set(),
  paginationStalled: false,
  engagedTweets: Set(),
  indeterminateTweets: Set(),
  recentPostCount: 0,
  maxRecentPosts: X_MAX_RECENT_POSTS
}
pure val cursorValues = Set(0, 1, 2, 3)
pure val tweetIdValues = Set(0, 1, 2, 3)
pure val textWeightValues = Set(0, 1, 10)
pure def xCanEngageTweet(s: XEngagementState, tweetId: int): bool = tweetId > 0 and not(s.engagedTweets.contains(tweetId)) and not(s.indeterminateTweets.contains(tweetId))
pure def canAdvancePage(s: XEngagementState, cursor: int): bool = not(s.paginationStalled) and cursor > 0 and not(s.seenCursors.contains(cursor))
pure def advancePage(s: XEngagementState, cursor: int): XEngagementState = { ...s, seenCursors: s.seenCursors.union(Set(cursor)) }
pure def canStallOnRepeatedCursor(s: XEngagementState, cursor: int): bool = not(s.paginationStalled) and cursor > 0 and s.seenCursors.contains(cursor)
pure def stallOnRepeatedCursor(s: XEngagementState, cursor: int): XEngagementState = { ...s, paginationStalled: true }
pure def canResetPagination(s: XEngagementState): bool = s.paginationStalled or s.seenCursors.size() > 0
pure def resetPagination(s: XEngagementState): XEngagementState = { ...s, seenCursors: Set(), paginationStalled: false }
pure def canEngageAccepted(s: XEngagementState, tweetId: int): bool = xCanEngageTweet(s, tweetId)
pure def engageAccepted(s: XEngagementState, tweetId: int): XEngagementState = { ...s, engagedTweets: s.engagedTweets.union(Set(tweetId)) }
pure def canEngageIndeterminate(s: XEngagementState, tweetId: int): bool = xCanEngageTweet(s, tweetId)
pure def engageIndeterminate(s: XEngagementState, tweetId: int): XEngagementState = { ...s, indeterminateTweets: s.indeterminateTweets.union(Set(tweetId)) }
pure def canClearEngagement(s: XEngagementState, tweetId: int): bool = tweetId > 0 and s.engagedTweets.contains(tweetId) and not(s.indeterminateTweets.contains(tweetId))
pure def clearEngagement(s: XEngagementState, tweetId: int): XEngagementState = { ...s, engagedTweets: s.engagedTweets.exclude(Set(tweetId)) }
pure def canRecordRecentPost(s: XEngagementState, textWeight: int): bool = textWeight > 0
pure def recordRecentPost(s: XEngagementState, textWeight: int): XEngagementState = { ...s, recentPostCount: if (s.recentPostCount < s.maxRecentPosts) s.recentPostCount + 1 else s.maxRecentPosts }
```

### Engaged and indeterminate sets remain disjoint, monotonic, and recent post memory stays bounded

Once a tweet is marked indeterminate, it never leaves that set. An accepted tweet leaves `engagedTweets` only through the explicit clear transition after a confirmed unlike or unrepost, one tweet per step. The two sets stay disjoint, and the recent post ring buffer records only non-empty posts and never exceeds `X_MAX_RECENT_POSTS`.

```quint
pure def alwaysEngagementInvariants(s: XEngagementState): bool = s.recentPostCount >= 0 and s.recentPostCount <= s.maxRecentPosts and s.maxRecentPosts == X_MAX_RECENT_POSTS and s.engagedTweets.forall(id => not(s.indeterminateTweets.contains(id)))
pure def stepEngagedSetsMonotonic(before: XEngagementState, after: XEngagementState): bool = before.indeterminateTweets.subseteq(after.indeterminateTweets) and before.engagedTweets.exclude(after.engagedTweets).size() <= 1 and after.engagedTweets.exclude(before.engagedTweets).size() <= 1
pure def sometimesTweetEngaged(s: XEngagementState): bool = s.engagedTweets.size() >= 1 and s.indeterminateTweets.size() >= 1
pure def sometimesPaginationStalled(s: XEngagementState): bool = s.paginationStalled
pure def sometimesRecentWindowCapped(s: XEngagementState): bool = s.recentPostCount == X_MAX_RECENT_POSTS
pure val eval_witness_sometimesTweetEngaged = (("engageAccepted", 1), ("engageIndeterminate", 2))
pure val eval_witness_sometimesPaginationStalled = (("advancePage", 1), ("advancePage", 2), ("stallOnRepeatedCursor", 1))
pure val eval_witness_sometimesRecentWindowCapped = (("recordRecentPost", 1), ("recordRecentPost", 1), ("recordRecentPost", 1), ("recordRecentPost", 1), ("recordRecentPost", 1), ("recordRecentPost", 1), ("recordRecentPost", 1), ("recordRecentPost", 1), ("recordRecentPost", 1), ("recordRecentPost", 1))
pure val eval_refuse_canAdvancePage = { cursor: 0 }
pure val eval_refuse_canEngageAccepted = { tweetId: 0 }
pure val eval_refuse_canRecordRecentPost = { textWeight: 0 }
```

## Story: Route X subactions by model class and bound provider context windows

> As an agent operator, I want read and status X subactions routed to fast small models and context digests bounded so prompt token usage stays predictable.

### Fast read/engage/status subactions route to TEXT_SMALL while generation writes route to TEXT_LARGE

The `X` action splits subactions between `TEXT_SMALL` (read, engage, status) and `TEXT_LARGE` (post, reply, quote, dm). Context window slicing always caps returned items to `maxItems`.

```quint
type XActionOp = XOpPost | XOpReply | XOpQuote | XOpDm | XOpEngage | XOpRead | XOpStatus
type XModelClass = XTextSmall | XTextLarge
pure def xOpModelClass(op: XActionOp): XModelClass = match op {
  | XOpPost => XTextLarge
  | XOpReply => XTextLarge
  | XOpQuote => XTextLarge
  | XOpDm => XTextLarge
  | XOpEngage => XTextSmall
  | XOpRead => XTextSmall
  | XOpStatus => XTextSmall
}
pure def xBoundedWindowCount(total: int, maxItems: int): int = if (total <= 0 or maxItems <= 0) 0 else if (total < maxItems) total else maxItems
pure val totalValues = Set(-1, 0, 3, 10, 50)
pure val maxItemsValues = Set(0, 5, 10)
pure def lawReadAndStatusRouteSmall(op: XActionOp): bool = (op == XOpRead or op == XOpStatus or op == XOpEngage) implies xOpModelClass(op) == XTextSmall
pure def lawBoundedWindowNeverExceedsLimit(total: int, maxItems: int): bool = maxItems >= 0 implies (xBoundedWindowCount(total, maxItems) >= 0 and xBoundedWindowCount(total, maxItems) <= maxItems)
```

### The X action and providers are offered to the owner in social, connectors, messaging and x contexts

The `X` action exposes `post`, `reply`, `quote`, `dm`, `engage`,
`read`, and `status` to the owner across the `social`, `connectors`,
`messaging`, and `x` contexts. `TWITTER_IDENTITY` advertises static connector
capabilities to the owner, and `X_CONTEXT` exposes live account state and
bounded recent direct messages only where the owner alone hears the reply.

```quint
import agent.* from "../kinds/agent"
import actionInput as O from "../core/actionInput"
import x as XBase from "./index"
type XEngageVerb = Like | Unlike | Repost | Unrepost | Delete | Follow
type MaybeXReadKind = NoXReadKind | SomeXReadKind({ given: XBase::XReadKind })
type XConnectorActionInput =
  | Post({ text: str, accountId: O::MaybeText })
  | Reply({ targetId: str, text: str, accountId: O::MaybeText })
  | Quote({ targetId: str, text: str, accountId: O::MaybeText })
  | Dm({ text: str, recipientId: O::MaybeText, conversationId: O::MaybeText, accountId: O::MaybeText })
  | Engage({ verb: XEngageVerb, targetId: str, accountId: O::MaybeText })
  | Read({ readKind: MaybeXReadKind, targetId: O::MaybeText, username: O::MaybeText, query: O::MaybeText, conversationId: O::MaybeText, cursor: O::MaybeText, limit: O::MaybeInt, accountId: O::MaybeText })
  | Status({ accountId: O::MaybeText })
pure val xConnectorAction: Action = {
  name: "X",
  contexts: Set(C::Social, C::Connectors, C::Messaging),
  ownContexts: Set("x"),
  role: Z::Owner,
  via: Map(),
  machine: reflected,
  effects: []
}
pure val xIdentityProvider: Provider = {
  name: "TWITTER_IDENTITY",
  contexts: Set(C::Social, C::Connectors, C::Messaging),
  ownContexts: Set("x"),
  role: Z::Owner,
  ownerOnly: false
}
pure val xContextProvider: Provider = {
  name: "X_CONTEXT",
  contexts: Set(C::Social, C::Connectors, C::Messaging),
  ownContexts: Set("x"),
  role: Z::Owner,
  ownerOnly: true
}
```

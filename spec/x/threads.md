# X Threads and Duplicate Guard

Ordered thread splitting, quote-post link reservation, partial-thread no-replay barriers, request page limits, and duplicate post detection for X.

## Story: Publish long posts and quote tweets as ordered threads without exceeding X limits

> As an X account owner, I want long posts and quote tweets split into ordered threads where the first quote post reserves 24 weighted characters for the status URL and a partial failure never retries the whole thread.

### A thread reserves the quote URL budget on its first post and tracks exact remaining weighted text

A plain post budgets up to 280 weighted characters per chunk. A quote post appends a 24-character status link to its first chunk, leaving 256 weighted characters for text on the first chunk and 280 on every reply chunk.

```quint
type XThreadStatus = XThreadIdle | XThreadPosting | XThreadDone | XThreadPartial | XThreadRefused
type XThreadState = { status: XThreadStatus, isQuote: bool, totalWeighted: int, remaining: int, postedChunks: List[int], totalPostedText: int }
pure val X_TWEET_LIMIT = 280
pure val X_QUOTE_LINK_WEIGHT = 24
pure val initial: XThreadState = { status: XThreadIdle, isQuote: false, totalWeighted: 0, remaining: 0, postedChunks: List(), totalPostedText: 0 }
pure val totalWeightedValues = Set(0, 1, 200, 256, 257, 280, 281, 536, 537)
pure def xMinInt(a: int, b: int): int = if (a < b) a else b
pure def xMaxInt(a: int, b: int): int = if (a > b) a else b
pure def xChunkLimit(isQuote: bool, index: int): int = if (isQuote and index == 0) X_TWEET_LIMIT - X_QUOTE_LINK_WEIGHT else X_TWEET_LIMIT
pure def xNextChunkText(s: XThreadState): int = xMinInt(s.remaining, xChunkLimit(s.isQuote, s.postedChunks.length()))
pure def xNextWireLength(s: XThreadState): int = xNextChunkText(s) + (if (s.isQuote and s.postedChunks.length() == 0) X_QUOTE_LINK_WEIGHT else 0)
pure def canStartThread(s: XThreadState, totalWeighted: int, isQuote: bool): bool = s.status == XThreadIdle and totalWeighted > 0
pure def startThread(s: XThreadState, totalWeighted: int, isQuote: bool): XThreadState = { status: XThreadPosting, isQuote: isQuote, totalWeighted: totalWeighted, remaining: totalWeighted, postedChunks: List(), totalPostedText: 0 }
pure def canPostChunk(s: XThreadState): bool = s.status == XThreadPosting and s.remaining > 0 and xNextWireLength(s) <= X_TWEET_LIMIT
pure def postChunk(s: XThreadState): XThreadState = {
  val textLen = xNextChunkText(s)
  val wireLen = xNextWireLength(s)
  val nextRemaining = s.remaining - textLen
  { ...s, remaining: nextRemaining, postedChunks: s.postedChunks.append(wireLen), totalPostedText: s.totalPostedText + textLen, status: if (nextRemaining == 0) XThreadDone else XThreadPosting }
}
pure def canFailChunk(s: XThreadState): bool = s.status == XThreadPosting and s.remaining > 0
pure def failChunk(s: XThreadState): XThreadState = { ...s, status: if (s.postedChunks.length() > 0) XThreadPartial else XThreadRefused }
pure def canResetRefusedThread(s: XThreadState): bool = s.status == XThreadRefused
pure def resetRefusedThread(s: XThreadState): XThreadState = initial
```

### Every posted chunk fits within the 280-unit X limit and preserves all text without re-posting partial threads

No chunk sent to X ever exceeds 280 weighted units, and the sum of posted text plus remaining text always equals the original post length. A partial failure never resets to idle.

```quint
pure def alwaysChunksFitLimit(s: XThreadState): bool = s.postedChunks.every(n => n > 0 and n <= X_TWEET_LIMIT)
pure def alwaysTextConserved(s: XThreadState): bool = s.remaining >= 0 and s.totalPostedText >= 0 and s.totalPostedText + s.remaining == s.totalWeighted
pure def alwaysStatusMatchesProgress(s: XThreadState): bool = (s.status == XThreadIdle implies (s.totalWeighted == 0 and s.remaining == 0 and s.postedChunks.length() == 0 and s.totalPostedText == 0)) and (s.status == XThreadDone implies (s.remaining == 0 and s.postedChunks.length() > 0)) and (s.status == XThreadPartial implies s.postedChunks.length() > 0) and (s.status == XThreadRefused implies s.postedChunks.length() == 0)
pure def stepPartialThreadNeverResets(before: XThreadState, after: XThreadState): bool = before.status == XThreadPartial implies after.status == XThreadPartial
pure def sometimesQuoteThreadCompletes(s: XThreadState): bool = s.status == XThreadDone and s.isQuote and s.postedChunks.length() == 2
pure def sometimesThreadFailsPartially(s: XThreadState): bool = s.status == XThreadPartial
pure def sometimesThreadRefusesAndResets(s: XThreadState): bool = s.status == XThreadRefused
pure val eval_witness_sometimesQuoteThreadCompletes = (("startThread", 257, true), "postChunk", "postChunk")
pure val eval_witness_sometimesThreadFailsPartially = (("startThread", 257, true), "postChunk", "failChunk")
pure val eval_witness_sometimesThreadRefusesAndResets = (("startThread", 200, false), "failChunk")
pure val eval_refuse_canStartThread = { totalWeighted: 0, isQuote: false }
```

## Story: Skip duplicate autonomous posts and clamp X v2 page limits

> As an X account owner, I want autonomous posting to skip near-duplicate posts and API page sizes to stay within X's accepted endpoint bounds.

### Duplicate detection catches exact repeats and 90% word-overlap posts while page limits stay within endpoint bounds

A candidate post is a duplicate when its normalized token sequence equals a recent post or when both token sets are non-empty and their Jaccard overlap is at least 90%. Every endpoint `max_results` value defaults to `100` when `requested <= 0` and otherwise clamps into `[minResults, 100]`.

```quint
pure val X_MAX_RESULTS_PER_PAGE = 100
pure val X_RECENT_SEARCH_MIN_RESULTS = 10
pure val X_USER_TWEETS_MIN_RESULTS = 5
pure def xClampMaxResults(requested: int, minResults: int): int = if (requested <= 0) X_MAX_RESULTS_PER_PAGE else xMinInt(xMaxInt(requested, minResults), X_MAX_RESULTS_PER_PAGE)
pure def xJaccardAtLeast90(sharedCount: int, unionCount: int): bool = unionCount > 0 and sharedCount >= 0 and sharedCount <= unionCount and 10 * sharedCount >= 9 * unionCount
pure val requestedValues = Set(-1, 0, 3, 5, 10, 50, 150)
pure val minResultsValues = Set(5, 10)
pure val sharedCountValues = Set(0, 1, 8, 9, 10)
pure val unionCountValues = Set(0, 1, 9, 10)
pure def lawMaxResultsWithinEndpointBounds(requested: int, minResults: int): bool = (minResults >= 1 and minResults <= X_MAX_RESULTS_PER_PAGE) implies (xClampMaxResults(requested, minResults) >= minResults and xClampMaxResults(requested, minResults) <= X_MAX_RESULTS_PER_PAGE)
pure def lawIdenticalNonEmptyTokensAreDuplicate(unionCount: int): bool = unionCount > 0 implies xJaccardAtLeast90(unionCount, unionCount)
pure def lawQuoteFirstChunkLeavesLinkRoom(isQuote: bool): bool = xChunkLimit(isQuote, 0) + (if (isQuote) X_QUOTE_LINK_WEIGHT else 0) == X_TWEET_LIMIT
```

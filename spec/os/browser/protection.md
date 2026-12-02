# Browser protection

The owned browser blocks hosts named by reviewed public threat lists, and the
device answers "is this site known to be harmful?" from the lists it has
actually loaded. A site no list names is never blocked, and a list that
failed to load or is over a week old is never read as "safe". Only the
fixed public list addresses are fetched; a visited address is never sent,
saved or logged.

The shell fetches lists, writes network rules and matches hosts by whole
labels; this file decides what those facts mean, over
[Browser address](./address.md).

## Story: Block known-bad sites without blocking unknown ones

> As a person browsing, I want sites on the reviewed threat lists stopped
> before they open, and a page I chose to open anyway opened only once, so
> that protection neither silently weakens nor spreads.

### A list is admitted only when it arrived whole, holds at least 1,000 hosts and at most one malformed line per hundred hosts

The shell stops reading past 24 MiB, lowercases and deduplicates hosts and
skips blank and `#` lines. A list is never cut down to fit: more bytes or
malformed lines never turn a refusal into an admission.

```quint
import address.* from "./address"
type FeedBody = { reachable: bool, bytes: int, uniqueHosts: int, malformedLines: int }
type FeedRefusal = FeedUnreachable | FeedTooLarge | FeedTooFewHosts | FeedMalformed
type FeedAdmission = FeedAdmitted | FeedRefused({ reason: FeedRefusal })
pure val feedBytesLimit = 25165824
pure val feedMinimumHosts = 1000
pure def admitFeed(body: FeedBody): FeedAdmission =
  if (not(body.reachable)) FeedRefused({ reason: FeedUnreachable })
  else if (body.bytes > feedBytesLimit) FeedRefused({ reason: FeedTooLarge })
  else if (body.uniqueHosts < feedMinimumHosts) FeedRefused({ reason: FeedTooFewHosts })
  else if (body.malformedLines * 100 > body.uniqueHosts) FeedRefused({ reason: FeedMalformed })
  else FeedAdmitted
pure def lawGrowingBodyNeverTurnsRefusalIntoAdmission(body: FeedBody): bool =
  admitFeed(body) != FeedAdmitted implies
    (admitFeed({ ...body, bytes: body.bytes + 1 }) != FeedAdmitted and admitFeed({ ...body, malformedLines: body.malformedLines + 1 }) != FeedAdmitted)
pure val wholeList: FeedBody = { reachable: true, bytes: 25165824, uniqueHosts: 1000, malformedLines: 10 }
pure val bodyValues: Set[FeedBody] = Set(wholeList, { ...wholeList, malformedLines: 11 }, { ...wholeList, uniqueHosts: 999 },
  { ...wholeList, bytes: 25165825 }, { ...wholeList, reachable: false })
```

### A rule set holds 1 to 1,200,000 hosts and at most 100 reviewed never-block hosts, and every rule it writes lies in the browser's owned range

Each 2,000 hosts write an even rule blocking subresources and an odd one
sending a top-level visit to the warning page. Only IDs in [10000, 12000)
are replaced. A never-block host (a reviewed false positive) excludes
itself and its whole-label descendants from every rule.

```quint
type RuleKind = BlockSubresources | WarnTopLevel
pure val ruleSetHostsLimit = 1200000
pure val neverBlockLimit = 100
pure val ruleChunkHosts = 2000
pure val ownedRuleBase = 10000
pure val ownedRuleEnd = 12000
pure def ruleSetAdmitted(hostCount: int, neverBlockCount: int): bool =
  hostCount >= 1 and hostCount <= ruleSetHostsLimit and neverBlockCount >= 0 and neverBlockCount <= neverBlockLimit
pure def ruleCountFor(hostCount: int): int = 2 * ((hostCount + ruleChunkHosts - 1) / ruleChunkHosts)
pure def ruleKindAt(ruleIndex: int): RuleKind = if (ruleIndex % 2 == 0) BlockSubresources else WarnTopLevel
pure def ownsRuleId(id: int): bool = id >= ownedRuleBase and id < ownedRuleEnd
pure def lawRulesStayInOwnedRange(hostCount: int, neverBlockCount: int, ruleIndex: int): bool =
  (ruleSetAdmitted(hostCount, neverBlockCount) and ruleIndex >= 0 and ruleIndex < ruleCountFor(hostCount)) implies
    ownsRuleId(ownedRuleBase + ruleIndex)
pure val hostCountValues = Set(0, 1, 2000, 2001, 1200000, 1200001)
pure val ruleIndexValues = Set(-1, 0, 1, 2, 3, 1199, 1200)
```

### A temporary exception is granted only to the warning page of a tab, for one plain web address of at most 800 units

Only the browser's own warning page in a tab's top frame can ask, never a
website, frame or content script. The fragment is cleared first.

```quint
type ExceptionAsker = OwnWarningPage({ tab: int }) | OtherAsker
type ExceptionDecision = ExceptionAdmitted({ tab: int, href: str }) | ExceptionRefused
pure val exceptionUnitsLimit = 800
pure val exceptionLifetimeMs = 60000
pure def decideException(asker: ExceptionAsker, address: WebAddress): ExceptionDecision = match asker {
  | OwnWarningPage(p) =>
    if (p.tab >= 0 and isWebAddress(address) and address.units <= exceptionUnitsLimit) ExceptionAdmitted({ tab: p.tab, href: address.href })
    else ExceptionRefused
  | _ => ExceptionRefused
}
pure def lawOnlyTheWarningPageGetsAnException(asker: ExceptionAsker, address: WebAddress): bool =
  decideException(asker, address) != ExceptionRefused implies (asker != OtherAsker and isWebAddress(address))
pure val askerValues: Set[ExceptionAsker] = Set(OwnWarningPage({ tab: 3 }), OwnWarningPage({ tab: -1 }), OtherAsker)
```

### At most one exception exists, and it ends when its page commits, its tab closes, its minute passes or the navigation fails

```quint
type ExceptionSlot = NoException | HeldException({ tab: int, href: str })
type ExceptionChange = GrantException({ tab: int, href: str }) | CommitTopFrame({ tab: int }) | CloseTab({ tab: int }) | WithdrawException
pure def heldTab(slot: ExceptionSlot): int = match slot { | HeldException(e) => e.tab | _ => -1 }
pure def exceptionAfter(slot: ExceptionSlot, change: ExceptionChange): ExceptionSlot = match change {
  | GrantException(g) => HeldException({ tab: g.tab, href: g.href })
  | CommitTopFrame(c) => if (heldTab(slot) == c.tab) NoException else slot
  | CloseTab(c) => if (heldTab(slot) == c.tab) NoException else slot
  | _ => NoException
}
pure def lawExceptionEndsWithItsPage(slot: ExceptionSlot, change: ExceptionChange): bool = {
  val after = exceptionAfter(slot, change)
  match change {
    | CommitTopFrame(c) => after == NoException or heldTab(after) != c.tab
    | CloseTab(c) => after == NoException or heldTab(after) != c.tab
    | WithdrawException => after == NoException
    | _ => true
  }
}
pure val slotValues: Set[ExceptionSlot] = Set(NoException, HeldException({ tab: 3, href: "https://example.test/" }))
pure val changeValues: Set[ExceptionChange] = Set(GrantException({ tab: 4, href: "https://other.test/" }),
  CommitTopFrame({ tab: 3 }), CommitTopFrame({ tab: 4 }), CloseTab({ tab: 3 }), CloseTab({ tab: 4 }), WithdrawException)
```

### A listed host is warned at the top level and blocked below it, unless never-blocked or opened by the matching exception

The exception matches only its tab, its exact case-sensitive address, a
top-level request and GET; nothing else.

```quint
type RequestFrame = TopFrame | SubFrameOrResource
type RequestMethod = GetMethod | OtherMethod
type ProtectedRequest = { tab: int, href: str, frame: RequestFrame, method: RequestMethod, listed: bool, neverBlocked: bool }
type RequestOutcome = RequestPasses | RequestBlocked | WarningShown | ExceptionOpens
pure def exceptionMatches(slot: ExceptionSlot, request: ProtectedRequest): bool = match slot {
  | HeldException(e) => e.tab == request.tab and e.href == request.href and request.frame == TopFrame and request.method == GetMethod
  | _ => false
}
pure def requestOutcome(slot: ExceptionSlot, request: ProtectedRequest): RequestOutcome =
  if (not(request.listed) or request.neverBlocked) RequestPasses
  else if (exceptionMatches(slot, request)) ExceptionOpens
  else if (request.frame == TopFrame) WarningShown
  else RequestBlocked
pure def lawListedHostOpensOnlyThroughItsException(slot: ExceptionSlot, request: ProtectedRequest): bool =
  (request.listed and not(request.neverBlocked)) implies
    (requestOutcome(slot, request) != RequestPasses and
      (requestOutcome(slot, request) == ExceptionOpens implies
        (heldTab(slot) == request.tab and request.frame == TopFrame and request.method == GetMethod)))
pure val listedVisit: ProtectedRequest = { tab: 3, href: "https://example.test/", frame: TopFrame, method: GetMethod, listed: true, neverBlocked: false }
pure val requestValues: Set[ProtectedRequest] = Set(listedVisit, { ...listedVisit, tab: 4 }, { ...listedVisit, href: "https://example.test/a" },
  { ...listedVisit, frame: SubFrameOrResource }, { ...listedVisit, method: OtherMethod }, { ...listedVisit, neverBlocked: true },
  { ...listedVisit, listed: false })
```

## Story: Check a site against the lists this device has loaded

> As a person, I want a site checked against the threat lists my device has
> actually loaded, and look-alike addresses pointed out, so that a list that
> failed to load or has gone stale is reported rather than read as safe.

### A check uses one to eight distinct reviewed lists in their configured order

```quint
pure val feedConfigLimit = 8
pure def feedsConfigured(feedIds: List[str]): bool =
  feedIds.length() >= 1 and feedIds.length() <= feedConfigLimit and
    feedIds.foldl(Set(), (seen, id) => seen.union(Set(id))).size() == feedIds.length()
pure def lawRepeatedListIsRefused(id: str): bool = not(feedsConfigured(List(id, id)))
```

### A failed refresh keeps the loaded list, and no refresh of a list starts within a minute of its last one ending

A loaded list still blocks at any age; a refresh is due when none is loaded
or it is six hours old or dated over five minutes ahead. One refresh per list
runs at a time.

```quint
type FeedSnapshot = NoList | LoadedList({ downloadedAt: int })
type FeedRefresh = RefreshIdle({ retryAfter: int }) | RefreshRunning
type FeedTrack = { snapshot: FeedSnapshot, refresh: FeedRefresh }
type DownloadResult = Downloaded({ downloadedAt: int }) | DownloadFailed
pure val clockSkewMs = 300000
pure val refreshAfterMs = 21600000
pure val retryAfterMs = 60000
pure def plausibleTime(time: int, now: int): bool = time <= now + clockSkewMs
pure def listFresh(snapshot: FeedSnapshot, now: int): bool = match snapshot {
  | LoadedList(l) => plausibleTime(l.downloadedAt, now) and now - l.downloadedAt < refreshAfterMs
  | _ => false
}
pure def refreshDue(track: FeedTrack, now: int): bool = {
  val refresh = track.refresh
  match refresh { | RefreshIdle(r) => now >= r.retryAfter and not(listFresh(track.snapshot, now)) | _ => false }
}
pure def refreshEnded(result: DownloadResult, track: FeedTrack, now: int): FeedTrack = {
  val waiting = RefreshIdle({ retryAfter: now + retryAfterMs })
  match result {
    | Downloaded(d) => if (plausibleTime(d.downloadedAt, now)) { snapshot: LoadedList({ downloadedAt: d.downloadedAt }), refresh: waiting }
                       else { ...track, refresh: waiting }
    | _ => { ...track, refresh: waiting }
  }
}
pure def lawFailedRefreshKeepsListAndAllWait(result: DownloadResult, track: FeedTrack, now: int): bool = {
  val after = refreshEnded(result, track, now)
  (result == DownloadFailed implies after.snapshot == track.snapshot) and not(refreshDue(after, now + retryAfterMs - 1))
}
pure val trackValues: Set[FeedTrack] = Set({ snapshot: NoList, refresh: RefreshIdle({ retryAfter: 0 }) },
  { snapshot: LoadedList({ downloadedAt: 0 }), refresh: RefreshIdle({ retryAfter: 0 }) },
  { snapshot: LoadedList({ downloadedAt: 0 }), refresh: RefreshRunning })
pure val resultValues: Set[DownloadResult] = Set(Downloaded({ downloadedAt: 60000 }), Downloaded({ downloadedAt: 22000000 }), DownloadFailed)
pure val nowValues = Set(0, 60000, 21600000, 21700000)
```

### The warning shows the oldest known publication date when a loaded list was published more than seven days ago

The warning uses the publication dates supplied by the loaded lists and
ignores missing dates. The age disclosure leaves the existing rules in use.

```quint
type Publication = UnknownPublication | PublishedAt({ at: int })
pure def earlierPublication(oldest: Publication, candidate: Publication): Publication = match candidate {
  | UnknownPublication => oldest
  | PublishedAt(chosen) => match oldest {
      | UnknownPublication => candidate
      | PublishedAt(prior) => if (chosen.at < prior.at) candidate else oldest
    }
}
pure def oldestKnownPublication(publications: List[Publication]): Publication =
  publications.foldl(UnknownPublication, earlierPublication)
pure def isUnknownPublication(publication: Publication): bool = match publication {
  | UnknownPublication => true
  | PublishedAt(_) => false
}
pure def publicationIsAtLeast(publication: Publication, at: int): bool = match publication {
  | UnknownPublication => true
  | PublishedAt(date) => date.at >= at
}
pure def lawOldestPublicationIsAbsentOrAnInputMinimum(publications: List[Publication]): bool = {
  val oldest = oldestKnownPublication(publications)
  match oldest {
    | UnknownPublication => publications.every(isUnknownPublication)
    | PublishedAt(date) => publications.includes(oldest) and
        publications.every((publication) => publicationIsAtLeast(publication, date.at))
  }
}
pure val publicationsValues: Set[List[Publication]] = Set(
  List(), List(UnknownPublication), List(PublishedAt({ at: 0 })),
  List(PublishedAt({ at: 1000 }), UnknownPublication, PublishedAt({ at: 0 })),
  List(PublishedAt({ at: 0 }), PublishedAt({ at: 1000 }), PublishedAt({ at: 0 })))
pure val publicationNoticeAfterMs = 604800000
pure def publishedListIsStale(publishedAt: int, now: int): bool =
  now - publishedAt > publicationNoticeAfterMs
pure def lawAtSevenDaysPublicationNoticeIsHidden(publishedAt: int): bool =
  not(publishedListIsStale(publishedAt, publishedAt + publicationNoticeAfterMs))
pure def lawAfterSevenDaysPublicationNoticeIsShown(publishedAt: int): bool =
  publishedListIsStale(publishedAt, publishedAt + publicationNoticeAfterMs + 1)
```

### A hit in any loaded list blocks, a list dated within seven days without a hit is no known threat, and with no such list the site is unscanned, never clean

Only an HTTPS web address of at most 4,096 units is checked; a host with
no dot, an IPv4 address or a bracketed literal is local. A block names the
first list, in configured order, that hit. A list is dated by its
publication, or by its download when the source gives no date, and is
stale more than seven days after that date. A stale list still blocks;
when only stale lists are loaded the site is unscanned because they are
stale.

```quint
type FeedLookup = ListNotLoaded | ListClear | ListStale | ListHit
type ReputationQuery = { site: WebAddress, localHost: bool }
type UnscannedReason = InvalidSiteAddress | LocalSiteAddress | ListsUnavailable | OnlyStaleLists
type SiteVerdict = SiteBlocked({ feed: int }) | NoKnownThreat | Unscanned({ reason: UnscannedReason })
pure val reputationUnitsLimit = 4096
type HitScan = { scanned: int, hit: int }
pure val noHitYet: HitScan = { scanned: 0, hit: -1 }
pure def scanLookup(acc: HitScan, l: FeedLookup): HitScan =
  { scanned: acc.scanned + 1, hit: if (acc.hit < 0 and l == ListHit) acc.scanned else acc.hit }
pure def firstHit(lookups: List[FeedLookup]): int = lookups.foldl(noHitYet, scanLookup).hit
pure def listDatedAt(publication: Publication, downloadedAt: int): int = match publication {
  | PublishedAt(p) => p.at
  | UnknownPublication => downloadedAt
}
pure def loadedLookup(listed: bool, publication: Publication, downloadedAt: int, now: int): FeedLookup =
  if (listed) ListHit
  else if (publishedListIsStale(listDatedAt(publication, downloadedAt), now)) ListStale
  else ListClear
pure def siteVerdict(query: ReputationQuery, lookups: List[FeedLookup]): SiteVerdict =
  if (not(isSecureWebAddress(query.site)) or query.site.units > reputationUnitsLimit) Unscanned({ reason: InvalidSiteAddress })
  else if (query.localHost) Unscanned({ reason: LocalSiteAddress })
  else if (firstHit(lookups) >= 0) SiteBlocked({ feed: firstHit(lookups) })
  else if (lookups.includes(ListClear)) NoKnownThreat
  else if (lookups.includes(ListStale)) Unscanned({ reason: OnlyStaleLists })
  else Unscanned({ reason: ListsUnavailable })
pure def lawNoLoadedListIsNeverClean(query: ReputationQuery, lookups: List[FeedLookup]): bool =
  siteVerdict(query, lookups) == NoKnownThreat implies lookups.includes(ListClear)
pure def lawAnyLoadedHitBlocks(query: ReputationQuery, lookups: List[FeedLookup]): bool = {
  val verdict = siteVerdict(query, lookups)
  (isSecureWebAddress(query.site) and query.site.units <= reputationUnitsLimit and not(query.localHost) and lookups.includes(ListHit)) implies
    (match verdict { | SiteBlocked(b) => lookups.nthOr(b.feed, ListNotLoaded) == ListHit | _ => false })
}
pure def lawStaleListBlocksButNeverVouches(listed: bool, publication: Publication, downloadedAt: int, now: int): bool = {
  val lookup = loadedLookup(listed, publication, downloadedAt, now)
  (listed implies lookup == ListHit) and
    (publishedListIsStale(listDatedAt(publication, downloadedAt), now) implies lookup != ListClear)
}
pure val publicationValues: Set[Publication] = Set(UnknownPublication, PublishedAt({ at: 0 }), PublishedAt({ at: -604800001 }))
pure val downloadedAtValues = Set(-604800001, 0)
pure val queryValues: Set[ReputationQuery] = Set({ site: secureAddress, localHost: false }, { site: secureAddress, localHost: true },
  { site: { ...secureAddress, href: "http://example.test/", units: 20, scheme: HttpScheme }, localHost: false })
```

### A host resembles a reference site by whole labels, folded confusables, or one edit to a label of five or more letters

The shell's `resemblesSite(host, reference)` holds when the host holds the
reference as whole labels, the registrable domain with Greek, Cyrillic and
Latin confusables folded equals it, or its registrable label equals the
reference's label of five or more letters or is one edit or swap away.

```quint
const resemblesSite: (str, str) => bool
```

### A look-alike suggests a reference site other than the visited registrable domain, and the site verdict never reads it

```quint
type Lookalike = NotLookalike | LooksLike({ suggested: str })
pure def lookalikeOf(host: str, domain: str, references: List[str]): Lookalike =
  if (domain == "" or references.includes(domain)) NotLookalike
  else references.foldl(NotLookalike, (found, reference) =>
    if (found == NotLookalike and resemblesSite(host, reference)) LooksLike({ suggested: reference }) else found)
pure def lawSuggestionIsAnotherReferenceSite(host: str, domain: str, references: List[str]): bool = {
  val similar = lookalikeOf(host, domain, references)
  match similar { | LooksLike(l) => references.includes(l.suggested) and l.suggested != domain and domain != "" | _ => true }
}
```

### A page shows look-alike advice always, unscanned advice only as the build chose, and a mark only for the same finding and a bound owner

A page is uncovered while the lists are missing, still downloading, or
loaded but stale by the dating of a check. The build chooses whether an
uncovered page shows the unscanned bar, also while the first lists
download. A mark binds the owner and the finding.

```quint
type ListsStatus = ListsCurrent | ListsOutdated | ListsLoading | ListsMissing
type UnscannedPolicy = { showUnscanned: bool, showWhileLoading: bool }
type AdviceOwner = OwnerBound | NoOwner
type AdviceEvidence = SimilarTo({ reference: str }) | ListsLoaded | ListsLoadedOutdated | ListsNotLoaded
type AdviceMark = NotMarked | MarkedFor({ evidence: AdviceEvidence })
type PageAdvice = NoAdvice | LookalikeAdvice({ suggested: str, marked: bool }) | UnscannedAdvice({ marked: bool })
pure def adviceEvidence(similar: Lookalike, lists: ListsStatus): AdviceEvidence = match similar {
  | LooksLike(l) => SimilarTo({ reference: l.suggested })
  | _ => if (lists == ListsCurrent) ListsLoaded else if (lists == ListsOutdated) ListsLoadedOutdated else ListsNotLoaded
}
pure def pageAdvice(similar: Lookalike, lists: ListsStatus, policy: UnscannedPolicy, owner: AdviceOwner, mark: AdviceMark): PageAdvice = {
  val marked = owner == OwnerBound and mark == MarkedFor({ evidence: adviceEvidence(similar, lists) })
  match similar {
    | LooksLike(l) => LookalikeAdvice({ suggested: l.suggested, marked: marked })
    | _ => if (lists != ListsCurrent and policy.showUnscanned and (lists != ListsLoading or policy.showWhileLoading)) UnscannedAdvice({ marked: marked })
           else NoAdvice
  }
}
pure def lawLookalikeAlwaysAdvises(similar: Lookalike, lists: ListsStatus, policy: UnscannedPolicy, owner: AdviceOwner, mark: AdviceMark): bool =
  similar != NotLookalike implies pageAdvice(similar, lists, policy, owner, mark) != NoAdvice
pure def lawUnscannedMarkNeverHidesALookalike(similar: Lookalike, lists: ListsStatus, policy: UnscannedPolicy, owner: AdviceOwner): bool = {
  val advice = pageAdvice(similar, lists, policy, owner, MarkedFor({ evidence: ListsNotLoaded }))
  similar != NotLookalike implies (match advice { | LookalikeAdvice(a) => not(a.marked) | _ => false })
}
pure def lawStaleListsAdviseAsTheBuildChose(policy: UnscannedPolicy, owner: AdviceOwner, mark: AdviceMark): bool =
  (pageAdvice(NotLookalike, ListsOutdated, policy, owner, mark) != NoAdvice) == policy.showUnscanned
pure val similarValues: Set[Lookalike] = Set(NotLookalike, LooksLike({ suggested: "example.test" }))
pure val policyValues: Set[UnscannedPolicy] = Set({ showUnscanned: true, showWhileLoading: true }, { showUnscanned: true, showWhileLoading: false },
  { showUnscanned: false, showWhileLoading: false })
pure val markValues: Set[AdviceMark] = Set(NotMarked, MarkedFor({ evidence: ListsNotLoaded }), MarkedFor({ evidence: SimilarTo({ reference: "example.test" }) }))
```

# Address and page

One tab's page: what the owner types in the address bar and what comes of
it, the page loading, stopped or reloaded, the secure-connection mark, the
tab's own back and forward, and find in page. The address bar and its
suggestions cover the page as a layer of the [Browser](./index.md); a page
that commits in a normal tab becomes an entry of the
[library](./library.md)'s history.

## Story: Go where I typed

> As the owner, I want what I type in the address bar to open that address
> or search for it, exactly one of the two, and never to send a password or
> a user name to the search provider.

### A tab's page is blank, loading, shown, failed or stopped, under the number of its latest load, in a normal or a private tab

The secure mark, the tab's back and forward, the refusal message under the
address bar and the find bar belong to the page too.

```quint
import read as R from "../../core/read"
import address as A from "../../os/browser/address"
import shared.* from "./shared"

type Phase = Blank | Loading | Shown | Failed | Stopped
type Way = Address | Query | Again | Backward | Onward
type Refusal = NoAddressRefusal | AddressRefusalShown({ reason: A::AddressRefusal })
type Effect = Go({ load: int, way: Way }) | Halt({ load: int }) | Visit({ load: int }) | Find({ ticket: int }) | FindNext({ forward: bool }) | ClearFind
type Page = {
  kind: Kind, phase: Phase, load: int, secure: bool, behind: int, ahead: int, refusal: Refusal,
  finding: bool, find: R::Read, matches: int, position: int,
}
type Step = { state: Page, out: List[Effect] }

pure val initial: Page = {
  kind: Normal, phase: Blank, load: 0, secure: false, behind: 0, ahead: 0, refusal: NoAddressRefusal,
  finding: false, find: R::unread, matches: 0, position: 0,
}

pure def isGo(e: Effect): bool = match e { | Go(g) => true | _ => false }
```

### What the simulator tries

```quint
pure val loadValues = Set(1, 2, 3)
pure val ticketValues = Set(1, 2)
pure val countValues = Set(0, 3)
pure val positionValues = Set(0, 1, 2, 3)
pure val factsValues: Set[A::AddressFacts] = A::factsValues
```

### What was typed is classified by the device's address rule, assuming HTTPS where no scheme is typed

The address bar reads the facts of the typed text as
[Browser address](../../os/browser/address.md) defines them and opens,
searches or refuses as that file's classification says, with HTTPS as the
protocol to assume. The host's search provider turns a search into the
address it loads.

```quint
type Verdict = Open | Search | Refuse

pure def verdict(facts: A::AddressFacts): Verdict =
  val result = A::classifyAddress(facts, A::DefaultHttps)
  if (A::opensAddress(result)) Open else if (A::isSearch(result)) Search else Refuse
```

### Submitting text opens it, searches for it or says why not, and blank text is not submitted

An address or a search starts a new load of the page, clears any refusal
and closes the find bar. A refusal leaves the page as it was and keeps the
classifier's reason for the message under the address bar.

```quint
pure def started(p: Page): Page =
  { ...p, phase: Loading, load: p.load + 1, secure: false, refusal: NoAddressRefusal, finding: false, find: R::drop(p.find), matches: 0, position: 0 }

pure def canSubmit(p: Page, facts: A::AddressFacts): bool = not(facts.blank)

pure def submit(p: Page, facts: A::AddressFacts): Step =
  val result = A::classifyAddress(facts, A::DefaultHttps)
  match result {
    | AddressRejected(r) => { state: { ...p, refusal: AddressRefusalShown({ reason: r.reason }) }, out: List() }
    | _ => {
      state: { ...started(p), behind: if (p.phase == Shown) p.behind + 1 else p.behind, ahead: 0 },
      out: List(Go({ load: p.load + 1, way: if (A::isSearch(result)) Query else Address })),
    }
  }

pure def lawARefusedSubmissionReportsItsReason(p: Page, facts: A::AddressFacts, reason: A::AddressRefusal): bool =
  (canSubmit(p, facts) and A::refusedFor(A::classifyAddress(facts, A::DefaultHttps), reason)) implies
    submit(p, facts) == { state: { ...p, refusal: AddressRefusalShown({ reason: reason }) }, out: List() }
```

### Every submission has exactly one outcome: one load, or a refusal

```quint
pure def stepEverySubmissionHasOneOutcome(before: Page, via: str, after: Page, out: List[Effect]): bool =
  via == "submit" implies (if (after.refusal == NoAddressRefusal) (out.length() == 1 and out.every(e => isGo(e))) else out.length() == 0)
```

### A name or a password in what was typed is never sent to search, nor opened

Text holding an at sign is never searched, so an email address is refused
rather than sent to the search provider.

```quint
pure def lawCredentialsAreNeverSearched(facts: A::AddressFacts): bool =
  (facts.hasAt implies verdict(facts) != Search) and (facts.userInfo implies verdict(facts) != Open)
```

### Text that is too long to be an address is refused, never searched nor opened

Over 8,192 units, a paste such as a document or a log is refused, so it
never reaches the search provider.

```quint
pure def lawTooLongTextIsRefused(facts: A::AddressFacts): bool = facts.tooLong implies verdict(facts) == Refuse
```

### A query with a colon in it is still a query

"define:x", "site:example.com cats", "Re:hello" and "Re: hello" are
searched, never refused as an unknown kind of address. A word before the
colon that names a scheme the device knows, such as `javascript:` or
`file:`, is not a query.

```quint
pure def lawAColonQueryIsSearched(facts: A::AddressFacts): bool =
  ((facts.searchOperator or facts.colonQuery) and not(facts.blank or facts.hasControl or facts.hasAt or facts.tooLong)) implies
    verdict(facts) == Search
```

### Words that are not shaped like an address, numbers and times are searched, never opened

Text with a space in it, such as "Re: hello" or "dinner at eight", names no
scheme, dotted domain or port and is searched, and so are "3.14" and "10:30".

```quint
pure def lawPlainTextIsSearched(facts: A::AddressFacts): bool =
  ((not(A::addressShaped(facts)) or facts.numeric) and not(facts.blank or facts.hasControl or facts.hasAt or facts.tooLong)) implies
    verdict(facts) == Search
```

### An address typed with http or https is opened or refused, never searched

Such an address is never a bare number or a time of day.

```quint
pure def lawAWebAddressIsNeverSearched(facts: A::AddressFacts): bool =
  (A::explicitScheme(facts) and facts.typedScheme != A::OtherScheme and not(facts.searchOperator or facts.colonQuery or facts.numeric)) implies
    verdict(facts) != Search
```

### A typed address can be refused, and a search can be under way

```quint
pure def sometimesRefused(p: Page): bool = p.refusal != NoAddressRefusal and p.phase == Shown

pure def sometimesSearchedFromAPage(p: Page): bool = p.phase == Loading and p.behind > 0
```

## Story: Watch a page load

> As the owner, I want to see a page load, stop it or load it again, and
> to know when its connection is secure.

### Only the latest load of the page commits it or fails it

A commit says whether the page came over HTTPS with a certificate Android
accepted.

```quint
pure def canCommitted(p: Page, load: int): bool = p.phase == Loading and load == p.load

pure def committed(p: Page, load: int, secure: bool): Step =
  { state: { ...p, phase: Shown, secure: secure }, out: if (p.kind == Normal) List(Visit({ load: load })) else List() }

pure def canFailed(p: Page, load: int): bool = p.phase == Loading and load == p.load

pure def failed(p: Page, load: int): Page = { ...p, phase: Failed }
```

### A browser frame can be shown for the latest request, with no secure mark

The web host can tell that a frame finished loading for the address the owner
requested. It cannot inspect the page inside or say that the site served
it. A normal tab remembers the requested address. A private tab leaves
no entry.

```quint
pure def canFramed(p: Page, load: int): bool = canCommitted(p, load)

pure def framed(p: Page, load: int): Step = committed(p, load, false)
```

### Another load of the shown browser frame reports that the page is blocked

An additional load of the current opaque frame may have left the requested
document. The frame stays where it is, and the Browser can reload the requested
address. There is no second history entry.

```quint
pure def canFrameBlocked(p: Page, load: int): bool = p.phase == Shown and not(p.secure) and load == p.load

pure def frameBlocked(p: Page, load: int): Page = { ...started(p), phase: Failed, load: p.load }
```

### Stop ends the load under way, and its late answer is refused

```quint
pure def canStop(p: Page): bool = p.phase == Loading

pure def stop(p: Page): Step = { state: { ...p, phase: Stopped, load: p.load + 1 }, out: List(Halt({ load: p.load })) }

pure def lawAStoppedLoadNeverCommits(load: int): bool =
  not(canCommitted(stop({ ...initial, phase: Loading, load: load }).state, load))
```

### Reload loads a shown, failed or stopped page again

Reload is also shown in the menu on a new tab, where it closes the menu
without loading a page.

```quint
pure def canReload(p: Page): bool = p.phase == Blank or p.phase == Shown or p.phase == Failed or p.phase == Stopped

pure def reload(p: Page): Step =
  if (p.phase == Blank) { state: p, out: List() }
  else { state: started(p), out: List(Go({ load: p.load + 1, way: Again })) }
```

### A page can go on to another page by itself, through a link or a redirect

A native pop-up starts its first load when the Browser adopts it. The host
already started that load, so adopting it sends no additional navigation.

```quint
pure def canPopupStarted(p: Page): bool = p.phase == Blank

pure def popupStarted(p: Page): Page = started(p)

pure def canFollowed(p: Page): bool = p.phase == Shown

pure def followed(p: Page): Page = { ...started(p), behind: p.behind + 1, ahead: 0 }
```

### A page that replaces its own address at its own origin, without loading another document, is still the same load

A page may do it before it first paints, as Facebook does, or while it is
shown. The new address has the same scheme, host and port as the page, so
the secure mark still holds for it, and no other document was fetched. The
load keeps its number, so it still commits or fails, and the tab keeps the
page it shows under the new address. An address at another origin, or one
that loads another document, is a new load the page followed.

```quint
pure def canReaddressed(p: Page, load: int, sameOrigin: bool, sameDocument: bool): bool =
  load == p.load and (p.phase == Loading or p.phase == Shown) and sameOrigin and sameDocument

pure def readdressed(p: Page, load: int, sameOrigin: bool, sameDocument: bool): Page = p
```

### A load whose page replaced its own address still commits, and the commit is history

A tab that took the new address for a new load would refuse the commit of
the load the page is part of, and leave the page loading.

```quint
pure def lawAReaddressedLoadStillCommits(load: int): bool =
  val loading = { ...initial, phase: Loading, load: load }
  val after = readdressed(loading, load, true, true)
  canReaddressed(loading, load, true, true) and canCommitted(after, load) and
    committed(after, load, true).out == List(Visit({ load: load }))
```

### Another origin, or another document, is never taken as the same load

```quint
pure def lawOnlyTheSameDocumentAtItsOriginIsTheSameLoad(load: int, sameOrigin: bool, sameDocument: bool): bool =
  val loading = { ...initial, phase: Loading, load: load }
  canReaddressed(loading, load, sameOrigin, sameDocument) iff (sameOrigin and sameDocument)
```

### Back and forward move through the tab's own pages

```quint
pure def canGoBack(p: Page): bool = p.behind > 0 and p.phase != Loading

pure def goBack(p: Page): Step =
  { state: { ...started(p), behind: p.behind - 1, ahead: p.ahead + 1 }, out: List(Go({ load: p.load + 1, way: Backward })) }

pure def canGoForward(p: Page): bool = p.ahead > 0 and p.phase != Loading

pure def goForward(p: Page): Step =
  { state: { ...started(p), behind: p.behind + 1, ahead: p.ahead - 1 }, out: List(Go({ load: p.load + 1, way: Onward })) }
```

### The secure mark shows only on a page that committed over HTTPS

While a page loads, after it fails and once it is stopped there is no mark.

```quint
pure def alwaysTheSecureMarkIsForAShownPage(p: Page): bool = p.secure implies p.phase == Shown
```

### The secure mark is drawn only in the phone's own Browser, beside a page that committed over HTTPS

Only the phone's Browser hears from Android that a page came over HTTPS
with a certificate it accepted. A page shown anywhere else, such as a
browser frame on a computer, has no mark.

```quint
pure def showsTheLock(p: Page, native: bool): bool = native and p.secure and p.phase == Shown

pure def lawTheLockIsOnlyForASecurePageOnThePhone(p: Page, native: bool): bool =
  showsTheLock(p, native) implies (native and p.secure and p.phase == Shown)
```

### Load numbers only go forward

```quint
pure def stepLoadsGoForward(before: Page, via: str, after: Page): bool = after.load >= before.load
```

### Only a page that committed in a normal tab becomes history

A page that failed, was stopped or is still loading never does, and a
private tab's pages never do. A web frame that finished the current request
records the requested address without claiming a secure page or a site response.

```quint
pure def stepHistoryOnlyFromCommittedPages(before: Page, via: str, after: Page, out: List[Effect]): bool =
  out.every(e => match e {
    | Visit(v) => (via == "committed" or (via == "framed" and not(after.secure)))
      and before.phase == Loading and v.load == before.load and v.load == after.load
      and after.phase == Shown and after.kind == Normal
    | _ => true
  })
```

### A secure page can be shown, a load can be stopped, and the owner can go forward again

```quint
pure def sometimesSecurePage(p: Page): bool = p.secure

pure def sometimesStopped(p: Page): bool = p.phase == Stopped and p.behind > 0

pure def sometimesForwardAgain(p: Page): bool = p.ahead > 0 and p.phase == Shown
```

## Story: Browse privately

> As the owner, I want a private tab to stay private for as long as it is
> open.

### A tab is private from the start, or never

```quint
pure def canBePrivate(p: Page): bool = p.kind == Normal and p.phase == Blank and p.load == 0

pure def bePrivate(p: Page): Page = { ...p, kind: Private }

pure def stepATabKeepsItsKind(before: Page, via: str, after: Page): bool =
  after.kind != before.kind implies (via == "bePrivate" and before.load == 0)
```

### A private page can be shown

```quint
pure def sometimesPrivatePage(p: Page): bool = p.kind == Private and p.phase == Shown
```

### A tab with no page says "Search or address" in its bar, a private tab as a normal one, and only the private mark tells them apart

The bar of a tab with no page shows the muted hint
"Search or address", never "New tab" or "New private tab". A private tab
carries its private mark before the hint.

```quint
pure def addressHint(p: Page): str = "Search or address"

pure def lawEveryTabHasTheSameHint(p: Page): bool = addressHint(p) == addressHint({ ...p, kind: Normal })
```

## Story: Find in page

> As the owner, I want to find text on the page, step through the matches,
> and have the search end when I close it or leave the page.

### The find bar opens over a shown page

On Android, choosing Find with no shown page keeps the menu open and asks
the owner to load a page. The page keeps its full
size while the find bar is open, and the device draws it below the app, so
the find bar is drawn over it with its ring and its shadow. Only the app's
controls drawn over the page are the app's to touch: the find bar and the
rest of the app's chrome over the page, such as the assistant's bar, and all
of the page while the assistant is raised over it. A touch anywhere else on
the page reaches the page. Once the find bar closes, the device draws the
page above the app again.

```quint
pure def canOpenFind(p: Page): bool = p.phase == Shown and not(p.finding)

pure def openFind(p: Page): Page = { ...p, finding: true, matches: 0, position: 0 }
```

### Typing searches the page, and clearing the text clears the search

```quint
pure def canTypeFind(p: Page, empty: bool): bool = p.finding

pure def typeFind(p: Page, empty: bool): Step =
  val asked = R::ask(p.find)
  if (empty) { state: { ...p, find: R::drop(p.find), matches: 0, position: 0 }, out: List(ClearFind) }
  else { state: { ...p, find: asked, matches: 0, position: 0 }, out: List(Find({ ticket: asked.ticket })) }
```

### Only the answer to the latest search counts

An answer for text since changed, or for a page since left, is refused.

```quint
pure def validPosition(count: int, position: int): bool =
  (count == 0 and position == 0) or (position > 0 and position <= count)

pure def canFound(p: Page, ticket: int, count: int, position: int): bool =
  R::canAnswer(p.find, ticket) and validPosition(count, position)

pure def found(p: Page, ticket: int, count: int, position: int): Page =
  { ...p, find: R::answer(p.find, true), matches: count, position: position }
```

### Next and previous move between the matches there are

The displayed position follows the current search's native match selection.
The Android tab host can also confirm one step in the secure, ordinary tab
it is showing. The caller supplies the current navigation and search ticket,
the match index and count, and a direction. The tab host starts the step
only after counting settled with more than one match and no unfinished step.
It confirms a completed result only when the same tab and search report the
expected next or previous index and unchanged count, including wraparound.
Owner presses still run while another move is underway. After an overlap,
an unexpected result, or a timeout, verification waits for a new search
to settle. The receipt reports whether the step was confirmed.


```quint
pure def canFindNext(p: Page, forward: bool): bool = p.finding and p.matches > 0

pure def findNext(p: Page, forward: bool): Step = { state: p, out: List(FindNext({ forward: forward })) }

pure def canMatchSelected(p: Page, ticket: int, count: int, position: int): bool =
  p.find.status == R::Loaded and p.find.ticket == ticket and p.matches > 0 and p.matches == count
    and validPosition(count, position)

pure def matchSelected(p: Page, ticket: int, count: int, position: int): Page = { ...p, position: position }
```

### Closing the find bar clears the search

```quint
pure def canCloseFind(p: Page): bool = p.finding

pure def closeFind(p: Page): Step = { state: { ...p, finding: false, find: R::drop(p.find), matches: 0, position: 0 }, out: List(ClearFind) }
```

### The find bar is open only over a shown page, and matches are only counted while it is open

Loading another page closes it.

```quint
pure def alwaysFindIsOverAShownPage(p: Page): bool =
  (p.finding implies p.phase == Shown) and (p.matches > 0 implies p.finding)
    and validPosition(p.matches, p.position)
```

### A search of the page is under way only while the find bar is open

Discovered by the proof: without it, an answer could count matches for a
find bar that is closed.

```quint
pure def alwaysASearchHasItsFindBar(p: Page): bool = p.find.status == R::Loading implies p.finding
```

### Matches can be found

```quint
pure def sometimesMatchesFound(p: Page): bool = p.finding and p.matches > 0
```

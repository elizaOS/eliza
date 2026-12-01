# Preview

One file shown full screen from [Files](./index.md) or the
[Recent](./recent.md) list: a PDF page by page, a photo, a recording or a
video, an archive's contents, a receipt's fields or a text, with what the
owner can do with it. Every viewer opened is closed exactly once, what is
read for a viewer is shown only in that viewer, and PDF pages are drawn by
an isolated worker whose output cannot be written to. The preview knows
the document shown and whether it can still be read; the access itself is
[Recent](./recent.md)'s, which the preview tells when the viewer closes,
when access was lost, and when the owner forgets the file or selects it
again. Renaming the file shown is a change of [Files](./change.md), made
with the names beside it that the preview was given.

## Story: Look at a file

> As the owner, I want to open a file and see it, page by page for a PDF,
> told plainly while it loads or why it cannot be shown, and to close it
> without anything of it staying behind.

A text file is shown on white paper cards, eight
of its lines to a card, each line with its number beside it; every card is
headed with the file's name, and each after the first with the name and
"(continued)". A PDF shows one page at a time with "Page x of y" below it.

### The preview holds the viewer showing, the file it shows and the names beside it, what was read of it, the page drawn, the handoff to Inbox under way and what it carries

Viewers are numbered as they open; no viewer is showing when the number is
zero. A file's revision changes whenever the file does.

```quint
import read as R from "../../core/read"
import attempt as A from "../../core/attempt"
import shared as F from "./shared"

type Actor = Owner | Phone
type Kind = Pdf | Photo | Media | Archive | Receipt | Text
type Why = Fine | Locked | TooLarge | TooSlow | Unsealed
type Seen = { item: int, revision: int }
type StorageAction = MoveFile | TrashFile | RenameFile
type Preview = {
  viewer: int, viewers: int, item: int, kind: Kind, revision: int, reachable: bool, siblings: List[str],
  content: R::Read, playing: bool, secret: bool,
  page: int, pages: int, drawing: R::Read, drawnAt: int, why: Why,
  attempt: A::Attempt, offered: Seen, renaming: int,
}

pure val initial: Preview = {
  viewer: 0, viewers: 0, item: 0, kind: Photo, revision: 0, reachable: false, siblings: List(),
  content: R::unread, playing: false, secret: false,
  page: 0, pages: 0, drawing: R::unread, drawnAt: 0, why: Fine,
  attempt: A::plan(0), offered: { item: 0, revision: 0 }, renaming: 0,
}
```

### The caption and Details show facts for the exact document held

The caption gives the file's media type and says it was selected on this
device, then its location when the file comes from a known
storage folder; its size and date are in Details. A picked document may
only have its name and type. The facts belong to the grant for the file
and revision the preview still shows.

```quint
pure def showsFileFacts(s: Preview, file: int, revision: int): bool =
  s.viewer != 0 and s.reachable and s.item == file and s.revision == revision
```

### What the preview asks of the phone and of other areas

A viewer closing takes its listeners with it, and tells Recent which file
it showed. The file is read for its viewer, and a PDF page is drawn by the
worker, each for the revision shown. Email hands the selected file to
[Inbox](../../inbox/screen/adding.md) for its one review before attachment. Ask the agent goes to
the device's shell, Open elsewhere to Android's
chooser, and Lost, Select again and Forget to [Recent](./recent.md).

```quint
type Effect =
  | Closed({ viewer: int, item: int })
  | Read({ ticket: int, item: int, revision: int })
  | Draw({ ticket: int, item: int, revision: int, page: int })
  | OfferEmail({ ticket: int, viewer: int, item: int, revision: int, account: int })
  | AskAgent({ viewer: int, item: int, revision: int })
  | OpenElsewhere({ viewer: int, item: int, revision: int, writable: bool })
  | ShareFile({ viewer: int, item: int, revision: int })
  | ActOnStoredFile({ viewer: int, item: int, revision: int, operation: StorageAction, name: str })
  | RenamePicked({ viewer: int, item: int, revision: int, name: str })
  | OfferPicture({ viewer: int, item: int, revision: int })
  | Lost({ item: int })
  | SelectAgain({ item: int })
  | Forget({ item: int })
type Moved = { state: Preview, out: List[Effect] }

pure def showing(s: Preview): bool = s.viewer != 0
pure def usable(s: Preview): bool = showing(s) and s.reachable
pure def busy(s: Preview): bool = s.attempt.outcome == A::Sent
pure def loaded(s: Preview): bool = usable(s) and s.content.status == R::Loaded
pure def doubtful(s: Preview): bool = s.attempt.outcome == A::Unknown and s.offered == { item: s.item, revision: s.revision }
```

### What the simulator tries

```quint
pure val fileValues = Set(1, 2)
pure val pagesValues = Set(1, 3)
pure val pageValues = Set(1, 2, 3)
pure val ticketValues = Set(1, 2, 3, 4)
pure val revisionValues = Set(1, 2)
pure val accountValues = Set(1, 2)
pure val siblingsValues = Set(List(), List("a"))
pure val nameValues = Set("", "b", "c")
```

### Showing a file opens a new viewer, closing the one before, and reads it for that viewer

The owner opens it from Files, from a search or from Recent; a picker or
Recent hands over a file the owner chose.

```quint
pure def closing(s: Preview): List[Effect] = if (showing(s)) List(Closed({ viewer: s.viewer, item: s.item })) else List()

pure def emptied(viewer: int, s: Preview): Preview =
  { ...s, viewer: viewer, reachable: false, content: R::drop(s.content), playing: false, secret: false,
    drawing: R::drop(s.drawing) }

pure def canShow(s: Preview, file: int, kind: Kind, revision: int, siblings: List[str], by: Actor): bool = file > 0

pure def show(s: Preview, file: int, kind: Kind, revision: int, siblings: List[str], by: Actor): Moved =
  val content = R::ask(s.content)
  { state: { ...emptied(0, s), viewer: s.viewers + 1, viewers: s.viewers + 1, item: file, kind: kind, revision: revision,
      reachable: true, siblings: siblings, content: content, page: 0, pages: 0, why: Fine },
    out: closing(s).append(Read({ ticket: content.ticket, item: file, revision: revision })) }
```

### The owner closes the viewer, and so does leaving the screen or the phone locking

```quint
pure def canClose(s: Preview, by: Actor): bool = by == Owner and showing(s)

pure def close(s: Preview, by: Actor): Moved = { state: emptied(0, s), out: closing(s) }

pure def canHidden(s: Preview, by: Actor): bool = by == Phone and showing(s)

pure def hidden(s: Preview, by: Actor): Moved = close(s, by)
```

### A file that Files moved or put in the Trash closes its viewer

```quint
pure def canGone(s: Preview, file: int, by: Actor): bool = by == Phone and showing(s) and file == s.item

pure def gone(s: Preview, file: int, by: Actor): Moved = close(s, by)
```

### Every viewer is closed exactly once: the step that ends it says so, and no other

```quint
pure def closes(out: List[Effect], viewer: int): bool =
  out.some(e => match e { | Closed(x) => x.viewer == viewer | _ => false })

pure def stepAViewerClosesExactlyOnce(before: Preview, after: Preview, out: List[Effect]): bool =
  ((before.viewer != 0 and after.viewer != before.viewer) == closes(out, before.viewer))
    and out.every(e => match e { | Closed(x) => x.viewer == before.viewer | _ => true })
```

### A closed viewer never opens again: each viewer has a number above every one before

```quint
pure def alwaysTheViewerWasNumbered(s: Preview): bool = s.viewer >= 0 and s.viewer <= s.viewers

pure def stepViewersAreNeverReused(before: Preview, after: Preview): bool =
  after.viewers >= before.viewers
    and (after.viewer == 0 or after.viewer == before.viewer or after.viewer > before.viewers)
```

### What was read of a file is shown only in its own viewer, while it can be read

The newest reading's answer counts once. A PDF's answer says how many pages
it has, or why it cannot be shown: locked, too large or too slow; its page
is then drawn.

```quint
pure def canContentRead(s: Preview, ticket: int, secret: bool, by: Actor): bool = by == Phone and usable(s) and R::canAnswer(s.content, ticket)

pure def contentRead(s: Preview, ticket: int, ok: bool, pages: int, why: Why, secret: bool, by: Actor): Moved =
  val pdf = s.kind == Pdf
  val fine = ok and (not(pdf) or (pages > 0 and why == Fine))
  val page = if (s.page < 1) 1 else if (s.page > pages) pages else s.page
  val drawing = R::ask(s.drawing)
  val answered = { ...s, content: R::answer(s.content, fine), why: if (fine or not(pdf) or why == Fine) Fine else why, secret: fine and secret }
  if (fine and pdf)
    { state: { ...answered, pages: pages, page: page, drawing: drawing, drawnAt: s.revision },
      out: List(Draw({ ticket: drawing.ticket, item: s.item, revision: s.revision, page: page })) }
  else { state: answered, out: List() }

pure def alwaysWhatWasReadIsOfTheViewerShowing(s: Preview): bool =
  (s.content.status == R::Loading or s.content.status == R::Loaded) implies usable(s)
```

### The owner plays and pauses a recording or a video once it is read

```quint
pure def canPlay(s: Preview, by: Actor): bool = by == Owner and loaded(s) and s.kind == Media

pure def play(s: Preview, by: Actor): Preview = { ...s, playing: not(s.playing) }

pure def alwaysOnlyLoadedMediaPlays(s: Preview): bool = s.playing implies (loaded(s) and s.kind == Media)
```

### The owner turns the pages of a PDF, and only the newest page asked for is drawn

```quint
pure def canTurnTo(s: Preview, page: int, by: Actor): bool =
  by == Owner and loaded(s) and s.kind == Pdf and page >= 1 and page <= s.pages and page != s.page

pure def turnTo(s: Preview, page: int, by: Actor): Moved =
  val drawing = R::ask(s.drawing)
  { state: { ...s, page: page, drawing: drawing, drawnAt: s.revision, why: Fine },
    out: List(Draw({ ticket: drawing.ticket, item: s.item, revision: s.revision, page: page })) }
```

### A page is shown only when the worker drew it in isolation and handed it over unwritable

A page the worker drew outside its sandbox, or handed over writable, is
refused as a failure to draw.

```quint
pure def canDrawn(s: Preview, ticket: int, by: Actor): bool = by == Phone and usable(s) and R::canAnswer(s.drawing, ticket)

pure def drawn(s: Preview, ticket: int, ok: bool, isolated: bool, readOnly: bool, by: Actor): Preview =
  val sealed = isolated and readOnly
  { ...s, drawing: R::answer(s.drawing, ok and sealed), why: if (ok and not(sealed)) Unsealed else Fine }

pure def alwaysAShownPageCameSealed(s: Preview): bool = s.drawing.status == R::Loaded implies s.why == Fine
```

### The page in view is one of the document's, drawn from the revision shown

Discovered by the proof: a page asked for before access was lost, or
before the file changed, could otherwise still be drawn into view.

```quint
pure def alwaysThePageIsInTheDocument(s: Preview): bool =
  (s.kind == Pdf and s.content.status == R::Loaded) implies (s.page >= 1 and s.page <= s.pages)

pure def alwaysOnlyTheReadablePdfShownIsDrawn(s: Preview): bool =
  (s.drawing.status == R::Loading or s.drawing.status == R::Loaded) implies
    (loaded(s) and s.kind == Pdf and s.drawnAt == s.revision)
```

### A page the worker takes too long to draw is given up, and its late answer shows nothing

```quint
pure def canPageTimedOut(s: Preview, ticket: int, by: Actor): bool = by == Phone and usable(s) and R::canAnswer(s.drawing, ticket)

pure def pageTimedOut(s: Preview, ticket: int, by: Actor): Preview = { ...s, drawing: R::answer(s.drawing, false), why: TooSlow }

pure def sometimesAPageTookTooLong(s: Preview): bool = s.drawing.status == R::Failed and s.why == TooSlow
```

### The file can change while it is shown: it is read again, its page drawn again within its new length, and an email handoff still reading the previous file is refused

```quint
pure def canChanged(s: Preview, revision: int, by: Actor): bool = by == Phone and usable(s) and revision != s.revision

pure def changed(s: Preview, revision: int, by: Actor): Moved =
  val content = R::ask(s.content)
  { state: { ...s, revision: revision, content: content, playing: false, secret: false, drawing: R::drop(s.drawing) },
    out: List(Read({ ticket: content.ticket, item: s.item, revision: revision })) }
```

### A file can load, be locked, play, and show a later page, and a page can be refused

```quint
pure def sometimesAPageIsShown(s: Preview): bool = s.drawing.status == R::Loaded and s.page > 1
pure def sometimesAPageWasRefused(s: Preview): bool = s.drawing.status == R::Failed and s.why == Unsealed
pure def sometimesAPdfIsLocked(s: Preview): bool = s.content.status == R::Failed and s.why == Locked
pure def sometimesAFileIsLoading(s: Preview): bool = s.content.status == R::Loading and s.kind == Archive
pure def sometimesARecordingPlays(s: Preview): bool = s.playing
pure def sometimesAReceiptIsShown(s: Preview): bool = loaded(s) and s.kind == Receipt
pure def sometimesAPhotoCouldNotBeRead(s: Preview): bool = s.content.status == R::Failed and s.kind == Photo
```

## Story: Act on the file I am looking at

> As the owner, I want to see a file's details, share it in Android, ask
> the agent about it, rename it in Files, put it in an email, open it in
> another app, or forget it.

### Ask the agent and Open elsewhere hand the file on and change nothing here

Ask the agent uses the file the owner reviewed and only while its viewer,
revision and grant still match. When the provider proves the full file is
over the upload limit, the agent may attach a bounded excerpt of the already
read text or the already drawn PDF page. A failed exact read or changed
file cannot be replaced with a preview. The excerpt is marked in its
filename and must pass the same sensitive text check.

```quint
pure def canAskAgent(s: Preview, by: Actor): bool = by == Owner and loaded(s) and not(s.secret)

pure def askAgent(s: Preview, by: Actor): Moved = { state: s, out: List(AskAgent({ viewer: s.viewer, item: s.item, revision: s.revision })) }

pure def canOpenElsewhere(s: Preview, by: Actor): bool = by == Owner and usable(s)

pure def openElsewhere(s: Preview, by: Actor): Moved =
  { state: s, out: List(OpenElsewhere({ viewer: s.viewer, item: s.item, revision: s.revision, writable: false })) }
```

### The owner can share the readable file shown through Android using its own selected-document grant

Android asks where it goes. A late request cannot share from a later viewer
or a different revision. The viewer keeps the file and the chooser cannot
write to it.

```quint
pure def canShareFile(s: Preview, by: Actor): bool = by == Owner and usable(s)

pure def shareFile(s: Preview, by: Actor): Moved =
  { state: s, out: List(ShareFile({ viewer: s.viewer, item: s.item, revision: s.revision })) }

pure def stepSharingNamesTheExactPreview(before: Preview, via: str, after: Preview, out: List[Effect]): bool =
  out.every(e => match e {
    | ShareFile(x) => via == "shareFile" and usable(before) and x.viewer == before.viewer
        and x.item == before.item and x.revision == before.revision and after == before
    | _ => true
  })
```

### Rename, Move to and Move to Trash act on the storage-backed preview still showing

A document another provider holds may be shared through its selected grant.
Only Files can rename, move or bin one of its own entries here. The phone
opens the exact folder and selection before showing the usual Move to or
Trash confirmation. The title of a renameable stored file opens its name card.
The name field selects its base name and leaves its extension visible. A
successful rename reopens the same document with its new name when that
preview is still showing.

```quint
pure def canActOnStoredFile(s: Preview, operation: StorageAction, name: str, stored: bool, by: Actor): bool =
  by == Owner and usable(s) and stored and (operation != RenameFile or F::freeName(name, s.siblings))

pure def actOnStoredFile(s: Preview, operation: StorageAction, name: str, stored: bool, by: Actor): Moved =
  { state: s, out: List(ActOnStoredFile({ viewer: s.viewer, item: s.item, revision: s.revision, operation: operation, name: name })) }

pure def stepAStoredActionNamesTheExactPreview(before: Preview, via: str, after: Preview, out: List[Effect]): bool =
  out.every(e => match e {
    | ActOnStoredFile(x) => via == "actOnStoredFile" and usable(before) and x.viewer == before.viewer
        and x.item == before.item and x.revision == before.revision and after == before
    | _ => true
  })
```

### A picked document is renamed through its provider using the access held for the viewer

A provider that can rename it may keep access, in which case the renamed
document is read again. If the provider completed the rename and access
ended, the owner sees the requested name and must select the file again.
The result of naming a picked document cannot change the document that a
later viewer shows. While the provider is working, one rename is enough.

```quint
pure def canRenamePicked(s: Preview, name: str, renameable: bool, by: Actor): bool =
  by == Owner and usable(s) and renameable and s.renaming == 0 and name != ""

pure def renamePicked(s: Preview, name: str, renameable: bool, by: Actor): Moved =
  { state: { ...s, renaming: s.viewer },
    out: List(RenamePicked({ viewer: s.viewer, item: s.item, revision: s.revision, name: name })) }

pure def canPickedRenameFinished(s: Preview, viewer: int, by: Actor): bool =
  by == Phone and s.renaming != 0 and viewer == s.renaming

pure def pickedRenameFinished(s: Preview, viewer: int, by: Actor): Preview =
  { ...s, renaming: 0 }

pure def stepAPickedRenameNamesTheExactPreview(before: Preview, via: str, after: Preview, out: List[Effect]): bool =
  out.every(e => match e {
    | RenamePicked(x) => via == "renamePicked" and usable(before) and before.renaming == 0
        and x.viewer == before.viewer and x.item == before.item and x.revision == before.revision
        and after.renaming == before.viewer
    | _ => true
  })
```

### A file that holds a verification code or another secret is never handed to Ask the agent

The phone says so when it reads the file; it is said again each time the
file is read.

```quint
pure def stepASecretIsNeverAsked(before: Preview, after: Preview, out: List[Effect]): bool =
  out.every(e => match e { | AskAgent(x) => not(before.secret) and x.viewer == before.viewer and x.item == before.item and x.revision == before.revision | _ => true })

pure def sometimesASecretIsHeldBack(s: Preview): bool = loaded(s) and s.secret
```

### Open elsewhere hands the file over to read only

The phone opens the chooser for the same live viewer and grant and says
when Android cannot open it.

```quint
pure def stepAnotherAppOnlyReads(before: Preview, after: Preview, out: List[Effect]): bool =
  out.every(e => match e { | OpenElsewhere(x) => not(x.writable) and x.viewer == before.viewer and x.item == before.item and x.revision == before.revision | _ => true })
```

### Forget removes the file from Recent, with or without access, and closes the viewer

```quint
pure def canForget(s: Preview, by: Actor): bool = by == Owner and showing(s)

pure def forget(s: Preview, by: Actor): Moved = { state: emptied(0, s), out: closing(s).append(Forget({ item: s.item })) }
```

### Use in email offers the exact file to the selected Inbox account for review before it joins a new draft

The owner starts with a readable document, image or text file and an
Inbox account that can send. An open draft stays as it was. A change to
the view, file, account or open draft before handing it over refuses
the request. Inbox owns the review, starts the draft only after the
owner confirms, and never sends it from this action.

```quint
pure def canUseInEmail(s: Preview, account: int, by: Actor): bool =
  by == Owner and loaded(s) and (s.kind == Pdf or s.kind == Photo or s.kind == Text) and
    not(busy(s)) and not(doubtful(s)) and account > 0

pure def useInEmail(s: Preview, account: int, by: Actor): Moved =
  val attempt = A::dispatch(A::record(A::plan(s.attempt.id + 1)))
  { state: { ...s, attempt: attempt, offered: { item: s.item, revision: s.revision } },
    out: List(OfferEmail({ ticket: attempt.id, viewer: s.viewer, item: s.item, revision: s.revision, account: account })) }

pure def stepAnEmailOfferNamesTheFileShown(before: Preview, via: str, after: Preview, out: List[Effect]): bool =
  out.every(e => match e {
    | OfferEmail(x) => via == "useInEmail" and x.ticket == after.attempt.id and loaded(before)
        and x.viewer == before.viewer and x.item == before.item and x.revision == before.revision and x.account > 0
    | _ => true
  })
```

### Use in Messages offers the exact readable PNG or JPEG to the owner’s recipient picker

The photo must fit the phone’s message limit. The source grant and its
revision are checked again after reading, and the file cannot be sent
from this viewer.

```quint
pure def canUseInMessages(s: Preview, fitsPicture: bool, by: Actor): bool =
  by == Owner and loaded(s) and s.kind == Photo and fitsPicture

pure def useInMessages(s: Preview, fitsPicture: bool, by: Actor): Moved =
  { state: s, out: List(OfferPicture({ viewer: s.viewer, item: s.item, revision: s.revision })) }

pure def stepAPictureOfferNamesTheFileShown(before: Preview, via: str, after: Preview, out: List[Effect]): bool =
  out.every(e => match e {
    | OfferPicture(x) => via == "useInMessages" and loaded(before) and before.kind == Photo
        and x.viewer == before.viewer and x.item == before.item and x.revision == before.revision and after == before
    | _ => true
  })
```

### The answer to an email handoff says whether Inbox received the attachment for review

An acceptance does not mean the owner has added the attachment or sent the
message. An answer from an earlier attempt is refused.

```quint
pure def canAnswered(s: Preview, ticket: int, by: Actor): bool = by == Phone and A::canConclude(s.attempt, ticket)

pure def answered(s: Preview, ticket: int, confirmed: bool, known: bool, by: Actor): Preview =
  { ...s, attempt: A::conclude(s.attempt, confirmed, known) }
```

### One handoff leaves at a time and one with an unknown result is not repeated for the same file revision

The owner is told the handoff could not be confirmed and to look in Inbox
before trying again.

```quint
pure def stepAnUncertainHandoffIsNotRepeated(before: Preview, after: Preview, out: List[Effect]): bool =
  out.every(e => match e {
    | OfferEmail(x) => not(busy(before)) and after.attempt.id == before.attempt.id + 1
        and not(before.attempt.outcome == A::Unknown and before.offered == { item: x.item, revision: x.revision })
    | _ => true
  })

pure def sometimesInboxAcceptedAnOffer(s: Preview): bool = s.attempt.outcome == A::Confirmed
pure def sometimesAnUncertainOfferIsHeldBack(s: Preview): bool = doubtful(s) and usable(s)
pure def sometimesAnOfferCanBeTriedOnTheChangedFile(s: Preview): bool = s.attempt.outcome == A::Unknown and usable(s) and not(doubtful(s))
```

## Story: Get a file back when access was lost

> As the owner, I want to be told when the app can no longer read a file I am
> looking at, and to select it again.

### When the phone takes access away, the file stays named, Recent is told, and the file can only be closed, forgotten or selected again

```quint
pure def canLost(s: Preview, by: Actor): bool = by == Phone and usable(s)

pure def lost(s: Preview, by: Actor): Moved = { state: emptied(s.viewer, s), out: List(Lost({ item: s.item })) }

pure def canSelectAgain(s: Preview, by: Actor): bool = by == Owner and showing(s) and not(s.reachable)

pure def selectAgain(s: Preview, by: Actor): Moved = { state: s, out: List(SelectAgain({ item: s.item })) }
```

### Recent learns of every loss of access in the step it happens

```quint
pure def tells(out: List[Effect], file: int): bool = out.some(e => match e { | Lost(x) => x.item == file | _ => false })

pure def stepALossIsToldToRecent(before: Preview, after: Preview, out: List[Effect]): bool =
  (usable(before) and showing(after) and after.viewer == before.viewer and not(after.reachable)) == tells(out, before.item)
```

### Nothing but closing, forgetting or selecting again is done with a file whose access was lost

What a step reads or draws is for the file usable after it.

```quint
pure def stepALostFileIsLeftAlone(before: Preview, after: Preview, out: List[Effect]): bool =
  out.every(e => match e {
    | Closed(x) => true
    | Forget(x) => true
    | SelectAgain(x) => true
    | Lost(x) => true
    | Read(x) => usable(after) and x.item == after.item
    | Draw(x) => usable(after) and x.item == after.item
    | _ => usable(before)
  })
```

### Nothing of a file is read or drawn once its access is lost

```quint
pure def alwaysALostFileShowsNothing(s: Preview): bool =
  not(s.reachable) implies (s.drawing.status != R::Loaded and s.content.status != R::Loaded)
```

### A file can need selecting again

```quint
pure def sometimesAFileMustBeSelectedAgain(s: Preview): bool = showing(s) and not(s.reachable)
```

## Story: Come back to a preview after a restart

> As the owner, I want a restart to close the preview cleanly and never
> repeat an email handoff.

### A restart closes the viewer and reports an insert cut off as unknown, so no answer from before it is taken

```quint
pure def canRestart(s: Preview, by: Actor): bool = by == Phone

pure def restart(s: Preview, by: Actor): Moved =
  { state: { ...emptied(0, s), attempt: A::cutOff(s.attempt), renaming: 0 }, out: closing(s) }

pure def stepARestartLeavesNothingToAnswer(before: Preview, via: str, after: Preview): bool =
  via == "restart" implies
    (not(busy(after)) and after.content.status != R::Loading and after.drawing.status != R::Loading and not(showing(after)))
```

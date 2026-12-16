# Maps saved places on the phone

The phone keeps the owner's saved places: a label, a coordinate and, for a
provider place, the provider's identity. It keeps no cached provider details
and no location history. The agent may read the list through a read-only
port; only the owner's Maps screen changes it. The assistant keeps its own
saved places for the owner, which the agent writes only through a save or a
removal the owner asked for.

## Story: Keep my saved places safe on this phone

> As the owner, I want a saved place kept exactly as I saved it, and a list
> the phone cannot read never replaced by a shorter one.

### A saved list is changed only when it reads back, and a change counts only once it is confirmed

A save, rename or removal first reads the whole list. A list that cannot be
read, or that is not a valid list, is never written over: the owner is told
and the stored data stays as it was. A list holds at most 200 places, so a
new place needs room while saving an existing one again replaces it in
place. A change is reported done only after the stored list reads back as
written.

```quint
type SavedWrite = { readable: bool, existing: bool, count: int, confirmed: bool }
pure val savedPlacesLimit = 200
pure def maySaveTo(w: SavedWrite): bool = w.readable and (w.existing or w.count < savedPlacesLimit)
pure def savedChangeDone(w: SavedWrite): bool = maySaveTo(w) and w.confirmed
pure val wValues = Set({ readable: true, existing: false, count: 199, confirmed: true }, { readable: true, existing: false, count: 200, confirmed: true },
  { readable: true, existing: true, count: 200, confirmed: true }, { readable: false, existing: false, count: 0, confirmed: true },
  { readable: true, existing: false, count: 3, confirmed: false })
pure def lawUnreadableListIsNeverReplaced(w: SavedWrite): bool = not(w.readable) implies not(maySaveTo(w))
pure def lawFullListTakesNoNewPlace(w: SavedWrite): bool = (not(w.existing) and w.count >= savedPlacesLimit) implies not(maySaveTo(w))
pure def lawUnconfirmedChangeIsNotDone(w: SavedWrite): bool = not(w.confirmed) implies not(savedChangeDone(w))
```

## Story: Save a place with my assistant once

> As the owner, I want "save this as Work" kept once with my assistant, a
> repeated request not to save it twice, and an old request never to undo a
> later change.

### A save under a known key repeats its first outcome, and only a new change writes

A save names an idempotency key, or one is derived from the place and the
label. A key already used for a different place or label is refused. A
repeat of a key the owner gave, or of a derived key whose save is still the
current state, repeats the first outcome and writes nothing; a derived key
whose save a later change superseded ("change it back to Work") is a new
change. An owner keeps at most 64 places and 256 recorded changes. A change
is reported done only after it is committed against the revision it read;
a repeat is reported as already saved, and a superseded repeat names the
current label instead of claiming success. A hosted Maps module launched
with durable agent state keeps each owner's places in one file under that
state directory. The owner's saved places and change history can use up to
256 KiB of serialized data. A save that exceeds this limit reports full
storage and leaves the file in place.
The host's lifetime claim keeps two launches from writing
the same state, and shutdown waits for an admitted write to settle. A
commit flushes newly created directory entries within the state directory,
flushes the staged data, replaces the file whole, and flushes the replacement
entry before reporting success. A retry confirms the visible replacement
entry before reporting it as an existing save. A file that cannot be read
is never written over. A later write cleans up any abandoned stage for
that owner.

```quint
type SaveCourse = ApplySave | ReplaySave | RefuseKeyReuse | RefuseFull
type SaveRequest = { known: bool, sameRequest: bool, explicitKey: bool, currentlyApplied: bool, existingPlace: bool, places: int, changes: int }
pure val agentPlacesLimit = 64
pure val agentChangesLimit = 256
pure def saveCourse(r: SaveRequest): SaveCourse =
  if (r.known and not(r.sameRequest)) RefuseKeyReuse
  else if (r.known and (r.explicitKey or r.currentlyApplied)) ReplaySave
  else if (r.changes >= agentChangesLimit or (not(r.existingPlace) and r.places >= agentPlacesLimit)) RefuseFull
  else ApplySave
pure def saveCommitted(course: SaveCourse, revisionUnchanged: bool): bool = course == ApplySave and revisionUnchanged
pure val rValues = Set({ known: false, sameRequest: true, explicitKey: false, currentlyApplied: false, existingPlace: false, places: 3, changes: 3 },
  { known: true, sameRequest: true, explicitKey: true, currentlyApplied: false, existingPlace: true, places: 3, changes: 3 },
  { known: true, sameRequest: true, explicitKey: false, currentlyApplied: false, existingPlace: true, places: 3, changes: 3 },
  { known: true, sameRequest: false, explicitKey: true, currentlyApplied: true, existingPlace: true, places: 3, changes: 3 },
  { known: false, sameRequest: true, explicitKey: false, currentlyApplied: false, existingPlace: false, places: 64, changes: 3 })
pure def lawKeyReuseIsRefused(r: SaveRequest): bool = (r.known and not(r.sameRequest)) implies saveCourse(r) == RefuseKeyReuse
pure def lawReplayWritesNothing(r: SaveRequest, revisionUnchanged: bool): bool = saveCourse(r) == ReplaySave implies not(saveCommitted(saveCourse(r), revisionUnchanged))
pure def lawSupersededDerivedSaveIsANewChange(r: SaveRequest): bool =
  (r.known and r.sameRequest and not(r.explicitKey) and not(r.currentlyApplied)) implies saveCourse(r) != ReplaySave
pure def lawFullOwnerAddsNoPlace(r: SaveRequest): bool =
  (not(r.known) and not(r.existingPlace) and r.places >= agentPlacesLimit) implies saveCourse(r) == RefuseFull
```

### A destination may be a place saved with the assistant, or coordinates the owner names

Directions from here and a route between places take their destination
as a place saved with the assistant, by its id in the saved list; as a
provider place the owner chose; as coordinates, shown under the name the
owner gave or the coordinates themselves; or by name. A saved id comes
first and is never replaced by another reading: one that is no longer in
the list is said, and nothing else is looked up. Coordinates outside the
valid range are refused. The saved list names only the places saved with
the assistant and says that places kept only on the phone's Maps screen
are not included.

```quint
type DestinationSource = FromSavedPlace | FromPlaceId | FromCoordinates | FromName | NoDestination
pure def destinationSource(savedId: bool, placeId: bool, point: bool, named: bool): DestinationSource =
  if (savedId) FromSavedPlace else if (placeId) FromPlaceId else if (point) FromCoordinates else if (named) FromName else NoDestination
pure def lawASavedIdIsNeverReadAnotherWay(placeId: bool, point: bool, named: bool): bool =
  destinationSource(true, placeId, point, named) == FromSavedPlace
pure def lawNothingGivenIsNoDestination(savedId: bool): bool = (destinationSource(savedId, false, false, false) == NoDestination) iff not(savedId)
```

## Story: Remove a place I saved with my assistant

> As the owner, I want "remove that Starbucks from my saved places" to take
> it off the places my assistant keeps, and never to remove another one.

### A place saved with the assistant is removed by its id, or by a name only one saved place has

A removal names the saved place by its id in the saved list, or by words
that the label or the place name of exactly one saved place holds. An id
that is not in the list, or words no saved place holds, removes nothing
and says so; words that several saved places hold remove nothing and ask
which one, listing them by label and address. A removal is reported done
only after the list without that place is committed against the revision
it read, as a save is. Its change history stays as it was, so a later save
of the same place under a derived key is a new save. Places kept only on
the phone's Maps screen are not the assistant's to remove, and the reply
says so when none of the assistant's places matches. The owner can request
this removal in the general or Maps context. A successful removal reports the
saved-place store's original durable receipt for that place.

```quint
import agent.* from "../kinds/agent"
import actionInput as AI from "../core/actionInput"
type MapsSavedRemoveInput = RemovePlace({ savedPlaceId: AI::MaybeText, query: AI::MaybeText })
pure val mapsSavedRemove: Action = { name: "MAPS_SAVED_REMOVE", contexts: Set(C::General), ownContexts: Set("maps"), role: Z::Owner, via: Map(), machine: reflected, effects: [
  { name: "maps.saved-place.remove", on: "RemovePlace", resource: "maps.saved-place", binding: Unmodeled("The saved-place store commits the revised list on disk and returns its receipt."), commit: Durable } ] }
type RemoveCourse = RemoveSaved | AskWhichSaved | NoneSaved
pure def removeCourse(byId: bool, idSaved: bool, holding: int): RemoveCourse =
  if (byId) (if (idSaved) RemoveSaved else NoneSaved)
  else if (holding == 1) RemoveSaved
  else if (holding <= 0) NoneSaved
  else AskWhichSaved
pure def lawAnIdNotSavedRemovesNothing(holding: int): bool = removeCourse(true, false, holding) == NoneSaved
pure def lawWordsSeveralHoldAreAsked(idSaved: bool, holding: int): bool = holding > 1 implies removeCourse(false, idSaved, holding) == AskWhichSaved
pure def lawWordsNoneHoldRemoveNothing(idSaved: bool): bool = removeCourse(false, idSaved, 0) == NoneSaved
```

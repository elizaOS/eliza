lemma HydrationIndexedCoordinates(rows: seq<string>)
  ensures indexRows(rows).rowIds == rows
  ensures indexRows(rows).watermark == |rows|
  ensures |indexRows(rows).coordinates| == |rows|
  ensures forall i :: 0 <= i < |rows| ==>
    indexRows(rows).coordinates[i] == Coordinate(rows[i], i + 1)
  decreases |rows|
{
  if |rows| > 0 {
    var prior := rows[..|rows|-1];
    var last := rows[|rows|-1];
    assert rows == prior + [last];
    HydrationIndexedCoordinates(prior);
    var build := (accumulated: IndexBuild, id: string) => IndexBuild(accumulated.coordinates + [Coordinate(id, accumulated.watermark + 1)], accumulated.watermark + 1);
    ProofLib.FoldLeftAppend(build, IndexBuild([], 0), prior, last);
  }
}

lemma HydrationUnindexedDistinct(rows: seq<string>)
  requires uniqueRows(rows)
  ensures ProofLib.Distinct(rows)
{
  assert forall id :: id in rows ==> |ProofLib.Filter((other: string) => other == id, rows)| == 1;
  forall i, j | 0 <= i < j < |rows| ensures rows[i] != rows[j] {
    var id := rows[i];
    assert id in rows;
    if rows[j] == id {
      ProofLib.FilterTwo((other: string) => other == id, rows, i, j);
    }
  }
}

lemma HydrationCheckCoordinate(snapshot: Snapshot, previous: int, coord: Coordinate)
  requires 0 <= previous < coord.value <= snapshot.watermark
  requires ProofLib.Filter((entry: Coordinate) => entry.id == coord.id, snapshot.coordinates) == [coord]
  ensures checkCoordinate(snapshot, CoordinateCheck(true, previous), coord.id) == CoordinateCheck(true, coord.value)
{}

lemma HydrationCheckPrefix(snapshot: Snapshot, length: int)
  requires 0 <= length <= |snapshot.rowIds|
  requires |snapshot.coordinates| == |snapshot.rowIds| == snapshot.watermark
  requires ProofLib.Distinct(snapshot.rowIds)
  requires forall i :: 0 <= i < |snapshot.rowIds| ==>
    snapshot.coordinates[i] == Coordinate(snapshot.rowIds[i], i + 1)
  ensures Std.Collections.Seq.FoldLeft((checked: CoordinateCheck, id: string) => checkCoordinate(snapshot, checked, id), CoordinateCheck(true, 0), snapshot.rowIds[..length]) == CoordinateCheck(true, length)
  decreases length
{
  if length > 0 {
    var index := length - 1;
    HydrationCheckPrefix(snapshot, index);
    var id := snapshot.rowIds[index];
    var coord := snapshot.coordinates[index];
    var matches := (entry: Coordinate) => entry.id == id;
    ProofLib.FilterOne(matches, snapshot.coordinates, index);
    ProofLib.FilterMember(matches, snapshot.coordinates, coord);
    assert ProofLib.Filter(matches, snapshot.coordinates) == [coord];
    HydrationCheckCoordinate(snapshot, index, coord);
    assert snapshot.rowIds[..length] == snapshot.rowIds[..index] + [id];
    ProofLib.FoldLeftAppend((checked: CoordinateCheck, id: string) => checkCoordinate(snapshot, checked, id), CoordinateCheck(true, 0), snapshot.rowIds[..index], id);
  }
}

lemma HydrationIndexedSnapshotValid(rows: seq<string>)
  requires uniqueRows(rows)
  ensures validSnapshot(indexRows(rows))
{
  HydrationIndexedCoordinates(rows);
  HydrationUnindexedDistinct(rows);
  var snapshot := indexRows(rows);
  HydrationCheckPrefix(snapshot, |snapshot.rowIds|);
  assert snapshot.rowIds[..|snapshot.rowIds|] == snapshot.rowIds;
  assert Std.Collections.Seq.FoldLeft((checked: CoordinateCheck, id: string) => checkCoordinate(snapshot, checked, id), CoordinateCheck(true, 0), snapshot.rowIds).valid;
}

lemma readLoaded_ensures(s: Hydration)
  ensures (inv(s) ==> canReadLoaded(s) ==> alwaysReadyHasDurableCoordinates(readLoaded(s)))
  ensures (inv(s) ==> canReadLoaded(s) ==> alwaysReadinessMatchesPhase(readLoaded(s)))
  ensures (inv(s) ==> canReadLoaded(s) ==> alwaysIndexingKeepsInsertionOrder(readLoaded(s)))
  ensures (inv(s) ==> canReadLoaded(s) ==> alwaysPendingIndexIsValid(readLoaded(s)))
  ensures (inv(s) ==> canReadLoaded(s) ==> alwaysReadingStartsFresh(readLoaded(s)))
  ensures (inv(s) ==> canReadLoaded(s) ==> alwaysStartupAccounting(readLoaded(s)))
  ensures (inv(s) ==> canReadLoaded(s) ==> stepInvalidCurrentSnapshotNeverWrites(s, "readLoaded", readLoaded(s)))
  ensures (inv(s) ==> canReadLoaded(s) ==> stepCurrentSnapshotLoadRetainsEpoch(s, "readLoaded", readLoaded(s)))
{
  if inv(s) && canReadLoaded(s) && s.store.format.UnindexedInbox? && uniqueRows(s.store.snapshot.rowIds) {
    HydrationIndexedSnapshotValid(s.store.snapshot.rowIds);
  }
}

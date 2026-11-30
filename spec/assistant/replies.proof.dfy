lemma SupersededAfterPair(a: TurnResult, b: TurnResult, failed: TurnResult, cited: int)
  ensures supersededAfter([a, b], failed, cited) == (((0 > cited) && supersedes(a, failed)) || ((1 > cited) && supersedes(b, failed)))
{
  var f := (acc: SupersedeScan, r: TurnResult) => SupersedeScan((acc.idx + 1), (acc.found || ((acc.idx > cited) && supersedes(r, failed))));
  var s0 := SupersedeScan(0, false);
  var s1 := f(s0, a);
  var s2 := f(s1, b);
  assert [a, b][0] == a;
  assert [a, b][1..] == [b];
  assert [b][0] == b;
  assert [b][1..] == [];
  assert Std.Collections.Seq.FoldLeft(f, s0, [a, b]) == Std.Collections.Seq.FoldLeft(f, s1, [b]);
  assert Std.Collections.Seq.FoldLeft(f, s1, [b]) == Std.Collections.Seq.FoldLeft(f, s2, []);
  assert Std.Collections.Seq.FoldLeft(f, s2, []) == s2;
}

lemma lawALaterCommitToTheSameRecordSupersedesAFailure_ensures(failed: TurnResult, later: TurnResult)
  ensures (lawALaterCommitToTheSameRecordSupersedesAFailure(failed, later) == true)
{
  SupersededAfterPair(failed, later, failed, 0);
}

lemma lawAnEarlierCommitDoesNotSupersedeALaterFailure_ensures(failed: TurnResult, later: TurnResult)
  ensures (lawAnEarlierCommitDoesNotSupersedeALaterFailure(failed, later) == true)
{
  SupersededAfterPair(later, failed, failed, 1);
}

lemma lawASuccessOfAnotherRecordSupersedesNothing_ensures(failed: TurnResult, later: TurnResult)
  ensures (lawASuccessOfAnotherRecordSupersedesNothing(failed, later) == true)
{
  SupersededAfterPair(failed, later, failed, 0);
}

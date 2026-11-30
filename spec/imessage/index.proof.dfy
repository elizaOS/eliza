lemma lawIMessageBatchRejectsStaleFirstRow_ensures(committedRow: int, firstRow: int)
  ensures (lawIMessageBatchRejectsStaleFirstRow(committedRow, firstRow) == true)
{
  var f := (progress: IMessageBatchOrder, rowId: int) => IMessageBatchOrder(rowId, (progress.abovePrior && (rowId > progress.priorRow)));
  var xs := [firstRow];
  assert xs[0] == firstRow && xs[1..] == [];
  assert Std.Collections.Seq.FoldLeft(f, IMessageBatchOrder(committedRow, true), xs)
    == Std.Collections.Seq.FoldLeft(f, f(IMessageBatchOrder(committedRow, true), firstRow), []);
}

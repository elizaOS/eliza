lemma lawEveryContextIsListedOnce_ensures(context: Context)
  ensures (lawEveryContextIsListedOnce(context) == true)
{
  ContextsCountedOnce(context, 0, contexts);
}

lemma ContextsCountedOnce(context: Context, n: int, xs: seq<Context>)
  requires forall i, j :: 0 <= i < j < |xs| ==> xs[i] != xs[j]
  ensures Std.Collections.Seq.FoldLeft((count: int, listed: Context) => (if (listed == context) then (count + 1) else count), n, xs) == n + (if context in xs then 1 else 0)
  decreases |xs|
{
  if |xs| > 0 {
    ContextsCountedOnce(context, if xs[0] == context then n + 1 else n, xs[1..]);
  }
}

// spec/imessage/context.md, "Story: Keep iMessage provider context windows bounded and deduplicated"

lemma UniqueBridgeChats(s: ContextWindow)
  ensures alwaysContextChatsUnique(s) == !(exists a :: a in s.chatIds && !(|ProofLib.Filter((b: string) => (b == a), s.chatIds)| == 1))
{
}

lemma UniqueBridgeMessages(s: ContextWindow)
  ensures alwaysContextMessagesUnique(s) == !(exists a :: a in s.messageIds && !(|ProofLib.Filter((b: string) => (b == a), s.messageIds)| == 1))
{
}

lemma UniqueStringsImpliesDistinct(xs: seq<string>)
  requires !(exists a :: a in xs && !(|ProofLib.Filter((b: string) => (b == a), xs)| == 1))
  ensures ProofLib.Distinct(xs)
{
  forall i, j | 0 <= i < j < |xs|
    ensures xs[i] != xs[j]
  {
    assert xs[i] in xs;
    assert |ProofLib.Filter((b: string) => (b == xs[i]), xs)| == 1;
    ProofLib.FilterCountOneIffUnique((b: string) => (b == xs[i]), xs, (x: string) => x, i);
  }
}

lemma DistinctStringsImpliesUnique(xs: seq<string>)
  requires ProofLib.Distinct(xs)
  ensures !(exists a :: a in xs && !(|ProofLib.Filter((b: string) => (b == a), xs)| == 1))
{
  forall a | a in xs
    ensures |ProofLib.Filter((b: string) => (b == a), xs)| == 1
  {
    ProofLib.FilterDistinctCountOne((b: string) => (b == a), xs, a);
  }
}

lemma FilterLengthLeq(p: string -> bool, xs: seq<string>)
  ensures |ProofLib.Filter(p, xs)| <= |xs|
  decreases |xs|
{
  if |xs| == 0 {
    ProofLib.FilterNil(p, xs);
  } else {
    ProofLib.FilterCons(p, xs);
    FilterLengthLeq(p, xs[1..]);
  }
}

lemma AppendBoundedUniquePreserves(items: seq<string>, entry: string, cap: int)
  requires cap >= 1
  requires |items| <= cap
  requires entry != ""
  requires !(exists id :: id in items && !(id != ""))
  requires !(exists a :: a in items && !(|ProofLib.Filter((b: string) => (b == a), items)| == 1))
  ensures |appendBoundedUnique(items, entry, cap)| <= cap
  ensures !(exists id :: id in appendBoundedUnique(items, entry, cap) && !(id != ""))
  ensures !(exists a :: a in appendBoundedUnique(items, entry, cap) && !(|ProofLib.Filter((b: string) => (b == a), appendBoundedUnique(items, entry, cap))| == 1))
{
  var p := (existing: string) => (existing != entry);
  var deduped := ProofLib.Filter(p, items);
  ProofLib.FilterSamePredicate(p, (existing: string) => (existing != entry), items);
  assert deduped == ProofLib.Filter((existing: string) => (existing != entry), items);
  UniqueStringsImpliesDistinct(items);
  FilterLengthLeq(p, items);
  assert ProofLib.DistinctBy(items, (x: string) => x);
  ProofLib.FilterKeepsDistinctBy(p, items, (x: string) => x);
  assert ProofLib.Distinct(deduped);
  if entry in deduped {
    ProofLib.FilterMember(p, items, entry);
    assert false;
  }
  assert !(entry in deduped);
  forall x | x in deduped
    ensures x != ""
  {
    ProofLib.FilterMember(p, items, x);
    assert x in items;
  }
  var appended := deduped + [entry];
  assert ProofLib.Distinct(appended) by {
    forall i, j | 0 <= i < j < |appended|
      ensures appended[i] != appended[j]
    {
      if j < |deduped| {
        assert appended[i] == deduped[i];
        assert appended[j] == deduped[j];
      } else {
        assert appended[i] == deduped[i];
        assert deduped[i] in deduped;
        assert appended[j] == entry;
      }
    }
  }
  forall x | x in appended
    ensures x != ""
  {
    if x in deduped {
      assert x != "";
    } else {
      assert x == entry;
    }
  }
  var res := appendBoundedUnique(items, entry, cap);
  if |appended| > cap {
    assert res == appended[1..];
    assert |res| <= cap;
    assert ProofLib.Distinct(res) by {
      forall i, j | 0 <= i < j < |res|
        ensures res[i] != res[j]
      {
        assert res[i] == appended[i + 1];
        assert res[j] == appended[j + 1];
      }
    }
    forall x | x in res
      ensures x != ""
    {
      var k :| 0 <= k < |res| && res[k] == x;
      assert appended[k + 1] == x;
      assert x in appended;
    }
    DistinctStringsImpliesUnique(res);
  } else {
    assert res == appended;
    DistinctStringsImpliesUnique(res);
  }
}

lemma recordChat_ensures(s: ContextWindow, chatId: string)
  ensures (inv(s) ==> canRecordChat(s, chatId) ==> alwaysContextBounded(recordChat(s, chatId)))
  ensures (inv(s) ==> canRecordChat(s, chatId) ==> alwaysContextEntriesNonEmpty(recordChat(s, chatId)))
  ensures (inv(s) ==> canRecordChat(s, chatId) ==> alwaysContextChatsUnique(recordChat(s, chatId)))
  ensures (inv(s) ==> canRecordChat(s, chatId) ==> alwaysContextMessagesUnique(recordChat(s, chatId)))
{
  if inv(s) && canRecordChat(s, chatId) {
    UniqueBridgeChats(s);
    AppendBoundedUniquePreserves(s.chatIds, chatId, s.maxChats);
    var after := recordChat(s, chatId);
    UniqueBridgeChats(after);
  }
}

lemma recordMessage_ensures(s: ContextWindow, messageId: string)
  ensures (inv(s) ==> canRecordMessage(s, messageId) ==> alwaysContextBounded(recordMessage(s, messageId)))
  ensures (inv(s) ==> canRecordMessage(s, messageId) ==> alwaysContextEntriesNonEmpty(recordMessage(s, messageId)))
  ensures (inv(s) ==> canRecordMessage(s, messageId) ==> alwaysContextChatsUnique(recordMessage(s, messageId)))
  ensures (inv(s) ==> canRecordMessage(s, messageId) ==> alwaysContextMessagesUnique(recordMessage(s, messageId)))
{
  if inv(s) && canRecordMessage(s, messageId) {
    UniqueBridgeMessages(s);
    AppendBoundedUniquePreserves(s.messageIds, messageId, s.maxMessages);
    var after := recordMessage(s, messageId);
    UniqueBridgeMessages(after);
  }
}

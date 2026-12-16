// spec/slack/security.md, "Webhook signature verification enforces timestamp freshness and bounded replay protection"

lemma SeenUniqueBridge(g: SlackReplayGuard)
  ensures alwaysSeenKeysUnique(g) == !(exists k :: k in g.seenKeys && !(|ProofLib.Filter((x: string) => (x == k), g.seenKeys)| == 1))
{
}

lemma SeenUniqueImpliesDistinct(xs: seq<string>)
  requires !(exists k :: k in xs && !(|ProofLib.Filter((x: string) => (x == k), xs)| == 1))
  ensures ProofLib.Distinct(xs)
{
  forall i, j | 0 <= i < j < |xs|
    ensures xs[i] != xs[j]
  {
    assert xs[i] in xs;
    assert |ProofLib.Filter((x: string) => (x == xs[i]), xs)| == 1;
    ProofLib.FilterCountOneIffUnique((x: string) => (x == xs[i]), xs, (x: string) => x, i);
  }
}

lemma DistinctImpliesSeenUnique(xs: seq<string>)
  requires ProofLib.Distinct(xs)
  ensures !(exists k :: k in xs && !(|ProofLib.Filter((x: string) => (x == k), xs)| == 1))
{
  forall k | k in xs
    ensures |ProofLib.Filter((x: string) => (x == k), xs)| == 1
  {
    var i :| 0 <= i < |xs| && xs[i] == k;
    ProofLib.FilterOne((x: string) => (x == k), xs, i);
  }
}

lemma acceptWebhook_ensures(g: SlackReplayGuard, nowSec: int, headerSec: int, sigValid: bool, replayKey: string)
  ensures (inv(g) ==> canAcceptWebhook(g, nowSec, headerSec, sigValid, replayKey) ==> alwaysReplayCountsValid(acceptWebhook(g, nowSec, headerSec, sigValid, replayKey)))
  ensures (inv(g) ==> canAcceptWebhook(g, nowSec, headerSec, sigValid, replayKey) ==> alwaysSeenBounded(acceptWebhook(g, nowSec, headerSec, sigValid, replayKey)))
  ensures (inv(g) ==> canAcceptWebhook(g, nowSec, headerSec, sigValid, replayKey) ==> alwaysSeenNonEmptyKeys(acceptWebhook(g, nowSec, headerSec, sigValid, replayKey)))
  ensures (inv(g) ==> canAcceptWebhook(g, nowSec, headerSec, sigValid, replayKey) ==> alwaysSeenKeysUnique(acceptWebhook(g, nowSec, headerSec, sigValid, replayKey)))
  ensures (inv(g) ==> canAcceptWebhook(g, nowSec, headerSec, sigValid, replayKey) ==> stepReplayCountersMonotonic(g, acceptWebhook(g, nowSec, headerSec, sigValid, replayKey)))
{
  if inv(g) && canAcceptWebhook(g, nowSec, headerSec, sigValid, replayKey) {
    var after := acceptWebhook(g, nowSec, headerSec, sigValid, replayKey);
    var atCap := (|g.seenKeys| >= g.maxSeen) && (|g.seenKeys| > 0);
    var trimmed := if atCap then g.seenKeys[1..] else g.seenKeys;
    assert after.seenKeys == trimmed + [replayKey];
    SeenUniqueBridge(g);
    SeenUniqueImpliesDistinct(g.seenKeys);
    assert ProofLib.Distinct(trimmed) by {
      forall i, j | 0 <= i < j < |trimmed|
        ensures trimmed[i] != trimmed[j]
      {
        if atCap {
          assert trimmed[i] == g.seenKeys[i + 1] && trimmed[j] == g.seenKeys[j + 1];
        }
      }
    }
    assert forall k :: k in trimmed ==> k in g.seenKeys by {
      forall k | k in trimmed
        ensures k in g.seenKeys
      {
        var idx :| 0 <= idx < |trimmed| && trimmed[idx] == k;
        if atCap {
          assert g.seenKeys[idx + 1] == k;
        }
      }
    }
    assert ProofLib.Distinct(after.seenKeys) by {
      forall i, j | 0 <= i < j < |after.seenKeys|
        ensures after.seenKeys[i] != after.seenKeys[j]
      {
        if j < |trimmed| {
          assert after.seenKeys[i] == trimmed[i] && after.seenKeys[j] == trimmed[j];
        } else {
          assert after.seenKeys[j] == replayKey;
          assert after.seenKeys[i] == trimmed[i];
          assert trimmed[i] in trimmed;
          assert trimmed[i] in g.seenKeys;
        }
      }
    }
    DistinctImpliesSeenUnique(after.seenKeys);
    SeenUniqueBridge(after);
  }
}

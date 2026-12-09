// spec/x/engagement.md, "Engaged and indeterminate sets remain disjoint, monotonic, and recent post memory stays bounded"
lemma EngageAcceptedDef(s: XEngagementState, tweetId: int)
  ensures engageAccepted(s, tweetId).engagedTweets == s.engagedTweets + ProofLib.Filter((set_x: int) => !((set_x in s.engagedTweets)), [tweetId])
{
}

lemma EngageIndeterminateDef(s: XEngagementState, tweetId: int)
  ensures engageIndeterminate(s, tweetId).indeterminateTweets == s.indeterminateTweets + ProofLib.Filter((set_x: int) => !((set_x in s.indeterminateTweets)), [tweetId])
{
}

lemma engageAccepted_ensures(s: XEngagementState, tweetId: int)
  ensures (inv(s) ==> canEngageAccepted(s, tweetId) ==> alwaysEngagementInvariants(engageAccepted(s, tweetId)))
  ensures (inv(s) ==> canEngageAccepted(s, tweetId) ==> stepEngagedSetsMonotonic(s, engageAccepted(s, tweetId)))
{
  if inv(s) && canEngageAccepted(s, tweetId) {
    EngageAcceptedDef(s, tweetId);
    ProofLib.FilterSubset((set_x: int) => !((set_x in s.engagedTweets)), [tweetId]);
  }
}

lemma engageIndeterminate_ensures(s: XEngagementState, tweetId: int)
  ensures (inv(s) ==> canEngageIndeterminate(s, tweetId) ==> alwaysEngagementInvariants(engageIndeterminate(s, tweetId)))
  ensures (inv(s) ==> canEngageIndeterminate(s, tweetId) ==> stepEngagedSetsMonotonic(s, engageIndeterminate(s, tweetId)))
{
  if inv(s) && canEngageIndeterminate(s, tweetId) {
    EngageIndeterminateDef(s, tweetId);
    ProofLib.FilterSubset((set_x: int) => !((set_x in s.indeterminateTweets)), [tweetId]);
  }
}

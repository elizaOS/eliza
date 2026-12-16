lemma FilterLen<T>(p: T -> bool, xs: seq<T>)
  ensures |ProofLib.Filter(p, xs)| <= |xs|
  decreases |xs|
{
  if |xs| == 0 {
    ProofLib.FilterNil(p, xs);
  } else {
    ProofLib.FilterCons(p, xs);
    FilterLen(p, xs[1..]);
  }
}

lemma updatePolicy_ensures(s: SummaryState, summarizationEnabled: bool, cloudFallbackEnabled: bool, optedOutPackages: seq<string>)
  ensures (inv(s) ==> canUpdatePolicy(s, summarizationEnabled, cloudFallbackEnabled, optedOutPackages) ==> alwaysRedactedOutcomeNeverInvokesModels(updatePolicy(s, summarizationEnabled, cloudFallbackEnabled, optedOutPackages)))
  ensures (inv(s) ==> canUpdatePolicy(s, summarizationEnabled, cloudFallbackEnabled, optedOutPackages) ==> alwaysDigestIsBoundedAndConsented(updatePolicy(s, summarizationEnabled, cloudFallbackEnabled, optedOutPackages)))
  ensures (inv(s) ==> canUpdatePolicy(s, summarizationEnabled, cloudFallbackEnabled, optedOutPackages) ==> stepSummarizeRespectsConsentAndRedaction(s, "updatePolicy", updatePolicy(s, summarizationEnabled, cloudFallbackEnabled, optedOutPackages)))
  ensures (inv(s) ==> canUpdatePolicy(s, summarizationEnabled, cloudFallbackEnabled, optedOutPackages) ==> stepDisablingPurgesDigest(s, "updatePolicy", updatePolicy(s, summarizationEnabled, cloudFallbackEnabled, optedOutPackages)))
{
  if inv(s) && canUpdatePolicy(s, summarizationEnabled, cloudFallbackEnabled, optedOutPackages) && summarizationEnabled {
    var p := (entry: DigestEntry) => !(entry.packageName in optedOutPackages);
    var kept := ProofLib.Filter(p, s.digest);
    FilterLen(p, s.digest);
    forall entry | entry in kept ensures entry in s.digest && p(entry) {
      ProofLib.FilterMember(p, s.digest, entry);
    }
  }
}

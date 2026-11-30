lemma lawInferenceStreamFraming_ensures(deltas: seq<int>, ending: cloud__services__inference_StreamEnding, usageAsked: bool, usageReported: bool)
  ensures (lawInferenceStreamFraming(deltas, ending, usageAsked, usageReported) == true)
{
  cloud__services__inference_lawEveryUnbrokenStreamEndsInOneDone_ensures(deltas, ending, usageAsked, usageReported);
  cloud__services__inference_lawOnlyAFinishedStreamCompletes_ensures(deltas, ending, usageAsked, usageReported);
  cloud__services__inference_lawUsageIsSentOnceAndOnlyAsReported_ensures(deltas, ending, usageAsked, usageReported);
  cloud__services__inference_lawOnlyAFailedStreamSendsAnError_ensures(deltas, ending, usageAsked, usageReported);
}

lemma lawInferenceStreamChunking_ensures(first: seq<int>, second: seq<int>)
  ensures (lawInferenceStreamChunking(first, second) == true)
{
  cloud__services__inference_lawChunkBoundariesDoNotChangeEvents_ensures(first, second);
}

lemma lawInferenceStreamClosesTheOriginalHold_ensures(lane: cloud__shared__metering_FundingLane, quote: int, allowanceAvailable: int, creditAvailable: int, dispatched: bool, end: cloud__services__inference_CompletionEnd, quoted: cloud__services__models_TokenCounts, creditFree: int)
  ensures (lawInferenceStreamClosesTheOriginalHold(lane, quote, allowanceAvailable, creditAvailable, dispatched, end, quoted, creditFree) == true)
{
  hide *;
  reveal lawInferenceStreamClosesTheOriginalHold;
  cloud__services__inference_lawAMissingReportChargesTheQuote_ensures(dispatched, end, quoted);
  cloud__services__inference_lawADispatchThatNeverStartsCostsNothing_ensures(quoted);
  cloud__services__inference_lawEveryCallClosesItsHoldOnce_ensures(lane, quote, allowanceAvailable, creditAvailable, dispatched, end, quoted, creditFree);
}

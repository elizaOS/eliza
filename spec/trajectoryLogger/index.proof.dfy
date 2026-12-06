lemma FinishRunActiveFilter(s: TrajectoryBuffer, runId: string)
  ensures finishRun(s, runId, true).active == ProofLib.Filter((e: TrajectoryEntry) => (e.runId != runId), s.active)
  ensures finishRun(s, runId, false).active == ProofLib.Filter((e: TrajectoryEntry) => (e.runId != runId), s.active)
{
}

lemma finishRun_ensures(s: TrajectoryBuffer, runId: string, errored: bool)
  ensures (inv(s) ==> canFinishRun(s, runId, errored) ==> alwaysActiveWithinCapacity(finishRun(s, runId, errored)))
  ensures (inv(s) ==> canFinishRun(s, runId, errored) ==> alwaysCompletedWithinCapacity(finishRun(s, runId, errored)))
  ensures (inv(s) ==> canFinishRun(s, runId, errored) ==> alwaysActiveRunsAreUnfinished(finishRun(s, runId, errored)))
  ensures (inv(s) ==> canFinishRun(s, runId, errored) ==> alwaysCompletedRunsAreFinished(finishRun(s, runId, errored)))
  ensures (inv(s) ==> canFinishRun(s, runId, errored) ==> alwaysEvictionsAreNonNegative(finishRun(s, runId, errored)))
  ensures (inv(s) ==> canFinishRun(s, runId, errored) ==> stepEvictionsNeverDecrease(s, finishRun(s, runId, errored)))
{
  if inv(s) && canFinishRun(s, runId, errored) {
    FinishRunActiveFilter(s, runId);
    ProofLib.FilterSubset((e: TrajectoryEntry) => (e.runId != runId), s.active);
  }
}

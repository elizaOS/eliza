lemma agentUp_ensures(c: Console, instance: string, epoch: int, plugins: seq<string>)
  ensures (inv(c) ==> alwaysTheLogKeepsAtMostFifty(agentUp(c, instance, epoch, plugins)))
  ensures (inv(c) ==> alwaysFailuresStayWithinTheLimit(agentUp(c, instance, epoch, plugins)))
  ensures (inv(c) ==> alwaysServingHasNoFailures(agentUp(c, instance, epoch, plugins)))
  ensures (inv(c) ==> alwaysDownOnlyAfterTheLimit(agentUp(c, instance, epoch, plugins)))
  ensures (inv(c) ==> alwaysBelowTheLimitUntilDown(agentUp(c, instance, epoch, plugins)))
{
  ConsoleLogged(c.log, AgentUp(instance, epoch, plugins));
}

lemma swapDone_ensures(c: Console, name: string, verdict: agent__plugins__profile_SwapOutcome, ms: int, handles: int)
  ensures (inv(c) ==> canSwapDone(c, name) ==> alwaysTheLogKeepsAtMostFifty(swapDone(c, name, verdict, ms, handles)))
  ensures (inv(c) ==> canSwapDone(c, name) ==> alwaysFailuresStayWithinTheLimit(swapDone(c, name, verdict, ms, handles)))
  ensures (inv(c) ==> canSwapDone(c, name) ==> alwaysServingHasNoFailures(swapDone(c, name, verdict, ms, handles)))
  ensures (inv(c) ==> canSwapDone(c, name) ==> alwaysDownOnlyAfterTheLimit(swapDone(c, name, verdict, ms, handles)))
  ensures (inv(c) ==> canSwapDone(c, name) ==> alwaysBelowTheLimitUntilDown(swapDone(c, name, verdict, ms, handles)))
{
  ConsoleLogged(c.log, SwapDone(name, verdict, ms, handles));
}

lemma notLoaded_ensures(c: Console, name: string, loadCause: LoadFailure)
  ensures (inv(c) ==> canNotLoaded(c, name) ==> alwaysTheLogKeepsAtMostFifty(notLoaded(c, name, loadCause)))
  ensures (inv(c) ==> canNotLoaded(c, name) ==> alwaysFailuresStayWithinTheLimit(notLoaded(c, name, loadCause)))
  ensures (inv(c) ==> canNotLoaded(c, name) ==> alwaysServingHasNoFailures(notLoaded(c, name, loadCause)))
  ensures (inv(c) ==> canNotLoaded(c, name) ==> alwaysDownOnlyAfterTheLimit(notLoaded(c, name, loadCause)))
  ensures (inv(c) ==> canNotLoaded(c, name) ==> alwaysBelowTheLimitUntilDown(notLoaded(c, name, loadCause)))
{
  ConsoleLogged(c.log, NotLoaded(name, loadCause));
}

lemma restartAgent_ensures(c: Console, cause: RestartCause)
  ensures (inv(c) ==> canRestartAgent(c, cause) ==> alwaysTheLogKeepsAtMostFifty(restartAgent(c, cause)))
  ensures (inv(c) ==> canRestartAgent(c, cause) ==> alwaysFailuresStayWithinTheLimit(restartAgent(c, cause)))
  ensures (inv(c) ==> canRestartAgent(c, cause) ==> alwaysServingHasNoFailures(restartAgent(c, cause)))
  ensures (inv(c) ==> canRestartAgent(c, cause) ==> alwaysDownOnlyAfterTheLimit(restartAgent(c, cause)))
  ensures (inv(c) ==> canRestartAgent(c, cause) ==> alwaysBelowTheLimitUntilDown(restartAgent(c, cause)))
{
  ConsoleLogged(c.log, AgentRestarting(cause));
}

lemma agentExited_ensures(c: Console, code: int)
  ensures (inv(c) ==> canAgentExited(c, code) ==> alwaysTheLogKeepsAtMostFifty(agentExited(c, code)))
  ensures (inv(c) ==> canAgentExited(c, code) ==> alwaysFailuresStayWithinTheLimit(agentExited(c, code)))
  ensures (inv(c) ==> canAgentExited(c, code) ==> alwaysServingHasNoFailures(agentExited(c, code)))
  ensures (inv(c) ==> canAgentExited(c, code) ==> alwaysDownOnlyAfterTheLimit(agentExited(c, code)))
  ensures (inv(c) ==> canAgentExited(c, code) ==> alwaysBelowTheLimitUntilDown(agentExited(c, code)))
{
  ConsoleLogged(c.log, AgentExited(code));
}

lemma lawThePauseNeverShrinks_ensures(failures: int)
  ensures (lawThePauseNeverShrinks(failures) == true)
{
}

lemma ConsoleLogged(log: seq<DevReport>, r: DevReport)
  ensures |logged(log, r)| <= logLimit
{
  ConsoleLogFold([], [r] + log);
}

lemma ConsoleLogFold(acc: seq<DevReport>, xs: seq<DevReport>)
  requires |acc| <= logLimit
  ensures |Std.Collections.Seq.FoldLeft((kept: seq<DevReport>, x: DevReport) => (if (|kept| < logLimit) then (kept + [x]) else kept), acc, xs)| <= logLimit
  decreases |xs|
{
  if |xs| > 0 {
    ConsoleLogFold(if |acc| < logLimit then acc + [xs[0]] else acc, xs[1..]);
  }
}

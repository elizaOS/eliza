// One verified user message. A second bubble can arrive while the first
// answer is pending. The second bubble never owns the first turn's effects.
module PrivateImessage {
  pure val Current = 1
  pure val Later = 2
  pure val Kinds = Set("question", "network", "profile", "thanks")
  var s: {phase: str, kind: str, latest: int, typing: bool, early: bool,
    response: str, target: int, attempts: int, confirmed: bool}

  action init = s' = {phase: "new", kind: "", latest: Current, typing: false,
    early: false, response: "", target: 0, attempts: 0, confirmed: false}

  action receive(kind: str): bool = all {
    s.phase == "new", Kinds.contains(kind),
    val early = kind == "question" or kind == "profile"
    s' = { ...s, phase: "waiting", kind: kind, typing: early, early: early }
  }
  action arrive = all {
    s.phase == "waiting", s.latest == Current,
    s' = s.with("latest", Later)
  }
  action stop = all {
    s.phase == "waiting",
    s' = { ...s, phase: "done", typing: false }
  }
  action send = all {
    s.phase == "waiting",
    val response = if (s.kind == "thanks") "reaction"
      else if (s.kind == "profile") "unavailable" else "answer"
    s' = { ...s, phase: "pending", attempts: s.attempts + 1, response: response,
      target: Current, typing: response != "reaction" }
  }
  action finish(ok: bool): bool = all {
    s.phase == "pending",
    s' = { ...s, phase: "done", typing: false, confirmed: ok }
  }
  // Lost provider responses permit only an exact receipt read, never redispatch.
  action confirmReceipt = all {
    s.phase == "done", s.attempts == 1, not(s.confirmed),
    s' = s.with("confirmed", true)
  }
  action settle = any { stop, send, finish(true), finish(false) }
  action step = any {
    nondet kind = Kinds.oneOf()
    receive(kind),
    arrive, settle, confirmReceipt, s' = s,
  }

  val BoundToSource = and {
    s.attempts <= 1,
    (s.target == Current) == (s.attempts == 1),
    s.target != Later,
    s.confirmed implies (s.attempts == 1 and s.phase == "done"),
  }
  val TruthfulFeedback = and {
    (s.kind == "profile" and s.attempts == 1) implies s.response == "unavailable",
    s.response == "reaction" implies (not(s.typing) and s.kind == "thanks"),
    s.kind == "thanks" implies not(s.typing),
    s.phase == "waiting" implies s.typing == s.early,
    s.kind == "network" implies not(s.early),
    s.phase == "done" implies not(s.typing),
  }
  temporal Finishes = settle.weakFair(s) implies
    (s.phase == "waiting").leadsTo(s.phase == "done")

  run BurstTest = init.then(receive("question")).then(arrive).then(send)
    .then(finish(true)).expect(s.latest == Later and s.target == Current and s.early)
  run NoClaimTest = init.then(receive("profile")).then(send).then(finish(true))
    .expect(s.response == "unavailable" and not(s.typing))
  run ConsentTest = init.then(receive("network")).then(stop)
    .expect(s.attempts == 0 and not(s.early))
  run NoRetryTest = init.then(receive("thanks")).then(send).then(finish(false))
    .expect(not(s.confirmed) and s.attempts == 1 and s.response == "reaction")
  run RecoverReceiptTest = init.then(receive("network")).then(arrive).then(send)
    .then(finish(false)).then(confirmReceipt)
    .expect(s.confirmed and s.attempts == 1 and s.target == Current)
}

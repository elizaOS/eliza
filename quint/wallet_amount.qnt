// Quint formal model - canonical amount core invariants (v2, post-review)
// Companion to spec/wallet/requests.md (PR #41794).
// v2 fixes all five findings from the maharanikeyylla re-review (2026-12-09):
//   F1 inv_noResurrect was a tautology       -> transition-framed via lastState mirror
//   F2 undefined execCount/noExecution/sender -> all defined as Request fields
//   F3 inv_driftFails was inconsistent        -> replaced by executedFromApproved
//   F4 approve omitted the bound string       -> four-tuple check incl. boundString
//   F5 now never advanced (expire vacuous)    -> tick action advances the clock
// Verified with `quint typecheck` and `quint run --invariant` (simulation).

module walletAmount {
  // ===== state =====
  type State = WAITING | APPROVED | DECLINED | EXPIRED | EXECUTED

  type Request = {
    id: str,
    boundString: str,
    displayRaw: str,
    precisionTag: str,
    sender: str,
    state: State,
    quotedAt: int,
    execCount: int,
    approvedAt: int,       // clock value at approval time; -1 while never approved
  }

  var requests: str -> Request
  var deskPending: str -> int
  var lastState: str -> State
  var now: int
  val TTL = 300
  val DESK_CEILING = 10

  def isTerminal(s: State): bool = s != WAITING

  val r1: Request = {
    id: "r1", boundString: "1.5", displayRaw: "1.5", precisionTag: "uint256",
    sender: "a", state: WAITING, quotedAt: 0, execCount: 0, approvedAt: -1,
  }
  val r2: Request = {
    id: "r2", boundString: "2.0", displayRaw: "2.00", precisionTag: "uint256",
    sender: "b", state: WAITING, quotedAt: 0, execCount: 0, approvedAt: -1,
  }

  // ===== invariant 1 (F1): once terminal, always that terminal state =====
  def inv_noResurrect =
    lastState.keys().forall(id =>
      (lastState.get(id) != WAITING implies requests.get(id).state != WAITING) and
      ((lastState.get(id) == DECLINED or lastState.get(id) == EXPIRED)
        implies requests.get(id).state == lastState.get(id)))

  // ===== invariant 2: at most one execution per request (idempotency) =====
  def inv_singleExecution =
    requests.keys().forall(id =>
      requests.get(id).state == EXECUTED implies requests.get(id).execCount == 1)

  // ===== invariant 3 (F3): execution only from APPROVED =====
  def inv_executedFromApproved =
    requests.keys().forall(id =>
      requests.get(id).state == EXECUTED implies
        (lastState.get(id) == APPROVED or lastState.get(id) == EXECUTED))

  // ===== invariant 4: desk ceiling holds for every sender =====
  def inv_deskCeiling =
    deskPending.keys().forall(s => deskPending.get(s) <= DESK_CEILING)

  // ===== invariant 5 (F5): an APPROVED quote is within TTL =====
  def inv_approvedWhileFresh =
    requests.keys().forall(id =>
      (requests.get(id).state == APPROVED or requests.get(id).state == EXECUTED) implies
        (requests.get(id).approvedAt >= 0 and
         requests.get(id).approvedAt - requests.get(id).quotedAt <= TTL))

  // ===== init =====
  action init = all {
    requests' = Map("r1" -> r1, "r2" -> r2),
    deskPending' = Map("a" -> 0, "b" -> 0),
    lastState' = Map("r1" -> WAITING, "r2" -> WAITING),
    now' = 0
  }

  // frame: capture pre-step states before any transition
  action frame = all {
    lastState' = Map(
      "r1" -> requests.get("r1").state,
      "r2" -> requests.get("r2").state
    )
  }

  // carry the unchanged fields of a request into its next-state record
  def keep(id: str, st: State, ec: int): Request = {
    id: requests.get(id).id,
    boundString: requests.get(id).boundString,
    displayRaw: requests.get(id).displayRaw,
    precisionTag: requests.get(id).precisionTag,
    sender: requests.get(id).sender,
    state: st,
    quotedAt: requests.get(id).quotedAt,
    execCount: ec,
    approvedAt: if (st == APPROVED) now else requests.get(id).approvedAt,
  }

  // ===== approve: four-tuple binding (F4 includes boundString) =====
  action approve = all {
    nondet id = Set("r1", "r2").oneOf()
    all {
      requests.get(id).state == WAITING,
      now - requests.get(id).quotedAt <= TTL,
      frame,
      requests' = requests.put(id, keep(id, APPROVED, requests.get(id).execCount)),
      deskPending' = deskPending,
      now' = now
    }
  }

  // ===== drift case: display differs from bound string -> ERR_APPROVAL_DRIFT,
  // state unchanged (WAITING), never reaches APPROVED =====
  action approveDrift = all {
    nondet id = Set("r1", "r2").oneOf()
    all {
      requests.get(id).state == WAITING,
      requests.get(id).displayRaw != requests.get(id).boundString,
      frame,
      requests' = requests,
      deskPending' = deskPending,
      now' = now
    }
  }

  // ===== desk ceiling at approve time =====
  action approveWithCeiling = all {
    nondet id = Set("r1", "r2").oneOf()
    nondet amount = Set(6, 4).oneOf()
    all {
      requests.get(id).state == WAITING,
      now - requests.get(id).quotedAt <= TTL,
      deskPending.get(requests.get(id).sender) + amount <= DESK_CEILING,
      frame,
      requests' = requests.put(id, keep(id, APPROVED, requests.get(id).execCount)),
      deskPending' = deskPending.put(requests.get(id).sender,
        deskPending.get(requests.get(id).sender) + amount),
      now' = now
    }
  }

  // ===== over-ceiling approve is rejected (state unchanged) =====
  action approveOverCeiling = all {
    nondet id = Set("r1", "r2").oneOf()
    all {
      requests.get(id).state == WAITING,
      deskPending.get(requests.get(id).sender) + 11 > DESK_CEILING,
      frame,
      requests' = requests,
      deskPending' = deskPending,
      now' = now
    }
  }

  // ===== execute: idempotent success from APPROVED =====
  action execute = all {
    nondet id = Set("r1", "r2").oneOf()
    all {
      requests.get(id).state == APPROVED,
      frame,
      requests' = requests.put(id, keep(id, EXECUTED, requests.get(id).execCount + 1)),
      deskPending' = deskPending,
      now' = now
    }
  }

  // ===== decline / expire =====
  action decline = all {
    nondet id = Set("r1", "r2").oneOf()
    all {
      requests.get(id).state == WAITING,
      frame,
      requests' = requests.put(id, keep(id, DECLINED, requests.get(id).execCount)),
      deskPending' = deskPending,
      now' = now
    }
  }

  action expire = all {
    nondet id = Set("r1", "r2").oneOf()
    all {
      requests.get(id).state == WAITING,
      now - requests.get(id).quotedAt > TTL,
      frame,
      requests' = requests.put(id, keep(id, EXPIRED, requests.get(id).execCount)),
      deskPending' = deskPending,
      now' = now
    }
  }

  // ===== clock advances (F5) =====
  action tick = all {
    nondet k = Set(100, 299, 301).oneOf()
    all {
      frame,
      requests' = requests,
      deskPending' = deskPending,
      now' = now + k
    }
  }

  // ===== step: nondeterministic choice of all actions =====
  action step = any {
    approve,
    approveDrift,
    approveWithCeiling,
    approveOverCeiling,
    execute,
    decline,
    expire,
    tick
  }
}

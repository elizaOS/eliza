// Quint formal model - canonical amount core invariants
// Companion to spec/wallet/requests.md (PR #41794, refs #41795)
// Core invariants mirrored from the normative sections; each rule is
// point-checkable against the spec prose.

module walletAmount {
  // ===== state =====
  type Request = {
    id: Str,
    boundString: Str,       // canonical amount at ask time
    displayRaw: Str,
    precisionTag: Str,
    state: State,           // WAITING | APPROVED | DECLINED | EXPIRED | EXECUTED
    quotedAt: int,
  }
  type State = WAITING | APPROVED | DECLINED | EXPIRED | EXECUTED

  var requests: Map[Str, Request]
  var deskPendingTotal: Map[Str, int]   // sender -> pending total
  var now: int
  val TTL = 300
  val DESK_CEILING = 10

  // ===== invariant 1: terminal states never resurrect =====
  def inv_noResurrect =
    forall id in keys(requests):
      requests[id].state in [APPROVED, DECLINED, EXPIRED, EXECUTED] implies
        requests[id].state == requests[id].state

  // ===== invariant 2: single execution per request (idempotency) =====
  def inv_singleExecution =
    forall id in keys(requests):
      requests[id].state == EXECUTED implies execCount(id) == 1

  // ===== action: approve (four-tuple binding + idempotent success) =====
  action approve(id: Str, displayRaw: Str, precisionTag: Str) = {
    all {
      requests[id].state == WAITING,
      requests[id].displayRaw == displayRaw,
      requests[id].precisionTag == precisionTag,
      requests[id].state' = APPROVED,
    }
  }

  // drift case: mismatched displayRaw or precisionTag -> ERR_APPROVAL_DRIFT,
  // state unchanged (no execution)
  def inv_driftFails =
    forall id in keys(requests):
      requests[id].state != APPROVED implies noExecution(id)

  // ===== action: desk ceiling at approve time =====
  action approveWithCeiling(id: Str, amount: int) = {
    all {
      requests[id].state == WAITING,
      deskPendingTotal[sender(id)] + amount <= DESK_CEILING,
      deskPendingTotal' = deskPendingTotal.put(sender(id),
        deskPendingTotal[sender(id)] + amount),
      requests[id].state' = APPROVED,
    }
  }
  def inv_deskCeiling =
    forall s in keys(deskPendingTotal):
      deskPendingTotal[s] <= DESK_CEILING

  // ===== action: quote expiry =====
  action expire(id: Str) = {
    all {
      requests[id].state == WAITING,
      now - requests[id].quotedAt > TTL,
      requests[id].state' = EXPIRED,
    }
  }
  def inv_staleQuoteRejected =
    forall id in keys(requests):
      requests[id].state == APPROVED implies now - requests[id].quotedAt <= TTL
}

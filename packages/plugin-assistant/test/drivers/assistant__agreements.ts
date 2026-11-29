// spec/assistant/agreements.md, "Agreements and handoffs enforce monotonic revisions and owner-reviewed fencing"
import type { Driver } from "../../gen/assistant__agreements.conformance.ts"
import type { AgreementHandoffState, Event } from "../../gen/assistant__agreements.ts"
import { AccountHandoffReviewService, AgreementKnowledgeService } from "../../src/index.vibe"

interface AgreementPair {
  agreements: AgreementKnowledgeService
  handoff: AccountHandoffReviewService
}

const pairs = new Map<string, AgreementPair>()

function pairFor(key: string): AgreementPair {
  let pair = pairs.get(key)
  if (!pair) {
    const agreements = new AgreementKnowledgeService()
    agreements.createDraft({
      id: key,
      title: `Agreement ${key}`,
      counterparty: "Alex",
    })
    pair = {
      agreements,
      handoff: new AccountHandoffReviewService(),
    }
    pairs.set(key, pair)
  }
  return pair
}

export const driver: Driver<AgreementHandoffState> = {
  async reset() {
    const current = [...pairs.values()]
    pairs.clear()
    await Promise.all(current.flatMap((pair) => [pair.agreements.stop(), pair.handoff.stop()]))
  },
  dispatch(key: string, event: Event) {
    const pair = pairFor(key)
    let ok = false
    if (event.type === "proposeAgreement") {
      ok =
        pair.agreements.propose({
          id: key,
          title: `Agreement ${key}`,
          counterparty: "Alex",
        }) !== null
    } else if (event.type === "confirmAgreement") {
      ok = pair.agreements.confirm(key, event.rev) !== null
    } else if (event.type === "fenceAgreement") {
      ok = pair.agreements.fence(key) !== null
    } else if (event.type === "deleteAgreement") {
      ok = pair.agreements.remove(key) !== null
    } else if (event.type === "saveHandoffChoices") {
      ok =
        pair.handoff.saveChoices({
          previousGrantId: `prev-${key}`,
          nextGrantId: `next-${key}`,
          disposition: "migrate",
        }) !== null
    } else if (event.type === "deriveHandoffReview") {
      ok = pair.handoff.deriveReview(event.rev) !== null
    } else if (event.type === "beginHandoffExecution") {
      ok = pair.handoff.beginExecution(event.rev) !== null
    } else if (event.type === "advanceHandoffCheckpoint") {
      ok = pair.handoff.advanceCheckpoint() !== null
    } else if (event.type === "completeHandoff") {
      ok = pair.handoff.completeExecution() !== null
    } else if (event.type === "abortHandoff") {
      ok = pair.handoff.abort() !== null
    }
    return Promise.resolve(ok ? "accepted" : "refused")
  },
  observe(key: string): Promise<AgreementHandoffState> {
    const pair = pairFor(key)
    const agr = pair.agreements.getAgreementState(key)
    const active = pair.handoff.active()
    const hst = pair.handoff.getState()
    return Promise.resolve({
      agreementPhase: agr.agreementPhase,
      agreementRevision: agr.agreementRevision,
      confirmedByOwner: agr.confirmedByOwner,
      handoffPhase: active?.phase ?? hst.handoffPhase,
      handoffRevision: active?.revision ?? hst.handoffRevision,
      reviewedRevision: active?.reviewedRevision ?? hst.reviewedRevision,
      completedCheckpoints: active?.completedCheckpoints ?? hst.completedCheckpoints,
      totalCheckpoints: active?.totalCheckpoints ?? hst.totalCheckpoints,
    })
  },
}

export const options = { keys: ["agr-a", "agr-b"] }

// spec/assistant/advancedMemory.md, "Memory consolidation and first-run onboarding preserve capacity and completion invariants"
import type { Driver } from "../../gen/assistant__advancedMemory.conformance.ts"
import type { Event, MemoryFirstRunState } from "../../gen/assistant__advancedMemory.ts"
import { AdvancedMemoryService, FirstRunService } from "../../src/index.vibe"

interface MemoryPair {
  memory: AdvancedMemoryService
  firstRun: FirstRunService
  seq: number
}

const pairs = new Map<string, MemoryPair>()

function pairFor(key: string): MemoryPair {
  let pair = pairs.get(key)
  if (!pair) {
    const memory = new AdvancedMemoryService(undefined, 4, false)
    const firstRun = new FirstRunService(undefined, memory.getController())
    pair = { memory, firstRun, seq: 0 }
    pairs.set(key, pair)
  }
  return pair
}

export const driver: Driver<MemoryFirstRunState> = {
  async reset() {
    const current = [...pairs.values()]
    pairs.clear()
    await Promise.all(current.flatMap((pair) => [pair.memory.stop(), pair.firstRun.stop()]))
  },
  dispatch(key: string, event: Event) {
    const pair = pairFor(key)
    let ok = false
    if (event.type === "recordMemoryItem") {
      pair.seq += 1
      ok =
        pair.memory.tryStoreMemory({
          kind: "fact",
          text: `unique-item-${key}-${pair.seq}`,
          dedupe: false,
        }) !== null
    } else if (event.type === "consolidateSummary") {
      ok = pair.memory.consolidateSessionSummary() !== null
    } else if (event.type === "evictOldestMemory") {
      ok = pair.memory.evictOldest()
    } else if (event.type === "startFirstRun") {
      ok = pair.firstRun.begin()
    } else if (event.type === "answerFirstRunQuestion") {
      pair.seq += 1
      ok = pair.firstRun.recordAnswer(`q-${pair.seq}`, `answer-${pair.seq}`)
    } else if (event.type === "completeFirstRun") {
      ok = pair.firstRun.complete()
    } else if (event.type === "skipFirstRun") {
      ok = pair.firstRun.skip()
    }
    return Promise.resolve(ok ? "accepted" : "refused")
  },
  observe(key: string): Promise<MemoryFirstRunState> {
    const pair = pairFor(key)
    const fr = pair.firstRun.getState()
    const ctrl = pair.memory.getController().getState()
    return Promise.resolve({
      storedCount: pair.memory.listMemories(undefined, 100).length,
      maxStored: ctrl.maxStored,
      summaryVersion: pair.memory.getSessionSummaries().length,
      consolidatedUpTo: ctrl.consolidatedUpTo,
      firstRunPhase: fr.phase,
      answeredQuestions: fr.answeredQuestions,
      totalQuestions: fr.totalQuestions,
    })
  },
}

export const options = { keys: ["mem-a", "mem-b"] }

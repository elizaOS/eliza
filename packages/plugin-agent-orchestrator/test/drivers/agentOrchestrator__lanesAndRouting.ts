// spec/agentOrchestrator/lanesAndRouting.md, "Multi-lane wave execution prevents scope collisions and enforces concurrency and budget caps"
import { Effect, Exit } from "effect"
import type { Driver, Options } from "../../gen/agentOrchestrator__lanesAndRouting.conformance.ts"
import type { Event, WaveState } from "../../gen/agentOrchestrator__lanesAndRouting.ts"
import {
  WaveSupervisor,
  createDeterministicLanePlan,
  laneReadiness,
  validateLaneDependencyGraph,
} from "../../src/index.vibe"

interface WaveHarness {
  readonly waveId: string
  readonly lanes: ReturnType<typeof createDeterministicLanePlan>["lanes"]
  readonly activeIds: string[]
  readonly completedIds: Set<string>
  readonly failedIds: Set<string>
}

let supervisor = new WaveSupervisor()
const harnesses = new Map<string, WaveHarness>()

function harnessFor(key: string): WaveHarness {
  const existing = harnesses.get(key)
  if (existing) return existing
  const plan = createDeterministicLanePlan({
    parts: [
      `Update packages/${key}/src/a.ts`,
      `Update packages/${key}/src/b.ts`,
      `Update packages/${key}/src/c.ts`,
      `Update packages/${key}/src/d.ts`,
    ],
    maxParallel: 3,
  })
  const validation = validateLaneDependencyGraph(plan.lanes)
  if (!validation.valid) {
    throw new Error(validation.error ?? "Invalid lane dependency graph")
  }
  const waveId = supervisor.openWave(key, {
    maxParallel: plan.maxParallel,
    totalLanes: plan.lanes.length,
    budgetCapCents: 10,
  })
  const created: WaveHarness = {
    waveId,
    lanes: plan.lanes,
    activeIds: [],
    completedIds: new Set<string>(),
    failedIds: new Set<string>(),
  }
  harnesses.set(key, created)
  return created
}

export const driver: Driver = {
  reset() {
    supervisor = new WaveSupervisor()
    harnesses.clear()
  },
  async dispatch(key: string, event: Event) {
    const h = harnessFor(key)
    if (event.type === "launchLane") {
      const activeSpecs = h.lanes.filter((lane) => h.activeIds.includes(lane.id))
      const nextLane = h.lanes.find(
        (lane) =>
          !h.activeIds.includes(lane.id)
          && !h.completedIds.has(lane.id)
          && !h.failedIds.has(lane.id)
          && laneReadiness(lane, h.completedIds, activeSpecs) === "LaneReady",
      )
      const exit = await Effect.runPromiseExit(supervisor.stepWave(h.waveId, event))
      if (Exit.isSuccess(exit)) {
        if (nextLane) h.activeIds.push(nextLane.id)
        return "accepted"
      }
      return "refused"
    }
    const exit = await Effect.runPromiseExit(supervisor.stepWave(h.waveId, event))
    if (!Exit.isSuccess(exit)) return "refused"
    if (event.type === "completeLane") {
      const doneId = h.activeIds.shift()
      if (doneId) h.completedIds.add(doneId)
    } else if (event.type === "failLane") {
      const failedId = h.activeIds.shift()
      if (failedId) h.failedIds.add(failedId)
    }
    return "accepted"
  },
  observe(key: string): WaveState {
    const h = harnessFor(key)
    return supervisor.getWaveState(h.waveId)
  },
}

export const options: Options = { keys: ["w1", "w2"] }

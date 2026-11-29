// spec/agentOrchestrator/sessionAdmission.md, "Story: Admit coding agent sessions within concurrency and disk limits"
import { Effect, Exit } from "effect"
import type { Driver, Options } from "../../gen/agentOrchestrator__sessionAdmission.conformance.ts"
import type { AdmissionPool, Event } from "../../gen/agentOrchestrator__sessionAdmission.ts"
import { AcpService, isSessionTerminal, type SessionInfo } from "../../src/index.vibe"

const pools = new Map<string, AcpService>()

function makeInMemoryTransport() {
  return {
    id: "conformance-memory",
    spawn(_session: SessionInfo, _env: Record<string, string>) {
      return { ok: true, pid: 1 }
    },
    prompt(_session: SessionInfo, input: string) {
      return Promise.resolve({ output: input, stopReason: "end_turn" })
    },
    cancel: () => Promise.resolve(),
    close: () => Promise.resolve(),
  }
}

function poolFor(key: string): AcpService {
  const existing = pools.get(key)
  if (existing) return existing
  const created = new AcpService(undefined, { transport: makeInMemoryTransport() })
  pools.set(key, created)
  return created
}

export const driver: Driver = {
  reset() {
    pools.clear()
  },
  async dispatch(key: string, event: Event) {
    const acp = poolFor(key)
    switch (event.type) {
      case "spawnWorker": {
        const cap = acp.getCapacity()
        if (cap.activeWorkers >= cap.maxSessions) return "refused"
        const exit = await Effect.runPromiseExit(acp.spawnSessionEffect({ workdir: `/tmp/${key}`, agentType: "elizaos" }))
        return Exit.isSuccess(exit) ? "accepted" : "refused"
      }
      case "enqueueWorker": {
        const cap = acp.getCapacity()
        if (cap.activeWorkers < cap.maxSessions) return "refused"
        const exit = await Effect.runPromiseExit(acp.spawnSessionEffect({ workdir: `/tmp/${key}`, agentType: "elizaos" }))
        return Exit.isSuccess(exit) && exit.value.queued === true ? "accepted" : "refused"
      }
      case "releaseWorker": {
        const active = acp.listSessions().find((s) => s.slotClass === "worker" && !isSessionTerminal(s.status))
        if (!active) return "refused"
        const stopped = await acp.stopSession(active.id)
        return stopped ? "accepted" : "refused"
      }
      case "cancelQueued": {
        const queued = acp.admissionQueue[0]
        if (!queued) return "refused"
        const exit = await Effect.runPromiseExit(acp.cancelQueued(queued.id))
        return Exit.isSuccess(exit) && exit.value ? "accepted" : "refused"
      }
      case "setDiskBackpressure": {
        acp.setDiskBackpressure(event.blocked)
        return "accepted"
      }
    }
  },
  observe(key: string): AdmissionPool {
    return poolFor(key).getAdmissionState()
  },
}

export const options: Options = { keys: ["pool-a", "pool-b"] }

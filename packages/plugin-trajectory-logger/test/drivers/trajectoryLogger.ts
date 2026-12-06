// spec/trajectoryLogger/index.md, "Captured trajectories flow through bounded active and completed buffers"
import type { Driver } from "../../gen/trajectoryLogger.conformance.ts"
import type { Event, TrajectoryBuffer } from "../../gen/trajectoryLogger.ts"
import { Effect } from "effect"
import { TrajectoryLoggerService } from "../../src/index.vibe"

const services = new Map<string, TrajectoryLoggerService>()

function getOrCreate(key: string): TrajectoryLoggerService {
  const existing = services.get(key)
  if (existing) return existing
  const created = new TrajectoryLoggerService(undefined, { maxActive: 2, maxCompleted: 2 })
  services.set(key, created)
  return created
}

export const driver: Driver = {
  reset() {
    services.clear()
    return Promise.resolve()
  },
  async dispatch(key: string, event: Event) {
    const service = getOrCreate(key)
    const outcome = await Effect.runPromise(Effect.exit(service.dispatchBufferEvent(event)))
    return outcome._tag === "Success" ? "accepted" : "refused"
  },
  observe(key: string): Promise<TrajectoryBuffer> {
    return Promise.resolve(getOrCreate(key).getBufferState())
  },
}

export const options = { keys: ["logger-a", "logger-b"] }

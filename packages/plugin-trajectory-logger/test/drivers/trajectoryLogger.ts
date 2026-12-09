// spec/trajectoryLogger/index.md, "Captured trajectories flow through bounded active and completed buffers"
import type { Driver } from "../../gen/trajectoryLogger.conformance.ts"
import type { Event, TrajectoryBuffer } from "../../gen/trajectoryLogger.ts"
import { Effect } from "effect"
import { TrajectoryLoggerService } from "../../src/index.vibe"

const loggers = new Map<string, TrajectoryLoggerService>()

const loggerFor = (id: string): TrajectoryLoggerService => {
  let instance = loggers.get(id)
  if (!instance) {
    instance = new TrajectoryLoggerService(undefined, { maxActive: 2, maxCompleted: 2 })
    loggers.set(id, instance)
  }
  return instance
}

export const options = { keys: ["logger-a", "logger-b"] }

export const driver: Driver = {
  observe: (id: string): Promise<TrajectoryBuffer> => Promise.resolve(loggerFor(id).getBufferState()),
  reset: () => Promise.resolve(loggers.clear()),
  dispatch: async (id: string, ev: Event) => {
    const res = await Effect.runPromise(Effect.exit(loggerFor(id).dispatchBufferEvent(ev)))
    return res._tag === "Success" ? "accepted" : "refused"
  },
}

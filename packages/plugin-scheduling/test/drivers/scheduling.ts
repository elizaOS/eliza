// spec/scheduling/index.md, "The scheduling spine enforces exclusive ticks, CAS anchor claims, and typed port registries"
import type { Driver } from "../../gen/scheduling.conformance.ts"
import type { Event, SchedulerSpine } from "../../gen/scheduling.ts"
import { Effect } from "effect"
import { SchedulingService } from "../../src/index.vibe"

const services = new Map<string, SchedulingService>()

function getOrCreate(key: string): SchedulingService {
  const existing = services.get(key)
  if (existing) return existing
  const created = new SchedulingService()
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
    const outcome = await Effect.runPromise(Effect.exit(service.step(event)))
    return outcome._tag === "Success" ? "accepted" : "refused"
  },
  observe(key: string): Promise<SchedulerSpine> {
    return Promise.resolve(getOrCreate(key).getSpineState())
  },
}

export const options = { keys: ["sched-a", "sched-b"] }

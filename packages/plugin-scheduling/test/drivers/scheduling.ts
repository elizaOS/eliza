// spec/scheduling/index.md, "The scheduling spine enforces exclusive ticks, CAS anchor claims, and typed port registries"
import type { Driver } from "../../gen/scheduling.conformance.ts"
import type { Event, SchedulerSpine } from "../../gen/scheduling.ts"
import { Effect } from "effect"
import { SchedulingService } from "../../src/index.vibe"

const spines = new Map<string, SchedulingService>()

function spineFor(name: string): SchedulingService {
  let svc = spines.get(name)
  if (svc === undefined) {
    svc = new SchedulingService()
    spines.set(name, svc)
  }
  return svc
}

export const options = { keys: ["sched-a", "sched-b"] }

export const driver: Driver = {
  observe(name: string): Promise<SchedulerSpine> {
    return Promise.resolve(spineFor(name).getSpineState())
  },
  reset() {
    spines.clear()
    return Promise.resolve()
  },
  dispatch(name: string, ev: Event) {
    return Effect.runPromise(Effect.exit(spineFor(name).step(ev))).then((res) => (res._tag === "Success" ? "accepted" : "refused"))
  },
}

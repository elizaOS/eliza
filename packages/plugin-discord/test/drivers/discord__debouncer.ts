// spec/discord/debouncer.md, "Story: Batch inbound Discord bursts and drain active turns cleanly on shutdown"
import type { Driver } from "../../gen/discord__debouncer.conformance.ts"
import type { DrainMachine, Event } from "../../gen/discord__debouncer.ts"
import { createTurnDrainRegistry } from "../../src/index.vibe"

let registry = createTurnDrainRegistry()

export const driver: Driver = {
  reset() {
    registry = createTurnDrainRegistry()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = registry.stepMachine(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<DrainMachine> {
    return Promise.resolve(registry.getMachineState(key))
  },
}

export const options = { keys: ["a", "b"] }

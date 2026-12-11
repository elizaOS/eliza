// spec/discord/debouncer.md, "Story: Batch inbound Discord bursts and drain active turns cleanly on shutdown"
import type { Driver } from "../../gen/discord__debouncer.conformance.ts"
import type { DrainMachine, Event } from "../../gen/discord__debouncer.ts"
import { createTurnDrainRegistry } from "../../src/index.vibe"

let drainRegistry = createTurnDrainRegistry()

export const driver: Driver = {
  reset: () => { drainRegistry = createTurnDrainRegistry() },
  dispatch: (key: string, event: Event) => drainRegistry.stepMachine(key, event).accepted ? "accepted" : "refused",
  observe: (key: string): DrainMachine => drainRegistry.getMachineState(key),
}

export const options = { keys: ["a", "b"] }

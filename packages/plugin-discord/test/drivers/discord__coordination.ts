// spec/discord/coordination.md, "Story: Coordinate multi-bot speaker leases and token-bound account disable policy"
import type { Driver } from "../../gen/discord__coordination.conformance.ts"
import type { CoordinationSlot, Event } from "../../gen/discord__coordination.ts"
import { DiscordGroupCoordinator } from "../../src/index.vibe"

let coordinator = new DiscordGroupCoordinator()

export const driver: Driver = {
  reset() {
    coordinator = new DiscordGroupCoordinator()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = coordinator.stepMachine(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<CoordinationSlot> {
    return Promise.resolve(coordinator.getMachineState(key))
  },
}

export const options = { keys: ["a", "b"] }

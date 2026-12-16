// spec/discord/index.md, "Every accepted Discord event keeps the captured account and channel"
import type { Driver } from "../../gen/discord.conformance.ts"
import type { DiscordCaller, DiscordEffect, DiscordSession, Event } from "../../gen/discord.ts"
import { DiscordSessionController } from "../../src/index.vibe"

let controller = new DiscordSessionController()
const outputs = new Map<string, DiscordEffect[]>()

export const driver: Driver = {
  reset() {
    controller = new DiscordSessionController()
    outputs.clear()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event, by: DiscordCaller) {
    const res = controller.stepMachine(key, event, by)
    outputs.set(key, [...res.out])
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<DiscordSession> {
    return Promise.resolve(controller.getMachineState(key))
  },
  observeOutput(key: string): Promise<DiscordEffect[]> {
    return Promise.resolve(outputs.get(key) ?? [])
  },
}

export const options = { keys: ["a", "b"] }

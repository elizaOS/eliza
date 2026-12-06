// spec/github/deviceFlow.md, "The owning agent can poll its pending flow only after the provider interval, before expiry"; spec/github/deviceFlow.md, "A slow-down response delays the same flow by another five seconds"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/github__deviceFlow.conformance.ts"
import type { Event, GithubDeviceEffect, GithubDeviceFlow } from "../../gen/github__deviceFlow.ts"
import { openGitHubDeviceFlow } from "../../src/device-flow.vibe"
import * as From from "../../src/senders.auth.vibe"

type Flow = Effect.Success<ReturnType<typeof openGitHubDeviceFlow>>

interface Slot {
  readonly flow: Flow
  out: readonly GithubDeviceEffect[]
}

const slots = new Map<string, Slot>()

async function slotOf(key: string): Promise<Slot> {
  const existing = slots.get(key)
  if (existing !== undefined) return existing
  const flow = await Effect.runPromise(openGitHubDeviceFlow())
  const created: Slot = { flow, out: [] }
  slots.set(key, created)
  return created
}

async function applyStep(slot: Slot, work: Effect.Effect<{ readonly out: readonly GithubDeviceEffect[] }, unknown>): Promise<"accepted" | "refused"> {
  const result = await Effect.runPromise(Effect.option(work))
  if (result._tag === "None") {
    slot.out = []
    return "refused"
  }
  slot.out = [...result.value.out]
  return "accepted"
}

export const driver: Driver<GithubDeviceFlow> = {
  reset() {
    slots.clear()
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const slot = await slotOf(key)
    switch (event.type) {
      case "startGitHubDevice":
        if (by !== "GitHubDeviceHost") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.flow.start(event.binding, event.nowMs, event.deadline, event.intervalSeconds, From.deviceHost))
      case "pollGitHubDevice":
        if (by !== "GitHubDeviceHost") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.flow.poll(event.binding, event.nowMs, From.deviceHost))
      case "expireGitHubDevice":
        if (by !== "GitHubDeviceHost") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.flow.expire(event.nowMs, From.deviceHost))
      case "observeGitHubDevice":
        if (by !== "GitHubDeviceAdapter") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.flow.observe(event.binding, event.pollAt, event.observation, From.deviceAdapter))
    }
  },
  async observe(key: string): Promise<GithubDeviceFlow> {
    const slot = await slotOf(key)
    return await Effect.runPromise(slot.flow.state())
  },
  async observeOutput(key: string): Promise<readonly GithubDeviceEffect[]> {
    const slot = await slotOf(key)
    return slot.out
  },
}

export const options: Options<GithubDeviceFlow> = {
  keys: ["flow-a", "flow-b"],
}

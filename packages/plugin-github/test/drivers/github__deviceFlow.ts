// spec/github/deviceFlow.md, "The owning agent can poll its pending flow only after the provider interval, before expiry"; spec/github/deviceFlow.md, "A slow-down response delays the same flow by another five seconds"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/github__deviceFlow.conformance.ts"
import type { Event, GithubDeviceEffect, GithubDeviceFlow } from "../../gen/github__deviceFlow.ts"
import { openGitHubDeviceFlow } from "../../src/device-flow.vibe"
import * as From from "../../src/senders.auth.vibe"
import { createSlotRegistry } from "../driver-slot.ts"

const flowRegistry = createSlotRegistry<Effect.Success<ReturnType<typeof openGitHubDeviceFlow>>, GithubDeviceEffect>(openGitHubDeviceFlow)

export const driver: Driver<GithubDeviceFlow> = {
  reset: flowRegistry.clear,
  async observe(key: string): Promise<GithubDeviceFlow> {
    return Effect.runPromise((await flowRegistry.get(key)).handle.state())
  },
  async observeOutput(key: string): Promise<readonly GithubDeviceEffect[]> {
    return (await flowRegistry.get(key)).out
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const slot = await flowRegistry.get(key)
    switch (event.type) {
      case "startGitHubDevice":
        return flowRegistry.guarded(slot, by === "GitHubDeviceHost", () => slot.handle.start(event.binding, event.nowMs, event.deadline, event.intervalSeconds, From.deviceHost))
      case "pollGitHubDevice":
        return flowRegistry.guarded(slot, by === "GitHubDeviceHost", () => slot.handle.poll(event.binding, event.nowMs, From.deviceHost))
      case "expireGitHubDevice":
        return flowRegistry.guarded(slot, by === "GitHubDeviceHost", () => slot.handle.expire(event.nowMs, From.deviceHost))
      case "observeGitHubDevice":
        return flowRegistry.guarded(slot, by === "GitHubDeviceAdapter", () => slot.handle.observe(event.binding, event.pollAt, event.observation, From.deviceAdapter))
    }
  },
}

export const options: Options<GithubDeviceFlow> = { keys: ["flow-a", "flow-b"] }

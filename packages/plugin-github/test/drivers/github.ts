// spec/github/index.md, "Only the owner may approve the exact preview while the captured account is current"; spec/github/index.md, "A GitHub completion applies only to the dispatched request and uses the provider's receipt"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/github.conformance.ts"
import type { Event, GitHubEffect, GitHubOperation } from "../../gen/github.ts"
import { openGitHubOperation } from "../../src/index.vibe"
import * as From from "../../src/senders.auth.vibe"
import { createSlotRegistry } from "../driver-slot.ts"

const registry = createSlotRegistry<Effect.Success<ReturnType<typeof openGitHubOperation>>, GitHubEffect>(openGitHubOperation)

export const driver: Driver<GitHubOperation> = {
  reset: registry.clear,
  async dispatch(key: string, event: Event, by?: unknown) {
    const slot = await registry.get(key)
    switch (event.type) {
      case "previewGitHub":
        return registry.guarded(slot, by === "GitHubAdapter", () => slot.handle.preview(event.proposal, From.adapter))
      case "decideGitHub":
        return registry.guarded(slot, by === "GitHubOwner", () => slot.handle.decide(event.proposal, event.approve, event.activeEpoch, From.owner))
      case "reserveGitHub":
        return registry.guarded(slot, by === "GitHubAdapter", () => slot.handle.reserve(event.activeEpoch, From.adapter))
      case "dispatchGitHub":
        return registry.guarded(slot, by === "GitHubAdapter", () => slot.handle.dispatch(event.activeEpoch, From.adapter))
      case "retireGitHub":
        return registry.guarded(slot, by === "GitHubAdapter", () => slot.handle.retire(event.activeEpoch, From.adapter))
      case "observeGitHub":
        return registry.guarded(slot, by === "GitHubAdapter", () => slot.handle.observe(event.proposal, event.observation, From.adapter))
    }
  },
  async observe(key: string): Promise<GitHubOperation> {
    return Effect.runPromise((await registry.get(key)).handle.state())
  },
  async observeOutput(key: string): Promise<readonly GitHubEffect[]> {
    return (await registry.get(key)).out
  },
}

export const options: Options<GitHubOperation> = { keys: ["op-a", "op-b"] }

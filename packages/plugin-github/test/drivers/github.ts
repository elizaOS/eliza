// spec/github/index.md, "Only the owner may approve the exact preview while the captured account is current"; spec/github/index.md, "A GitHub completion applies only to the dispatched request and uses the provider's receipt"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/github.conformance.ts"
import type { Event, GitHubEffect, GitHubOperation } from "../../gen/github.ts"
import { openGitHubOperation } from "../../src/index.vibe"
import * as From from "../../src/senders.auth.vibe"

type Operation = Effect.Success<ReturnType<typeof openGitHubOperation>>

interface Slot {
  readonly operation: Operation
  out: readonly GitHubEffect[]
}

const slots = new Map<string, Slot>()

async function slotOf(key: string): Promise<Slot> {
  const existing = slots.get(key)
  if (existing !== undefined) return existing
  const operation = await Effect.runPromise(openGitHubOperation())
  const created: Slot = { operation, out: [] }
  slots.set(key, created)
  return created
}

async function applyStep(slot: Slot, work: Effect.Effect<{ readonly out: readonly GitHubEffect[] }, unknown>): Promise<"accepted" | "refused"> {
  const result = await Effect.runPromise(Effect.option(work))
  if (result._tag === "None") {
    slot.out = []
    return "refused"
  }
  slot.out = [...result.value.out]
  return "accepted"
}

export const driver: Driver<GitHubOperation> = {
  reset() {
    slots.clear()
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const slot = await slotOf(key)
    switch (event.type) {
      case "previewGitHub":
        if (by !== "GitHubAdapter") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.preview(event.proposal, From.adapter))
      case "decideGitHub":
        if (by !== "GitHubOwner") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.decide(event.proposal, event.approve, event.activeEpoch, From.owner))
      case "reserveGitHub":
        if (by !== "GitHubAdapter") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.reserve(event.activeEpoch, From.adapter))
      case "dispatchGitHub":
        if (by !== "GitHubAdapter") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.dispatch(event.activeEpoch, From.adapter))
      case "retireGitHub":
        if (by !== "GitHubAdapter") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.retire(event.activeEpoch, From.adapter))
      case "observeGitHub":
        if (by !== "GitHubAdapter") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.observe(event.proposal, event.observation, From.adapter))
    }
  },
  async observe(key: string): Promise<GitHubOperation> {
    const slot = await slotOf(key)
    return await Effect.runPromise(slot.operation.state())
  },
  async observeOutput(key: string): Promise<readonly GitHubEffect[]> {
    const slot = await slotOf(key)
    return slot.out
  },
}

export const options: Options<GitHubOperation> = {
  keys: ["op-a", "op-b"],
}

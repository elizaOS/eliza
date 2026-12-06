// spec/network/index.md, "Only the authenticated turn may request a state write or relay"; spec/network/index.md, "A successful Network action requires its own matching receipt"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/network.conformance.ts"
import type { Event, NetworkEffect, NetworkOperation } from "../../gen/network.ts"
import { openNetworkOperation } from "../../src/index.vibe"
import * as From from "../../src/senders.auth.vibe"

type Operation = Effect.Success<ReturnType<typeof openNetworkOperation>>

interface Slot {
  readonly operation: Operation
  out: readonly NetworkEffect[]
}

const slots = new Map<string, Slot>()

async function slotOf(key: string): Promise<Slot> {
  const existing = slots.get(key)
  if (existing !== undefined) return existing
  const operation = await Effect.runPromise(openNetworkOperation())
  const created: Slot = { operation, out: [] }
  slots.set(key, created)
  return created
}

async function applyStep(slot: Slot, work: Effect.Effect<{ readonly out: readonly NetworkEffect[] }, unknown>): Promise<"accepted" | "refused"> {
  const result = await Effect.runPromise(Effect.option(work))
  if (result._tag === "None") {
    slot.out = []
    return "refused"
  }
  slot.out = [...result.value.out]
  return "accepted"
}

export const driver: Driver<NetworkOperation> = {
  reset() {
    slots.clear()
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const slot = await slotOf(key)
    switch (event.type) {
      case "bindNetworkTurn":
        if (by !== "NetworkHost") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.bind(event.turn, From.host))
      case "setNetworkAvailability":
        if (by !== "NetworkHost") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.requestAvailability(event.availabilityRequest, From.host))
      case "relayNetwork":
        if (by !== "NetworkHost") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.requestRelay(event.itemId, From.host))
      case "observeNetworkAction":
        if (by !== "NetworkService") {
          slot.out = []
          return "refused"
        }
        return await applyStep(slot, slot.operation.observe(event.turn, event.operation, event.result, From.service))
    }
  },
  async observe(key: string): Promise<NetworkOperation> {
    const slot = await slotOf(key)
    return await Effect.runPromise(slot.operation.state())
  },
  async observeOutput(key: string): Promise<readonly NetworkEffect[]> {
    const slot = await slotOf(key)
    return slot.out
  },
}

export const options: Options<NetworkOperation> = {
  keys: ["turn-a", "turn-b"],
}

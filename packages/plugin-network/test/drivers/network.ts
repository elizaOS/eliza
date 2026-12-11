// spec/network/index.md, "Only the authenticated turn may request a state write or relay"; spec/network/index.md, "A successful Network action requires its own matching receipt"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/network.conformance.ts"
import type { Event, NetworkEffect, NetworkOperation } from "../../gen/network.ts"
import { openNetworkOperation } from "../../src/index.vibe"
import * as From from "../../src/senders.auth.vibe"

type Operation = Effect.Success<ReturnType<typeof openNetworkOperation>>
const networkSlots = new Map<string, { readonly op: Operation; effects: readonly NetworkEffect[] }>()

async function entryFor(key: string) {
  let found = networkSlots.get(key)
  if (!found) {
    found = { op: await Effect.runPromise(openNetworkOperation()), effects: [] }
    networkSlots.set(key, found)
  }
  return found
}

async function runTransition(
  entry: { effects: readonly NetworkEffect[] },
  allowed: boolean,
  step: () => Effect.Effect<{ readonly out: readonly NetworkEffect[] }, unknown>,
): Promise<"accepted" | "refused"> {
  if (!allowed) {
    entry.effects = []
    return "refused"
  }
  return Effect.runPromise(Effect.match(step(), {
    onFailure: () => {
      entry.effects = []
      return "refused" as const
    },
    onSuccess: (moved) => {
      entry.effects = [...moved.out]
      return "accepted" as const
    },
  }))
}

export const driver: Driver<NetworkOperation> = {
  reset() {
    networkSlots.clear()
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const entry = await entryFor(key)
    switch (event.type) {
      case "bindNetworkTurn":
        return runTransition(entry, by === "NetworkHost", () => entry.op.bind(event.turn, From.host))
      case "setNetworkAvailability":
        return runTransition(entry, by === "NetworkHost", () => entry.op.requestAvailability(event.availabilityRequest, From.host))
      case "relayNetwork":
        return runTransition(entry, by === "NetworkHost", () => entry.op.requestRelay(event.itemId, From.host))
      case "observeNetworkAction":
        return runTransition(entry, by === "NetworkService", () => entry.op.observe(event.turn, event.operation, event.result, From.service))
    }
  },
  async observe(key: string): Promise<NetworkOperation> {
    return Effect.runPromise((await entryFor(key)).op.state())
  },
  async observeOutput(key: string): Promise<readonly NetworkEffect[]> {
    return (await entryFor(key)).effects
  },
}

export const options: Options<NetworkOperation> = {
  keys: ["turn-a", "turn-b"],
}

// spec/github/index.md, "Story: Review the exact GitHub operation before it changes a repository"; spec/github/deviceFlow.md, "Story: Sign in to GitHub from the account setup screen"
import { Effect } from "effect"

export interface DriverSlot<H, O> {
  readonly handle: H
  out: readonly O[]
}

export function createSlotRegistry<H, O>(open: () => Effect.Effect<H>) {
  const slots = new Map<string, DriverSlot<H, O>>()
  return {
    clear: () => { slots.clear() },
    async get(key: string): Promise<DriverSlot<H, O>> {
      let slot = slots.get(key)
      if (slot === undefined) {
        slot = { handle: await Effect.runPromise(open()), out: [] }
        slots.set(key, slot)
      }
      return slot
    },
    async guarded(
      slot: DriverSlot<H, O>,
      allowed: boolean,
      work: () => Effect.Effect<{ readonly out: readonly O[] }, unknown>,
    ): Promise<"accepted" | "refused"> {
      if (!allowed) {
        slot.out = []
        return "refused"
      }
      const outcome = await Effect.runPromise(Effect.option(work()))
      if (outcome._tag === "None") {
        slot.out = []
        return "refused"
      }
      slot.out = [...outcome.value.out]
      return "accepted"
    },
  }
}

// spec/vision/backpressure.md, "Scene description admits work only when memory, arbiter, concurrency, and circuit state permit"
import type { Driver } from "../../gen/vision__backpressure.conformance.ts"
import type { BackpressureState, Event } from "../../gen/vision__backpressure.ts"
import { VisionService } from "../../src/index.vibe"

interface InFlightDescribe {
  resolve: () => void
  reject: (err: Error) => void
  settled: Promise<unknown>
}

interface BackpressureSlot {
  service: VisionService
  inFlight: InFlightDescribe[]
}

const slots = new Map<string, BackpressureSlot>()

function slotFor(key: string): BackpressureSlot {
  let slot = slots.get(key)
  if (!slot) {
    slot = { service: new VisionService(), inFlight: [] }
    slots.set(key, slot)
  }
  return slot
}

async function drainSlot(slot: BackpressureSlot): Promise<void> {
  while (slot.inFlight.length > 0) {
    const job = slot.inFlight.pop()!
    job.resolve()
    await job.settled.catch(() => undefined)
  }
}

export const driver: Driver<BackpressureState> = {
  async reset() {
    for (const slot of slots.values()) {
      await drainSlot(slot)
      await slot.service.stop()
    }
    slots.clear()
  },
  async dispatch(key: string, event: Event) {
    const slot = slotFor(key)
    const controller = slot.service.getBackpressureController()
    if (event.type === "setPressure") {
      if (event.nextPressure === controller.getSpecState().pressure) return "refused"
      controller.setPressure(
        event.nextPressure === "PressureCritical"
          ? "critical"
          : event.nextPressure === "PressureElevated"
            ? "elevated"
            : "normal",
      )
      return "accepted"
    }
    if (event.type === "setArbiter") {
      if (event.allowed === controller.getSpecState().arbiterAllowed) return "refused"
      controller.setArbiterAllowed(event.allowed)
      return "accepted"
    }
    if (event.type === "acquireDescribe") {
      let entered = false
      let resolveJob!: () => void
      let rejectJob!: (err: Error) => void
      const hold = new Promise<void>((resolve, reject) => {
        resolveJob = resolve
        rejectJob = reject
      })
      let markEntered!: () => void
      const enteredPromise = new Promise<void>((resolve) => {
        markEntered = resolve
      })
      const settled = slot.service
        .describeWithBackpressure(async () => {
          entered = true
          markEntered()
          await hold
          return "described"
        })
        .then((result) => {
          if (!result.executed) markEntered()
          return result
        })
      await enteredPromise
      if (!entered) {
        await settled
        return "refused"
      }
      slot.inFlight.push({ resolve: resolveJob, reject: rejectJob, settled })
      return "accepted"
    }
    if (event.type === "finishSuccess") {
      const job = slot.inFlight.pop()
      if (!job) return "refused"
      job.resolve()
      await job.settled
      return "accepted"
    }
    if (event.type === "finishFailure") {
      const job = slot.inFlight.pop()
      if (!job) return "refused"
      job.reject(new Error("describe_failed"))
      await job.settled.catch(() => undefined)
      return "accepted"
    }
    return controller.resetCircuit() ? "accepted" : "refused"
  },
  observe(key: string): Promise<BackpressureState> {
    return Promise.resolve(slotFor(key).service.getBackpressureController().getSpecState())
  },
}

export const options = { keys: ["bp-a", "bp-b"] }

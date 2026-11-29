// spec/computerUse/batching.md, "Story: Execute a bounded sequence of desktop actions in a single LLM turn"
import type { Driver } from "../../gen/computerUse__batching.conformance.ts"
import type { BatchMachine, Event } from "../../gen/computerUse__batching.ts"
import type { DesktopBatchStep } from "../../src/types.vibe"
import { ComputerUseService, type ComputerUseHostDriver } from "../../src/service.vibe"

interface Gate<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

function makeGate<T>(): Gate<T> {
  let resolveFn: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve
  })
  return { promise, resolve: resolveFn }
}

interface BatchSlot {
  readonly service: ComputerUseService
  controller: AbortController | undefined
  batchPromise: Promise<unknown> | undefined
  stepEntered: Gate<void> | undefined
  stepDecision: Gate<boolean> | undefined
}

let slots = new Map<string, BatchSlot>()

function createSlot(): BatchSlot {
  const hostDriver: ComputerUseHostDriver = {
    captureScreenshot: () => Promise.resolve(""),
    click: () => Promise.resolve(),
    doubleClick: () => Promise.resolve(),
    mouseMove: () => Promise.resolve(),
    scroll: () => Promise.resolve(),
    typeText: () => Promise.resolve(),
    keyPress: async () => {
      const decision = makeGate<boolean>()
      slot.stepDecision = decision
      const entered = slot.stepEntered
      slot.stepEntered = undefined
      entered?.resolve(undefined)
      const ok = await decision.promise
      if (!ok) {
        throw new Error("simulated step failure")
      }
    },
    listWindows: () => Promise.resolve([]),
    readClipboard: () => Promise.resolve(""),
    writeClipboard: () => Promise.resolve(),
    openTarget: () => Promise.resolve(true),
    launchApp: () => Promise.resolve({ pid: 1, launched: true }),
    killApp: () => Promise.resolve(true),
  }
  const slot: BatchSlot = {
    service: new ComputerUseService(undefined, {
      config: { approvalMode: "full_control", screenshotAfterAction: false },
      driver: hostDriver,
    }),
    controller: undefined,
    batchPromise: undefined,
    stepEntered: undefined,
    stepDecision: undefined,
  }
  return slot
}

function forKey(key: string): BatchSlot {
  let slot = slots.get(key)
  if (!slot) {
    slot = createSlot()
    slots.set(key, slot)
  }
  return slot
}

async function drainSlot(slot: BatchSlot): Promise<void> {
  if (!slot.batchPromise) return
  slot.controller?.abort()
  const decision = slot.stepDecision
  slot.stepDecision = undefined
  decision?.resolve(false)
  await slot.batchPromise
  slot.batchPromise = undefined
  slot.controller = undefined
  slot.stepEntered = undefined
}

async function resetAll(): Promise<void> {
  for (const slot of slots.values()) {
    await drainSlot(slot)
  }
  slots = new Map<string, BatchSlot>()
}

export const driver: Driver = {
  reset() {
    return resetAll()
  },
  async dispatch(key: string, event: Event) {
    const slot = forKey(key)
    switch (event.type) {
      case "startBatch": {
        if (slot.service.getBatchState().status !== "BatchReady") {
          return "refused"
        }
        const count = event.stepCount
        if (count < 1 || count > slot.service.getBatchState().maxSteps) {
          const invalidSteps: DesktopBatchStep[] = count > 0
            ? Array.from({ length: count }, () => ({ action: "key", key: "a" }))
            : []
          const rejected = await slot.service.executeDesktopAction({
            action: "batch",
            steps: invalidSteps,
            stopOnError: event.stopOnError,
            screenshotAfter: false,
          })
          return rejected.success ? "accepted" : "refused"
        }
        const steps: DesktopBatchStep[] = Array.from({ length: count }, () => ({ action: "key", key: "a" }))
        const controller = new AbortController()
        const entered = makeGate<void>()
        slot.controller = controller
        slot.stepEntered = entered
        const done = slot.service.executeDesktopAction(
          { action: "batch", steps, stopOnError: event.stopOnError, screenshotAfter: false },
          controller.signal,
        )
        slot.batchPromise = done
        await Promise.race([entered.promise, done])
        return "accepted"
      }
      case "advanceStep": {
        const decision = slot.stepDecision
        const done = slot.batchPromise
        if (!decision || !done) {
          return "refused"
        }
        slot.stepDecision = undefined
        const nextEntered = makeGate<void>()
        slot.stepEntered = nextEntered
        decision.resolve(event.succeeded)
        let batchSettled = false
        await Promise.race([
          nextEntered.promise,
          done.then(() => {
            batchSettled = true
          }),
        ])
        if (batchSettled) {
          slot.batchPromise = undefined
          slot.controller = undefined
          slot.stepEntered = undefined
          slot.stepDecision = undefined
        }
        return "accepted"
      }
      case "abortBatch": {
        const decision = slot.stepDecision
        const done = slot.batchPromise
        if (!decision || !done) {
          return "refused"
        }
        slot.controller?.abort()
        slot.stepDecision = undefined
        slot.stepEntered = undefined
        decision.resolve(true)
        await done
        slot.batchPromise = undefined
        slot.controller = undefined
        return "accepted"
      }
      case "resetBatch": {
        if (slot.batchPromise) {
          return "refused"
        }
        const res = slot.service.stepBatch({ type: "resetBatch" })
        return res.accepted ? "accepted" : "refused"
      }
    }
  },
  observe(key: string): Promise<BatchMachine> {
    return Promise.resolve(forKey(key).service.getBatchState())
  },
}

export const options = { keys: ["a", "b"] }

// spec/nativeElizaTasks/index.md, "Story: Schedule a background wake without stacking duplicate requests"
import type { Driver } from "../../gen/nativeElizaTasks.conformance.ts"
import {
  createElizaTasksScheduler,
  type ElizaTasksPlugin,
  type ElizaTasksScheduler,
} from "../../src/index.vibe"

interface DrivenSlot {
  accepted: boolean
  readonly scheduler: ElizaTasksScheduler
}

let slots = new Map<string, DrivenSlot>()

function makePort(holder: { accepted: boolean }): ElizaTasksPlugin {
  return {
    scheduleNext(options) {
      const delayMs = Math.round((options?.earliestBeginSec ?? 30) * 1000)
      return Promise.resolve({
        scheduled: holder.accepted,
        identifier: options?.alsoProcessing ? "ai.eliza.tasks.processing" : "ai.eliza.tasks.refresh",
        earliestBeginAtMs: holder.accepted ? delayMs : null,
        reason: holder.accepted ? null : "platform_refused",
      })
    },
    getStatus() {
      return Promise.resolve({
        supported: holder.accepted,
        platform: "ios",
        refreshScheduled: false,
        processingScheduled: false,
        lastWakeFiredAtMs: null,
        lastWakeKind: null,
        reason: null,
      })
    },
    cancelAll() {
      return Promise.resolve({ cancelled: true })
    },
    addListener() {
      return Promise.resolve({ remove: () => Promise.resolve(undefined) })
    },
    removeAllListeners() {
      return Promise.resolve(undefined)
    },
  }
}

function slotFor(key: string): DrivenSlot {
  let slot = slots.get(key)
  if (!slot) {
    const holder = { accepted: true }
    slot = {
      get accepted() {
        return holder.accepted
      },
      set accepted(value: boolean) {
        holder.accepted = value
      },
      scheduler: createElizaTasksScheduler(makePort(holder)),
    }
    slots.set(key, slot)
  }
  return slot
}

export const driver: Driver = {
  reset() {
    slots = new Map()
  },
  async dispatch(key, event) {
    const slot = slotFor(key)
    switch (event.type) {
      case "scheduleNext": {
        slot.accepted = event.platformAccepted
        const ok = await slot.scheduler.scheduleNext(
          { earliestBeginSec: event.delayMs / 1000, alsoProcessing: event.alsoProcessing },
          event.nowMs,
        )
        return ok ? "accepted" : "refused"
      }
      case "cancelWakes":
        return (await slot.scheduler.cancelAll()) ? "accepted" : "refused"
      case "recordWake":
        return slot.scheduler.recordWake(event.kind, event.nowMs, event.remotePushEnabled) ? "accepted" : "refused"
    }
  },
  observe(key) {
    return slotFor(key).scheduler.state()
  },
}

// spec/nativeElizaTasks/index.md, "Story: Schedule a background wake without stacking duplicate requests"; spec/nativeElizaTasks/index.md, "Refresh and processing have separate pending slots"; spec/nativeElizaTasks/index.md, "A platform wake consumes its slot and a remote push needs host opt-in"
import { Clock, Effect, ManagedRuntime } from "effect"
import type { Driver, Options } from "../../gen/nativeElizaTasks.conformance.ts"
import type { Event, TaskSchedule, WakeKind } from "../../gen/nativeElizaTasks.ts"
import {
  cancelTaskWakes,
  currentTaskSchedule,
  elizaTasksMachine,
  receiveTaskScheduleEvent,
  recordTaskWake,
  scheduleTaskWake,
  type ElizaTaskKind,
  type ElizaTasksPlugin,
} from "../../src/index.vibe"

interface TaskSlot {
  readonly runtime: ReturnType<typeof makeRuntime>
  nowMs: number
  platformAccepted: boolean
  readonly clock: Clock.Clock
  readonly port: ElizaTasksPlugin
}

const wakeKindToBridge: Readonly<Record<WakeKind, ElizaTaskKind>> = {
  RefreshWake: "refresh",
  ProcessingWake: "processing",
  RemotePushWake: "remote-push",
}

function makeRuntime() {
  return ManagedRuntime.make(elizaTasksMachine())
}

function makeSlot(): TaskSlot {
  const slot: TaskSlot = {
    runtime: makeRuntime(),
    nowMs: 0,
    platformAccepted: true,
    clock: {
      currentTimeMillisUnsafe: () => slot.nowMs,
      currentTimeMillis: Effect.sync(() => slot.nowMs),
      currentTimeNanosUnsafe: () => BigInt(slot.nowMs) * 1_000_000n,
      currentTimeNanos: Effect.sync(() => BigInt(slot.nowMs) * 1_000_000n),
      monotonicTimeNanosUnsafe: () => BigInt(slot.nowMs) * 1_000_000n,
      monotonicTimeNanos: Effect.sync(() => BigInt(slot.nowMs) * 1_000_000n),
      sleep: () => Effect.void,
    },
    port: {
      scheduleNext(options) {
        const delayMs = Math.round((options?.earliestBeginSec ?? 900) * 1000)
        return Promise.resolve({
          scheduled: slot.platformAccepted,
          identifier: "ai.eliza.tasks.refresh",
          earliestBeginAtMs: slot.platformAccepted ? slot.nowMs + delayMs : null,
          reason: slot.platformAccepted ? null : "platform refused",
          ...(options?.alsoProcessing === true ? { processingScheduled: slot.platformAccepted, processingReason: null } : {}),
        })
      },
      getStatus() {
        return Promise.resolve({
          supported: true,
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
    },
  }
  return slot
}

const schedules = new Map<string, TaskSlot>()

function scheduleFor(key: string): TaskSlot {
  let found = schedules.get(key)
  if (found === undefined) {
    found = makeSlot()
    schedules.set(key, found)
  }
  return found
}

async function releaseSchedules() {
  for (const item of schedules.values()) await item.runtime.dispose()
  schedules.clear()
}

async function applyScheduleEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const item = scheduleFor(key)
  try {
    switch (event.type) {
      case "scheduleNext":
        item.nowMs = event.nowMs
        item.platformAccepted = event.platformAccepted
        await item.runtime.runPromise(
          Effect.provideService(
            scheduleTaskWake({
              earliestBeginSec: event.delayMs / 1000,
              alsoProcessing: event.alsoProcessing,
            }, item.port),
            Clock.Clock,
            item.clock,
          ),
        )
        return "accepted"
      case "cancelWakes":
        await item.runtime.runPromise(cancelTaskWakes(item.port))
        return "accepted"
      case "recordWake":
        await item.runtime.runPromise(recordTaskWake({
          kind: wakeKindToBridge[event.kind],
          firedAtMs: event.nowMs,
        }, event.remotePushEnabled))
        return "accepted"
      default: {
        const unreachable: never = event
        return unreachable
      }
    }
  } catch {
    return "refused"
  }
}

export const driver: Driver<TaskSchedule> & { [Symbol.asyncDispose](): Promise<void> } = {
  reset: () => releaseSchedules(),
  dispatch: applyScheduleEvent,
  async receive(key, raw) {
    try {
      await scheduleFor(key).runtime.runPromise(receiveTaskScheduleEvent(raw))
      return "accepted"
    } catch {
      return "refused"
    }
  },
  observe: (key) => scheduleFor(key).runtime.runPromise(currentTaskSchedule()),
  [Symbol.asyncDispose]: () => releaseSchedules(),
}

export const options: Options<TaskSchedule> = { keys: ["a", "b"] }

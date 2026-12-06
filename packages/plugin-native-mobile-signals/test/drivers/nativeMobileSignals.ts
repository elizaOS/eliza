// spec/nativeMobileSignals/index.md, "Story: Observe only the mobile signals I have authorized"; spec/nativeMobileSignals/index.md, "A signal is published only by the current monitor and for a permitted source"
import { ManagedRuntime } from "effect"
import type { Driver, Options } from "../../gen/nativeMobileSignals.conformance.ts"
import type { Event, MobileMonitor } from "../../gen/nativeMobileSignals.ts"
import {
  currentMobileMonitor,
  mobileSignalsMachine,
  receiveMobileMonitorEvent,
  startMobileMonitor,
  stopMobileMonitor,
  type MobileSignalsPlugin,
} from "../../src/index.vibe"

interface MonitorSlot {
  readonly runtime: ReturnType<typeof makeRuntime>
  supported: boolean
  readonly port: MobileSignalsPlugin
}

function makeRuntime() {
  return ManagedRuntime.make(mobileSignalsMachine())
}

function makeSlot(): MonitorSlot {
  const slot: MonitorSlot = {
    runtime: makeRuntime(),
    supported: true,
    port: {
      checkPermissions: () => Promise.reject(new Error("unused")),
      requestPermissions: () => Promise.reject(new Error("unused")),
      openSettings: () => Promise.resolve({ opened: false, target: "app", actualTarget: "app", reason: null }),
      presentScreenTimeReport: () => Promise.resolve({ presented: false, reason: null }),
      startMonitoring: () => Promise.resolve({
        enabled: slot.supported,
        supported: slot.supported,
        platform: "ios",
        snapshot: null,
        healthSnapshot: null,
      }),
      stopMonitoring: () => Promise.resolve({ stopped: true }),
      getSnapshot: () => Promise.resolve({ supported: slot.supported, snapshot: null, healthSnapshot: null }),
      scheduleBackgroundRefresh: () => Promise.resolve({ scheduled: false }),
      cancelBackgroundRefresh: () => Promise.resolve({ cancelled: false }),
      addListener: () => Promise.resolve({ remove: () => Promise.resolve(undefined) }),
      removeAllListeners: () => Promise.resolve(undefined),
    },
  }
  return slot
}

const monitors = new Map<string, MonitorSlot>()

function monitorOf(key: string): MonitorSlot {
  const existing = monitors.get(key)
  if (existing !== undefined) return existing
  const created = makeSlot()
  monitors.set(key, created)
  return created
}

async function dispatchEvent(key: string, event: Event): Promise<"accepted" | "refused"> {
  const slot = monitorOf(key)
  try {
    switch (event.type) {
      case "startMonitoring":
        slot.supported = event.supported
        await slot.runtime.runPromise(startMobileMonitor(slot.port))
        return "accepted"
      case "stopMonitoring":
        await slot.runtime.runPromise(stopMobileMonitor(slot.port))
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

export const driver: Driver<MobileMonitor> & { [Symbol.asyncDispose](): Promise<void> } = {
  async reset() {
    for (const slot of monitors.values()) await slot.runtime.dispose()
    monitors.clear()
  },
  dispatch: (key, event) => dispatchEvent(key, event),
  async receive(key, raw) {
    const slot = monitorOf(key)
    try {
      await slot.runtime.runPromise(receiveMobileMonitorEvent(raw))
      return "accepted"
    } catch {
      return "refused"
    }
  },
  async observe(key) {
    const slot = monitorOf(key)
    return await slot.runtime.runPromise(currentMobileMonitor())
  },
  async [Symbol.asyncDispose]() {
    for (const slot of monitors.values()) await slot.runtime.dispose()
    monitors.clear()
  },
}

export const options: Options<MobileMonitor> = { keys: ["a", "b"] }

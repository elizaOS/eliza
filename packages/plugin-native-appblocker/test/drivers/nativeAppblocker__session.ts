// spec/nativeAppblocker/session.md, "Story: Track an active app block session from start through unblock or expiry"
import type { Driver } from "../../gen/nativeAppblocker__session.conformance.ts"
import {
  createAppBlockerController,
  type AppBlockerController,
  type AppBlockerPlugin,
  type AppBlockerStatus,
} from "../../src/index.vibe"

interface DrivenSlot {
  granted: boolean
  readonly controller: AppBlockerController
}

let slots = new Map<string, DrivenSlot>()

function makePort(slot: { granted: boolean }): AppBlockerPlugin {
  let active = false
  let blocked: string[] = []
  const status = (): AppBlockerStatus => ({
    status: active ? "active" : "inactive",
    available: slot.granted,
    active,
    platform: "android",
    engine: slot.granted ? "usage-stats-overlay" : "none",
    capabilities: {
      canSelectApps: slot.granted,
      canBlockApps: slot.granted,
      canScheduleTimedBlocks: slot.granted,
      canUnblockEarly: slot.granted,
      requiresFamilyControls: false,
      requiresUsageAccess: true,
      requiresOverlay: true,
    },
    blockedCount: blocked.length,
    blockedPackageNames: [...blocked],
    endsAt: null,
    permissionStatus: slot.granted ? "granted" : "denied",
    canRequest: !slot.granted,
    canOpenSettings: true,
    settingsTarget: "usageAccess",
  })
  return {
    checkPermissions() {
      return Promise.resolve({
        status: slot.granted ? "granted" : "denied",
        canRequest: !slot.granted,
        canOpenSettings: true,
        settingsTarget: "usageAccess",
        engine: slot.granted ? "usage-stats-overlay" : "none",
        capabilities: status().capabilities,
      })
    },
    requestPermissions() {
      return this.checkPermissions()
    },
    getInstalledApps() {
      return Promise.resolve({ apps: [] })
    },
    selectApps() {
      return Promise.resolve({ apps: [], cancelled: false })
    },
    blockApps(options) {
      if (!slot.granted) return Promise.resolve({ success: false, endsAt: null, blockedCount: 0 })
      blocked = [...(options.packageNames ?? [])]
      active = blocked.length > 0
      return Promise.resolve({ success: active, endsAt: null, blockedCount: blocked.length })
    },
    unblockApps() {
      active = false
      blocked = []
      return Promise.resolve({ success: true })
    },
    getStatus() {
      return Promise.resolve(status())
    },
  }
}

function slotFor(key: string): DrivenSlot {
  let slot = slots.get(key)
  if (!slot) {
    const holder = { granted: false }
    slot = {
      get granted() {
        return holder.granted
      },
      set granted(value: boolean) {
        holder.granted = value
      },
      controller: createAppBlockerController(makePort(holder)),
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
      case "startAppBlockSession": {
        slot.granted = event.granted
        if (event.deadlineMs < 0) return "refused"
        if (event.deadlineMs !== 0 && event.deadlineMs <= event.nowMs) return "refused"
        const packageNames = Array.from({ length: Math.max(0, event.selectedCount) }, (_, i) => `com.example.app${i}`)
        const durationMinutes = event.deadlineMs === 0 ? null : (event.deadlineMs - event.nowMs) / 60000
        const ok = await slot.controller.startBlock({ packageNames, durationMinutes }, event.nowMs)
        return ok ? "accepted" : "refused"
      }
      case "stopAppBlockSession":
        return (await slot.controller.stopBlock()) ? "accepted" : "refused"
      case "expireAppBlockSession":
        return (await slot.controller.expireIfDue(event.nowMs)) ? "accepted" : "refused"
    }
  },
  observe(key) {
    return slotFor(key).controller.state()
  },
}

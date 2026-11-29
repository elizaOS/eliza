// spec/nativeDesktop/index.md, "Story: Manage desktop tray, shortcuts, window state, and notifications safely"
import type { Driver } from "../../gen/nativeDesktop.conformance.ts"
import { DesktopWeb } from "../../src/index.vibe"

interface DrivenDesktop {
  readonly web: DesktopWeb
  readonly shortcutIds: string[]
  readonly notificationIds: string[]
  shortcutSeq: number
}

let slots = new Map<string, DrivenDesktop>()

function slotFor(key: string): DrivenDesktop {
  let slot = slots.get(key)
  if (!slot) {
    slot = { web: new DesktopWeb(), shortcutIds: [], notificationIds: [], shortcutSeq: 0 }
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
    const beforeGen = slot.web.getState().generation
    switch (event.type) {
      case "createTray":
        await slot.web.createTray({ icon: "tray.png" })
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      case "destroyTray":
        await slot.web.destroyTray()
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      case "registerShortcut": {
        slot.shortcutSeq += 1
        const id = `sc-${slot.shortcutSeq}`
        const res = await slot.web.registerShortcut({ id, accelerator: `Cmd+${slot.shortcutSeq}` })
        if (res.registered) {
          slot.shortcutIds.push(id)
          return "accepted"
        }
        return "refused"
      }
      case "unregisterShortcut": {
        const id = slot.shortcutIds.pop()
        if (!id) return "refused"
        await slot.web.unregisterShortcut({ id })
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      }
      case "setAutoLaunch":
        await slot.web.setAutoLaunch({ enabled: event.autoLaunch })
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      case "minimizeWindow":
        await slot.web.minimizeWindow()
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      case "maximizeWindow":
        await slot.web.maximizeWindow()
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      case "unmaximizeWindow":
        await slot.web.unmaximizeWindow()
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      case "setWindowVisibility":
        if (event.visible) await slot.web.showWindow()
        else await slot.web.hideWindow()
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      case "setWindowOpacity":
        try {
          await slot.web.setOpacity({ opacity: event.opacityHundredths / 100 })
          return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
        } catch {
          return "refused"
        }
      case "setFullscreen":
        await slot.web.setFullscreen({ flag: event.flag })
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      case "showNotification":
        try {
          const res = await slot.web.showNotification({ title: "Alert" })
          slot.notificationIds.push(res.id)
          return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
        } catch {
          return "refused"
        }
      case "closeNotification": {
        const id = slot.notificationIds.pop()
        if (!id) return "refused"
        await slot.web.closeNotification({ id })
        return slot.web.getState().generation > beforeGen ? "accepted" : "refused"
      }
    }
  },
  observe(key) {
    return slotFor(key).web.getState()
  },
}

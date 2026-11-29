// spec/nativeCanvas/session.md, "Story: Manage canvas lifecycle, attachment, layers, and touch routing"
import type { Driver } from "../../gen/nativeCanvas__session.conformance.ts"
import { CanvasWeb } from "../../src/index.vibe"

interface DrivenCanvas {
  readonly web: CanvasWeb
  canvasId: string | null
  readonly extraLayerIds: string[]
}

let slots = new Map<string, DrivenCanvas>()

function slotFor(key: string): DrivenCanvas {
  let slot = slots.get(key)
  if (!slot) {
    slot = { web: new CanvasWeb(), canvasId: null, extraLayerIds: [] }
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
      case "createCanvasSession": {
        if (slot.canvasId !== null) return "refused"
        try {
          const { canvasId } = await slot.web.create({ size: { width: event.widthPx, height: event.heightPx } })
          slot.canvasId = canvasId
          return "accepted"
        } catch {
          return "refused"
        }
      }
      case "attachCanvasSession": {
        if (slot.canvasId === null) return "refused"
        try {
          await slot.web.attach({ canvasId: slot.canvasId, element: {} as HTMLElement })
          return "accepted"
        } catch {
          return "refused"
        }
      }
      case "detachCanvasSession": {
        if (slot.canvasId === null) return "refused"
        try {
          await slot.web.detach({ canvasId: slot.canvasId })
          return "accepted"
        } catch {
          return "refused"
        }
      }
      case "addCanvasLayer": {
        if (slot.canvasId === null) return "refused"
        try {
          const { layerId } = await slot.web.createLayer({
            canvasId: slot.canvasId,
            layer: { name: "Layer", visible: true, opacity: 1, zIndex: slot.extraLayerIds.length + 1 },
          })
          slot.extraLayerIds.push(layerId)
          return "accepted"
        } catch {
          return "refused"
        }
      }
      case "removeCanvasLayer": {
        if (slot.canvasId === null) return "refused"
        const layerId = slot.extraLayerIds.pop()
        if (!layerId) return "refused"
        try {
          await slot.web.deleteLayer({ canvasId: slot.canvasId, layerId })
          return "accepted"
        } catch {
          return "refused"
        }
      }
      case "destroyCanvasSession": {
        if (slot.canvasId === null) return "refused"
        const id = slot.canvasId
        await slot.web.destroy({ canvasId: id })
        slot.canvasId = null
        slot.extraLayerIds.length = 0
        return "accepted"
      }
    }
  },
  observe(key) {
    return slotFor(key).web.getSessionState()
  },
}

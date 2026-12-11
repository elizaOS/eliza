// spec/vision/index.md, "Story: Control which of my visual sources the assistant can use"
import type { Driver } from "../../gen/vision.conformance.ts"
import type { Event, VisionState } from "../../gen/vision.ts"
import { VisionService } from "../../src/index.vibe"

const services = new Map<string, VisionService>()

function serviceFor(key: string): VisionService {
  const existing = services.get(key)
  if (existing !== undefined) return existing
  const created = new VisionService()
  services.set(key, created)
  return created
}

export const driver: Driver<VisionState> = {
  async reset() {
    for (const service of services.values()) {
      await service.stop()
    }
    services.clear()
  },
  async dispatch(key: string, event: Event) {
    const service = serviceFor(key)
    try {
      if (event.type === "configureVision") {
        await service.configure({
          mode: event.mode,
          cameraConnected: event.cameraConnected,
          screenConnected: event.screenConnected,
          protectedScreen: event.protectedScreen,
          revision: event.revision,
        })
        return "accepted"
      }
      if (event.type === "requestCapture") {
        await service.requestCapture({
          captureId: event.captureId,
          source: event.source,
          purpose: event.purpose,
          includeImage: event.includeImage,
        })
        return "accepted"
      }
      if (event.type === "acceptCameraOrScreen") {
        await service.acceptCapture({
          captureId: event.captureId,
          source: event.source,
          revision: event.revision,
          frameRef: event.frameRef,
        })
        return "accepted"
      }
      if (event.type === "failCapture") {
        await service.failCapture({
          captureId: event.captureId,
          revision: event.revision,
        })
        return "accepted"
      }
      if (event.type === "retireCapture") {
        await service.retireCapture({
          captureId: event.captureId,
          revision: event.revision,
        })
        return "accepted"
      }
      return "refused"
    } catch {
      return "refused"
    }
  },
  async receive(key: string, raw: unknown) {
    const service = serviceFor(key)
    try {
      await service.receive(raw)
      return "accepted"
    } catch {
      return "refused"
    }
  },
  observe(key: string) {
    return serviceFor(key).state()
  },
}

export const options = { keys: ["device-a", "device-b"] }

// spec/vision/index.md, "Story: Control which of my visual sources the assistant can use"
import type { Driver } from "../../gen/vision.conformance.ts"
import type { Event, VisionState } from "../../gen/vision.ts"
import { VisionService } from "../../src/index.vibe"

const services = new Map<string, VisionService>()

function serviceFor(key: string): VisionService {
  let service = services.get(key)
  if (!service) {
    service = new VisionService()
    services.set(key, service)
  }
  return service
}

export const driver: Driver<VisionState> = {
  async reset() {
    for (const service of services.values()) {
      await service.stop()
    }
    services.clear()
  },
  dispatch(key: string, event: Event) {
    const service = serviceFor(key)
    let ok = false
    if (event.type === "configureVision") {
      ok = service.configureVision({
        mode: event.mode,
        cameraConnected: event.cameraConnected,
        screenConnected: event.screenConnected,
        protectedScreen: event.protectedScreen,
        revision: event.revision,
      })
    } else if (event.type === "requestCapture") {
      ok = service.requestVisionCapture({
        captureId: event.captureId,
        source: event.source,
        purpose: event.purpose,
        includeImage: event.includeImage,
      })
    } else if (event.type === "acceptCameraOrScreen") {
      ok = service.acceptVisionCapture({
        captureId: event.captureId,
        source: event.source,
        revision: event.revision,
        frameRef: event.frameRef,
      })
    } else if (event.type === "failCapture") {
      ok = service.failVisionCapture(event.captureId, event.revision)
    } else if (event.type === "retireCapture") {
      ok = service.retireVisionCapture(event.captureId, event.revision)
    }
    return Promise.resolve(ok ? "accepted" : "refused")
  },
  observe(key: string): Promise<VisionState> {
    return Promise.resolve(serviceFor(key).getCaptureController().getState())
  },
}

export const options = { keys: ["vision-a", "vision-b"] }

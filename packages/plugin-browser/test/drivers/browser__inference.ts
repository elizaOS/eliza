// spec/browser/inference.md, "Story: Send each model call through my account's route with private text removed, and drop stale results"
import type { Driver } from "../../gen/browser__inference.conformance.ts"
import type { Event, Inference } from "../../gen/browser__inference.ts"
import { BrowserService } from "../../src/index.vibe"

const services = new Map<string, BrowserService>()

function serviceFor(key: string): BrowserService {
  const existing = services.get(key)
  if (existing !== undefined) return existing
  const created = new BrowserService()
  services.set(key, created)
  return created
}

export const driver: Driver<Inference> = {
  async reset() {
    for (const svc of services.values()) {
      await svc.stop()
    }
    services.clear()
  },
  async dispatch(key: string, event: Event) {
    const inference = serviceFor(key).inference
    let ok = false
    switch (event.type) {
      case "prepareInference":
        ok = await inference.prepareInference(event.bodyId, event.accountRoute, event.content)
        break
      case "sendInference":
        ok = await inference.sendInference()
        break
      case "finishQuotaWait":
        ok = await inference.finishQuotaWait()
        break
      case "stopInference":
        ok = await inference.stopInference()
        break
      case "reportInference":
        ok = await inference.reportInference(event.reply, event.waitAcceptable, event.lookCurrent)
        break
    }
    return ok ? "accepted" : "refused"
  },
  async observe(key: string): Promise<Inference> {
    return serviceFor(key).inference.snapshot()
  },
}

export const options = { keys: ["call-a", "call-b"] }

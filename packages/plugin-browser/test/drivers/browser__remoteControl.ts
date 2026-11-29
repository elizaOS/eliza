// spec/browser/remoteControl.md, "Story: Run a command on the paired device browser and report only a verified result"
import type { Driver } from "../../gen/browser__remoteControl.conformance.ts"
import type { Event, RemoteBrowser } from "../../gen/browser__remoteControl.ts"
import { BrowserService } from "../../src/index.vibe"

const services = new Map<string, BrowserService>()

function serviceFor(key: string): BrowserService {
  const existing = services.get(key)
  if (existing !== undefined) return existing
  const created = new BrowserService()
  services.set(key, created)
  return created
}

export const driver: Driver<RemoteBrowser> = {
  async reset() {
    for (const svc of services.values()) {
      await svc.stop()
    }
    services.clear()
  },
  async dispatch(key: string, event: Event) {
    const remote = serviceFor(key).remoteControl
    let ok = false
    switch (event.type) {
      case "pairDevice":
        ok = await remote.pairDevice(event.revision)
        break
      case "revokeDevice":
        ok = await remote.revokeDevice()
        break
      case "dispatchCommand":
        ok = await remote.dispatchCommand(event.revision)
        break
      case "acknowledgeEnqueue":
        ok = await remote.acknowledgeEnqueue(event.persisted)
        break
      case "recoverPendingEnqueue":
        ok = await remote.recoverPendingEnqueue()
        break
      case "observeStart":
        ok = await remote.observeStart(event.verified)
        break
      case "observeResult":
        ok = await remote.observeResult({
          reported: event.reported,
          envelopeVerified: event.envelopeVerified,
          httpOk: event.httpOk,
          bodyParsed: event.bodyParsed,
        })
        break
    }
    return ok ? "accepted" : "refused"
  },
  async observe(key: string): Promise<RemoteBrowser> {
    return serviceFor(key).remoteControl.snapshot()
  },
}

export const options = { keys: ["device-a", "device-b"] }

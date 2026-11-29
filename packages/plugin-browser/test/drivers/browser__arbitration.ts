// spec/browser/arbitration.md, "Story: Keep task binding authority on its original browser"
import type { Driver } from "../../gen/browser__arbitration.conformance.ts"
import type { BrowserArbitration, Event } from "../../gen/browser__arbitration.ts"
import { BrowserService } from "../../src/index.vibe"

const services = new Map<string, BrowserService>()

function serviceFor(key: string): BrowserService {
  const existing = services.get(key)
  if (existing !== undefined) return existing
  const created = new BrowserService()
  services.set(key, created)
  return created
}

export const driver: Driver<BrowserArbitration> = {
  async reset() {
    for (const svc of services.values()) {
      await svc.stop()
    }
    services.clear()
  },
  async dispatch(key: string, event: Event) {
    const arbitration = serviceFor(key).arbitration
    let ok = false
    switch (event.type) {
      case "beginBind":
        ok = await arbitration.beginBind(event.epoch)
        break
      case "choosePeer":
        ok = await arbitration.choosePeer(event.active)
        break
      case "finishBind":
        ok = await arbitration.finishBind(event.peerAccepted)
        break
      case "otherBind":
        ok = await arbitration.otherBind(event.competitor)
        break
      case "revokeBrowser":
        ok = await arbitration.revokeBrowser(event.epoch)
        break
      case "stopTargets":
        ok = await arbitration.stopTargets()
        break
    }
    return ok ? "accepted" : "refused"
  },
  async observe(key: string): Promise<BrowserArbitration> {
    return serviceFor(key).arbitration.snapshot()
  },
}

export const options = { keys: ["task-a", "task-b"] }

// spec/browser/websiteGoal.md, "Story: Preserve a checked answer while honoring the task's completion and ownership fences"
import type { Driver } from "../../gen/browser__websiteGoal.conformance.ts"
import type { Event, WebsiteResult } from "../../gen/browser__websiteGoal.ts"
import { BrowserService } from "../../src/index.vibe"

const services = new Map<string, BrowserService>()

function serviceFor(key: string): BrowserService {
  const existing = services.get(key)
  if (existing !== undefined) return existing
  const created = new BrowserService()
  services.set(key, created)
  return created
}

export const driver: Driver<WebsiteResult> = {
  async reset() {
    for (const svc of services.values()) {
      await svc.stop()
    }
    services.clear()
  },
  async dispatch(key: string, event: Event) {
    const goal = serviceFor(key).websiteGoal
    let ok = false
    switch (event.type) {
      case "saveReading":
        ok = await goal.saveReading(event.reading, event.clock, event.ownerCurrent)
        break
      case "completeReading":
        ok = await goal.completeReading(event.ownerCurrent, event.unresolved)
        break
      case "sweepReading":
        ok = await goal.sweepReading(event.clock)
        break
    }
    return ok ? "accepted" : "refused"
  },
  async observe(key: string): Promise<WebsiteResult> {
    return serviceFor(key).websiteGoal.snapshot()
  },
}

export const options = { keys: ["goal-a", "goal-b"] }

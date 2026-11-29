// spec/browser/clipboardLease.md, "Story: A copied credential is erased by the command that wrote it"
import type { Driver } from "../../gen/browser__clipboardLease.conformance.ts"
import type { ClipboardLease, Event } from "../../gen/browser__clipboardLease.ts"
import { BrowserService } from "../../src/index.vibe"

const services = new Map<string, BrowserService>()

function serviceFor(key: string): BrowserService {
  const existing = services.get(key)
  if (existing !== undefined) return existing
  const created = new BrowserService()
  services.set(key, created)
  return created
}

export const driver: Driver<ClipboardLease> = {
  async reset() {
    for (const svc of services.values()) {
      await svc.stop()
    }
    services.clear()
  },
  async dispatch(key: string, event: Event) {
    const lease = serviceFor(key).clipboardLease
    let ok = false
    switch (event.type) {
      case "admitLease":
        ok = await lease.admitLease()
        break
      case "switchBackend":
        ok = await lease.switchBackend(event.port)
        break
      case "copyNewer":
        ok = await lease.copyNewer()
        break
      case "removeExecutable":
        ok = await lease.removeExecutable()
        break
      case "finishLease":
        ok = await lease.finishLease()
        break
    }
    return ok ? "accepted" : "refused"
  },
  async observe(key: string): Promise<ClipboardLease> {
    return serviceFor(key).clipboardLease.snapshot()
  },
}

export const options = { keys: ["lease-a", "lease-b"] }

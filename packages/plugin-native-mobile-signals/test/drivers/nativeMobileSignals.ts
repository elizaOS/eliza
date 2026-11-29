// spec/nativeMobileSignals/index.md, "Story: Observe only the mobile signals I have authorized"
import type { Driver } from "../../gen/nativeMobileSignals.conformance.ts"
import { MobileSignalsWeb } from "../../src/index.vibe"

let clients = new Map<string, MobileSignalsWeb>()

function clientFor(key: string): MobileSignalsWeb {
  let client = clients.get(key)
  if (!client) {
    client = new MobileSignalsWeb()
    clients.set(key, client)
  }
  return client
}

export const driver: Driver = {
  async reset() {
    for (const client of clients.values()) await client.stopMonitoring()
    clients = new Map()
  },
  async dispatch(key, event) {
    const client = clientFor(key)
    const before = client.getMonitorSpecState()
    switch (event.type) {
      case "startMonitoring": {
        if (before.running) return "refused"
        const res = await client.startMonitoring({ supported: event.supported, emitInitial: false })
        return res.enabled ? "accepted" : "refused"
      }
      case "stopMonitoring": {
        if (!before.running) return "refused"
        await client.stopMonitoring()
        return "accepted"
      }
    }
  },
  observe(key) {
    return clientFor(key).getMonitorSpecState()
  },
}

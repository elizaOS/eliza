// spec/elizaCloud/index.md, "Story: Read account state and use Cloud under my current connection"
import type { IAgentRuntime, UUID } from "@elizaos/core"
import type { Driver } from "../../gen/elizaCloud.conformance.ts"
import type { CloudView, Event } from "../../gen/elizaCloud.ts"
import { CloudAuthService } from "../../src/index.vibe"

const stubRuntime = {
  agentId: "00000000-0000-0000-0000-000000000001" as UUID,
  getSetting: () => undefined,
  getService: () => null,
} as unknown as IAgentRuntime

const instances = new Map<string, CloudAuthService>()

function forKey(key: string): CloudAuthService {
  let svc = instances.get(key)
  if (!svc) {
    svc = new CloudAuthService(stubRuntime)
    instances.set(key, svc)
  }
  return svc
}

export const driver: Driver = {
  reset() {
    instances.clear()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const svc = forKey(key)
    if (event.type === "attachCloud") {
      const res = svc.attachSession(event.accountId, event.originId, event.accountId, {
        epoch: event.epoch,
        originAllowed: event.originAllowed,
      })
      return Promise.resolve(res.accepted ? "accepted" : "refused")
    }
    if (event.type === "observeCloud") {
      const res = svc.recordObservation(event.observation, {
        accountId: event.accountId,
        originId: event.originId,
        epoch: event.epoch,
      })
      return Promise.resolve(res.accepted ? "accepted" : "refused")
    }
    const res = svc.disconnectChecked()
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<CloudView> {
    const svc = forKey(key)
    const view = svc.getView()
    const authed = svc.isAuthenticated()
    if ((view.link.accountId !== "") !== authed) {
      return Promise.reject(new Error(`CloudAuthService.isAuthenticated() diverged from view: ${authed}`))
    }
    return Promise.resolve(view)
  },
}

export const options = { keys: ["a", "b"] }

// spec/elizaCloud/delegation.md, "Story: Gate managed Google delegation and gateway relay on owner consent"
import type { IAgentRuntime, UUID } from "@elizaos/core"
import type { Driver } from "../../gen/elizaCloud__delegation.conformance.ts"
import type { DelegationRelayState, Event } from "../../gen/elizaCloud__delegation.ts"
import { CloudGoogleDelegationService } from "../../src/index.vibe"

const stubRuntime = {
  agentId: "00000000-0000-0000-0000-000000000001" as UUID,
  getSetting: () => undefined,
  getService: () => null,
} as unknown as IAgentRuntime

const instances = new Map<string, CloudGoogleDelegationService>()

function forKey(key: string): CloudGoogleDelegationService {
  let svc = instances.get(key)
  if (!svc) {
    svc = new CloudGoogleDelegationService(stubRuntime)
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
    if (event.type === "connectDelegation") {
      const res = svc.connect(event.accountId, event.gmailConsent, event.calendarConsent, event.epoch)
      return Promise.resolve(res.accepted ? "accepted" : "refused")
    }
    if (event.type === "updateConsent") {
      const res = svc.setConsent(event.gmailConsent, event.calendarConsent)
      return Promise.resolve(res.accepted ? "accepted" : "refused")
    }
    if (event.type === "activateRelay") {
      const res = svc.activateRelay()
      return Promise.resolve(res.accepted ? "accepted" : "refused")
    }
    const res = svc.disconnectChecked()
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<DelegationRelayState> {
    const svc = forKey(key)
    const state = svc.getState()
    const canMutateGmail = svc.canExecute("gmail", true)
    const canMutateCalendar = svc.canExecute("calendar", true)
    if (canMutateGmail !== (state.connected && state.gmailConsent)) {
      return Promise.reject(new Error("canExecute('gmail', true) diverged from delegation state"))
    }
    if (canMutateCalendar !== (state.connected && state.calendarConsent)) {
      return Promise.reject(new Error("canExecute('calendar', true) diverged from delegation state"))
    }
    return Promise.resolve(state)
  },
}

export const options = { keys: ["a", "b"] }

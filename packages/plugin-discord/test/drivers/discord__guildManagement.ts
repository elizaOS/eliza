// spec/discord/guildManagement.md, "Owner pairing is rate limited and fails closed without a backend verifier"
import type { Driver } from "../../gen/discord__guildManagement.conformance.ts"
import type { Event, PairingGateState } from "../../gen/discord__guildManagement.ts"
import {
  getPairingGateState,
  resetPairRateLimitStateForTesting,
  stepPairingGateMachine,
} from "../../src/index.vibe"

export const driver: Driver = {
  reset() {
    resetPairRateLimitStateForTesting()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const res = stepPairingGateMachine(key, event)
    return Promise.resolve(res.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<PairingGateState> {
    return Promise.resolve(getPairingGateState(key))
  },
}

export const options = { keys: ["a", "b"] }

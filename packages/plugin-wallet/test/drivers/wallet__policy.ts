// spec/wallet/policy.md, "Story: Enforce spend policy, slippage limits, and a tamper-evident audit chain"
import type { Driver, Options } from "../../gen/wallet__policy.conformance.ts";
import type { PolicyState } from "../../gen/wallet__policy.ts";
import { SpendingPolicy } from "../../src/index.vibe";

const policies = new Map<string, SpendingPolicy>();

function policyOf(key: string): SpendingPolicy {
  const existing = policies.get(key);
  if (existing !== undefined) return existing;
  const created = new SpendingPolicy();
  policies.set(key, created);
  return created;
}

export const driver: Driver<PolicyState> = {
  reset() {
    policies.clear();
  },
  dispatch(key, event) {
    const policy = policyOf(key);
    let accepted: boolean;
    switch (event.type) {
      case "recordSpend":
        accepted = policy.evaluateAndRecord({
          actor: "owner",
          actionName: "TRADE",
          amount: event.amount,
          slippageBps: event.slippageBps,
        }).allowed;
        break;
      case "resetDailyWindow":
        accepted = policy.tryResetDaily("owner").accepted;
        break;
      case "pausePolicy":
        accepted = policy.tryPause("owner").accepted;
        break;
      case "resumePolicy":
        accepted = policy.tryResume("owner").accepted;
        break;
      default: {
        const unreachable: never = event;
        return unreachable;
      }
    }
    if (!policy.audit.verify()) {
      throw new Error("SpendingPolicy audit chain failed tamper verification");
    }
    return accepted ? "accepted" : "refused";
  },
  observe: (key) => policyOf(key).status(),
};

export const options: Options<PolicyState> = { keys: ["default", "trading"] };

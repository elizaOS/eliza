// spec/slack/security.md, "Story: Reject forged, stale, or replayed Slack webhooks and untrusted inbound Slack file downloads"
import type { Driver, Options } from "../../gen/slack__security.conformance.ts"
import type { Event, SlackReplayGuard } from "../../gen/slack__security.ts"
import { SlackWebhookReplayGuard } from "../../src/index.vibe"

const guards = new Map<string, SlackWebhookReplayGuard>()

function forKey(key: string): SlackWebhookReplayGuard {
  const existing = guards.get(key)
  if (existing !== undefined) return existing
  const created = new SlackWebhookReplayGuard()
  guards.set(key, created)
  return created
}

export const driver: Driver = {
  reset() {
    guards.clear()
    return Promise.resolve()
  },
  dispatch(key: string, event: Event) {
    const result = forKey(key).stepGuard(event)
    return Promise.resolve(result.accepted ? "accepted" : "refused")
  },
  observe(key: string): Promise<SlackReplayGuard> {
    return Promise.resolve(forKey(key).getState())
  },
}

export const options: Options = { keys: ["a", "b"] }

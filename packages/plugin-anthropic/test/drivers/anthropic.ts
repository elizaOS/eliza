// spec/anthropic/index.md, "Completion follows the provider terminal reason"
import type { Driver, Options } from "../../gen/anthropic.conformance.ts"
import type { AnthropicRun, Event } from "../../gen/anthropic.ts"
import { createAnthropicSession, type AnthropicRunSession } from "../../src/index.vibe"

const anthropicPool = new Map<string, AnthropicRunSession>()

const getAnthropic = (id: string): AnthropicRunSession => {
  let item = anthropicPool.get(id)
  if (!item) {
    item = createAnthropicSession()
    anthropicPool.set(id, item)
  }
  return item
}

export const options: Options<AnthropicRun> = { keys: ["req-a", "req-b"] }

export const driver: Driver<AnthropicRun> = {
  observe: (id) => getAnthropic(id).observe(),
  dispatch: (id, ev: Event) => getAnthropic(id).dispatch(ev),
  reset: async () => {
    const prev = Array.from(anthropicPool.values())
    anthropicPool.clear()
    for (const s of prev) await s.dispose()
  },
}

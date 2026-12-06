// spec/anthropic/index.md, "Completion follows the provider terminal reason"
import type { Driver, Options } from "../../gen/anthropic.conformance.ts"
import type { AnthropicRun, Event } from "../../gen/anthropic.ts"
import { createAnthropicSession, type AnthropicRunSession } from "../../src/index.vibe"

const sessions = new Map<string, AnthropicRunSession>()

function sessionFor(key: string): AnthropicRunSession {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = createAnthropicSession()
  sessions.set(key, created)
  return created
}

export const driver: Driver<AnthropicRun> = {
  async reset() {
    const active = [...sessions.values()]
    sessions.clear()
    await Promise.all(active.map((session) => session.dispose()))
  },
  dispatch(key: string, event: Event) {
    return sessionFor(key).dispatch(event)
  },
  observe(key: string): Promise<AnthropicRun> {
    return sessionFor(key).observe()
  },
}

export const options: Options<AnthropicRun> = { keys: ["req-a", "req-b"] }

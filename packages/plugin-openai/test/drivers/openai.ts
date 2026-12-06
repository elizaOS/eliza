// spec/openai/index.md, "An attempt can change upstream only before publishing any output"
import type { Driver, Options } from "../../gen/openai.conformance.ts"
import type { Event, OpenAiRun } from "../../gen/openai.ts"
import { createOpenAiSession, type OpenAiRunSession } from "../../src/index.vibe"

const sessions = new Map<string, OpenAiRunSession>()

function sessionFor(key: string): OpenAiRunSession {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = createOpenAiSession()
  sessions.set(key, created)
  return created
}

export const driver: Driver<OpenAiRun> = {
  async reset() {
    const active = [...sessions.values()]
    sessions.clear()
    await Promise.all(active.map((session) => session.dispose()))
  },
  dispatch(key: string, event: Event) {
    return sessionFor(key).dispatch(event)
  },
  observe(key: string): Promise<OpenAiRun> {
    return sessionFor(key).observe()
  },
}

export const options: Options<OpenAiRun> = { keys: ["req-a", "req-b"] }

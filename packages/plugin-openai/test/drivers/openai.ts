// spec/openai/index.md, "An attempt can change upstream only before publishing any output"
import type { Driver, Options } from "../../gen/openai.conformance.ts"
import type { Event, OpenAiRun } from "../../gen/openai.ts"
import { createOpenAiSession, type OpenAiRunSession } from "../../src/index.vibe"

const openaiPool = new Map<string, OpenAiRunSession>()

function openAiFor(key: string): OpenAiRunSession {
  const hit = openaiPool.get(key)
  if (hit) return hit
  const next = createOpenAiSession()
  openaiPool.set(key, next)
  return next
}

export const driver: Driver<OpenAiRun> = {
  dispatch(key: string, event: Event) {
    return openAiFor(key).dispatch(event)
  },
  observe(key: string): Promise<OpenAiRun> {
    return openAiFor(key).observe()
  },
  async reset() {
    await Promise.all([...openaiPool.values()].map((entry) => entry.dispose()))
    openaiPool.clear()
  },
}

export const options: Options<OpenAiRun> = { keys: ["req-a", "req-b"] }

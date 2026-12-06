// spec/embeddings/index.md, "A failed primary can use a configured fallback once"
import type { Driver, Options } from "../../gen/embeddings.conformance.ts"
import type { EmbeddingRun, Event } from "../../gen/embeddings.ts"
import { createEmbeddingSession, type EmbeddingRunSession } from "../../src/index.vibe"

const sessions = new Map<string, EmbeddingRunSession>()

function sessionFor(key: string): EmbeddingRunSession {
  const existing = sessions.get(key)
  if (existing !== undefined) return existing
  const created = createEmbeddingSession()
  sessions.set(key, created)
  return created
}

export const driver: Driver<EmbeddingRun> = {
  async reset() {
    const active = [...sessions.values()]
    sessions.clear()
    await Promise.all(active.map((session) => session.dispose()))
  },
  dispatch(key: string, event: Event) {
    return sessionFor(key).dispatch(event)
  },
  observe(key: string): Promise<EmbeddingRun> {
    return sessionFor(key).observe()
  },
}

export const options: Options<EmbeddingRun> = { keys: ["req-a", "req-b"] }

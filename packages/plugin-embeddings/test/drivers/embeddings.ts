// spec/embeddings/index.md, "A failed primary can use a configured fallback once"
import type { Driver, Options } from "../../gen/embeddings.conformance.ts"
import type { EmbeddingRun, Event } from "../../gen/embeddings.ts"
import { createEmbeddingSession, type EmbeddingRunSession } from "../../src/index.vibe"

const embedPool = new Map<string, EmbeddingRunSession>()

function embedSession(name: string): EmbeddingRunSession {
  if (!embedPool.has(name)) embedPool.set(name, createEmbeddingSession())
  return embedPool.get(name)!
}

export const driver: Driver<EmbeddingRun> = {
  async reset() {
    for (const s of embedPool.values()) await s.dispose()
    embedPool.clear()
  },
  observe: (name: string) => embedSession(name).observe(),
  dispatch: (name: string, ev: Event) => embedSession(name).dispatch(ev),
}

export const options: Options<EmbeddingRun> = { keys: ["req-a", "req-b"] }

// spec/relationships/index.md, "Graph mutations preserve tenant isolation and atomic merges eliminate self-edges and duplicate edges"
import type { Driver } from "../../gen/relationships.conformance.ts"
import type { Event, RelationshipGraph } from "../../gen/relationships.ts"
import { Effect } from "effect"
import { RelationshipsService } from "../../src/index.vibe"

const services = new Map<string, RelationshipsService>()

function getOrCreate(key: string): RelationshipsService {
  const existing = services.get(key)
  if (existing) return existing
  const created = new RelationshipsService()
  services.set(key, created)
  return created
}

export const driver: Driver = {
  reset() {
    services.clear()
    return Promise.resolve()
  },
  async dispatch(key: string, event: Event) {
    const service = getOrCreate(key)
    const outcome = await Effect.runPromise(Effect.exit(service.step(event)))
    return outcome._tag === "Success" ? "accepted" : "refused"
  },
  observe(key: string): Promise<RelationshipGraph> {
    return Effect.runPromise(getOrCreate(key).getGraph())
  },
}

export const options = { keys: ["graph-a", "graph-b"] }

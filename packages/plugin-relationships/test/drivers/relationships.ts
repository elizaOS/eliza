// spec/relationships/index.md, "Graph mutations preserve tenant isolation and atomic merges eliminate self-edges and duplicate edges"
import type { Driver } from "../../gen/relationships.conformance.ts"
import type { Event, RelationshipGraph } from "../../gen/relationships.ts"
import { Effect } from "effect"
import { RelationshipsService } from "../../src/index.vibe"

const graphs = new Map<string, RelationshipsService>()

function graphService(key: string): RelationshipsService {
  const existing = graphs.get(key)
  if (existing !== undefined) return existing
  const service = new RelationshipsService()
  graphs.set(key, service)
  return service
}

export const driver: Driver = {
  reset: () => {
    graphs.clear()
    return Promise.resolve()
  },
  async dispatch(key: string, event: Event) {
    const exit = await Effect.runPromise(Effect.exit(graphService(key).step(event)))
    return exit._tag === "Success" ? "accepted" : "refused"
  },
  observe(key: string): Promise<RelationshipGraph> {
    return Effect.runPromise(graphService(key).getGraph())
  },
}

export const options = { keys: ["graph-a", "graph-b"] }

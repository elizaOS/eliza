// spec/assistant/todos.md, "Story: Keep my to-do list as I asked, once"
import type { Driver } from "../../gen/assistant__todos.conformance.ts"
import type { Event, Todos } from "../../gen/assistant__todos.ts"
import { Effect } from "effect"
import { TodosService } from "../../src/index.vibe"

let service = new TodosService()

export const driver: Driver = {
  reset() {
    service = new TodosService()
    return Promise.resolve()
  },
  async dispatch(key: string, event: Event) {
    const outcome = await Effect.runPromise(Effect.exit(service.step(key, event)))
    return outcome._tag === "Success" ? "accepted" : "refused"
  },
  observe(key: string): Promise<Todos> {
    return Effect.runPromise(service.getState(key))
  },
}

export const options = { keys: ["owner-a", "owner-b"] }

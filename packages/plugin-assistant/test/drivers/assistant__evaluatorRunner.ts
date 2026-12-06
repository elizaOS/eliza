// spec/assistant/evaluatorRunner.md, "Story: Prepare the evaluator batch without blocking peer callbacks"; spec/assistant/evaluatorRunner.md, "Story: Apply output in priority order under the original custody"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/assistant__evaluatorRunner.conformance.ts"
import type { Evaluators } from "../../gen/assistant__evaluatorRunner.ts"
import { evaluatorRunnerSession } from "../../src/evaluators/runner.vibe"

type Session = Effect.Success<ReturnType<typeof evaluatorRunnerSession>>

const sessions = new Map<string, Session>()

const sessionFor = (key: string): Session => {
  const found = sessions.get(key)
  if (found !== undefined) return found
  const made = Effect.runSync(evaluatorRunnerSession())
  sessions.set(key, made)
  return made
}

export const driver: Driver<Evaluators> = {
  reset() {
    sessions.clear()
  },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<Evaluators> = { keys: ["runner-a", "runner-b"] }

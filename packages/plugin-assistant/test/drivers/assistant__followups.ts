// spec/assistant/followups.md, "Story: Remind me about approvals I left open, and stop once I answered"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/assistant__followups.conformance.ts"
import type { Followups } from "../../gen/assistant__followups.ts"
import { followupsSession } from "../../src/followups.vibe"

type Session = Effect.Success<ReturnType<typeof followupsSession>>

const sessions = new Map<string, Session>()

const sessionFor = (key: string): Session => {
  const found = sessions.get(key)
  if (found !== undefined) return found
  const made = Effect.runSync(followupsSession())
  sessions.set(key, made)
  return made
}

export const driver: Driver<Followups> = {
  reset() {
    sessions.clear()
  },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<Followups> = { keys: ["followup-a", "followup-b"] }

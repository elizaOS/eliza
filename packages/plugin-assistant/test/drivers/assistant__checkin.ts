// spec/assistant/checkin.md, "Story: Summarize my day only from a real answer"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/assistant__checkin.conformance.ts"
import type { Checkin } from "../../gen/assistant__checkin.ts"
import { checkinSession } from "../../src/checkin.vibe"

type Session = Effect.Success<ReturnType<typeof checkinSession>>

const sessions = new Map<string, Session>()

const sessionFor = (key: string): Session => {
  const found = sessions.get(key)
  if (found !== undefined) return found
  const made = Effect.runSync(checkinSession())
  sessions.set(key, made)
  return made
}

export const driver: Driver<Checkin> = {
  reset() {
    sessions.clear()
  },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<Checkin> = { keys: ["checkin-a", "checkin-b"] }

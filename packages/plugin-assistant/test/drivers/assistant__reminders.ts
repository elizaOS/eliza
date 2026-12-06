// spec/assistant/reminders.md, "Story: Create the reminder I asked for, and only that"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/assistant__reminders.conformance.ts"
import type { ReminderIntent } from "../../gen/assistant__reminders.ts"
import { reminderIntentSession } from "../../src/reminders.vibe"

type Session = Effect.Success<ReturnType<typeof reminderIntentSession>>

const sessions = new Map<string, Session>()

const sessionFor = (key: string): Session => {
  const found = sessions.get(key)
  if (found !== undefined) return found
  const made = Effect.runSync(reminderIntentSession())
  sessions.set(key, made)
  return made
}

export const driver: Driver<ReminderIntent> = {
  reset() {
    sessions.clear()
  },
  dispatch: (key, event) => Effect.runSync(sessionFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(sessionFor(key).state()),
}

export const options: Options<ReminderIntent> = { keys: ["reminder-a", "reminder-b"] }

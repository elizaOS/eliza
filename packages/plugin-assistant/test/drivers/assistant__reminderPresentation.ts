// spec/assistant/reminderPresentation.md, "Story: Carry an exact saved reminder to its delivery"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/assistant__reminderPresentation.conformance.ts"
import type { ReminderAuthority } from "../../gen/assistant__reminderPresentation.ts"
import { reminderPresentationAuthority, type ReminderPresentationAuthority } from "@elizaos/plugin-assistant-client"

const authorities = new Map<string, ReminderPresentationAuthority>()

const authorityFor = (key: string): ReminderPresentationAuthority => {
  const found = authorities.get(key)
  if (found !== undefined) return found
  const made = Effect.runSync(reminderPresentationAuthority())
  authorities.set(key, made)
  return made
}

export const driver: Driver<ReminderAuthority> = {
  reset() {
    authorities.clear()
  },
  dispatch: (key, event) => Effect.runSync(authorityFor(key).step(event)) === undefined ? "refused" : "accepted",
  observe: (key) => Effect.runSync(authorityFor(key).state()),
}

export const options: Options<ReminderAuthority> = { keys: ["pres-a", "pres-b"] }

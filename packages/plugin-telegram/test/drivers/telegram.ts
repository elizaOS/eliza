// spec/telegram/index.md, "Story: Run one Telegram long-poller for each bot credential"
import { Effect } from "effect"
import type { Driver, Options } from "../../gen/telegram.conformance.ts"
import type { Event, TelegramCaller, TelegramPoller } from "../../gen/telegram.ts"
import { createTelegramPollerRegistry } from "../../src/index.vibe"
import { host } from "../../src/senders.auth.vibe"

let registry = createTelegramPollerRegistry()

export const driver: Driver<TelegramPoller> = {
  reset() {
    registry = createTelegramPollerRegistry()
  },
  dispatch(key: string, event: Event, by?: unknown) {
    if ((by as TelegramCaller | undefined) !== "TelegramHost") return "refused"
    return Effect.runSync(registry.step(key, event, host)) ? "accepted" : "refused"
  },
  observe(key: string) {
    return Effect.runSync(registry.state(key))
  },
}

export const options: Options<TelegramPoller> = {
  keys: ["a", "b"],
}

// spec/telegram/index.md, "Story: Run one Telegram long-poller for each bot credential"
import { Telegraf } from "telegraf"
import type { Driver } from "../../gen/telegram.conformance.ts"
import type { Event, TelegramCaller, TelegramPoller } from "../../gen/telegram.ts"
import {
  claimTelegramPollerToken,
  getTelegramPollerState,
  markTelegramPollerConnected,
  markTelegramPollerTerminated,
  markTelegramPollerUpdate,
  releaseTelegramPollerToken,
  resetTelegramPollerLocksForTest,
} from "../../src/index.vibe"

const botsByKey = new Map<string, Telegraf>()

function botFor(key: string): Telegraf {
  const existing = botsByKey.get(key)
  if (existing !== undefined) return existing
  const created = new Telegraf(`100000:${key}`)
  botsByKey.set(key, created)
  return created
}

export const driver: Driver<TelegramPoller> = {
  reset() {
    resetTelegramPollerLocksForTest()
    botsByKey.clear()
  },
  async dispatch(key: string, event: Event, sender?: TelegramCaller) {
    const by: TelegramCaller = sender ?? "TelegramHost"
    const bot = botFor(key)
    let ok = false
    switch (event.type) {
      case "claimTelegramPoller":
        try {
          await claimTelegramPollerToken(key, {
            mode: event.claim.mode === "TelegramStandalone" ? "standalone" : "full",
            accountId: event.claim.accountId,
            ownerId: event.claim.ownerId,
            instanceId: event.claim.instanceId,
            generation: event.claim.generation,
            by,
            bot,
          })
          ok = true
        } catch {
          ok = false
        }
        break
      case "connectTelegramPoller":
        ok = await markTelegramPollerConnected(key, bot, event.updatedAt, { claim: event.claim, by })
        break
      case "observeTelegramUpdate":
        ok = await markTelegramPollerUpdate(key, bot, event.updatedAt, { claim: event.claim, by })
        break
      case "terminateTelegramPoller":
        ok = await markTelegramPollerTerminated(key, bot, undefined, { claim: event.claim, by })
        break
      case "releaseTelegramPoller":
        ok = await releaseTelegramPollerToken(key, bot, { claim: event.claim, by })
        break
    }
    return ok ? "accepted" : "refused"
  },
  async observe(key: string): Promise<TelegramPoller> {
    return getTelegramPollerState(key)
  },
}

export const options = { keys: ["bot-a", "bot-b"] }

// spec/discord/index.md, "Every accepted Discord event keeps the captured account and channel"
import type { Driver } from "../../gen/discord.conformance.ts"
import type { DiscordCaller, DiscordSession, Event } from "../../gen/discord.ts"
import { DiscordService } from "../../src/index.vibe"

let service = new DiscordService()

export const driver: Driver<DiscordSession> = {
  async reset() {
    await service.stop()
    service = new DiscordService()
  },
  async dispatch(key: string, event: Event, by?: unknown) {
    const sender = by as DiscordCaller
    switch (event.type) {
      case "connectDiscord":
        return service.connectGatewaySession(event.accountId, sender, key)
      case "disconnectDiscord":
        return service.disconnectGatewaySession(sender, key)
      case "admitDiscord":
        return (await service.admitGatewayInbound(event.inbound, event.policy, sender, key)).outcome
    }
  },
  observe(key: string): DiscordSession {
    return service.getGatewaySession(key)
  },
  observeOutput(key: string) {
    return service.getLastGatewayEffects(key)
  },
  receive(key: string, raw: unknown, by?: unknown) {
    return service.receiveGatewayEvent(raw, by, key)
  },
}

export const options = { keys: ["a", "b"] }

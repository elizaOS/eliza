import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  isConnectorConfigured,
  isGoogleChatConfigured,
  isWechatConfigured,
} from "../src/connectors/connector-config.vibe"

describe("connector-config hardening", () => {
  it.live("does not let generic token/apiKey bypass provider-specific validation", () =>
    Effect.promise(async () => {
      expect(isConnectorConfigured("googlechat", { token: "abc" })).toBe(false)
      expect(isConnectorConfigured("bluebubbles", { token: "abc" })).toBe(false)
      expect(isConnectorConfigured("discordLocal", { apiKey: "abc" })).toBe(false)
      expect(isConnectorConfigured("wechat", { botToken: "abc" })).toBe(false)
      expect(isConnectorConfigured("googlechat", { serviceAccountFile: "/path/key.json" })).toBe(true)
      expect(isConnectorConfigured("bluebubbles", { serverUrl: "https://bb.local", password: "pw" })).toBe(true)
    }),
  )

  it.live("rejects non-string truthy credentials such as booleans and numbers", () =>
    Effect.promise(async () => {
      expect(isConnectorConfigured("discord", { botToken: true })).toBe(false)
      expect(isConnectorConfigured("telegram", { token: 12345 })).toBe(false)
      expect(isWechatConfigured({ apiKey: 123 as unknown as string })).toBe(false)
      expect(isConnectorConfigured("bluebubbles", { serverUrl: true, password: 1 })).toBe(false)
      expect(isConnectorConfigured("discord", { botToken: "real-token" })).toBe(true)
    }),
  )

  it.live("ignores inherited prototype credentials and does not invoke throwing accessor getters", () =>
    Effect.promise(async () => {
      const inherited = Object.create({ serviceAccountFile: "key.json", botToken: "leaked" })
      expect(isGoogleChatConfigured(inherited)).toBe(false)
      expect(isConnectorConfigured("googlechat", inherited)).toBe(false)
      expect(isConnectorConfigured("discord", inherited)).toBe(false)

      const withThrowingGetter = {
        serviceAccountFile: "key.json",
        get token() {
          throw new Error("getter should not be invoked")
        },
      }
      expect(isConnectorConfigured("googlechat", withThrowingGetter)).toBe(true)
      expect(isConnectorConfigured("discord", {
        get botToken() {
          throw new Error("getter should not be invoked")
        },
      })).toBe(false)
    }),
  )
})

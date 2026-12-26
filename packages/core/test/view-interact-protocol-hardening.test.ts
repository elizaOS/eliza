import { describe, expect, test } from "vitest"
import {
  AGENT_SURFACE_CAPABILITY_IDS,
  READ_ONLY_VIEW_CAPABILITY_IDS,
  readViewInteractionClientId,
  STANDARD_CAPABILITIES,
} from "../src/views/view-interact-protocol.vibe"

describe("view-interact-protocol hardening", () => {
  test("STANDARD_CAPABILITIES is frozen and capability sets are immutable ReadonlySet views", () => {
    expect(Object.isFrozen(STANDARD_CAPABILITIES)).toBe(true)
    expect(() => {
      ;(STANDARD_CAPABILITIES as Record<string, string>).GET_STATE = "click-element"
    }).toThrow(TypeError)

    for (const setView of [READ_ONLY_VIEW_CAPABILITY_IDS, AGENT_SURFACE_CAPABILITY_IDS]) {
      expect(Object.isFrozen(setView)).toBe(true)
      expect("add" in setView).toBe(false)
      expect("delete" in setView).toBe(false)
      expect("clear" in setView).toBe(false)
      expect(setView.size).toBeGreaterThan(0)
      expect(Array.from(setView).length).toBe(setView.size)
    }
    expect(READ_ONLY_VIEW_CAPABILITY_IDS.has("get-state")).toBe(true)
    expect(AGENT_SURFACE_CAPABILITY_IDS.has("agent-click")).toBe(true)
  })

  test("readViewInteractionClientId fails closed on nullish message and rejects prototype/getter metadata spoofing", () => {
    expect(() => readViewInteractionClientId(null as unknown as { content: unknown })).not.toThrow()
    expect(readViewInteractionClientId(null as unknown as { content: unknown })).toBeUndefined()

    // Valid own data property succeeds
    expect(readViewInteractionClientId({ content: { metadata: { viewClientId: "client-1" } } })).toBe("client-1")

    // Prototype-inherited viewClientId must be rejected
    const protoMeta = Object.create({ viewClientId: "spoofed-client" })
    expect(readViewInteractionClientId({ content: { metadata: protoMeta } })).toBeUndefined()

    // Getter-backed viewClientId must be rejected
    const getterMeta = {}
    Object.defineProperty(getterMeta, "viewClientId", { enumerable: true, get: () => "getter-client" })
    expect(readViewInteractionClientId({ content: { metadata: getterMeta } })).toBeUndefined()
  })
})

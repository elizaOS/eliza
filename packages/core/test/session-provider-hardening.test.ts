import { describe, expect, it } from "@effect/vitest"
import {
  createSendPolicyProvider,
  createSessionSkillsProvider,
  extractSessionContext,
} from "../src/runtime/session-provider.vibe"
import type { Memory } from "../src/types/memory.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"
import type { State } from "../src/types/state.vibe"

describe("session-provider own-data and malformed input hardening", () => {
  it("fails closed on null/non-object memory and ignores prototype-inherited or getter-backed session fields", () => {
    expect(extractSessionContext(null as unknown as Memory)).toBeNull()
    expect(extractSessionContext("bad" as unknown as Memory)).toBeNull()

    const protoMem = Object.create({
      sessionId: "proto-session",
      sessionKey: "proto-key",
    }) as Memory
    expect(extractSessionContext(protoMem)).toBeNull()

    let reads = 0
    const getterMem = {} as Memory
    Object.defineProperty(getterMem, "sessionId", {
      enumerable: true,
      get() {
        reads += 1
        return "getter-session"
      },
    })
    expect(extractSessionContext(getterMem)).toBeNull()
    expect(reads).toBe(0)
  })

  it("reads sendPolicy only as an own data property so prototype/getter tampering cannot spoof policy", async () => {
    const provider = createSendPolicyProvider()
    const protoEntry = Object.create({ sendPolicy: "deny" })
    const msg = {
      sessionId: "sess-1",
      metadata: { session: protoEntry },
    } as unknown as Memory
    const res = await provider.get(
      {} as IAgentRuntime,
      msg,
      {} as State,
    )
    expect(res.data?.sendPolicy).toBe("allow")

    let reads = 0
    const getterEntry: Record<string, unknown> = {}
    Object.defineProperty(getterEntry, "sendPolicy", {
      enumerable: true,
      get() {
        reads += 1
        return "deny"
      },
    })
    const res2 = await provider.get(
      {} as IAgentRuntime,
      { sessionId: "sess-2", metadata: { session: getterEntry } } as unknown as Memory,
      {} as State,
    )
    expect(res2.data?.sendPolicy).toBe("allow")
    expect(reads).toBe(0)
  })

  it("handles malformed or null entries in skillsSnapshot.skills without throwing", async () => {
    const provider = createSessionSkillsProvider()
    const sparseSkills = new Array<unknown>(3)
    sparseSkills[0] = null
    sparseSkills[2] = { name: "search" }
    const msg = {
      sessionId: "sess-3",
      metadata: {
        session: {
          skillsSnapshot: {
            skills: sparseSkills,
            prompt: "Use tools",
          },
        },
      },
    } as unknown as Memory
    const res = await provider.get({} as IAgentRuntime, msg, {} as State)
    expect(res.values?.skillNames).toEqual(["search"])
    expect(res.values?.skillCount).toBe(1)
  })
})

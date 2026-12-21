import { describe, expect, it } from "@effect/vitest"
import {
  recentConversationTextsFromState,
  recentConversationTextsPromise,
} from "../src/actions/recent-context.vibe"
import type { Memory } from "../src/types/memory.vibe"
import type { UUID } from "../src/types/primitives.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"
import type { State } from "../src/types/state.vibe"

describe("recent-context own-data and malformed input hardening", () => {
  it("ignores prototype-inherited and getter-backed text fields on state and recentMessages", () => {
    const protoValues = Object.create({ recentMessages: "inherited-history" })
    let reads = 0
    const getterContent: Record<string, unknown> = {}
    Object.defineProperty(getterContent, "text", {
      enumerable: true,
      get() {
        reads += 1
        return "toctou-text"
      },
    })
    const protoContent = Object.create({ text: "inherited-msg" })
    const state = {
      values: protoValues,
      data: {
        providers: {
          RECENT_MESSAGES: {
            data: {
              recentMessages: [
                { id: "m1", roomId: "r1", content: getterContent },
                { id: "m2", roomId: "r1", content: protoContent },
                { id: "m3", roomId: "r1", content: { text: "legit-own-text" } },
              ],
            },
          },
        },
      },
    } as unknown as State

    const texts = recentConversationTextsFromState(state)
    expect(texts).toEqual(["legit-own-text"])
    expect(reads).toBe(0)
  })

  it("handles null/sparse stored memories and null/blank roomId without throwing", async () => {
    const sparseStored = new Array<unknown>(3)
    sparseStored[0] = null
    sparseStored[2] = {
      id: "m-stored" as UUID,
      roomId: "room-1" as UUID,
      content: { text: "stored-ok" },
    }
    const runtime = {
      getMemories: async () => sparseStored as Memory[],
      reportError: () => {},
    } as unknown as IAgentRuntime

    const res = await recentConversationTextsPromise({
      runtime,
      message: { roomId: "room-1" as UUID } as Memory,
      state: undefined,
    })
    expect(res).toEqual(["stored-ok"])

    let called = false
    const blankRuntime = {
      getMemories: async () => {
        called = true
        return []
      },
      reportError: () => {},
    } as unknown as IAgentRuntime
    const blankRes = await recentConversationTextsPromise({
      runtime: blankRuntime,
      message: { roomId: "   " as UUID } as Memory,
      state: undefined,
    })
    expect(blankRes).toEqual([])
    expect(called).toBe(false)

    expect(
      await recentConversationTextsPromise(
        null as unknown as { runtime: IAgentRuntime; state: State | undefined },
      ),
    ).toEqual([])
  })
})

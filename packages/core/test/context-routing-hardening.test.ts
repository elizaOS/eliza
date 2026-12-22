import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  CONTEXT_ROUTING_METADATA_KEY,
  CONTEXT_ROUTING_STATE_KEY,
  getContextRoutingFromMessage,
  getContextRoutingFromState,
  parseContextRoutingMetadata,
  setContextRoutingMetadata,
  withActiveRoutingContexts,
} from "../src/utils/context-routing.vibe"
import type { Memory } from "../src/types/memory.vibe"
import type { State } from "../src/types/state.vibe"

describe("context-routing metadata own-property and shape hardening", () => {
  it.live("ignores prototype-inherited routing metadata and handles missing content or null/array metadata", () =>
    Effect.promise(async () => {
      const inherited = Object.create({ primaryContext: "finance", secondaryContexts: ["ops"] })
      expect(parseContextRoutingMetadata(inherited)).toEqual({
        primaryContext: undefined,
        secondaryContexts: [],
      })
      expect(parseContextRoutingMetadata(["finance"])).toEqual({})

      const protoValues = Object.create({ [CONTEXT_ROUTING_STATE_KEY]: { primaryContext: "finance" } })
      expect(getContextRoutingFromState({ values: protoValues } as unknown as State)).toEqual({})

      expect(getContextRoutingFromMessage({} as unknown as Memory)).toEqual({})
      expect(getContextRoutingFromMessage({ content: { metadata: ["bad"] } } as unknown as Memory)).toEqual({})

      const msgWithNullMeta = { content: { text: "hi", metadata: null } } as unknown as Memory
      setContextRoutingMetadata(msgWithNullMeta, { primaryContext: "finance" })
      expect((msgWithNullMeta.content.metadata as Record<string, unknown>)[CONTEXT_ROUTING_METADATA_KEY]).toEqual({
        primaryContext: "finance",
      })

      const msgWithArrayMeta = { content: { text: "hi", metadata: ["stale"] } } as unknown as Memory
      setContextRoutingMetadata(msgWithArrayMeta, { primaryContext: "ops" })
      const writtenMeta = msgWithArrayMeta.content.metadata as Record<string, unknown>
      expect(Object.hasOwn(writtenMeta, "0")).toBe(false)
      expect(writtenMeta[CONTEXT_ROUTING_METADATA_KEY]).toEqual({ primaryContext: "ops" })
    }),
  )

  it.live("normalizes secondaryContexts case in withActiveRoutingContexts so primaryContext is not duplicated", () =>
    Effect.promise(async () => {
      const state = {
        values: {
          [CONTEXT_ROUTING_STATE_KEY]: {
            primaryContext: "finance",
            secondaryContexts: ["FINANCE", "Ops"],
          },
        },
        data: {},
        text: "",
      } as unknown as State
      const msg = { content: { text: "hi" } } as unknown as Memory
      const next = withActiveRoutingContexts(state, msg, ["billing"])
      const saved = next.values[CONTEXT_ROUTING_STATE_KEY] as {
        primaryContext?: string
        secondaryContexts?: string[]
      }
      expect(saved.primaryContext).toBe("finance")
      expect(saved.secondaryContexts).toEqual(["ops", "billing"])
    }),
  )
})

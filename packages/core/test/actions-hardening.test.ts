import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  composeActionExamples,
  formatActionParameters,
  formatActions,
  validateActionParamsOrThrow,
} from "../src/actions.vibe"
import type { Action, ActionParameterSchema, ActionParameters } from "../src/types/components.vibe"

describe("actions prompt formatting and parameter validation hardening", () => {
  it.live("ignores prototype-inherited or array-indexed extractedParams and defines __proto__ safely", () =>
    Effect.promise(async () => {
      const action: Action = {
        name: "TEST_ACTION",
        description: "Test action",
        handler: async () => ({ success: true }),
        validate: async () => true,
        parameters: [
          { name: "target", description: "target", required: true, schema: { type: "string" } },
          { name: "toString", description: "label", required: false, schema: { type: "string" } },
          { name: "__proto__", description: "proto", required: false, schema: { type: "object" } },
        ],
      }

      const inherited = Object.create({ target: "injected-via-proto" }) as ActionParameters
      const resInherited = validateActionParamsOrThrow(action, inherited)
      expect(resInherited.valid).toBe(false)
      expect(resInherited.params).toBeUndefined()

      const arrayInput = ["zero-index"] as unknown as ActionParameters
      const arrayAction: Action = {
        ...action,
        parameters: [{ name: "0", description: "idx", required: true, schema: { type: "string" } }],
      }
      expect(validateActionParamsOrThrow(arrayAction, arrayInput).valid).toBe(false)

      const protoPayload = JSON.parse('{"target":"ok","__proto__":{"polluted":true}}') as ActionParameters
      const resProto = validateActionParamsOrThrow(action, protoPayload)
      expect(resProto.valid).toBe(true)
      expect(resProto.params).toBeDefined()
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(Object.getPrototypeOf(resProto.params)).toBe(Object.prototype)
      expect(Object.hasOwn(resProto.params!, "__proto__")).toBe(true)
      expect(Object.hasOwn(resProto.params!, "toString")).toBe(false)
    }),
  )

  it.live("handles missing example message content and cyclic schemas/defaults without throwing", () =>
    Effect.promise(async () => {
      const cyclicDefault: Record<string, unknown> = { a: 1 }
      cyclicDefault.self = cyclicDefault

      const cyclicSchema: ActionParameterSchema = { type: "array" }
      cyclicSchema.items = cyclicSchema

      const formattedParams = formatActionParameters([
        {
          name: "tree",
          description: "recursive",
          schema: { ...cyclicSchema, default: cyclicDefault as never },
          examples: [cyclicDefault as never],
        },
      ])
      expect(formattedParams).toContain("circular")
      expect(formattedParams).toContain("[Circular]")

      const action: Action = {
        name: "CHAT",
        description: "Chat",
        handler: async () => ({ success: true }),
        validate: async () => true,
        examples: [
          [
            { name: "User", content: { text: "hello" } },
            { name: "Broken", content: undefined as never },
            { name: "NoText", content: {} },
          ],
        ],
      }
      const composed = composeActionExamples([action], 1)
      expect(composed).toContain("User: hello")
      expect(composed).not.toContain("undefined")
      expect(() => formatActions([action])).not.toThrow()
    }),
  )
})

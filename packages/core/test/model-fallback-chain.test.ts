import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { getModelFallbackChain, ModelType, type ModelTypeName } from "../src/types/model.vibe"

describe("getModelFallbackChain hardening", () => {
  it.live("ignores Object.prototype keys and returns a fresh copy to prevent global table mutation", () =>
    Effect.promise(async () => {
      const toStringChain = getModelFallbackChain("toString" as ModelTypeName)
      expect(Array.isArray(toStringChain)).toBe(true)
      expect(toStringChain).toEqual(["toString"])

      const ctorChain = getModelFallbackChain("constructor" as ModelTypeName)
      expect(Array.isArray(ctorChain)).toBe(true)
      expect(ctorChain).toEqual(["constructor"])

      const nullProto = Object.create(null) as unknown as ModelTypeName
      expect(getModelFallbackChain(nullProto)).toEqual([])

      const first = [...getModelFallbackChain(ModelType.TEXT_LARGE)]
      const returned = getModelFallbackChain(ModelType.TEXT_LARGE) as string[]
      returned.push("MUTATED_MODEL")
      expect(getModelFallbackChain(ModelType.TEXT_LARGE)).toEqual(first)
    }),
  )
})

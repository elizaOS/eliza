import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  applyGroundedActionReplyOrThrow,
  createUnavailableGroundedActionReply,
  normalizeActionReplyFailureOrThrow,
  readActionReplyFailure,
} from "../src/types/action-reply.vibe"
import type { ActionResult } from "../src/types/components.vibe"

describe("action-reply hardening", () => {
  it.live("rejects prototype-inherited replyFailure fields and avoids leaking extra args", () =>
    Effect.promise(async () => {
      const inherited = Object.create({
        kind: "provider_issue",
        code: "E_UPSTREAM",
        message: "upstream failed",
        transient: false,
      })
      expect(() => normalizeActionReplyFailureOrThrow(inherited)).toThrow(TypeError)
      expect(readActionReplyFailure(inherited)).toBeUndefined()

      const extraArgs = {
        kind: "rate_limited" as const,
        code: "E_RATE",
        injected: "secret",
      }
      const created = createUnavailableGroundedActionReply(extraArgs)
      expect("injected" in created.failure).toBe(false)
      expect(created.failure.kind).toBe("rate_limited")
      expect(created.failure.code).toBe("E_RATE")
    }),
  )

  it.live("guards non-plain data/promptData spreads, clears deferred flags on model reply, and rejects malformed replies", () =>
    Effect.promise(async () => {
      const baseResult = {
        success: true,
        text: "initial",
        data: ["not-a-plain-object"] as unknown as Record<string, unknown>,
        promptDataMode: "replace-data",
        promptData: ["also-an-array"] as unknown as Record<string, unknown>,
      } as ActionResult

      const deferred = applyGroundedActionReplyOrThrow(baseResult, {
        kind: "deferred",
        grounding: "verified facts",
      })
      expect(deferred.data).toEqual({ replyGrounding: "verified facts" })
      expect(deferred.promptData).toEqual({ replyGrounding: "verified facts" })
      expect(deferred.modelReplyRequired).toBe(true)

      const withFallback: ActionResult = {
        ...deferred,
        modelReplyFallback: "fallback text",
      }
      const modeled = applyGroundedActionReplyOrThrow(withFallback, {
        kind: "model",
        text: "Final grounded answer",
      })
      expect(modeled.text).toBe("Final grounded answer")
      expect(modeled.modelReplyRequired).toBeUndefined()
      expect(modeled.modelReplyFallback).toBeUndefined()

      expect(() =>
        applyGroundedActionReplyOrThrow(baseResult, null as unknown as never),
      ).toThrow(TypeError)
      expect(() =>
        applyGroundedActionReplyOrThrow(baseResult, { kind: "unknown" } as unknown as never),
      ).toThrow(TypeError)
      expect(() =>
        applyGroundedActionReplyOrThrow(baseResult, { kind: "model", text: 123 } as unknown as never),
      ).toThrow(TypeError)
      expect(() =>
        applyGroundedActionReplyOrThrow(baseResult, { kind: "deferred", grounding: 123 } as unknown as never),
      ).toThrow(TypeError)
    }),
  )
})

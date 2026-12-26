import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { shouldIgnoreUnhandledRejection } from "../src/error-classification.vibe"

describe("shouldIgnoreUnhandledRejection provider chain traversal", () => {
  it.live("propagates provider error context into wrapped cause, errors, and lastError", () =>
    Effect.promise(async () => {
      const wrappedCause = Object.assign(new Error("AI_NoOutputGeneratedError: No output generated"), {
        cause: Object.assign(new Error("billing limit"), { status: 402 }),
      })
      expect(shouldIgnoreUnhandledRejection(wrappedCause)).toBe(true)

      const retryWithLastError = Object.assign(new Error("AI_RetryError: failed after 3 attempts"), {
        lastError: Object.assign(new Error("request failed"), {
          responseBody: '{"error":"insufficient_quota"}',
        }),
      })
      expect(shouldIgnoreUnhandledRejection(retryWithLastError)).toBe(true)

      const retryWithPlain402Cause = Object.assign(new Error("AI_APICallError: provider call failed"), {
        cause: { statusCode: 402, message: "credits exhausted" },
      })
      expect(shouldIgnoreUnhandledRejection(retryWithPlain402Cause)).toBe(true)

      // Non-provider 402 errors must still NOT be ignored
      const unrelated402 = Object.assign(new Error("local billing webhook returned payment required"), {
        statusCode: 402,
      })
      expect(shouldIgnoreUnhandledRejection(unrelated402)).toBe(false)
    }),
  )
})

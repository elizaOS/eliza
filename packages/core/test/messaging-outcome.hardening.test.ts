import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  inspectSendHandlerResult,
  isSendHandlerOutcome,
  requireConfirmedSendHandlerDeliveryOrThrow,
} from "../src/types/messaging.vibe"
import type { Memory } from "../src/types/memory.vibe"

describe("messaging send-handler outcome hardening", () => {
  it.live("rejects sparse arrays and prototype-inherited properties in SendHandlerOutcome validation", () =>
    Effect.promise(async () => {
      const sparseIds = new Array<string>(1)
      expect(
        isSendHandlerOutcome({
          kind: "delivered",
          memories: [],
          receipt: {
            providerMessageIds: sparseIds,
            acceptedAt: 1000,
            persistence: { status: "persisted", memoryIds: [] },
          },
        }),
      ).toBe(false)

      const sparseFailures = new Array(1)
      expect(
        isSendHandlerOutcome({
          kind: "delivered",
          memories: [],
          receipt: {
            providerMessageIds: ["msg-1"],
            acceptedAt: 1000,
            persistence: { status: "failed", failures: sparseFailures },
          },
        }),
      ).toBe(false)

      const inherited = Object.create({
        kind: "not_delivered",
        code: "E_FAIL",
        message: "failed",
      })
      expect(isSendHandlerOutcome(inherited)).toBe(false)
    }),
  )

  it.live("treats primitive and array results as unknown rather than delivered and ignores blank/inherited memory IDs", () =>
    Effect.promise(async () => {
      class CustomConnectorResult {
        ok = true
      }
      for (const bogus of ["error", true, 42, [], new Date(), new Map(), new CustomConnectorResult()]) {
        const disposition = inspectSendHandlerResult(bogus as unknown as Memory)
        expect(disposition.kind).toBe("unknown")
        expect(() => requireConfirmedSendHandlerDeliveryOrThrow(bogus as unknown as Memory)).toThrow()
      }

      const protoMeta = Object.create({ platformMessageId: "inherited-id" })
      const legacy = {
        id: "   ",
        metadata: protoMeta,
        content: { text: "hi" },
      } as unknown as Memory
      const inspected = inspectSendHandlerResult(legacy)
      expect(inspected.kind).toBe("delivered")
      if (inspected.kind === "delivered") {
        expect(inspected.providerMessageId).toBeUndefined()
      }
    }),
  )
})

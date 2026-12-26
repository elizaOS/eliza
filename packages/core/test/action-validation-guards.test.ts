import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import type { Memory } from "../src/types/memory.vibe"
import { validateActionKeywords, validateActionRegex } from "../src/actions/validation.vibe"

describe("action validation input guards", () => {
  it.live("handles missing content, non-string text, and malformed recentMessages/keywords without throwing", () =>
    Effect.promise(async () => {
      const malformedMessage = { content: { text: 12345 } } as unknown as Memory
      const missingContent = {} as unknown as Memory
      const validRecent = { content: { text: "Please deploy now" } } as unknown as Memory
      const malformedRecent = [
        null as unknown as Memory,
        missingContent,
        { content: { text: { nested: true } } } as unknown as Memory,
        validRecent,
      ]

      expect(
        validateActionKeywords(
          malformedMessage,
          malformedRecent,
          [null as unknown as string, "  ", "deploy"],
        ),
      ).toBe(true)

      expect(
        validateActionKeywords(
          missingContent,
          undefined as unknown as Memory[],
          ["deploy"],
        ),
      ).toBe(false)

      expect(
        validateActionKeywords(
          validRecent,
          [],
          null as unknown as string[],
        ),
      ).toBe(false)
    }),
  )

  it.live("returns false on non-RegExp matchers and malformed messages in validateActionRegex", () =>
    Effect.promise(async () => {
      const msg = { content: { text: "deploy v2" } } as unknown as Memory
      expect(validateActionRegex(msg, [], null as unknown as RegExp)).toBe(false)
      expect(validateActionRegex(msg, [], "deploy" as unknown as RegExp)).toBe(false)
      expect(validateActionRegex({} as unknown as Memory, [msg], /deploy\s+v2/g)).toBe(true)
    }),
  )
})

import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  createReminderPresentationOrThrow,
  readReminderPresentation,
} from "../src/types/reminder-presentation.vibe"

describe("reminder presentation input guards", () => {
  it.live("rejects non-string body, chatText, or title with REMINDER_PRESENTATION_INVALID instead of TypeError", () =>
    Effect.promise(async () => {
      for (const args of [
        [null, "hi", "Title"],
        ["hi", null, "Title"],
        ["hi", "hi there", undefined],
        [123, "123", "Title"],
      ] as unknown as Array<[string, string, string]>) {
        let caught: unknown
        try {
          createReminderPresentationOrThrow(args[0], args[1], args[2])
        } catch (err) {
          caught = err
        }
        expect(caught).toBeInstanceOf(Error)
        expect((caught as { code?: string }).code).toBe("REMINDER_PRESENTATION_INVALID")
      }

      const ok = createReminderPresentationOrThrow("Standup at 10am", "Standup at 10am — saved.", "Standup")
      expect(readReminderPresentation(ok)).toBe(ok)
      expect(readReminderPresentation({ ...ok })).toBeNull()
    }),
  )
})

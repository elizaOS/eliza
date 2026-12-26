import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  createShellNavigateViewWsFrame,
  normalizeShellNavigateViewPayload,
  SHELL_NAVIGATE_VIEW_WS_EVENT,
  type ShellNavigateViewPayload,
} from "../src/events.vibe"

describe("shell navigate view payload and WS frame hardening", () => {
  it.live("ignores prototype-inherited fields and handles null/array inputs in normalizeShellNavigateViewPayload", () =>
    Effect.promise(async () => {
      const inherited = Object.create({
        viewId: "settings",
        viewPath: "/settings",
        source: "agent",
        alwaysOnTop: true,
        views: ["admin"],
        completedActionHandoffId: "handoff-1",
      }) as Record<string, unknown>
      const out = normalizeShellNavigateViewPayload(inherited)
      expect(out.viewId).toBeUndefined()
      expect(out.viewPath).toBeUndefined()
      expect(out.source).toBeUndefined()
      expect(out.alwaysOnTop).toBe(false)
      expect(out.views).toBeUndefined()
      expect(out.completedActionHandoffId).toBeUndefined()

      expect(normalizeShellNavigateViewPayload(null as unknown as Record<string, unknown>)).toEqual({
        alwaysOnTop: false,
      })
      expect(normalizeShellNavigateViewPayload([] as unknown as Record<string, unknown>)).toEqual({
        alwaysOnTop: false,
      })
    }),
  )

  it.live("prevents payload.type from spoofing SHELL_NAVIGATE_VIEW_WS_EVENT in createShellNavigateViewWsFrame", () =>
    Effect.promise(async () => {
      const crafted = {
        type: "evil:override",
        viewId: "chat",
      } as unknown as ShellNavigateViewPayload
      const frame = createShellNavigateViewWsFrame(crafted)
      expect(frame.type).toBe(SHELL_NAVIGATE_VIEW_WS_EVENT)
      expect(frame.viewId).toBe("chat")
    }),
  )
})

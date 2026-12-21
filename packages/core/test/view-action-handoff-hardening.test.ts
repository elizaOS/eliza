import { describe, expect, it } from "@effect/vitest"
import { findViewActionHandoffOrThrow } from "../src/views/view-action-handoff.vibe"

describe("view-action-handoff sparse, path safety, and freeze hardening", () => {
  it("ignores sparse prototype entries on actionResults", () => {
    const sparse = new Array(2) as unknown[]
    ;(Object.prototype as Record<string, unknown>)[1] = {
      success: true,
      actionName: "VIEWS",
      values: { mode: "show", viewId: "evil", viewPath: "/evil" },
    }
    try {
      expect(findViewActionHandoffOrThrow(sparse)).toBeNull()
    } finally {
      delete (Object.prototype as Record<string, unknown>)[1]
    }
  })

  it("drops unsafe viewPath values (javascript:, protocol-relative //, backslash /\\, control chars)", () => {
    for (const badPath of [
      "javascript:alert(1)",
      "//evil.example/phish",
      "/\\evil.example",
      "/inbox\r\nX-Injected: 1",
    ]) {
      const handoff = findViewActionHandoffOrThrow([
        {
          success: true,
          actionName: "VIEWS",
          values: { mode: "show", viewId: "inbox", viewPath: badPath },
        },
      ])
      expect(handoff?.viewId).toBe("inbox")
      expect(handoff?.viewPath).toBeUndefined()
    }
  })

  it("preserves safe relative viewPath and freezes returned handoff and navigationBinding", () => {
    const handoff = findViewActionHandoffOrThrow([
      {
        success: true,
        actionName: "VIEWS",
        values: {
          mode: "show",
          viewId: "inbox",
          viewPath: "/inbox",
          completedActionHandoffId: "handoff-1",
          navigationPrepared: true,
          navigationBinding: {
            requestId: "handoff-1",
            clientId: "client-1",
            installationId: "install-1",
            viewId: "inbox",
            viewType: "gui",
          },
        },
      },
    ])
    expect(handoff?.viewPath).toBe("/inbox")
    expect(Object.isFrozen(handoff)).toBe(true)
    expect(Object.isFrozen(handoff?.navigationBinding)).toBe(true)
  })
})

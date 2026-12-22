import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  dispatchSubactionPromise,
  readSubaction,
  type SubactionHandlerMap,
} from "../src/actions/subaction-dispatch.vibe"

describe("subaction-dispatch own-property and handler guards", () => {
  it.live("ignores inherited prototype properties and non-plain parameter containers in readSubaction", () =>
    Effect.promise(async () => {
      const inherited = Object.create({ action: "delete" }) as Record<string, unknown>
      expect(
        readSubaction(inherited, {
          allowed: ["list", "delete"],
          defaultValue: "list",
        }),
      ).toBe("list")

      const arr = ["delete"] as unknown as Record<string, unknown>
      ;(arr as { action?: string }).action = "delete"
      expect(
        readSubaction(arr, {
          allowed: ["list", "delete"],
          defaultValue: "list",
        }),
      ).toBe("list")

      const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
        action: "delete",
      })
      expect(
        readSubaction(nullProto, {
          allowed: ["list", "delete"],
          defaultValue: "list",
        }),
      ).toBe("delete")
    }),
  )

  it.live("returns UNKNOWN_SUBACTION instead of throwing on null/malformed or non-callable handlers", () =>
    Effect.promise(async () => {
      const resNull = await dispatchSubactionPromise(
        "list",
        null as unknown as SubactionHandlerMap<"list", void>,
        undefined,
      )
      expect(resNull.success).toBe(false)
      expect(resNull.error).toBe("UNKNOWN_SUBACTION")

      const resNonFn = await dispatchSubactionPromise(
        "list",
        { list: "not-a-function" } as unknown as SubactionHandlerMap<"list", void>,
        undefined,
      )
      expect(resNonFn.success).toBe(false)
      expect(resNonFn.error).toBe("UNKNOWN_SUBACTION")

      const resOk = await dispatchSubactionPromise(
        "list",
        { list: () => ({ success: true, text: "ok" }) },
        undefined,
      )
      expect(resOk.success).toBe(true)
      expect(resOk.text).toBe("ok")
    }),
  )
})

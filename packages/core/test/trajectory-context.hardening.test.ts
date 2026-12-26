import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  getTrajectoryContextManager,
  invalidateTurnMemoPrefix,
  memoizeTurnWork,
  runWithTrajectoryContext,
  setTrajectoryContextManager,
} from "../src/trajectory-context.vibe"

describe("trajectory-context hardening", () => {
  it.live("converts synchronous throws in memoizeTurnWork into rejected promises without poisoning turnMemo", () =>
    Effect.promise(async () => {
      const turnMemo = new Map<string, Promise<unknown>>()
      await runWithTrajectoryContext({ turnMemo }, async () => {
        const boom = new Error("sync boom")
        const p = memoizeTurnWork("sync-throw", () => {
          throw boom
        })
        await expect(p).rejects.toThrow("sync boom")
        expect(turnMemo.has("sync-throw")).toBe(false)

        // Subsequent call after sync failure succeeds
        const ok = await memoizeTurnWork("sync-throw", async () => "recovered")
        expect(ok).toBe("recovered")
      })

      // Also works outside an active context
      const outside = memoizeTurnWork("outside-throw", () => {
        throw new Error("outside boom")
      })
      await expect(outside).rejects.toThrow("outside boom")
    }),
  )

  it.live("wraps thenables without .catch and evicts them on rejection without leaving poisoned entries", () =>
    Effect.promise(async () => {
      const turnMemo = new Map<string, Promise<unknown>>()
      await runWithTrajectoryContext({ turnMemo }, async () => {
        const rejectingThenable = {
          then(_onFulfilled: unknown, onRejected?: (reason: unknown) => void) {
            onRejected?.(new Error("thenable failed"))
          },
        }
        const p = memoizeTurnWork(
          "thenable-key",
          () => rejectingThenable as unknown as Promise<string>,
        )
        await expect(p).rejects.toThrow("thenable failed")
        await Promise.resolve()
        expect(turnMemo.has("thenable-key")).toBe(false)

        // Native Promise identity is preserved
        const native = Promise.resolve("ok")
        const returned = memoizeTurnWork("native-key", () => native)
        expect(returned).toBe(native)
        expect(await returned).toBe("ok")

        // Non-string prefix invalidation is safely ignored
        invalidateTurnMemoPrefix(null as unknown as string)
        expect(turnMemo.has("native-key")).toBe(true)
        invalidateTurnMemoPrefix("native-")
        expect(turnMemo.has("native-key")).toBe(false)
      })
    }),
  )

  it.live("ignores malformed trajectory context managers without corrupting the ambient singleton", () =>
    Effect.promise(async () => {
      const before = getTrajectoryContextManager()
      setTrajectoryContextManager(null as unknown as never)
      setTrajectoryContextManager({} as unknown as never)
      expect(getTrajectoryContextManager()).toBe(before)
    }),
  )
})

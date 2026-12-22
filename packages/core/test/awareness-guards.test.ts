import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { AwarenessRegistry } from "../src/awareness.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"

function makeRuntime(reportError: IAgentRuntime["reportError"]): IAgentRuntime {
  return { reportError } as unknown as IAgentRuntime
}

describe("awareness registry output and boundary guards", () => {
  it.live("isolates non-string summary/detail outputs and throwing reportError without failing peers", () =>
    Effect.promise(async () => {
      const reported: string[] = []
      const runtime = makeRuntime((source, _cause, context) => {
        reported.push(`${source}:${String((context as { contributorId?: string })?.contributorId)}`)
        throw new Error("reportError failed")
      })

      const registry = new AwarenessRegistry()
      registry.register({
        id: "bad-summary",
        position: 1,
        summary: async () => null as unknown as string,
        detail: async () => ({ broken: true }) as unknown as string,
      })
      registry.register({
        id: "good-peer",
        position: 2,
        summary: async () => "healthy peer",
        detail: async () => "peer detail",
      })

      const summary = await registry.composeSummary(runtime)
      expect(summary).toContain("[bad-summary: unavailable]")
      expect(summary).toContain("healthy peer")
      expect(reported).toContain("AwarenessRegistry.summary:bad-summary")

      const detail = await registry.getDetail(runtime, "bad-summary", "brief")
      expect(detail).toBe("[bad-summary: unavailable]")
      expect(reported).toContain("AwarenessRegistry.detail:bad-summary")
    }),
  )

  it.live("normalizes lone UTF-16 surrogates to well-formed Unicode in awareness detail output", () =>
    Effect.promise(async () => {
      const runtime = makeRuntime(() => {})
      const registry = new AwarenessRegistry()
      registry.register({
        id: "surrogate-detail",
        position: 1,
        trusted: true,
        summary: async () => "ok",
        detail: async () => "before-\uD800-after",
      })

      const detail = await registry.getDetail(runtime, "surrogate-detail", "full")
      expect(detail.isWellFormed()).toBe(true)
      expect(detail).toBe("before-\uFFFD-after")
    }),
  )
})

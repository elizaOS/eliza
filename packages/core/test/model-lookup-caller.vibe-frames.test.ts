import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { captureModelLookupCaller } from "../src/utils/model-lookup-caller.vibe"

describe("model-lookup-caller vibe frame and dedupe handling", () => {
  it.live("skips internal .vibe frames and query-tagged file:// paths, and dedupes consecutive callers before applying maxFrames", () =>
    Effect.promise(async () => {
      const OrigError = globalThis.Error
      const fakeStack = [
        "Error: model lookup",
        "    at captureModelLookupCaller (file:///repo/packages/core/src/utils/model-lookup-caller.vibe?t=123:80:5)",
        "    at AgentRuntime.lookup (file:///repo/packages/core/src/runtime.vibe:42:10)",
        "    at helperA (file:///my%20workspace/plugins/plugin-alpha/src/index.ts:10:2)",
        "    at helperB (file:///my%20workspace/plugins/plugin-alpha/src/sub.ts:20:4)",
        "    at helperC (file:///my%20workspace/plugins/plugin-alpha/src/deep.ts:30:6)",
        "    at callerB (file:///my%20workspace/plugins/plugin-beta/src/run.ts:40:8)",
      ].join("\n")

      class StubError extends OrigError {
        constructor(msg?: string) {
          super(msg)
          this.stack = fakeStack
        }
      }
      globalThis.Error = StubError as unknown as ErrorConstructor
      try {
        const trace = captureModelLookupCaller(2)
        expect(trace).toEqual({
          caller: "plugin-alpha",
          callerStack: ["plugin-alpha", "plugin-beta"],
        })
      } finally {
        globalThis.Error = OrigError
      }
    }),
  )
})

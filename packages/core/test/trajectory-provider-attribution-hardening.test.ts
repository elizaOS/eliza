import { describe, expect, it } from "@effect/vitest"
import {
  buildProviderAttributionsFromState,
  canonicalPromptForModelCall,
  estimateTrajectoryTextTokens,
  omitUnvalidatedProviderSpans,
} from "../src/runtime/trajectory-provider-attribution.vibe"
import type { State } from "../src/types/state.vibe"

describe("trajectory-provider-attribution own-property and boundary hardening", () => {
  it("ignores prototype-inherited providers and getter-backed provider text", () => {
    const proto = {
      inherited: { text: "from prototype" },
    }
    const providers = Object.create(proto) as Record<string, unknown>
    const getterProvider: Record<string, unknown> = {}
    let reads = 0
    Object.defineProperty(getterProvider, "text", {
      enumerable: true,
      get() {
        reads += 1
        return reads === 1 ? "first" : "mutated"
      },
    })
    providers.getter = getterProvider
    providers.real = { text: "real provider output" }

    const sparseOrder = new Array<string>(4)
    sparseOrder[0] = "inherited"
    sparseOrder[1] = "getter"
    sparseOrder[3] = "real"

    const state = {
      data: {
        providers,
        providerOrder: [...sparseOrder, null as unknown as string, 123 as unknown as string],
      },
    } as unknown as State

    const res = buildProviderAttributionsFromState({
      state,
      prompt: "real provider output",
    })
    expect(res.providerOrder).toEqual(["inherited", "getter", "real"])
    expect(res.providerAttributions.map((a) => a.providerName)).toEqual(["real"])
    expect(reads).toBe(0)
  })

  it("handles non-string inputs, null args, and non-string prompts without throwing", () => {
    expect(estimateTrajectoryTextTokens(null as unknown as string)).toBe(0)
    expect(estimateTrajectoryTextTokens(undefined as unknown as string)).toBe(0)
    expect(canonicalPromptForModelCall(null as unknown as { prompt?: string })).toBe("")
    expect(
      buildProviderAttributionsFromState(null as unknown as { state?: State }),
    ).toEqual({ providerOrder: [], providerAttributions: [] })

    const state = {
      data: {
        providers: { alpha: { text: "hello" } },
      },
    } as unknown as State
    const res = buildProviderAttributionsFromState({
      state,
      prompt: 12345 as unknown as string,
    })
    expect(res.providerAttributions.length).toBe(1)
    expect(res.providerAttributions[0]?.spanStart).toBeUndefined()
  })

  it("handles non-array or sparse inputs in omitUnvalidatedProviderSpans", () => {
    expect(
      omitUnvalidatedProviderSpans("bad" as unknown as undefined),
    ).toBeUndefined()
    const sparse = new Array(2) as unknown[]
    sparse[1] = {
      providerName: "p1",
      sha256: "abc",
      tokenCount: 5,
      position: 0,
      spanStart: 1,
      spanEnd: 4,
    }
    const out = omitUnvalidatedProviderSpans(sparse as never)
    expect(out?.length).toBe(1)
    expect(out?.[0]?.providerName).toBe("p1")
    expect(out?.[0]?.spanStart).toBeUndefined()
  })
})

import { describe, expect, it } from "vitest"
import { Effect } from "effect"
import {
  assertModelResultPresent,
  assertRuntimeModelOutputComplete,
  isCanonicalModelCapabilityDisabled,
  isTextStreamResult,
  readReasoningTokensFromResponse,
  readTokenUsageFromResponse,
  resolveProviderModelString,
  resolveStructuredStreamFields,
} from "../src/runtime/model-policy.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"
import type { ResponseSkeleton, StructuredStreamField } from "../src/types/model.vibe"

function runtimeWithSettings(settings: Record<string, unknown>): IAgentRuntime {
  return {
    getSetting: (key: string) => settings[key],
  } as unknown as IAgentRuntime
}

describe("model-policy fail-closed bounds", () => {
  it("requires an async-iterable textStream in isTextStreamResult so non-stream text objects validate and check completion", () => {
    const fakeStreamWithText = {
      text: "partial response",
      textStream: null,
      usage: { promptTokens: 10 },
      finishReason: "length",
    }
    const fakeStreamPrimitive = {
      text: undefined,
      textStream: "not-async-iterable",
      usage: undefined,
      finishReason: undefined,
    }
    const validStream = {
      textStream: {
        async *[Symbol.asyncIterator]() {
          yield "chunk"
        },
      },
      text: Promise.resolve("chunk"),
      usage: Promise.resolve(undefined),
      finishReason: Promise.resolve("stop"),
    }

    expect(isTextStreamResult(fakeStreamWithText)).toBe(false)
    expect(isTextStreamResult(fakeStreamPrimitive)).toBe(false)
    expect(isTextStreamResult(validStream)).toBe(true)

    // Non-stream object carrying a valid text string must pass assertModelResultPresent even if textStream: null is present.
    expect(() =>
      Effect.runSync(assertModelResultPresent(fakeStreamWithText, "TEXT_LARGE")),
    ).not.toThrow()

    // Non-iterable textStream without a string text must still be rejected.
    expect(() =>
      Effect.runSync(assertModelResultPresent(fakeStreamPrimitive, "TEXT_LARGE")),
    ).toThrow()

    // Because fakeStreamWithText is not misclassified as a stream, completion checks still catch finishReason: "length".
    expect(() =>
      Effect.runSync(
        assertRuntimeModelOutputComplete({
          result: fakeStreamWithText,
          provider: "test-provider",
          model: "test-model",
        }),
      ),
    ).toThrow()
  })

  it("falls through invalid reasoning token candidates to later valid providerMetadata fields and normalizes -0", () => {
    // NaN/negative usage.reasoningTokens must not shadow valid providerMetadata reasoning tokens.
    expect(
      readReasoningTokensFromResponse({
        usage: { promptTokens: 10, reasoningTokens: Number.NaN },
        providerMetadata: {
          completion_tokens_details: { reasoning_tokens: 64 },
        },
      }),
    ).toBe(64)

    expect(
      readReasoningTokensFromResponse({
        usage: { promptTokens: 10, reasoningTokens: -5 },
        providerMetadata: {
          completion_tokens_details: {},
          completionTokensDetails: { reasoningTokens: 48 },
        },
      }),
    ).toBe(48)

    expect(
      readReasoningTokensFromResponse({
        providerMetadata: {
          completion_tokens_details: {
            reasoning_tokens: Number.POSITIVE_INFINITY,
            reasoningTokens: 32,
          },
        },
      }),
    ).toBe(32)

    // -0 token counts normalize to +0.
    const usage = readTokenUsageFromResponse({
      usage: {
        promptTokens: -0,
        completionTokens: -0,
        reasoningTokens: -0,
      },
    })
    expect(usage).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
    })
    expect(Object.is(usage?.promptTokens, 0)).toBe(true)
    expect(Object.is(usage?.completionTokens, 0)).toBe(true)
    expect(Object.is(usage?.reasoningTokens, 0)).toBe(true)
  })

  it("hardens resolveStructuredStreamFields against prototype keys, malformed inputs, and external partKinds mutation", () => {
    const inputKinds = ["thought", "answer"]
    const skeleton = {
      spans: [
        { key: "__proto__", kind: "structured" },
        { key: "reply", kind: "structured" },
        { key: "summary", kind: "free-string" },
      ],
    } as unknown as ResponseSkeleton

    const requested = [
      null as unknown as StructuredStreamField,
      { field: "__proto__", partKinds: ["safe-part"] },
      { field: "reply", partKinds: inputKinds },
      { field: "reply", partKinds: ["ignored-duplicate"] },
      { field: "summary" },
    ] as unknown as readonly StructuredStreamField[]

    const resolved = resolveStructuredStreamFields(skeleton, requested)
    expect(resolved.fields).toEqual(["__proto__", "reply", "summary"])
    expect(Object.getPrototypeOf(resolved.parts)).toBe(Object.prototype)
    expect(Object.prototype.hasOwnProperty.call(resolved.parts, "__proto__")).toBe(true)
    expect(resolved.parts["__proto__"]).toEqual(["safe-part"])
    expect(resolved.parts.reply).toEqual(["thought", "answer"])

    // Mutating the caller's partKinds array after resolution must not mutate resolved.parts.
    inputKinds.push("tampered")
    expect(resolved.parts.reply).toEqual(["thought", "answer"])

    // Non-array skeleton.spans / requested or empty/non-string partKinds must not throw or register empty kinds.
    expect(
      resolveStructuredStreamFields(
        { spans: null } as unknown as ResponseSkeleton,
        requested,
      ),
    ).toEqual({ fields: [], parts: {} })
    expect(
      resolveStructuredStreamFields(
        skeleton,
        [{ field: "reply", partKinds: ["", "   ", 42 as unknown as string] }],
      ),
    ).toEqual({ fields: [], parts: {} })
  })

  it("ignores whitespace-only model overrides/settings and handles missing runtime in resolveProviderModelString", () => {
    const runtime = runtimeWithSettings({
      OLLAMA_LARGE_MODEL: "   ",
      OPENAI_LARGE_MODEL: "  gpt-5-turbo  ",
    })

    expect(resolveProviderModelString(runtime, "TEXT_LARGE", "   ", "  \t ")).toBe("gpt-5-turbo")
    expect(resolveProviderModelString(runtime, "TEXT_LARGE", "  claude-sonnet  ", "   ")).toBe(
      "claude-sonnet",
    )
    expect(resolveProviderModelString(runtime, "TEXT_LARGE", "ignored", "  direct-model  ")).toBe(
      "direct-model",
    )
    expect(
      resolveProviderModelString(null as unknown as IAgentRuntime, "TEXT_LARGE"),
    ).toBe("TEXT_LARGE")
  })

  it("handles Symbol, null-prototype settings, and missing runtime without throwing in isCanonicalModelCapabilityDisabled", () => {
    const nullProto = Object.create(null) as Record<string, unknown>
    const symbolRuntime = runtimeWithSettings({
      ELIZA_CANONICAL_LLM_TEXT_ENABLED: Symbol("flag"),
      ELIZA_CANONICAL_EMBEDDINGS_ENABLED: nullProto,
    })

    expect(isCanonicalModelCapabilityDisabled(symbolRuntime, "TEXT_LARGE")).toBe(false)
    expect(isCanonicalModelCapabilityDisabled(symbolRuntime, "TEXT_EMBEDDING")).toBe(false)
    expect(
      isCanonicalModelCapabilityDisabled(null as unknown as IAgentRuntime, "TEXT_LARGE"),
    ).toBe(false)

    expect(
      isCanonicalModelCapabilityDisabled(
        runtimeWithSettings({ ELIZA_CANONICAL_LLM_TEXT_ENABLED: " FALSE " }),
        "TEXT_LARGE",
      ),
    ).toBe(true)
    expect(
      isCanonicalModelCapabilityDisabled(
        runtimeWithSettings({ ELIZA_CANONICAL_EMBEDDINGS_ENABLED: false }),
        "TEXT_EMBEDDING",
      ),
    ).toBe(true)
  })
})

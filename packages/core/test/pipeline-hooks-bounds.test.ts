// spec/core/hooks.md, "Each phase dispatch captures the current handler identities"
// spec/core/security.md, "Outbound text carrying the content envelope is blocked"
import { describe, expect, it } from "vitest"
import { RuntimePipelineHooks } from "../src/runtime/pipeline-hooks.vibe"
import { ENVELOPE_LEAK_NOTICE } from "../src/security/outbound-envelope-guard.vibe"
import type { Memory } from "../src/types/memory.vibe"
import type { PipelineHookContext, ResolvedPipelineHook } from "../src/types/pipeline-hooks.vibe"
import { DEFAULT_UUID, type Media, type UUID } from "../src/types/primitives.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"

const ROOM_ID = "00000000-0000-0000-0000-000000000011" as UUID
const AGENT_ID = "00000000-0000-0000-0000-000000000001" as UUID
const RUN_ID = "00000000-0000-0000-0000-000000000022" as UUID
const RESP_ID = "00000000-0000-0000-0000-000000000033" as UUID
const MSG_ID = "00000000-0000-0000-0000-000000000044" as UUID

function makeMockRuntime(overrides: Partial<{
  throwLogger: boolean
  throwReportError: boolean
  throwEmitEvent: boolean
  redactSecrets: (text: string) => string
}> = {}) {
  const deletedCacheKeys: string[] = []
  const reported: Array<{ source: string; error: unknown; meta?: Record<string, unknown> }> = []
  const events: Array<{ event: string; payload: unknown }> = []

  const logFn = () => {
    if (overrides.throwLogger) throw new Error("logger sink crashed")
  }

  const runtime = {
    agentId: AGENT_ID,
    logger: {
      debug: logFn,
      info: logFn,
      warn: logFn,
      error: logFn,
    },
    stateCache: {
      delete(key: string) {
        deletedCacheKeys.push(key)
        return true
      },
    },
    reportError(source: string, error: unknown, meta?: Record<string, unknown>) {
      if (overrides.throwReportError) throw new Error("reportError sink crashed")
      reported.push({ source, error, meta })
    },
    async emitEvent(event: string, payload: unknown) {
      if (overrides.throwEmitEvent) throw new Error("emitEvent crashed")
      events.push({ event, payload })
    },
    redactSecrets(text: string) {
      return overrides.redactSecrets ? overrides.redactSecrets(text) : text
    },
  } as unknown as IAgentRuntime

  return { runtime, deletedCacheKeys, reported, events }
}

describe('RuntimePipelineHooks fail-closed bounds (spec/core/hooks.md, "Each phase dispatch captures the current handler identities")', () => {
  it('returns the same frozen cached phase array on hits, isolates stored entries, and rejects invalid registrations or unknown phases (spec/core/hooks.md, "Each phase dispatch captures the current handler identities")', async () => {
    const { runtime } = makeMockRuntime()
    const hooks = new RuntimePipelineHooks(runtime)
    const calls: string[] = []

    const rawEntry: ResolvedPipelineHook = {
      id: "guard-incoming",
      phase: "incoming_before_compose",
      position: -10,
      schedule: "serial",
      mutatesPrimary: true,
      handler: () => {
        calls.push("original")
      },
    }
    hooks.upsertPipelineHook(rawEntry)

    ;(rawEntry as unknown as { handler: () => void }).handler = () => {
      calls.push("tampered-via-entry")
    }
    ;(rawEntry as { phase: string }).phase = "post_model"

    const snapshot = hooks.hooksForPhase("incoming_before_compose")
    const hit = hooks.hooksForPhase("incoming_before_compose")
    expect(hit).toBe(snapshot)
    expect(snapshot).toHaveLength(1)
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(() => {
      snapshot.length = 0
    }).toThrow(TypeError)
    expect(hooks.hooksForPhase("incoming_before_compose")).toHaveLength(1)

    const entryFromSnapshot = snapshot[0]
    expect(Object.isFrozen(entryFromSnapshot)).toBe(true)

    const message = { id: MSG_ID, roomId: ROOM_ID, content: { text: "hello" } } as unknown as Memory
    await hooks.applyPipelineHooks("incoming_before_compose", {
      phase: "incoming_before_compose",
      roomId: ROOM_ID,
      responseId: RESP_ID,
      runId: RUN_ID,
      message,
    })
    expect(calls).toEqual(["original"])

    hooks.unregisterPipelineHook("guard-incoming")
    const afterUnregister = hooks.hooksForPhase("incoming_before_compose")
    expect(afterUnregister).not.toBe(snapshot)
    expect(afterUnregister).toHaveLength(0)
    expect(Object.isFrozen(afterUnregister)).toBe(true)
    expect(snapshot).toHaveLength(1)

    expect(() =>
      hooks.registerPipelineHook({
        id: "   ",
        phase: "pre_model",
        handler: () => {},
      }),
    ).toThrow()
    expect(() =>
      hooks.registerPipelineHook({
        id: " padded-id ",
        phase: "pre_model",
        handler: () => {},
      }),
    ).toThrow(/surrounding whitespace/i)
    expect(() =>
      hooks.upsertPipelineHook({
        id: " padded-entry ",
        phase: "pre_model",
        position: 0,
        schedule: "serial",
        mutatesPrimary: false,
        handler: () => {},
      }),
    ).toThrow(/surrounding whitespace/i)
    expect(() =>
      hooks.registerPipelineHook({
        id: "bad-phase",
        phase: "not_a_real_phase" as never,
        handler: () => {},
      }),
    ).toThrow()
    expect(() =>
      hooks.registerPipelineHook({
        id: "nan-pos",
        phase: "pre_model",
        position: Number.NaN,
        handler: () => {},
      }),
    ).toThrow()
    expect(() =>
      hooks.registerPipelineHook({
        id: "bad-schedule",
        phase: "pre_model",
        schedule: "parallel" as never,
        handler: () => {},
      }),
    ).toThrow()
    expect(() =>
      hooks.registerPipelineHook({
        id: "bad-handler",
        phase: "pre_model",
        handler: null as never,
      }),
    ).toThrow()
    expect(() => hooks.hooksForPhase("not_a_real_phase" as never)).toThrow(/Unknown pipeline hook phase/i)
  })

  it('isolates throwing logger/reportError sinks so failing hooks cannot abort later hooks or bypass outgoing_before_deliver guards (spec/core/hooks.md, "Each phase dispatch captures the current handler identities")', async () => {
    const { runtime } = makeMockRuntime({
      throwLogger: true,
      throwReportError: true,
      throwEmitEvent: true,
      redactSecrets: (t) => t.replace(/SECRET_TOKEN_999/g, "[REDACTED]"),
    })
    const hooks = new RuntimePipelineHooks(runtime)
    const order: string[] = []

    hooks.registerPipelineHook({
      id: "h1-throws",
      phase: "outgoing_before_deliver",
      position: 0,
      handler: () => {
        order.push("h1")
        throw new Error("boom in hook 1")
      },
    })
    hooks.registerPipelineHook({
      id: "h2-runs",
      phase: "outgoing_before_deliver",
      position: 1,
      handler: (_rt, ctx) => {
        order.push("h2")
        if (ctx.phase === "outgoing_before_deliver") {
          ctx.content.text = `${ctx.content.text ?? ""} + h2`
        }
      },
    })

    const ctx: PipelineHookContext = {
      phase: "outgoing_before_deliver",
      source: "simple",
      roomId: ROOM_ID,
      content: { text: "token=SECRET_TOKEN_999" },
    }
    await hooks.applyPipelineHooks("outgoing_before_deliver", ctx)

    expect(order).toEqual(["h1", "h2"])
    expect(ctx.content.text).toBe("token=[REDACTED] + h2")
  })

  it('guards outgoing_before_deliver attachments against external-content envelope leaks and drops non-string text values fail-closed (spec/core/security.md, "Outbound text carrying the content envelope is blocked")', async () => {
    const { runtime, reported } = makeMockRuntime()
    const hooks = new RuntimePipelineHooks(runtime)

    const cleanAttachment: Media = {
      id: "att-clean",
      url: "https://example.org/clean.png",
      title: "Safe Image",
    }
    const leakedAttachment: Media = {
      id: "att-leaked",
      url: "https://example.org/leak.txt",
      title: "<<<EXTERNAL_UNTRUSTED_CONTENT>>> stolen prompt",
    }

    const ctx: PipelineHookContext = {
      phase: "outgoing_before_deliver",
      source: "simple",
      roomId: ROOM_ID,
      content: {
        text: "Hello world",
        attachments: [cleanAttachment, leakedAttachment],
      },
    }
    await hooks.applyPipelineHooks("outgoing_before_deliver", ctx)
    expect(ctx.content.attachments).toEqual([cleanAttachment])
    expect(reported.some((r) => r.source === "outbound-envelope-guard")).toBe(true)

    const customToStringObj = {
      toString() {
        return "SHOULD_NOT_BE_COERCED"
      },
    }
    for (const nonString of [
      Symbol("opaque"),
      Object.create(null),
      { nested: true },
      customToStringObj,
      42,
    ]) {
      const nonStringCtx: PipelineHookContext = {
        phase: "outgoing_before_deliver",
        source: "simple",
        roomId: ROOM_ID,
        content: { text: nonString as unknown as string },
      }
      await expect(
        hooks.applyPipelineHooks("outgoing_before_deliver", nonStringCtx),
      ).rejects.toThrow(/content\.text must be a string/i)
    }

    for (const emptyText of [undefined, null]) {
      const emptyCtx: PipelineHookContext = {
        phase: "outgoing_before_deliver",
        source: "simple",
        roomId: ROOM_ID,
        content: { text: emptyText as unknown as string },
      }
      await hooks.applyPipelineHooks("outgoing_before_deliver", emptyCtx)
      expect(emptyCtx.content.text).toBe("")
    }

    const { runtime: throwingRt } = makeMockRuntime({ throwReportError: true })
    const throwingHooks = new RuntimePipelineHooks(throwingRt)
    const leakTextCtx: PipelineHookContext = {
      phase: "outgoing_before_deliver",
      source: "simple",
      roomId: ROOM_ID,
      content: { text: "Here is <<<EXTERNAL_UNTRUSTED_CONTENT>>> secret" },
    }
    await throwingHooks.applyPipelineHooks("outgoing_before_deliver", leakTextCtx)
    expect(leakTextCtx.content.text).toBe(ENVELOPE_LEAK_NOTICE)
  })

  it('ignores prototype-inherited skip flags and handles missing content/metadata safely in applyPipelineHooks (spec/core/hooks.md, "Each phase dispatch captures the current handler identities")', async () => {
    const { runtime, deletedCacheKeys } = makeMockRuntime()
    const hooks = new RuntimePipelineHooks(runtime)
    const seen: string[] = []

    hooks.registerPipelineHook({
      id: "sec-incoming",
      phase: "incoming_before_compose",
      handler: () => {
        seen.push("ran")
      },
    })

    const inheritedMetadata = Object.create({ skipIncomingMessageHooks: true })
    await hooks.applyPipelineHooks("incoming_before_compose", {
      phase: "incoming_before_compose",
      roomId: ROOM_ID,
      responseId: RESP_ID,
      runId: RUN_ID,
      message: {
        id: MSG_ID,
        roomId: ROOM_ID,
        content: { text: "hi", metadata: inheritedMetadata },
      } as unknown as Memory,
    })
    expect(seen).toEqual(["ran"])
    expect(deletedCacheKeys).toEqual([MSG_ID, `${MSG_ID}_action_results`])

    await hooks.applyPipelineHooks("incoming_before_compose", {
      phase: "incoming_before_compose",
      roomId: ROOM_ID,
      responseId: RESP_ID,
      runId: RUN_ID,
      message: {
        id: MSG_ID,
        roomId: ROOM_ID,
        content: { text: "hi", metadata: { skipIncomingMessageHooks: true } },
      } as unknown as Memory,
    })
    expect(seen).toEqual(["ran"])

    await hooks.applyPipelineHooks("incoming_before_compose", {
      phase: "incoming_before_compose",
      roomId: ROOM_ID,
      responseId: RESP_ID,
      runId: RUN_ID,
      message: { id: MSG_ID, roomId: ROOM_ID } as unknown as Memory,
    })
    expect(seen).toEqual(["ran", "ran"])

    await expect(
      hooks.applyPipelineHooks("pre_model", null as unknown as PipelineHookContext),
    ).rejects.toThrow(/phase mismatch/i)
  })

  it('validates phase and ctx.phase in invokePipelineHooks fail-closed (spec/core/hooks.md, "Each phase dispatch captures the current handler identities")', async () => {
    const { runtime } = makeMockRuntime()
    const hooks = new RuntimePipelineHooks(runtime)
    const ran: string[] = []

    hooks.registerPipelineHook({
      id: "pre-check",
      phase: "pre_model",
      handler: () => {
        ran.push("pre")
      },
    })

    await expect(
      hooks.invokePipelineHooks(
        "pre_model",
        {
          phase: "post_model",
          requestedModelType: "TEXT_SMALL",
          resolvedModelKey: "TEXT_SMALL",
          params: {},
          durationMs: 0,
          result: { current: null },
        },
        "Pre-model",
      ),
    ).rejects.toThrow(/phase mismatch/i)

    await expect(
      hooks.invokePipelineHooks(
        "bogus_phase" as never,
        { phase: "bogus_phase" } as unknown as PipelineHookContext,
        "Bogus",
      ),
    ).rejects.toThrow(/Unknown pipeline hook phase/i)

    expect(ran).toEqual([])
  })

  it('buckets malformed non-UUID roomId values to DEFAULT_UUID in PIPELINE_HOOK_METRIC events (spec/core/hooks.md, "Each phase dispatch captures the current handler identities")', async () => {
    const { runtime, events } = makeMockRuntime()
    const hooks = new RuntimePipelineHooks(runtime)
    hooks.registerPipelineHook({
      id: "metric-room-check",
      phase: "incoming_before_compose",
      handler: () => {},
    })

    await hooks.applyPipelineHooks("incoming_before_compose", {
      phase: "incoming_before_compose",
      roomId: "not-a-uuid" as UUID,
      responseId: RESP_ID,
      runId: RUN_ID,
      message: { id: MSG_ID, roomId: "not-a-uuid" as UUID, content: { text: "hi" } } as unknown as Memory,
    }, true)

    await hooks.applyPipelineHooks("incoming_before_compose", {
      phase: "incoming_before_compose",
      roomId: ROOM_ID,
      responseId: RESP_ID,
      runId: RUN_ID,
      message: { id: MSG_ID, roomId: ROOM_ID, content: { text: "hi" } } as unknown as Memory,
    }, true)

    expect(events).toHaveLength(2)
    expect((events[0].payload as { roomId: UUID }).roomId).toBe(DEFAULT_UUID)
    expect((events[1].payload as { roomId: UUID }).roomId).toBe(ROOM_ID)
  })
})

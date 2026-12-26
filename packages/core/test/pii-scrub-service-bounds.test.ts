import { describe, expect, it } from "vitest"
import { PiiScrubService } from "../src/services/pii-scrub.vibe"
import { EventType } from "../src/types/events.vibe"
import type { IAgentRuntime } from "../src/types/runtime.vibe"

interface MockRuntimeState {
  handlers: Map<string, Array<(payload: unknown) => Promise<void> | void>>
  emitted: Array<{ event: string; payload: unknown }>
  cache: Map<string, unknown>
  tasks: Array<{ id: string; name: string; metadata?: Record<string, unknown> }>
  workers: Map<string, { name: string; execute: (runtime: IAgentRuntime, options: Record<string, unknown>, task: unknown) => Promise<void> }>
  reportedErrors: Array<{ scope: string; error: unknown; context?: unknown }>
  warnings: unknown[]
  errors: unknown[]
  setCacheOverride?: (key: string, value: unknown) => Promise<unknown>
  getCacheOverride?: (key: string) => Promise<unknown>
  emitEventOverride?: (event: string, payload: unknown) => Promise<void>
  reportErrorOverride?: (scope: string, error: unknown, context?: unknown) => void
  useModelOverride?: (modelType: unknown, params: unknown) => Promise<unknown>
  kgEntityStore?: unknown
}

function createMockRuntime(overrides: Partial<MockRuntimeState> = {}): {
  runtime: IAgentRuntime
  state: MockRuntimeState
} {
  const state: MockRuntimeState = {
    handlers: new Map(),
    emitted: [],
    cache: new Map(),
    tasks: [],
    workers: new Map(),
    reportedErrors: [],
    warnings: [],
    errors: [],
    ...overrides,
  }

  let nextTaskId = 1

  const runtime = {
    agentId: "00000000-0000-4000-8000-000000000001",
    logger: {
      debug: () => {},
      info: () => {},
      warn: (...args: unknown[]) => {
        state.warnings.push(args)
      },
      error: (...args: unknown[]) => {
        state.errors.push(args)
      },
    },
    registerEvent(event: string, handler: (payload: unknown) => Promise<void> | void) {
      const list = state.handlers.get(event) ?? []
      list.push(handler)
      state.handlers.set(event, list)
    },
    unregisterEvent(event: string, handler: (payload: unknown) => Promise<void> | void) {
      const list = state.handlers.get(event)
      if (!list) return
      const next = list.filter((h) => h !== handler)
      state.handlers.set(event, next)
    },
    async emitEvent(event: string, payload: unknown) {
      state.emitted.push({ event, payload })
      if (state.emitEventOverride) {
        await state.emitEventOverride(event, payload)
        return
      }
      const list = [...(state.handlers.get(event) ?? [])]
      for (const h of list) {
        await h(payload)
      }
    },
    reportError(scope: string, error: unknown, context?: unknown) {
      state.reportedErrors.push({ scope, error, context })
      if (state.reportErrorOverride) {
        state.reportErrorOverride(scope, error, context)
      }
    },
    async getCache<T>(key: string): Promise<T | undefined> {
      if (state.getCacheOverride) {
        return (await state.getCacheOverride(key)) as T | undefined
      }
      return state.cache.get(key) as T | undefined
    },
    async setCache<T>(key: string, value: T): Promise<boolean> {
      if (state.setCacheOverride) {
        return (await state.setCacheOverride(key, value)) as boolean
      }
      state.cache.set(key, value)
      return true
    },
    async deleteCache(key: string): Promise<boolean> {
      return state.cache.delete(key)
    },
    registerTaskWorker(worker: { name: string; execute: (runtime: IAgentRuntime, options: Record<string, unknown>, task: unknown) => Promise<void> }) {
      state.workers.set(worker.name, worker)
    },
    getTaskWorker(name: string) {
      return state.workers.get(name)
    },
    async getTasksByName(name: string) {
      return state.tasks.filter((t) => t.name === name)
    },
    async createTask(task: { name: string; metadata?: Record<string, unknown> }) {
      const id = `task-${nextTaskId++}`
      state.tasks.push({ id, name: task.name, metadata: task.metadata })
      return id
    },
    async deleteTask(id: string) {
      state.tasks = state.tasks.filter((t) => t.id !== id)
    },
    getService(name: string) {
      if (name === "eliza_knowledge_graph" && state.kgEntityStore !== undefined) {
        return {
          getEntityStore: () => state.kgEntityStore,
        }
      }
      return null
    },
    getModel() {
      return state.useModelOverride
    },
    async useModel(modelType: unknown, params: unknown) {
      if (state.useModelOverride) {
        return state.useModelOverride(modelType, params)
      }
      throw new Error("No model registered")
    },
    isFastStopRequested: () => false,
  } as unknown as IAgentRuntime

  return { runtime, state }
}

describe("PiiScrubService fail-closed bounds & lifecycle hardening", () => {
  it("rejects malformed payloads fail-closed and snapshots mutable arrays/assignments", async () => {
    const { runtime, state } = createMockRuntime()
    const service = (await PiiScrubService.start(runtime)) as PiiScrubService

    // 1. Null / non-object payload must not throw unhandled TypeError or emit failure
    await expect(runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, null as never)).resolves.toBeUndefined()
    await expect(runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, "not-an-object" as never)).resolves.toBeUndefined()
    expect(state.emitted.filter((e) => e.event === EventType.PII_SCRUB_FAILED)).toHaveLength(0)

    // 2. Whitespace/invisible rulesetVersion must be rejected at admission AND emit PII_SCRUB_FAILED
    await runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, {
      runtime,
      content: "Email alice@example.com",
      rulesetVersion: "   \u200b\t",
      itemRef: "bad-ruleset-item",
      source: "test",
    })
    expect(service.getQueueSize()).toBe(0)

    // 3. Malformed candidateSpans (null, string, sparse array, non-string entry) must be rejected with PII_SCRUB_FAILED
    const sparseSpans: string[] = []
    sparseSpans[1] = "Alice"
    for (const [idx, badSpans] of [null, "Alice", 42, sparseSpans, ["Alice", 123]].entries()) {
      await runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, {
        runtime,
        content: "Alice met Bob.",
        rulesetVersion: "v1",
        candidateSpans: badSpans as never,
        itemRef: `bad-spans-${idx}`,
        source: "test",
      })
    }
    expect(service.getQueueSize()).toBe(0)

    // 4. Malformed contextPack, pseudonymAssignments, priority, inferencePriority, jobId, itemRef must be rejected with PII_SCRUB_FAILED
    for (const [idx, badPatch] of [
      { contextPack: 123 },
      { pseudonymAssignments: "not-an-array" },
      { pseudonymAssignments: [{ entityClusterId: "   ", surrogate: "Rowan", kind: "person" }] },
      { pseudonymAssignments: [{ entityClusterId: "entity:1", surrogate: "", kind: "person" }] },
      { priority: "urgent" },
      { inferencePriority: "realtime" },
      { jobId: 999 },
      { itemRef: { bad: true } },
    ].entries()) {
      await runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, {
        runtime,
        content: "Alice met Bob.",
        rulesetVersion: "v1",
        itemRef: `bad-patch-${idx}`,
        ...badPatch,
        source: "test",
      } as never)
    }
    expect(service.getQueueSize()).toBe(0)

    const failedEvents = state.emitted
      .filter((e) => e.event === EventType.PII_SCRUB_FAILED)
      .map((e) => e.payload as { content: string; rulesetVersion: string; itemRef?: string; error?: string; source?: string })
    expect(failedEvents).toHaveLength(14)
    expect(failedEvents[0]).toMatchObject({
      content: "Email alice@example.com",
      itemRef: "bad-ruleset-item",
      source: "piiScrubService",
    })
    expect(failedEvents[0]?.error).toContain("rulesetVersion")
    expect(failedEvents.find((e) => e.itemRef === "bad-spans-0")?.error).toContain("candidateSpans")
    expect(failedEvents.find((e) => e.itemRef === "bad-patch-4")?.error).toContain("priority")
    expect(failedEvents[13]?.itemRef).toBeUndefined()
    expect(failedEvents[13]?.error).toContain("itemRef")
    expect(state.reportedErrors.filter((r) => r.scope === "pii-scrub")).toHaveLength(14)
    expect(state.emitted.filter((e) => e.event === EventType.PII_SCRUB_COMPLETED)).toHaveLength(0)

    // 5. Caller mutating candidateSpans & pseudonymAssignments after enqueue must not affect queued work
    const spans = ["Alice"]
    const assignments = [{ entityClusterId: "entity:alice", surrogate: "Rowan Patel", kind: "person" }]
    let observedSpans: readonly string[] = []
    let observedSurrogate = ""
    state.useModelOverride = async (_type, params) => {
      const p = params as {
        candidateSpans: readonly string[]
        rulesetVersion: string
        pseudonymAssignments?: readonly { entityClusterId: string; surrogate: string }[]
      }
      observedSpans = [...p.candidateSpans]
      observedSurrogate = p.pseudonymAssignments?.[0]?.surrogate ?? ""
      return {
        modelId: "snapshot-model",
        rulesetVersion: p.rulesetVersion,
        verdicts: p.candidateSpans.map((span) => ({
          span,
          kind: "pii",
          replacement: observedSurrogate,
          entityClusterId: "entity:alice",
        })),
      }
    }

    await runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, {
      runtime,
      content: "Call Alice tomorrow.",
      rulesetVersion: "v1",
      candidateSpans: spans,
      pseudonymAssignments: assignments,
      priority: "high",
      source: "test",
    })
    // Mutate caller inputs immediately after enqueue
    spans.length = 0
    assignments[0].surrogate = "TAMPERED"

    await service.stop()
    expect(observedSpans).toEqual(["Alice"])
    expect(observedSurrogate).toBe("Rowan Patel")
  })

  it("makes initialize() idempotent without leaking queues or duplicate listeners", async () => {
    const { runtime, state } = createMockRuntime()
    const service = (await PiiScrubService.start(runtime)) as PiiScrubService

    // Enqueue one item, then call initialize() again while active
    await runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, {
      runtime,
      content: "Email alice@example.com.",
      rulesetVersion: "v1",
      candidateSpans: [],
      priority: "low",
      source: "test",
    })
    expect(service.getQueueSize()).toBe(1)

    await service.initialize()

    // Queue item must not be orphaned and handler must not be registered twice
    expect(service.getQueueSize()).toBe(1)
    expect(state.handlers.get(EventType.PII_SCRUB_REQUESTED)?.length).toBe(1)

    await service.stop()
    expect(state.handlers.get(EventType.PII_SCRUB_REQUESTED)?.length).toBe(0)

    // Clean re-initialization after completed stop() should restore admission
    await service.initialize()
    await runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, {
      runtime,
      content: "Email bob@example.com.",
      rulesetVersion: "v1",
      candidateSpans: [],
      priority: "low",
      source: "test",
    })
    expect(service.getQueueSize()).toBe(1)
    await service.stop()
  })

  it("does not leave a zombie drain task when stop() races with admission/startDrain", async () => {
    let releaseCacheCheck!: () => void
    let cacheCheckEntered!: () => void
    const cacheCheckReady = new Promise<void>((r) => {
      cacheCheckEntered = r
    })
    const { runtime, state } = createMockRuntime({
      getCacheOverride: async () => {
        cacheCheckEntered()
        await new Promise<void>((r) => {
          releaseCacheCheck = r
        })
        return undefined
      },
    })
    const service = (await PiiScrubService.start(runtime)) as PiiScrubService

    // Start an admission that pauses during isScrubDone
    const admitPromise = runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, {
      runtime,
      content: "Email race@example.com.",
      rulesetVersion: "v1",
      priority: "low",
      source: "test",
    })
    await cacheCheckReady

    // Stop while admission is in-flight
    const stopPromise = service.stop()
    releaseCacheCheck()
    await Promise.all([admitPromise, stopPromise])

    expect(service.getQueueSize()).toBe(0)
    expect(state.tasks.filter((t) => t.name === "PII_SCRUB_DRAIN")).toHaveLength(0)

    // Also test a race where createTask yields during startDrain while stop() runs
    let createdCount = 0
    const { runtime: runtime2, state: state2 } = createMockRuntime()
    const origCreateTask = runtime2.createTask.bind(runtime2)
    let releaseCreate!: () => void
    let enteredCreate!: () => void
    const createStarted = new Promise<void>((r) => {
      enteredCreate = r
    })
    ;(runtime2 as { createTask: typeof runtime2.createTask }).createTask = async (task) => {
      createdCount++
      enteredCreate()
      await new Promise<void>((r) => {
        releaseCreate = r
      })
      return origCreateTask(task)
    }

    const service2 = (await PiiScrubService.start(runtime2)) as PiiScrubService
    const admit2 = runtime2.emitEvent(EventType.PII_SCRUB_REQUESTED, {
      runtime: runtime2,
      content: "Email race2@example.com.",
      rulesetVersion: "v1",
      priority: "low",
      source: "test",
    })
    await createStarted
    const stop2 = service2.stop()
    releaseCreate()
    await Promise.all([admit2, stop2])

    expect(createdCount).toBe(1)
    expect(state2.tasks.filter((t) => t.name === "PII_SCRUB_DRAIN")).toHaveLength(0)
  })

  it("refuses non-boolean truthy setCache responses on marker write and guards null KG entity store", async () => {
    // 1. Non-boolean truthy setCache response must fail closed with marker write refused
    const { runtime, state } = createMockRuntime({
      setCacheOverride: async () => "accepted" as unknown as boolean,
      kgEntityStore: null,
    })
    const service = (await PiiScrubService.start(runtime)) as PiiScrubService

    await runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, {
      runtime,
      content: "Email truthy@example.com tomorrow.",
      rulesetVersion: "v1",
      candidateSpans: ["truthy"],
      priority: "high",
      source: "test",
    })

    // stop() flushes high-priority items once
    await service.stop()

    const completedEvents = state.emitted.filter((e) => e.event === EventType.PII_SCRUB_COMPLETED)
    expect(completedEvents).toHaveLength(0)
    const failedEvents = state.emitted.filter((e) => e.event === EventType.PII_SCRUB_FAILED)
    expect(failedEvents.length).toBeGreaterThanOrEqual(1)
    expect(String((failedEvents[0].payload as { error?: string }).error)).toContain("marker write was refused")

    // 2. Null KG entity store with valid setCache must complete cleanly without crashing resolve()
    const { runtime: runtime2, state: state2 } = createMockRuntime({
      kgEntityStore: null,
    })
    const service2 = (await PiiScrubService.start(runtime2)) as PiiScrubService
    await runtime2.emitEvent(EventType.PII_SCRUB_REQUESTED, {
      runtime: runtime2,
      content: "Email nullstore@example.com tomorrow.",
      rulesetVersion: "v1",
      candidateSpans: ["nullstore"],
      priority: "high",
      source: "test",
    })
    await service2.stop()

    expect(state2.emitted.filter((e) => e.event === EventType.PII_SCRUB_COMPLETED)).toHaveLength(1)
    expect(state2.emitted.filter((e) => e.event === EventType.PII_SCRUB_FAILED)).toHaveLength(0)
  })

  it("isolates reportError and PII_SCRUB_FAILED observer failures in emitFailure", async () => {
    const failedPayloads: unknown[] = []
    let batchQueueOnExhaustedError = false
    const { runtime, state } = createMockRuntime({
      setCacheOverride: async () => false,
      reportErrorOverride: (scope) => {
        if (scope === "BatchQueue.onExhausted") {
          batchQueueOnExhaustedError = true
        }
        if (scope === "pii-scrub") {
          throw new Error("reportError exploded")
        }
      },
      emitEventOverride: async (event, payload) => {
        if (event === EventType.PII_SCRUB_REQUESTED) {
          for (const h of state.handlers.get(event) ?? []) {
            await h(payload)
          }
          return
        }
        if (event === EventType.PII_SCRUB_FAILED) {
          failedPayloads.push(payload)
          throw new Error("PII_SCRUB_FAILED observer exploded")
        }
      },
    })

    const service = (await PiiScrubService.start(runtime)) as PiiScrubService
    await runtime.emitEvent(EventType.PII_SCRUB_REQUESTED, {
      runtime,
      content: "Email failobs@example.com tomorrow.",
      rulesetVersion: "v1",
      candidateSpans: [],
      priority: "high",
      source: "test",
    })

    await service.stop()

    // Even when reportError("pii-scrub") throws, PII_SCRUB_FAILED must still be emitted
    expect(failedPayloads).toHaveLength(1)
    // And throwing in PII_SCRUB_FAILED observer must be caught inside emitFailure (not escape to BatchQueue.onExhausted)
    expect(batchQueueOnExhaustedError).toBe(false)
    expect(state.reportedErrors.some((e) => e.scope === "PiiScrubService.notifyFailure")).toBe(true)
  })
})

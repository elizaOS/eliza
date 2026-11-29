// spec/mcp/workerLifecycle.md, "Story: Isolate untrusted MCP schema compilation and validation"
import type { Driver } from "../../gen/mcp__workerLifecycle.conformance.ts"
import type { Event, SchemaWorkerState } from "../../gen/mcp__workerLifecycle.ts"
import {
  createNodeSchemaWorker,
  createSchemaWorkerHandle,
  type NodeSchemaWorkerHandle,
  type SchemaWorkerMachineHandle,
} from "../../src/index.vibe"

interface WorkerHarness {
  readonly machine: SchemaWorkerMachineHandle
  worker: NodeSchemaWorkerHandle | undefined
  pendingEval: Promise<{ readonly success: boolean; readonly error?: string; readonly crashed?: boolean }> | undefined
}

const VALID_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  properties: { count: { type: "integer", minimum: 1 } },
  required: ["count"],
  additionalProperties: false,
}

const harnesses = new Map<string, WorkerHarness>()

function getHarness(key: string): WorkerHarness {
  const existing = harnesses.get(key)
  if (existing) return existing
  const created: WorkerHarness = {
    machine: createSchemaWorkerHandle(),
    worker: createNodeSchemaWorker(),
    pendingEval: undefined,
  }
  harnesses.set(key, created)
  return created
}

async function stopWorker(h: WorkerHarness): Promise<void> {
  if (h.worker) {
    const w = h.worker
    h.worker = undefined
    h.pendingEval = undefined
    await w.terminate()
  }
}

export const driver: Driver<SchemaWorkerState> & AsyncDisposable = {
  async reset() {
    for (const h of harnesses.values()) {
      await stopWorker(h)
    }
    harnesses.clear()
  },
  async dispatch(key: string, event: Event) {
    const h = getHarness(key)
    const cur = h.machine.state()
    if (event.type === "readyWorker") {
      if (cur.phase !== "WorkerStartup" || !h.worker) return "refused"
      await h.worker.waitReady()
      return h.machine.dispatch(event)
    }
    if (event.type === "submitSchema") {
      if (cur.phase !== "WorkerReady" || !cur.warmed || !h.worker) return "refused"
      return h.machine.dispatch(event)
    }
    if (event.type === "evaluateSchema") {
      if (cur.phase !== "WorkerEvaluating" || !cur.inputDelivered || !h.worker) return "refused"
      const input = event.valid ? { count: 7 } : { count: "invalid" }
      const evaluated = await h.worker.evaluate(input, VALID_SCHEMA)
      if (evaluated.success !== event.valid) {
        throw new Error(`Real worker Ajv evaluation returned ${evaluated.success}, expected ${event.valid}`)
      }
      return h.machine.dispatch({ type: "evaluateSchema", valid: evaluated.success })
    }
    if (event.type === "timeoutWorker") {
      if (cur.phase !== "WorkerStartup" && cur.phase !== "WorkerEvaluating") return "refused"
      await stopWorker(h)
      return h.machine.dispatch(event)
    }
    if (event.type === "failWorker") {
      if (cur.phase !== "WorkerStartup" && cur.phase !== "WorkerReady" && cur.phase !== "WorkerEvaluating") {
        return "refused"
      }
      await stopWorker(h)
      return h.machine.dispatch(event)
    }
    if (cur.phase !== "WorkerTerminating") return "refused"
    await stopWorker(h)
    return h.machine.dispatch(event)
  },
  observe(key: string): SchemaWorkerState {
    return getHarness(key).machine.state()
  },
  async receive(key: string, raw: unknown) {
    const h = getHarness(key)
    const before = h.machine.state()
    const res = await h.machine.receive(raw)
    if (res === "accepted") {
      const after = h.machine.state()
      if (before.phase !== after.phase && (after.phase === "WorkerTerminating" || after.phase === "WorkerReturned")) {
        await stopWorker(h)
      }
    }
    return res
  },
  async [Symbol.asyncDispose]() {
    await this.reset()
  },
}

export const options = { keys: ["a", "b"], walks: 200 }

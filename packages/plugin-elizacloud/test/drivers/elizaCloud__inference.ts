// spec/elizaCloud/inference.md, "Story: Route Cloud inference with bounded retries and uniform wire tool schemas"
import http from "node:http"
import { Deferred, Effect, Fiber } from "effect"
import type { IAgentRuntime, UUID } from "@elizaos/core"
import type { Driver } from "../../gen/elizaCloud__inference.conformance.ts"
import type { Event, InferenceAttempt } from "../../gen/elizaCloud__inference.ts"
import { cloudRawFetch } from "../../src/index.vibe"

const INITIAL_ATTEMPT: InferenceAttempt = {
  phase: "AttemptIdle",
  retries: 0,
  maxRetries: 2,
  outputPublished: false,
}

const AGENT_ID = "00000000-0000-0000-0000-000000000001" as UUID

type ServerDecision = "warming" | "ok" | "ok_empty" | "fail"

interface KeyHarness {
  readonly runtime: IAgentRuntime
  state: InferenceAttempt
  fiber: Fiber.Fiber<unknown, unknown> | undefined
  reqReached: Deferred.Deferred<void> | undefined
  reqDecision: Deferred.Deferred<ServerDecision> | undefined
  stateUpdated: Deferred.Deferred<void> | undefined
}

const harnesses = new Map<string, KeyHarness>()
let server: http.Server | undefined
let baseUrl = ""

async function ensureServer(): Promise<string> {
  if (server && baseUrl) return baseUrl
  server = http.createServer((req, res) => {
    const key = typeof req.headers["x-driver-key"] === "string" ? req.headers["x-driver-key"] : ""
    const h = harnesses.get(key)
    if (!h) {
      res.writeHead(500)
      res.end()
      return
    }
    void Effect.runPromise(
      Effect.gen(function* () {
        if (h.reqReached) yield* Deferred.succeed(h.reqReached, undefined)
        const decision: ServerDecision = h.reqDecision ? yield* Deferred.await(h.reqDecision) : "ok"
        if (decision === "warming") {
          res.writeHead(503, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "gateway_warming" }))
          return
        }
        if (decision === "fail") {
          res.writeHead(500, { "content-type": "application/json" })
          res.end(JSON.stringify({ error: "fatal_backend_error" }))
          return
        }
        if (decision === "ok_empty") {
          res.writeHead(204)
          res.end()
          return
        }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
      }),
    )
  })
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("Failed to bind inference conformance server")
  baseUrl = `http://127.0.0.1:${addr.port}`
  return baseUrl
}

async function getHarness(key: string): Promise<KeyHarness> {
  const url = await ensureServer()
  const existing = harnesses.get(key)
  if (existing) return existing
  const settings: Record<string, string> = {
    ELIZAOS_CLOUD_BASE_URL: url,
    ELIZAOS_CLOUD_API_KEY: "ek_test_inference",
  }
  const runtime = {
    agentId: AGENT_ID,
    getSetting: (k: string) => settings[k],
    getService: () => null,
  } as unknown as IAgentRuntime
  const h: KeyHarness = {
    runtime,
    state: INITIAL_ATTEMPT,
    fiber: undefined,
    reqReached: undefined,
    reqDecision: undefined,
    stateUpdated: undefined,
  }
  harnesses.set(key, h)
  return h
}

async function stopHarness(h: KeyHarness): Promise<void> {
  if (h.reqDecision) {
    await Effect.runPromise(Deferred.succeed(h.reqDecision, "fail")).catch(() => undefined)
    h.reqDecision = undefined
  }
  if (h.fiber) {
    await Effect.runPromise(Fiber.interrupt(h.fiber)).catch(() => undefined)
    h.fiber = undefined
  }
}

export const driver: Driver & AsyncDisposable = {
  async reset() {
    for (const h of harnesses.values()) {
      await stopHarness(h)
    }
    harnesses.clear()
  },
  async dispatch(key: string, event: Event) {
    const h = await getHarness(key)
    if (event.type === "startAttempt") {
      if (h.state.phase !== "AttemptIdle" || event.maxRetries < 0 || event.maxRetries > 3) {
        return "refused"
      }
      h.reqReached = Effect.runSync(Deferred.make<void>())
      h.reqDecision = Effect.runSync(Deferred.make<ServerDecision>())
      const started = Effect.runSync(Deferred.make<void>())
      h.fiber = Effect.runFork(
        cloudRawFetch(h.runtime, {
          method: "POST",
          path: "/api/v1/chat/completions",
          body: { ping: true },
          headers: { "x-driver-key": key },
          maxWarmingRetries: event.maxRetries,
          onAttemptState: (next) => {
            h.state = { ...next, outputPublished: next.outputPublished || h.state.outputPublished }
            Effect.runSync(Deferred.succeed(started, undefined))
            if (h.stateUpdated) Effect.runSync(Deferred.succeed(h.stateUpdated, undefined))
          },
        }).pipe(Effect.catch(() => Effect.void)),
      )
      await Effect.runPromise(Deferred.await(started))
      await Effect.runPromise(Deferred.await(h.reqReached))
      return "accepted"
    }
    if (event.type === "retryAttemptWarming") {
      if (h.state.phase !== "AttemptRunning" || h.state.outputPublished || h.state.retries >= h.state.maxRetries) {
        return "refused"
      }
      const nextReached = Effect.runSync(Deferred.make<void>())
      const nextDecision = Effect.runSync(Deferred.make<ServerDecision>())
      const decisionToRelease = h.reqDecision
      h.reqReached = nextReached
      h.reqDecision = nextDecision
      if (decisionToRelease) await Effect.runPromise(Deferred.succeed(decisionToRelease, "warming"))
      await Effect.runPromise(Deferred.await(nextReached))
      return "accepted"
    }
    if (event.type === "publishOutput") {
      if (h.state.phase !== "AttemptRunning") return "refused"
      h.state = { ...h.state, outputPublished: true }
      return "accepted"
    }
    if (event.type === "completeAttempt") {
      if (h.state.phase !== "AttemptRunning") return "refused"
      const decisionToRelease = h.reqDecision
      h.reqDecision = undefined
      if (decisionToRelease) {
        await Effect.runPromise(Deferred.succeed(decisionToRelease, h.state.outputPublished ? "ok" : "ok_empty"))
      }
      if (h.fiber) {
        await Effect.runPromise(Fiber.await(h.fiber))
        h.fiber = undefined
      }
      return "accepted"
    }
    if (h.state.phase !== "AttemptRunning") return "refused"
    const decisionToRelease = h.reqDecision
    h.reqDecision = undefined
    if (decisionToRelease) await Effect.runPromise(Deferred.succeed(decisionToRelease, "fail"))
    if (h.fiber) {
      await Effect.runPromise(Fiber.await(h.fiber))
      h.fiber = undefined
    }
    return "accepted"
  },
  async observe(key: string): Promise<InferenceAttempt> {
    const h = await getHarness(key)
    return h.state
  },
  async [Symbol.asyncDispose]() {
    await this.reset()
    if (server) {
      const closing = server
      server = undefined
      baseUrl = ""
      await new Promise<void>((resolve) => closing.close(() => resolve()))
    }
  },
}

export const options = { keys: ["a", "b"] }
